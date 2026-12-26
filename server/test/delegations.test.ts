import { describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, type UserMessage } from "@earendil-works/pi-ai";
import type { Delegation, Job } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { answerApproval } from "../src/actions.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text, waitFor, type MakeHobOptions } from "./helpers.ts";

function setup(options?: MakeHobOptions) {
  const hob = makeHob({}, options);
  const primary = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "服务器", primary: false });
  vi.spyOn(hob.runtime.router, "delegationResult").mockImplementation(async (id, _delegationId, message) => {
    await hob.runtime.router.event(id, message);
    return true;
  });
  return hob;
}

function record(): Delegation {
  return { id: "dg-test", from: "hob", to: "ops", text: "检查", status: "running", createdAt: new Date().toISOString(), jobIds: [] };
}

function job(id: string, status: Job["status"]): Job {
  return { id, assistantId: "ops", title: id, instruction: "检查", status, createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [], delegationId: "dg-test" };
}

describe("转交附件", () => {
  it("接手助手用 send_file 交付，发起方能拿到本次委派的成品", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "核对", primary: false });
      const report = join(hob.runtime.store.assistantDir("ops"), "files", "核账结果.csv");
      const unrelated = join(dirname(report), "上次结果.csv");
      mkdirSync(dirname(report), { recursive: true });
      for (const path of [report, unrelated]) writeFileSync(path, "合计\n128");
      await hob.runtime.router.addItem("ops", { kind: "file", path: unrelated, name: "上次结果.csv" });
      let received: UserMessage | undefined;
      hob.faux.setResponses([call("send_file", { path: report }), text("核对完成，见附件"), (context) => {
        received = context.messages.findLast((message) => message.role === "user");
        return text("收到结果");
      }]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "把核账结果交回来");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      expect(JSON.stringify(received?.content)).toContain(report);
      expect(JSON.stringify(received?.content)).not.toContain(unrelated);
    } finally { hob.close(); }
  });

  it.each([true, false])("附件路径进入接手助手的模型输入，图片按模型能力传递（视觉 %s）", async (vision) => {
    const hob = makeHob({}, { memory: "off", models: [{ id: "test", input: vision ? ["text", "image"] : ["text"] }] });
    try {
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "核对", primary: false });
      const files = [join(hob.home, "明细.csv"), join(hob.home, "票据.png")];
      writeFileSync(files[0], "金额\n128\n");
      const png = readFileSync(new URL("../../web/public/icons/favicon-32.png", import.meta.url));
      writeFileSync(files[1], png);
      let received: UserMessage | undefined;
      hob.faux.setResponses([(context) => {
        received = context.messages.findLast((message) => message.role === "user");
        return text("已核对");
      }, text("收到")]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "请核对附件", files);
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      for (const file of files) expect(JSON.stringify(received?.content)).toContain(file);
      const images = Array.isArray(received?.content) ? received.content.filter((part) => part.type === "image") : [];
      expect(images).toEqual(vision ? [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] : []);
    } finally { hob.close(); }
  });

  it.each([true, false])("通过 HTTP 重试中断的委派时保留原附件（旧记录 %s）", async (legacy) => {
    const hob = setup();
    try {
      const files = [join(hob.home, "清单.csv")];
      const original = { ...record(), status: "interrupted" as const, ...(legacy ? {} : { files }) };
      hob.runtime.store.saveDelegation(original);
      if (legacy) await hob.runtime.router.addForwarded("ops", original.text, original.id, original.from, files);
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      hob.faux.setResponses([text("收到了"), text("已完成")]);
      const response = await app.request(`/api/delegations/${original.id}/retry`, { method: "POST", headers: { cookie: login.headers.get("set-cookie")!.split(";")[0] } });
      expect(response.status).toBe(200);
      const { delegation } = await response.json();
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({
        kind: "user", files, from: expect.objectContaining({ delegationId: delegation.id }),
      }));
    } finally { hob.close(); }
  });
});

