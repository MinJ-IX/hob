import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { Approval, Assistant, Place } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { appTools } from "../src/apps-tools.ts";
import * as loginCapture from "../src/login-capture.ts";
import * as loginFlow from "../src/login-flow.ts";
import * as passkey from "../src/passkey.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

function addAssistant(hob: TestHob, id: string, name: string, extra?: Partial<Assistant>): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = { ...base, id, name, duty: "测试", primary: false, pinned: false, sprite: "page", ...extra };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

function makeApproval(id: string, assistantId: string, place: Place = {}, overrides?: Partial<Approval>): Approval {
  return {
    id,
    assistantId,
    title: `测试问题 ${id}`,
    options: [
      { key: "A", label: "继续" },
      { key: "B", label: "取消" },
    ],
    status: "pending",
    source: "router",
    ...(place.groupId ? { groupId: place.groupId } : {}),
    ...(place.topicId ? { topicId: place.topicId } : {}),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function runAskUser(hob: TestHob, assistantId: string, place: Place | undefined, title: string, signal?: AbortSignal) {
  const tool = buildRouterTools(hob.runtime, assistantId, place).find((item) => item.name === "ask_user")!;
  return tool.execute(
    "call-ask",
    {
      title,
      options: [{ label: "选项一" }, { label: "选项二" }],
    },
    signal,
    undefined,
    undefined as never,
  );
}

describe("路由审批过期与隔离", () => {
  it("expirePendingApprovals 清理登录/通行密钥会话并广播事件与刷新摘要", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "组", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const oldApproval = makeApproval("q-old-login", "hob", { groupId: group.id });
      hob.runtime.store.saveApproval(oldApproval);
      const keepApproval = makeApproval("q-new-login", "hob", { groupId: group.id });
      hob.runtime.store.saveApproval(keepApproval);

      const stopCapture = vi.spyOn(loginCapture, "stopLoginCaptureForApproval").mockImplementation(() => {});
      const cancelFlow = vi.spyOn(loginFlow, "cancelLoginFlowForApproval").mockImplementation(() => {});
      const disposePasskey = vi.spyOn(passkey, "disposePasskeySessionByKey").mockResolvedValue(undefined);
      const publishGroup = vi.spyOn(hob.runtime.groups, "publish");
      const emitted: Approval[] = [];
      const unsub = hob.runtime.bus.subscribe((event) => {
        if (event.type === "approval") emitted.push(event.approval);
      });

      const count = hob.runtime.router.expirePendingApprovals("hob", { groupId: group.id }, { excludeId: keepApproval.id });
      unsub();

      expect(count).toBe(1);
      expect(hob.runtime.store.approval(oldApproval.id)?.status).toBe("expired");
      expect(hob.runtime.store.approval(keepApproval.id)?.status).toBe("pending");
      expect(stopCapture).toHaveBeenCalledWith(hob.runtime, oldApproval.id);
      expect(cancelFlow).toHaveBeenCalledWith(hob.runtime, oldApproval.id);
      expect(disposePasskey).toHaveBeenCalledWith(hob.runtime, oldApproval.id);
      expect(stopCapture).not.toHaveBeenCalledWith(hob.runtime, keepApproval.id);
      expect(cancelFlow).not.toHaveBeenCalledWith(hob.runtime, keepApproval.id);
      expect(disposePasskey).not.toHaveBeenCalledWith(hob.runtime, keepApproval.id);
      expect(emitted).toEqual([expect.objectContaining({ id: oldApproval.id, status: "expired" })]);
      expect(publishGroup).toHaveBeenCalledWith(group.id);
    } finally {
      vi.restoreAllMocks();
      hob.close();
    }
  });

  it("单聊并发插话竞态：发插话后上一轮才落盘旧卡，插话执行时自动过期旧卡", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 100 });
    try {
      const releaseTurn1 = deferred();
      let turn1Started!: () => void;
      const turn1Running = new Promise<void>((res) => { turn1Started = res; });
      const origAddItem = hob.runtime.router.addItem.bind(hob.runtime.router);
      const emittedExpired: string[] = [];
      const unsub = hob.runtime.bus.subscribe((event) => {
        if (event.type === "approval" && event.approval.status === "expired") emittedExpired.push(event.approval.id);
      });

      // 第一轮进入 addItem（ask_user 已经 saveApproval 之前先卡住流式输出，确保 send 的即时扫描扫不到它）
      vi.spyOn(hob.runtime.router, "addItem").mockImplementation(async (assistantId, item, place) => {
        if (item.kind === "question") await releaseTurn1.promise;
        return origAddItem(assistantId, item, place);
      });

      let calls = 0;
      hob.faux.setResponses([
        () => {
          calls += 1;
          turn1Started();
          return fauxAssistantMessage([
            fauxToolCall("ask_user", { title: "旧轮次问题", options: [{ label: "A" }, { label: "B" }] }),
          ]);
        },
        () => {
          calls += 1;
          return text("好的，已按插话处理。");
        },
      ]);

      await hob.runtime.router.send("hob", { text: "先做第一件事" });
      await turn1Running;
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.title === "旧轮次问题"));
      const oldId = hob.runtime.store.pendingApprovals().find((a) => a.title === "旧轮次问题")!.id;
      // 模拟竞态：先删掉这张 pending 状态，让 send() 的扫描看不到它，等 send() 返回后再恢复落盘
      const savedOld = hob.runtime.store.approval(oldId)!;
      hob.runtime.store.saveApproval({ ...savedOld, status: "expired" });

      // 发插话：此刻 send() 入口扫描不到旧卡
      await hob.runtime.router.send("hob", { text: "改一下，不用问了" });

      // 清空之前测试人为置 expired 的事件，证明下面真正的 expired 事件是由插话开跑触发的
      emittedExpired.length = 0;
      // 插话发出后，上一轮才真正落盘这张旧 pending 卡并完成 presentApproval
      hob.runtime.store.saveApproval({ ...savedOld, status: "pending" });
      releaseTurn1.resolve();

      await hob.runtime.router.waitIdle("hob");
      unsub();

      expect(calls).toBe(2);
      expect(hob.runtime.store.approval(oldId)?.status).toBe("expired");
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.source === "router")).toHaveLength(0);
      expect(emittedExpired).toContain(oldId);
    } finally {
      vi.restoreAllMocks();
      hob.close();
    }
  });

  it("助手话题并发插话竞态：过期本话题旧卡且不误伤主对话与其他话题", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 100 });
    try {
      addAssistant(hob, "dev", "开发", { topics: { enabledAt: new Date().toISOString() } });
      const { topic: t1 } = await hob.runtime.assistantTopics.create("dev", { title: "话题一" });
      const { topic: t2 } = await hob.runtime.assistantTopics.create("dev", { title: "话题二" });

      const mainCard = makeApproval("q-main", "dev");
      const t2Card = makeApproval("q-t2", "dev", { topicId: t2.id });
      hob.runtime.store.saveApproval(mainCard);
      hob.runtime.store.saveApproval(t2Card);

      const releaseTurn1 = deferred();
      let turn1Started!: () => void;
      const turn1Running = new Promise<void>((res) => { turn1Started = res; });
      const origAddItem = hob.runtime.router.addItem.bind(hob.runtime.router);
      vi.spyOn(hob.runtime.router, "addItem").mockImplementation(async (assistantId, item, place) => {
        if (item.kind === "question") await releaseTurn1.promise;
        return origAddItem(assistantId, item, place);
      });

      hob.faux.setResponses([
        () => {
          turn1Started();
          return fauxAssistantMessage([
            fauxToolCall("ask_user", { title: "话题一旧问题", options: [{ label: "A" }, { label: "B" }] }),
          ]);
        },
        () => text("话题一按新消息处理完了。"),
      ]);

      await hob.runtime.router.send("dev", { text: "话题一开始" }, { topicId: t1.id });
      await turn1Running;
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.title === "话题一旧问题"));
      const oldT1 = hob.runtime.store.pendingApprovals().find((a) => a.title === "话题一旧问题")!;

      // 模拟发插话时旧卡还未落盘
      hob.runtime.store.saveApproval({ ...oldT1, status: "expired" });
      await hob.runtime.router.send("dev", { text: "话题一插话" }, { topicId: t1.id });
      hob.runtime.store.saveApproval({ ...oldT1, status: "pending" });
      releaseTurn1.resolve();

      await hob.runtime.router.waitIdle("dev", { topicId: t1.id });

      expect(hob.runtime.store.approval(oldT1.id)?.status).toBe("expired");
      expect(hob.runtime.store.approval(mainCard.id)?.status).toBe("pending");
      expect(hob.runtime.store.approval(t2Card.id)?.status).toBe("pending");
    } finally {
      vi.restoreAllMocks();
      hob.close();
    }
  });

  it("群和群话题排队插话竞态：steer 与排队 runTurn 都过期本成员旧卡且不误伤其他成员", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 100 });
    try {
      addAssistant(hob, "ops", "运维");
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "协作", ownerId: "hob", members: ["hob", "ops"] });
      const topic = hob.runtime.groups.createTopic(group.id, "子话题", "user");

      // 场景 1：群综合里走 steerMember 路径（Turn 1 流式期间插话，插话发出后旧卡才落盘）
      const emittedExpired: string[] = [];
      const unsub = hob.runtime.bus.subscribe((event) => {
        if (event.type === "approval" && event.approval.status === "expired") emittedExpired.push(event.approval.id);
      });
      const opsGroupCard = makeApproval("q-ops-group", "ops", { groupId: group.id });
      const hobTopicCard = makeApproval("q-hob-topic-keep", "hob", { groupId: topic.id });
      hob.runtime.store.saveApproval(opsGroupCard);
      hob.runtime.store.saveApproval(hobTopicCard);

      const releaseSteer = deferred();
      let turn1Hit!: () => void;
      const turn1Ready = new Promise<void>((res) => { turn1Hit = res; });
      const origAddItem = hob.runtime.router.addItem.bind(hob.runtime.router);
      vi.spyOn(hob.runtime.router, "addItem").mockImplementation(async (assistantId, item, place) => {
        if (item.kind === "question") await releaseSteer.promise;
        return origAddItem(assistantId, item, place);
      });

      hob.faux.setResponses([
        () => {
          turn1Hit();
          return fauxAssistantMessage([
            fauxToolCall("ask_user", { title: "群旧问题steer", options: [{ label: "A" }, { label: "B" }] }),
          ]);
        },
        () => text("收到群插话（steer）。"),
      ]);

      await hob.runtime.groups.send(group.id, { text: "先干第一件事" });
      await turn1Ready;
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.title === "群旧问题steer"));
      const oldSteer = hob.runtime.store.pendingApprovals().find((a) => a.title === "群旧问题steer")!;

      hob.runtime.store.saveApproval({ ...oldSteer, status: "expired" });
      await hob.runtime.groups.send(group.id, { text: "插话别问了" });
      emittedExpired.length = 0;
      hob.runtime.store.saveApproval({ ...oldSteer, status: "pending" });
      releaseSteer.resolve();

      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);
      expect(hob.runtime.store.approval(oldSteer.id)?.status).toBe("expired");
      expect(emittedExpired).toContain(oldSteer.id);
      expect(hob.runtime.store.approval(opsGroupCard.id)?.status).toBe("pending");
      expect(hob.runtime.store.approval(hobTopicCard.id)?.status).toBe("pending");

      // 场景 2：群话题里强制走排队 runTurn 路径（steerMember 返回 false）
      const steerSpy = vi.spyOn(hob.runtime.router, "steerMember").mockResolvedValue(false);
      const releaseQueue = deferred();
      let topicTurn1Hit!: () => void;
      const topicTurn1Ready = new Promise<void>((res) => { topicTurn1Hit = res; });
      vi.spyOn(hob.runtime.router, "addItem").mockImplementation(async (assistantId, item, place) => {
        if (item.kind === "question") await releaseQueue.promise;
        return origAddItem(assistantId, item, place);
      });

      hob.faux.setResponses([
        () => {
          topicTurn1Hit();
          return fauxAssistantMessage([
            fauxToolCall("ask_user", { title: "话题旧问题queue", options: [{ label: "A" }, { label: "B" }] }),
          ]);
        },
        () => text("收到话题插话（queue）。"),
      ]);

      await hob.runtime.groups.send(topic.id, { text: "话题先做A" });
      await topicTurn1Ready;
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.title === "话题旧问题queue"));
      const oldQueue = hob.runtime.store.pendingApprovals().find((a) => a.title === "话题旧问题queue")!;

      // 模拟发插话时旧卡还未落盘，等排队中的下一轮开始时它已经是 pending
      hob.runtime.store.saveApproval({ ...oldQueue, status: "expired" });
      await hob.runtime.groups.send(topic.id, { text: "话题插话改做B" });
      emittedExpired.length = 0;
      hob.runtime.store.saveApproval({ ...oldQueue, status: "pending" });
      releaseQueue.resolve();

      await waitFor(() => hob.runtime.groups.summary(topic.id).busy.length === 0);
      unsub();
      steerSpy.mockRestore();

      expect(hob.runtime.store.approval(oldQueue.id)?.status).toBe("expired");
      expect(emittedExpired).toContain(oldQueue.id);
      expect(hob.runtime.store.approval(hobTopicCard.id)?.status).toBe("expired");
      expect(hob.runtime.store.approval(opsGroupCard.id)?.status).toBe("pending");
    } finally {
      vi.restoreAllMocks();
      hob.close();
    }
  });

  it("同助手同会话连续发出两张 router 审批卡（含 ask_user 与 askAccess）自动过期旧卡并保留新卡", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "发布群", purpose: "发版", ownerId: "hob", members: ["hob"] });
      await runAskUser(hob, "hob", { groupId: group.id }, "第一张问题");
      const first = hob.runtime.store.pendingApprovals().find((a) => a.title === "第一张问题")!;
      expect(first.status).toBe("pending");

      await runAskUser(hob, "hob", { groupId: group.id }, "第二张问题");
      const second = hob.runtime.store.pendingApprovals().find((a) => a.title === "第二张问题")!;

      expect(hob.runtime.store.approval(first.id)?.status).toBe("expired");
      expect(hob.runtime.store.approval(second.id)?.status).toBe("pending");
      expect(hob.runtime.store.pendingApprovals().map((a) => a.id)).toEqual([second.id]);

      // 答完第二张后，不再有任何 pending 审批
      hob.faux.setResponses([text("已按选项一继续。")]);
      const answered = await answerApproval(hob.runtime, second.id, { key: "A" });
      expect(answered.status).toBe(200);
      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);
      expect(hob.runtime.store.pendingApprovals()).toHaveLength(0);

      // 绕过 presentApproval 的 apps-tools askAccess：新卡也会过期同会话旧 ask_user 卡
      await runAskUser(hob, "hob", undefined, "单聊旧问题");
      const singleOld = hob.runtime.store.pendingApprovals().find((a) => a.title === "单聊旧问题")!;
      const appDir = join(hob.home, "static-app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<h1>hi</h1>");
      const startApp = appTools(hob.runtime, "hob", undefined, appDir).find((item) => item.name === "start_app")!;
      vi.spyOn(hob.runtime.apps, "run").mockResolvedValue({ running: true } as never);
      await startApp.execute(
        "call-app",
        { name: "静态页", summary: "测试页面", dir: appDir, web: true, access: "public" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(hob.runtime.store.approval(singleOld.id)?.status).toBe("expired");
      const accessCard = hob.runtime.store.pendingApprovals().find((a) => a.app?.access === "public");
      expect(accessCard?.status).toBe("pending");
    } finally {
      vi.restoreAllMocks();
      hob.close();
    }
  });

  it("presentApproval 在 signal 已中止时不误过期已有有效审批", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await runAskUser(hob, "hob", undefined, "仍在等待的旧问题");
      const oldCard = hob.runtime.store.pendingApprovals().find((a) => a.title === "仍在等待的旧问题")!;
      const controller = new AbortController();
      controller.abort();

      await expect(runAskUser(hob, "hob", undefined, "被中止的新问题", controller.signal)).rejects.toThrow();
      const abortedCard = hob.runtime.store.approvals().find((a) => a.title === "被中止的新问题")!;
      expect(abortedCard.status).toBe("expired");
      expect(hob.runtime.store.approval(oldCard.id)?.status).toBe("pending");
    } finally {
      hob.close();
    }
  });

  it("严格隔离边界：不误伤群内其他成员、不误伤 source=job 审批、不误伤其他话题与主对话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops", "运维");
      addAssistant(hob, "dev", "开发", { topics: { enabledAt: new Date().toISOString() } });
      const { topic: t1 } = await hob.runtime.assistantTopics.create("dev", { title: "T1" });
      const { topic: t2 } = await hob.runtime.assistantTopics.create("dev", { title: "T2" });
      const group = hob.runtime.groups.create({ name: "协同群", purpose: "协作", ownerId: "hob", members: ["hob", "ops"] });

      // 群里成员 ops 有一张待答卡
      const opsCard = makeApproval("q-ops-keep", "ops", { groupId: group.id });
      hob.runtime.store.saveApproval(opsCard);

      // 主对话里有一张 source=job 的待答卡（例如应用发布确认卡）
      const jobCard = makeApproval("q-job-keep", "hob", {}, { source: "job", jobId: "t-fake-1" });
      hob.runtime.store.saveApproval(jobCard);

      // 助手 dev 在主对话与话题 T2 各有一张待答卡
      const devMainCard = makeApproval("q-dev-main", "dev");
      const devT2Card = makeApproval("q-dev-t2", "dev", { topicId: t2.id });
      hob.runtime.store.saveApproval(devMainCard);
      hob.runtime.store.saveApproval(devT2Card);

      // 1. 群里用户找 hob，hob 回复中 @ops 并自己也发新卡 → ops 的待答卡必须保留
      hob.faux.setResponses([
        () => text("收到，我让 @运维 看一眼。"),
        () => text("我这边没别的事了。"),
      ]);
      await hob.runtime.groups.send(group.id, { text: "帮我看看进度" });
      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);
      await runAskUser(hob, "hob", { groupId: group.id }, "Hob 自己的问题");
      expect(hob.runtime.store.approval(opsCard.id)?.status).toBe("pending");

      // 2. 主对话用户发消息并由 hob 发新卡 → source=job 卡必须保留
      hob.faux.setResponses([text("已收到消息。")]);
      await hob.runtime.router.send("hob", { text: "普通消息" });
      await hob.runtime.router.waitIdle("hob");
      await runAskUser(hob, "hob", undefined, "Hob 单聊问题");
      expect(hob.runtime.store.approval(jobCard.id)?.status).toBe("pending");

      // 3. 话题 T1 用户发消息并发新卡 → dev 主对话与话题 T2 卡必须保留
      hob.faux.setResponses([text("T1 已处理。")]);
      await hob.runtime.router.send("dev", { text: "T1 新消息" }, { topicId: t1.id });
      await hob.runtime.router.waitIdle("dev", { topicId: t1.id });
      await runAskUser(hob, "dev", { topicId: t1.id }, "T1 新问题");
      expect(hob.runtime.store.approval(devMainCard.id)?.status).toBe("pending");
      expect(hob.runtime.store.approval(devT2Card.id)?.status).toBe("pending");
    } finally {
      hob.close();
    }
  });

  it.each(["单聊", "群"] as const)("%s：用户的新消息还排着、助手没读到时不出卡；读到以后重新出的卡能点", async (where) => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = where === "群" ? hob.runtime.groups.create({ name: "采购群", purpose: "比价", ownerId: "hob", members: ["hob"] }) : undefined;
      const say = (words: string) => group ? hob.runtime.groups.send(group.id, { text: words }) : hob.runtime.router.send("hob", { text: words });
      const session = () => (hob.runtime.router as any).routers.get(group ? `hob@${group.id}` : "hob")?.session;
      const contexts: string[] = [];
      hob.faux.setResponses([
        async () => {
          // 助手正在想下一步，用户又发来一条；这一步接着就要出卡
          await say("供应商换成第二家");
          await waitFor(() => session().pendingMessageCount > 0);
          return fauxAssistantMessage([fauxToolCall("ask_user", { title: "向第一家下单吗？", options: [{ label: "下单" }, { label: "先不" }] })]);
        },
        (context: any) => {
          contexts.push(JSON.stringify(context.messages));
          return fauxAssistantMessage([fauxToolCall("ask_user", { title: "向第二家下单吗？", options: [{ label: "下单" }, { label: "先不" }] })]);
        },
      ] as any);
      await say("比完价就准备下单");
      await waitFor(() => hob.runtime.store.approvals().some((item) => item.title === "向第二家下单吗？"));
      await waitFor(() => !session().isStreaming);

      expect(contexts[0]).toContain("这张卡没有发出");
      expect(contexts[0]).toContain("供应商换成第二家");
      // 没发出去的那张不留下任何痕迹，留下的这张能点
      expect(hob.runtime.store.approvals().map((item) => [item.title, item.status])).toEqual([["向第二家下单吗？", "pending"]]);
    } finally {
      hob.close();
    }
  });

  it("用户没选就发来新消息：旧卡失效，并随这条消息告诉助手一次", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await runAskUser(hob, "hob", undefined, "周末去爬山吗？");
      const prompts: string[] = [];
      const reply = (context: any) => { prompts.push(JSON.stringify(context.messages.at(-1))); return text("好的。"); };
      hob.faux.setResponses([reply, reply] as any);
      await hob.runtime.router.send("hob", { text: "先看看天气" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.send("hob", { text: "再看看路况" });
      await hob.runtime.router.waitIdle("hob");
      expect(prompts[0]).toContain("还没有选「周末去爬山吗？」");
      expect(prompts[1]).not.toContain("周末去爬山吗？");
    } finally {
      hob.close();
    }
  });

  it("异步 userInitiated 事件（pushEventNow）不误过期事件排队后新创建的有效 router 审批", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const freshCard = makeApproval("q-fresh-after-event", "hob");
      hob.runtime.store.saveApproval(freshCard);
      const jobCard = makeApproval("q-job-event-keep", "hob", {}, { source: "job", jobId: "t-fake-2" });
      hob.runtime.store.saveApproval(jobCard);

      hob.faux.setResponses([text("已处理用户事件。")]);
      await hob.runtime.router.event("hob", "上一张卡片的答复", { userInitiated: true });
      await hob.runtime.router.waitIdle("hob");

      expect(hob.runtime.store.approval(freshCard.id)?.status).toBe("pending");
      expect(hob.runtime.store.approval(jobCard.id)?.status).toBe("pending");
    } finally {
      hob.close();
    }
  });
});