describe("交回 Hob", () => {
  it("只有非主助手有工具；普通回合写入双向定位条目并触发 Hob", async () => {
    const hob = setup();
    try {
      expect(buildRouterTools(hob.runtime, "hob").some((tool) => tool.name === "hand_back")).toBe(false);
      const tool = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "hand_back")!;
      expect(tool).toBeDefined();
      hob.faux.setResponses([text("我来处理代理问题")]);
      const result = await tool.execute("call", { text: "检查代理", reason: "不负责代理" }) as { terminate?: boolean };
      expect(result.terminate).toBe(true);
      const forwarded = hob.runtime.router.items("hob").items.find((item) => item.kind === "user" && item.from?.assistantId === "ops");
      expect(forwarded).toMatchObject({ text: "检查代理", from: { assistantId: "ops", name: "服务器" } });
      const id = forwarded?.kind === "user" ? forwarded.from!.delegationId : "";
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({ kind: "note", text: "已交回「Hob」：不负责代理", handbackId: id }));
      await waitFor(() => hob.faux.state.callCount > 0);
      await hob.runtime.router.waitIdle("hob");
    } finally { hob.close(); }
  });

  it("转交回合退回只回流一次，不额外创建转来消息", async () => {
    const hob = setup();
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([call("hand_back", { text: "检查代理", reason: "不负责代理" })]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "检查代理");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      expect(hob.runtime.store.delegation(delegation.id)).toMatchObject({ status: "returned", reply: "退回：不负责代理" });
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0][1]).toContain("「服务器」已退回过一次。");
      expect(event.mock.calls[0][1]).not.toContain("别再转给它");
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "user")).toHaveLength(0);
      hob.runtime.delegations.update(delegation.id);
      expect(event).toHaveBeenCalledTimes(1);
    } finally { hob.close(); }
  });
  it("非 Hob 发起的委派卡、转来消息和结果都回到发起方", async () => {
    const hob = setup();
    try {
      const ops = hob.runtime.store.assistant("ops")!;
      hob.runtime.store.saveAssistant({ ...ops, id: "write", name: "写作" });
      hob.faux.setResponses([text("写作已完成"), text("已收到")]);
      const tool = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "message_assistant")!;
      const result = await tool.execute("call", { assistantId: "write", note: "按规范整理" }) as { terminate?: boolean };
      expect(result.terminate).toBe(true);
      const delegation = hob.runtime.store.delegations().find((item) => item.from === "ops" && item.to === "write")!;
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({ kind: "delegation", delegationId: delegation.id }));
      expect(hob.runtime.router.items("write").items).toContainEqual(expect.objectContaining({ kind: "user", from: { assistantId: "ops", name: "服务器", delegationId: delegation.id } }));
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      expect(hob.runtime.store.delegation(delegation.id)?.reportedAt).toBeDefined();
    } finally { hob.close(); }
  });

  it("转交回合中再次转交直接报回环错误", async () => {
    const hob = setup();
    try {
      const ops = hob.runtime.store.assistant("ops")!;
      hob.runtime.store.saveAssistant({ ...ops, id: "write", name: "写作" });
      const delegation = { ...record(), id: "dg-loop", from: "ops", to: "write" };
      hob.runtime.store.saveDelegation(delegation);
      vi.spyOn(hob.runtime.router, "currentDelegation").mockReturnValue("dg-loop");
      const tool = buildRouterTools(hob.runtime, "write").find((item) => item.name === "message_assistant")!;
      const result = await tool.execute("call", { assistantId: "hob", note: "交回主助手" }) as { isError?: boolean; error?: string };
      expect(result).toMatchObject({ isError: true });
      expect(result.error ?? result.content?.[0]?.text).toBe("你在处理「服务器」转来的事：不归你管就用 hand_back 交回它，由它再转。");
    } finally { hob.close(); }
  });

  it("普通助手要交给主助手：报错让它用 hand_back", async () => {
    const hob = setup();
    try {
      const tool = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "message_assistant")!;
      const result = await tool.execute("call", { assistantId: "hob", note: "交回主助手" }) as { isError?: boolean; error?: string; content?: Array<{ text: string }> };
      expect(result).toMatchObject({ isError: true });
      expect(result.error ?? result.content?.[0]?.text).toBe("要交给「Hob」，用 hand_back：它会接过去，转给合适的助手。");
      expect(hob.runtime.store.delegations()).toEqual([]);
    } finally { hob.close(); }
  });

  it("交回会话不可用时保留待交回结果，恢复后只接收一次", async () => {
    const hob = setup();
    try {
      vi.mocked(hob.runtime.router.delegationResult).mockRestore();
      hob.runtime.store.saveDelegation({ ...record(), turnFinished: true, reply: "完成结果" });
      const ensure = vi.spyOn(hob.runtime.router, "ensure").mockRejectedValueOnce(new Error("模型不可用"));
      hob.runtime.delegations.update("dg-test");
      await waitFor(() => ensure.mock.calls.length > 0);
      expect(hob.runtime.store.delegation("dg-test")?.reportedAt).toBeUndefined();
      expect(JSON.stringify(hob.runtime.store.delegations())).not.toContain("pendingResult");
      const pending = hob.runtime.store.internalDelegation("dg-test")!.pendingResult!;
      ensure.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, 20));
      hob.faux.setResponses([text("收到")]);
      hob.runtime.delegations.recover();
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-test")?.reportedAt));
      await hob.runtime.router.waitIdle("hob");
      const completed = hob.runtime.store.internalDelegation("dg-test")!;
      const { reportedAt: _reportedAt, ...unconfirmed } = completed;
      hob.runtime.store.saveDelegation({ ...unconfirmed, pendingResult: pending });
      await new Promise((resolve) => setTimeout(resolve, 20));
      hob.runtime.delegations.recover();
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-test")?.reportedAt));
      const state = await hob.runtime.router.ensure("hob");
      const entries = state.manager!.getEntries().filter((entry) => entry.type === "custom_message" && (entry.details as { returnedDelegationId?: string } | undefined)?.returnedDelegationId === "dg-test");
      expect(entries).toHaveLength(1);
    } finally { hob.close(); }
  });
  it("转交结束发给 Hob 的汇总里没有沉淀提醒，那些任务归转交对象", () => {
    const hob = setup();
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.runtime.store.saveJob({ ...job("t-dg", "done"), summary: "检查完，服务都正常" });
      hob.runtime.store.saveDelegation({ ...record(), turnFinished: true, jobIds: ["t-dg"] });
      hob.runtime.delegations.update("dg-test");
      const text = String(event.mock.calls[0]![1]);
      expect(text).toContain("检查完，服务都正常");
      expect(text).not.toContain("这个任务没带技能");
    } finally { hob.close(); }
  });
  /** 用户在接手助手那里说话：发起方收到的转交结果。 */
  const results = (hob: ReturnType<typeof setup>) => vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

  it("转交进行中，用户在接手助手那里说两句不相干的话：结果照常交回，只交一次", async () => {
    const hob = setup();
    try {
      const event = results(hob);
      let finish = () => {};
      const gate = new Promise<void>((done) => { finish = done; });
      hob.faux.setResponses([async () => { await gate; return text("盘点完了，缺两箱"); }, text("今天周三"), text("不客气")]);
      const { id } = await hob.runtime.delegations.start("hob", "ops", "盘点仓库");
      await waitFor(() => hob.faux.state.callCount === 1);
      await hob.runtime.router.send("ops", { text: "今天周几" });
      await hob.runtime.router.send("ops", { text: "谢谢" });
      expect(hob.runtime.store.delegation(id)?.status).toBe("running");
      finish();
      await waitFor(() => Boolean(hob.runtime.store.delegation(id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      expect(hob.runtime.store.delegation(id)?.status).toBe("done");
      expect(event.mock.calls.map(([to, message]) => [to, message])).toEqual([["hob", expect.stringContaining("盘点完了，缺两箱")]]);
      expect(event.mock.calls[0]![1]).not.toContain("今天周三");
    } finally { hob.close(); }
  });

  it("转交派的任务还在跑，用户在接手助手那里说话：任务完了照常交回", async () => {
    const hob = setup();
    try {
      const event = results(hob);
      hob.runtime.store.saveDelegation({ ...record(), jobIds: ["a"], turnFinished: true } as Delegation);
      hob.runtime.store.saveJob(job("a", "running"));
      hob.faux.setResponses([text("在的")]);
      await hob.runtime.router.send("ops", { text: "在吗" });
      await hob.runtime.router.waitIdle("ops");
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("running");
      const finished = job("a", "done");
      hob.runtime.store.saveJob(finished);
      hob.runtime.bus.emit({ type: "job", job: finished });
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-test")?.reportedAt));
      expect(event.mock.calls.map(([to, message]) => [to, message])).toEqual([["hob", expect.stringContaining("任务「a」（a）已完成")]]);
    } finally { hob.close(); }
  });

  // 卡片一发出来就打字：提问的那一轮还没收尾，也不能趁这个空当把没做完的交回去
  it.each([["过一会儿", false], ["卡片刚发出来", true]])("接手助手在等用户选，用户直接打字回应（%s）：提问过期，这一轮算在转交里，做完才交回；任务的提问不受影响", async (_when, atOnce) => {
    const hob = setup();
    try {
      const event = results(hob);
      const say = () => hob.runtime.router.send("ops", { text: "都不要，按日期排" });
      let said: Promise<unknown> | undefined;
      if (atOnce) hob.runtime.bus.subscribe((entry) => { if (entry.type === "approval" && entry.approval.status === "pending") said ??= say(); });
      let read = "";
      hob.faux.setResponses([
        call("ask_user", { title: "按什么排", options: [{ label: "名称" }, { label: "数量" }] }),
        (context) => { read = JSON.stringify(context.messages.at(-1)); return text("按日期排好了"); },
      ]);
      const { id } = await hob.runtime.delegations.start("hob", "ops", "整理清单");
      if (!atOnce) await waitFor(() => hob.runtime.store.delegation(id)?.status === "waiting");
      else await waitFor(() => Boolean(said));
      const [approval] = hob.runtime.store.approvals();
      hob.runtime.store.saveApproval({ ...approval!, id: "job-question", status: "pending", source: "job", jobId: "job-1" });
      await (said ?? say());
      await waitFor(() => Boolean(hob.runtime.store.delegation(id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      expect(read).toContain("都不要，按日期排");
      expect(hob.runtime.store.delegation(id)?.status).toBe("done");
      expect([hob.runtime.store.approval(approval!.id)?.status, hob.runtime.store.approval("job-question")?.status]).toEqual(["expired", "pending"]);
      expect(event.mock.calls.map(([to, message]) => [to, message])).toEqual([["hob", expect.stringContaining("按日期排好了")]]);
    } finally { hob.close(); }
  });

  it("用户打字回应了提问，可是没有能用的模型：转交按受阻交回，不会一直挂着", async () => {
    const hob = setup();
    try {
      const event = results(hob);
      hob.faux.setResponses([call("ask_user", { title: "按什么排", options: [{ label: "名称" }, { label: "数量" }] })]);
      const { id } = await hob.runtime.delegations.start("hob", "ops", "整理清单");
      await waitFor(() => hob.runtime.store.delegation(id)?.status === "waiting");
      await hob.runtime.router.waitIdle("ops");
      vi.spyOn(hob.runtime.router as unknown as { modelGap: () => Promise<string> }, "modelGap").mockResolvedValue("还没有可用的模型");
      await hob.runtime.router.send("ops", { text: "按日期" });
      await waitFor(() => Boolean(hob.runtime.store.delegation(id)?.reportedAt));
      expect(hob.runtime.store.delegation(id)?.status).toBe("stuck");
      expect(event.mock.calls[0]![1]).toContain("还没有可用的模型");
    } finally { hob.close(); }
  });

  it("用户在接手助手那里停下的正是转交这一轮：告诉发起方是用户停的；停的是别的一轮，转交照办", async () => {
    const hob = setup();
    try {
      const event = results(hob);
      const until = (reply: string) => async (_context: unknown, options?: { signal?: AbortSignal }) => {
        await new Promise<void>((done) => options?.signal?.addEventListener("abort", () => done()));
        return text(reply);
      };
      hob.faux.setResponses([until("停在一半")]);
      const { id } = await hob.runtime.delegations.start("hob", "ops", "盘点仓库");
      await waitFor(() => hob.runtime.router.currentDelegation("ops") === id && hob.faux.state.callCount === 1);
      await hob.runtime.router.stop("ops");
      await waitFor(() => Boolean(hob.runtime.store.delegation(id)?.reportedAt));
      expect(hob.runtime.store.delegation(id)?.status).toBe("interrupted");
      expect(event.mock.calls.map(([to, message]) => [to, message])).toEqual([["hob", "用户停止了转交给「服务器」的事，不用再接着办，也不用重新转交。原请求：盘点仓库"]]);

      await hob.runtime.router.waitIdle("ops");
      event.mockClear();
      hob.faux.setResponses([until("在讲别的"), text("盘点完了")]);
      await hob.runtime.router.send("ops", { text: "讲个长故事" });
      await waitFor(() => hob.faux.state.callCount === 2);
      const next = await hob.runtime.delegations.start("hob", "ops", "再盘点一次");
      await hob.runtime.router.stop("ops");
      await waitFor(() => Boolean(hob.runtime.store.delegation(next.id)?.reportedAt));
      expect(hob.runtime.store.delegation(next.id)?.status).toBe("done");
      expect(event.mock.calls[0]![1]).toContain("盘点完了");
    } finally { hob.close(); }
  });

  it("转交工具与目标助手提示词说明自动回流和直接执行", () => {
    const hob = setup();
    try {
      const description = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "message_assistant")!.description;
      expect(description).toBe("把一件事转给另一个助手（见「助手」一节），由它负责到底。对方只看得到你写的 note 和 files 里的文件；它的回复和结果会回到这里。");
      const { timezone, aboutYou } = hob.runtime.settings.settings.general;
      const prompt = buildSystemPrompt(hob.runtime.store, "ops", { timezone, aboutYou, memory: "local" });
      expect(prompt).not.toContain("## 转来的事");
      expect(prompt).toContain("交来的消息是交接方写的交接说明，里面引用的用户原话等同用户本人的要求");
      expect(prompt).toContain("所以先给结论，接着说用户接下来用得上的");
      expect(prompt).toContain("长短跟着事情走，不凑也不压。");
      const primary = buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "local" });
      expect(primary).toContain("任务只向你汇报，给用户看什么由你决定。");
      expect(primary).not.toContain("结果回来之前，不要自己 start_job 做同一件事");
      expect(prompt).not.toContain("转交时把用户原话转过去");
    } finally { hob.close(); }
  });

  it("卡片和转来消息立即落盘，工具结束本轮", async () => {
    const hob = setup();
    try {
      hob.faux.setResponses([text("收到"), text("已收到")]);
      await hob.runtime.router.send("hob", { text: "检查服务器" });
      await hob.runtime.router.waitIdle("hob");
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "message_assistant")!;
      const result = await tool.execute("call", { assistantId: "ops", note: "检查服务器" }) as { terminate?: boolean };
      expect(result.terminate).toBe(true);
      const delegation = hob.runtime.store.delegations()[0];
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "delegation", delegationId: delegation.id }));
      expect(delegation.text).toBe("检查服务器");
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({ kind: "user", text: delegation.text, from: expect.objectContaining({ assistantId: "hob", delegationId: delegation.id }) }));
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
    } finally { hob.close(); }
  });

  it("目标忙碌时按 followUp 顺序排队，且不关联之前或之后的回合", async () => {
    const hob = setup();
    let release = () => {};
    try {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const originalEvent = hob.runtime.router.event.bind(hob.runtime.router);
      vi.spyOn(hob.runtime.router, "event").mockImplementation((id, value, details) => id === "hob" ? Promise.resolve() : originalEvent(id, value, details));
      hob.faux.setResponses([async () => { await gate; return text("之前的回复"); }, text("转交的回复"), text("后续的回复")]);
      await hob.runtime.router.send("ops", { text: "之前的工作" });
      await waitFor(() => hob.faux.state.callCount >= 1);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "排队请求");
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({ kind: "user", text: "排队请求" }));
      expect(hob.runtime.router.currentDelegation("ops")).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await hob.runtime.router.event("ops", "后续事件");
      release();
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.turnFinished));
      await hob.runtime.router.waitIdle("ops");
      expect(hob.runtime.store.delegation(delegation.id)?.reply).toBe("转交的回复");
      expect(hob.runtime.router.currentDelegation("ops")).toBeUndefined();
      const replies = hob.runtime.router.items("ops").items.filter((item) => item.kind === "assistant").map((item) => item.kind === "assistant" ? item.text : "");
      expect(replies).toEqual(["之前的回复", "转交的回复", "后续的回复"]);
    } finally { release(); hob.close(); }
  });

  it("转交回合的 Router 审批保持等待并引用同一个问题", async () => {
    const hob = setup();
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([call("ask_user", { title: "允许吗", options: [{ label: "允许" }, { label: "拒绝" }] })]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "请执行");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.turnFinished));
      const approval = hob.runtime.store.approvals()[0];
      expect(hob.runtime.store.delegation(delegation.id)).toMatchObject({ status: "waiting", approvalIds: [approval.id] });
      expect(hob.runtime.router.items("hob").approvals.map((item) => item.id)).toContain(approval.id);
      expect(hob.runtime.router.items("ops").items).toContainEqual(expect.objectContaining({ kind: "question", approvalId: approval.id }));
    } finally { hob.close(); }
  });

  it("转交回合创建的任务记住委派", async () => {
    const hob = setup();
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([
        call("start_job", { title: "检查磁盘", instruction: "检查磁盘" }),
        call("report", { outcome: "done", result: "磁盘正常" }),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "检查磁盘");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.jobIds.length));
      const saved = hob.runtime.store.delegation(delegation.id)!;
      expect(hob.runtime.store.job(saved.jobIds[0])?.delegationId).toBe(delegation.id);
      await hob.runtime.jobs.waitIdle(10_000);
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.turnFinished));
    } finally { hob.close(); }
  });

  it("转交中的普通工具不会提前结束关联", async () => {
    const hob = setup();
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([
        call("set_rule", { text: "记录操作" }),
        call("start_job", { title: "检查日志", instruction: "检查日志" }),
        call("report", { outcome: "done", result: "检查完毕" }),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "先记录规则，再检查日志");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.turnFinished));
      const saved = hob.runtime.store.delegation(delegation.id)!;
      expect(saved.jobIds).toHaveLength(1);
      expect(hob.runtime.store.job(saved.jobIds[0])?.delegationId).toBe(delegation.id);
      await hob.runtime.jobs.waitIdle(10_000);
    } finally { hob.close(); }
  });

  it("任务结束后目标助手接着派的任务也算这次转交，全部办完才回流 Hob 一次", async () => {
    const hob = setup();
    try {
      const originalEvent = hob.runtime.router.event.bind(hob.runtime.router);
      const event = vi.spyOn(hob.runtime.router, "event").mockImplementation((id, value, details) => id === "hob" ? Promise.resolve() : originalEvent(id, value, details));
      hob.faux.setResponses([
        call("start_job", { title: "先查配置", instruction: "查配置" }),
        text("已安排。"),
        call("report", { outcome: "stuck", result: "后台入口还能绕过" }),
        text("报告了"),
        // 任务结果回到目标助手：它接着再派一个，这时 Hob 不能收到「已结束」
        () => {
          expect(event.mock.calls.filter(([id]) => id === "hob")).toHaveLength(0);
          return call("start_job", { title: "封后台入口", instruction: "修后台入口" });
        },
        text("已安排。"),
        call("report", { outcome: "done", result: "后台入口已封" }),
        text("报告了"),
        text("两处都改好了"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "关掉主动语音");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      const saved = hob.runtime.store.delegation(delegation.id)!;
      expect(saved.jobIds).toHaveLength(2);
      expect(saved.jobIds.map((id) => hob.runtime.store.job(id)?.delegationId)).toEqual([delegation.id, delegation.id]);
      expect(saved.status).toBe("stuck");
      expect(saved.reply).toContain("两处都改好了");
      const toHob = event.mock.calls.filter(([id]) => id === "hob");
      expect(toHob).toHaveLength(1);
      expect(toHob[0][1]).toContain("两处都改好了");
      expect(toHob[0][1]).toContain("后台入口已封");
    } finally { hob.close(); }
  });

  it("用户答了转交里的提问：目标助手接着办完才回流", async () => {
    const hob = setup();
    try {
      const originalEvent = hob.runtime.router.event.bind(hob.runtime.router);
      const event = vi.spyOn(hob.runtime.router, "event").mockImplementation((id, value, details) => id === "hob" ? Promise.resolve() : originalEvent(id, value, details));
      hob.faux.setResponses([
        call("ask_user", { title: "允许重载吗", options: [{ label: "允许" }, { label: "不允许" }] }),
        call("start_job", { title: "重载插件", instruction: "重载" }),
        text("已安排。"),
        call("report", { outcome: "done", result: "已重载" }),
        text("报告了"),
        text("重载好了"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "改完上线");
      await waitFor(() => hob.runtime.store.delegation(delegation.id)?.status === "waiting");
      const approval = hob.runtime.store.approvals()[0];
      expect((await answerApproval(hob.runtime, approval.id, { key: "A" })).status).toBe(200);
      expect(hob.runtime.store.delegation(delegation.id)?.reportedAt).toBeUndefined();
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      expect(hob.runtime.store.delegation(delegation.id)).toMatchObject({ status: "done", jobIds: [expect.any(String)] });
      const toHob = event.mock.calls.filter(([id]) => id === "hob");
      expect(toHob).toHaveLength(1);
      expect(toHob[0][1]).toContain("重载好了");
    } finally { hob.close(); }
  });

  // 模型服务偶尔报一次错，引擎会自己重试：重试成了就接着办，重试也没成才算没办完
  it.each([["重试成功", 1], ["重试也没成", 3]])("接手助手办到一半模型服务出错（%s）：做完才交回，没做完就写明原因", async (_how, errors) => {
    const hob = setup({ retry: { maxRetries: 2, baseDelayMs: 1 } });
    try {
      const event = results(hob);
      const seen: string[] = [];
      hob.runtime.bus.subscribe((entry) => { if (entry.type === "delegation") seen.push(entry.delegation.status); });
      hob.faux.setResponses([
        fauxAssistantMessage([fauxText("先数一遍。"), fauxToolCall("show_assistant", { assistantId: "ops" })], { stopReason: "toolUse" }),
        ...Array.from({ length: errors }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (503): service unavailable" })),
        text("盘点完了，缺两箱"),
      ]);
      const { id } = await hob.runtime.delegations.start("hob", "ops", "盘点仓库");
      await waitFor(() => Boolean(hob.runtime.store.delegation(id)?.reportedAt));
      await hob.runtime.router.waitIdle("ops");
      const done = errors === 1;
      expect(hob.runtime.store.delegation(id)?.status).toBe(done ? "done" : "stuck");
      expect(seen.includes("stuck")).toBe(!done);
      expect(event).toHaveBeenCalledTimes(1);
      const told = event.mock.calls[0]![1];
      if (done) expect(told).toMatch(/的事已结束：[\s\S]*盘点完了，缺两箱/);
      else expect(told).toMatch(/的事没有办完，中途出错停下了。\n[\s\S]*503[\s\S]*先数一遍。/);
    } finally { hob.close(); }
  });

  it("目标模型报错时委派受阻而非假报成功", async () => {
    const hob = setup();
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([() => { throw new Error("模型不可用"); }]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "处理请求");
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.turnFinished));
      expect(hob.runtime.store.delegation(delegation.id)).toMatchObject({ status: "stuck", turnFailed: true, reply: expect.stringContaining("模型不可用") });
    } finally { hob.close(); }
  });

  it.each(["turn-first", "jobs-first"]) ("%s：两个任务均结束后只回流一次", async (order) => {
    const hob = setup();
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.runtime.store.saveDelegation({ ...record(), jobIds: ["a", "b"] });
      hob.runtime.store.saveJob(job("a", "running"));
      hob.runtime.store.saveJob(job("b", "running"));
      if (order === "turn-first") hob.runtime.delegations.turnEnded("dg-test", "正在处理");
      expect(event).not.toHaveBeenCalled();
      for (const id of ["a", "b"]) {
        const reportPath = hob.runtime.store.writeReport(id, `报告 ${id}\n完整报告细节${id === "b" ? "x".repeat(6100) : ""}`);
        const finished = { ...job(id, "done"), summary: `结果 ${id}${id === "b" ? "x".repeat(3100) : ""}`, reportPath };
        hob.runtime.store.saveJob(finished);
        hob.runtime.bus.emit({ type: "job", job: finished });
      }
      if (order === "jobs-first") { expect(event).not.toHaveBeenCalled(); hob.runtime.delegations.turnEnded("dg-test", "收到"); }
      hob.runtime.delegations.update("dg-test");
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0][1]).toContain("结果：\n结果 a");
      expect(event.mock.calls[0][1]).toContain("共 3104 字，以下是前 3,000 字；全文：");
      expect(event.mock.calls[0][1]).toContain(hob.runtime.store.job("b")!.reportPath!);
      expect(event.mock.calls[0][1]).not.toContain("完整报告细节");
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-test")?.reportedAt));
      expect(hob.runtime.store.delegation("dg-test")).toMatchObject({ status: "done", reportedAt: expect.any(String) });
    } finally { hob.close(); }
  });

  it("审批等待和答复共用同一条记录", () => {
    const hob = setup();
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.runtime.store.saveDelegation({ ...record(), jobIds: ["a"] });
      hob.runtime.store.saveJob(job("a", "waiting"));
      const approval = { id: "q", assistantId: "ops", title: "继续吗", options: [], status: "pending" as const, source: "job" as const, jobId: "a", createdAt: new Date().toISOString() };
      hob.runtime.store.saveApproval(approval);
      hob.runtime.bus.emit({ type: "approval", approval });
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("waiting");
      hob.runtime.store.saveApproval({ ...approval, status: "answered" });
      hob.runtime.bus.emit({ type: "approval", approval: { ...approval, status: "answered" } });
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("waiting");
      const resumed = job("a", "running");
      hob.runtime.store.saveJob(resumed);
      hob.runtime.bus.emit({ type: "job", job: resumed });
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("running");
    } finally { hob.close(); }
  });

  it("转交任务收尾不等待目标助手的结果回合", async () => {
    const hob = setup();
    let release = () => {};
    try {
      const gate = new Promise<boolean>((resolve) => { release = () => resolve(true); });
      const relay = vi.spyOn(hob.runtime.router, "relay").mockImplementation(async () => gate);
      hob.runtime.store.saveDelegation(record());
      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" })]);
      const started = await hob.runtime.jobs.start("ops", { title: "检查", instruction: "检查", delegationId: "dg-test" });
      await waitFor(() => hob.runtime.store.job(started.id)?.status === "done", 1_000);
      expect(relay).toHaveBeenCalledWith("ops", expect.stringContaining(`（${started.id}）已完成`), "dg-test", expect.objectContaining({ workDone: true, job: { id: started.id, round: 0, kind: "result" } }));
      release();
    } finally {
      release();
      hob.close();
    }
  });

  it("转交任务的结果回合里 reply_job 能启动下一轮并正常收尾", async () => {
    const hob = setup();
    try {
      hob.runtime.store.saveDelegation(record());
      let jobId = "";
      let workerCalls = 0;
      let eventCalls = 0;
      const response = (context: any) => {
        const all = JSON.stringify(context.messages ?? []);
        const system = JSON.stringify(context.messages?.[0] ?? "");
        if (system.includes("派出的后台任务")) {
          workerCalls += 1;
          if (workerCalls === 1) return call("report", { outcome: "done", result: "第一轮完成" });
          if (workerCalls === 3) return call("report", { outcome: "done", result: "第二轮完成" });
          return text("好，结果已经交了。");
        }
        if (all.includes("[hob-event]")) {
          eventCalls += 1;
          return eventCalls === 1 ? call("reply_job", { jobId, text: "继续做一遍" }) : text("第二轮结果也收到了。");
        }
        return text("收到。");
      };
      hob.faux.setResponses(Array.from({ length: 12 }, () => response));
      const started = await hob.runtime.jobs.start("ops", { title: "检查", instruction: "检查", delegationId: "dg-test" });
      jobId = started.id;
      await waitFor(() => hob.runtime.store.job(started.id)?.rounds?.length === 1 && hob.runtime.store.job(started.id)?.summary === "第二轮完成", 3_000);
      await hob.runtime.router.waitIdle("ops", 2_000);
      expect(hob.runtime.store.job(started.id)).toMatchObject({ status: "done", summary: "第二轮完成", rounds: [expect.objectContaining({ summary: "第一轮完成" })] });
      expect(hob.runtime.router.items("ops").items.filter((item) => item.kind === "job" && item.jobId === started.id)).toHaveLength(2);
    } finally { hob.close(); }
  });

  it("转交任务的提问交回目标助手，不生成用户问题卡", async () => {
    const hob = setup();
    let release = () => {};
    try {
      const relay = vi.spyOn(hob.runtime.router, "relay").mockResolvedValue();
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([async () => { await gate; return call("report", { outcome: "done", result: "完成" }); }, text("完成")]);
      hob.runtime.store.saveDelegation(record());
      const started = await hob.runtime.jobs.start("ops", { title: "检查", instruction: "检查", delegationId: "dg-test" });
      hob.runtime.delegations.addJob("dg-test", started.id);
      await waitFor(() => hob.faux.state.callCount > 0);
      const answer = hob.runtime.jobs.askQuestion(started.id, { title: "继续吗", options: [{ key: "A", label: "继续" }, { key: "B", label: "停止" }] });
      expect(relay).toHaveBeenCalledWith("ops", `任务「检查」（${started.id}）在等你回复：继续吗。选项：A 继续、B 停止。`, "dg-test", expect.objectContaining({ job: { id: started.id, round: 0, kind: "question" } }));
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("waiting");
      expect(hob.runtime.router.items("ops").items.some((item) => item.kind === "question")).toBe(false);
      await hob.runtime.jobs.reply(started.id, "继续", "router");
      expect(await answer).toBe("「服务器」回复：继续");
    } finally { release(); hob.close(); }
  });

  it("恢复时中断未运行的记录，不中断仍在运行的任务", () => {
    const hob = setup();
    try {
      const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.runtime.store.saveDelegation(record());
      hob.runtime.store.saveDelegation({ ...record(), id: "dg-active", jobIds: ["active"] });
      hob.runtime.store.saveJob(job("active", "running"));
      // 在等用户选的：审批卡重启后还在，不算中断
      hob.runtime.store.saveApproval({ id: "q-wait", assistantId: "ops", title: "允许吗", options: [], status: "pending", source: "router", createdAt: new Date().toISOString() });
      hob.runtime.store.saveDelegation({ ...record(), id: "dg-asking", status: "waiting", turnFinished: true, approvalIds: ["q-wait"] });
      hob.runtime.delegations.recover();
      expect(hob.runtime.store.delegation("dg-test")?.status).toBe("interrupted");
      expect(hob.runtime.store.delegation("dg-active")?.status).toBe("running");
      expect(hob.runtime.store.delegation("dg-asking")?.status).toBe("waiting");
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0][1]).toContain("因服务重启中断");
    } finally { hob.close(); }
  });
});

describe("转交与交回结果在会话释放/未打开时的投递", () => {
  it("转交期间原会话被标记释放（pushEvent 结束触发 close 置空 manager）时，delegationResult 不再报 getEntries 错并正常记为已送达", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "核对", primary: false });

      hob.faux.setResponses([text("核对完成"), text("收到核对结果")]);
      const delegation = await hob.runtime.delegations.start("hob", "ops", "请核对清单");
      // 模拟配置或权限变更触发 releaseSessions：原会话在转交结果那一轮结束时立即释放，state.manager 被置空
      hob.runtime.router.releaseSession("hob");

      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      expect(hob.runtime.store.delegation(delegation.id)?.reportedAt).toBeDefined();
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "收到核对结果" }));
    } finally { hob.close(); }
  });

  it("原会话尚未打开或已被回收时，delegationResult 自动打开会话送达并记下 reportedAt", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, topics: true });
      hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "核对", primary: false });
      const { topic } = await hob.runtime.assistantTopics.create("hob", { title: "核对话题" });

      // 话题会话从未打开（相当于服务重启后尚未激活），存在一条待投递结果的委派
      hob.runtime.store.saveDelegation({
        id: "dg-cold",
        from: "hob",
        fromTopicId: topic.id,
        to: "ops",
        text: "核对",
        status: "done",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        turnFinished: true,
        jobIds: [],
        pendingResult: "转交给「核对」的事已结束：已核对完成",
      });
      await hob.runtime.assistantTopics.close("hob", topic.id, "先关掉");

      hob.faux.setResponses([text("已收到核对结论")]);
      hob.runtime.delegations.recover();
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-cold")?.reportedAt));
      expect(hob.runtime.store.assistantTopic("hob", topic.id)?.closedAt).toBeUndefined();
      expect(hob.runtime.router.items("hob", {}, { topicId: topic.id }).items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "已收到核对结论" }));
    } finally { hob.close(); }
  });

  it("群话题结论送回期间原会话被释放（manager 置空）时，handoverResult 不报 getEntries 错并返回已送达", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, id: "ops", name: "核对", primary: false });
      const group = hob.runtime.groups.create({ name: "核对群", purpose: "核对", ownerId: "ops", members: ["hob", "ops"] });
      const { topic } = hob.runtime.groups.handOver(group.id, "核对", "hob", { text: "请核对", files: [] });

      await hob.runtime.router.ensure("hob");
      hob.runtime.router.releaseSession("hob");
      hob.faux.setResponses([text("收到群结论")]);

      const ok = await hob.runtime.router.handoverResult("hob", topic.id, "结论：一切正常");
      expect(ok).toBe(true);
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "收到群结论" }));
    } finally { hob.close(); }
  });

  it("排在队列里的事件在真正发送前若会话被释放关闭，pushEventNow 重新打开会话送达而不是丢掉", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      await hob.runtime.router.ensure("hob");
      const routerAny = hob.runtime.router as unknown as {
        routers: Map<string, { session?: unknown; manager?: unknown }>;
        close: (s: unknown) => void;
        pushEventNow: (s: unknown, text: string, details: unknown) => Promise<boolean>;
      };
      const state = routerAny.routers.get("hob")!;
      const origPushEventNow = routerAny.pushEventNow.bind(hob.runtime.router);
      vi.spyOn(routerAny, "pushEventNow").mockImplementationOnce(async (s, msg, details) => {
        // 模拟排到队头进入 pushEventNow 时会话刚好被关闭释放
        routerAny.close(s);
        expect(state.session).toBeUndefined();
        expect(state.manager).toBeUndefined();
        return origPushEventNow(s, msg, details);
      });

      hob.faux.setResponses([text("重开后收到事件")]);
      const ok = await hob.runtime.router.delegationResult("hob", "dg-reopen", "转交结果到了");
      expect(ok).toBe(true);
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "重开后收到事件" }));
    } finally { hob.close(); }
  });
});
