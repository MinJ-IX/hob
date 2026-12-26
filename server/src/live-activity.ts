// 实时活动：把一个用户在跑的任务合成一条，经推送中转发到手机的锁屏和灵动岛。每台设备同时最多一条。
import { t } from "../../shared/i18n.ts";
import { plainText } from "../../shared/plain-text.ts";
import { conversationTarget } from "../../shared/push-target.ts";
import type { Approval, HobEvent, Job, TodoItem } from "../../shared/types.ts";
import { placeOf } from "./place.ts";
import { sealFor, type PushKeys } from "./push.ts";
import type { HobRuntime } from "./runtime.ts";
import { readTodos, sessionTodos } from "./todos.ts";
import { currentUserContext, runInUserContext } from "./user-context.ts";

/** 手机上要显示的。任务名和点开去哪里只有手机解得开，中转和苹果看得到的是状态、进度和时间（sealed）。 */
export interface LiveState {
  phase: "running" | "waiting" | "done" | "failed";
  title: string;
  job?: string;
  chat?: string;
  done?: number;
  total?: number;
  since: number;
  others: number;
}

export interface LiveMessage {
  event: "start" | "update" | "end";
  state: LiveState;
  urgent?: boolean;
  stale?: number;
  dismiss?: number;
}

/** 真正发出去的样子，字段和应用的 Shared/LiveJob.swift、中转 relay/server.mjs 一致。苹果要求外面这层是明文，任务名换成一句通用的，原来的和通知一样加密。 */
export function sealed({ state: { title, job, chat, ...state }, ...message }: LiveMessage, keys: PushKeys) {
  return { ...message, state: { ...state, title: t("后台任务"), sealed: sealFor(keys, JSON.stringify({ title, job, chat })) } };
}

/** 发给中转，返回状态码；410 是这个地址没用了。测试注入假的。 */
export type LiveSender = (url: string, message: LiveMessage, keys: PushKeys) => Promise<number>;

const relaySend: LiveSender = async (url, message, keys) =>
  (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sealed(message, keys)), signal: AbortSignal.timeout(15_000) })).status;

const START_AFTER_MS = 2 * 60_000;
const MERGE_MS = 15_000;
const STALE_MS = 30 * 60_000;
/** 赶在过期前补发一次 */
const KEEP_MS = 25 * 60_000;
const RETRY_MS = 60_000;
const DISMISS_SECONDS = 10 * 60;

const isLive = (job: Job) => job.status === "running" || job.status === "queued" || job.status === "waiting";
const began = (item: Job | Approval) => Date.parse(("startedAt" in item && item.startedAt) || item.createdAt);
const earliest = <T extends Job | Approval>(items: T[]): T | undefined => [...items].sort((a, b) => began(a) - began(b))[0];
const seconds = (ms: number) => Math.floor(ms / 1000);
const name = (title: string) => Array.from(plainText(title).trim() || "Hob").slice(0, 60).join("");

function progress(items: TodoItem[]): { done?: number; total?: number } {
  return items.length ? { done: items.filter((item) => item.status === "done").length, total: items.length } : {};
}

/**
 * 现在该显示什么：主角是等用户处理的那件，否则最早开始的任务；没有在跑的任务就什么都没有。
 * 对话里的提问只说「有问题等你回答」，原文留在通知和应用里。
 */
export function liveState(jobs: Job[], approvals: Approval[], todos: (record: Job | Approval) => TodoItem[]): LiveState | undefined {
  const live = jobs.filter(isLive);
  if (!live.length) return undefined;
  // 这些任务开始以前就没回答的提问不算：和正在跑的事无关，不能让它一直占着
  const from = Math.min(...live.map(began));
  const asked = approvals.filter((approval) => approval.status === "pending" && approval.source !== "job" && began(approval) >= from);
  const job = earliest(live.filter((item) => item.status === "waiting")) ?? (asked.length ? undefined : earliest(live));
  const lead = job ?? earliest(asked)!;
  return {
    phase: !job || job.status === "waiting" ? "waiting" : "running",
    title: name(job ? job.title : t("有问题等你回答")),
    ...(job ? { job: job.id } : { chat: conversationTarget(lead.assistantId, placeOf(lead)) }),
    ...progress(todos(lead)),
    since: seconds(began(lead)),
    others: live.length - (job ? 1 : 0),
  };
}

interface Phone {
  /** 发过 start、还在等手机登记更新地址 */
  startedAt?: number;
  failedAt?: number;
  /** 这一轮活动被划掉了，全部跑完以前不再开 */
  blocked?: boolean;
  sent?: { state: LiveState; at: number };
  /** 一台设备的消息按先后发，结束不能赶在更新前面 */
  queue: Promise<void>;
}

/** 挂到任务和确认事件上，返回卸掉它的函数。重启后内存是空的：设备还存着更新地址就当活动还在。 */
export function installLiveActivity(runtime: HobRuntime, send: LiveSender = relaySend): () => void {
  const context = currentUserContext();
  const phones = new Map<string, Phone>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const phoneOf = (endpoint: string): Phone => {
    let phone = phones.get(endpoint);
    if (!phone) phones.set(endpoint, (phone = { queue: Promise.resolve() }));
    return phone;
  };
  const todos = (record: Job | Approval) => readTodos(sessionTodos(runtime.home, record.assistantId, placeOf(record)));

  function post(endpoint: string, url: string, message: LiveMessage): void {
    const phone = phoneOf(endpoint);
    phone.queue = phone.queue.then(async () => {
      let status: number;
      try {
        const keys = runtime.push.keysOf(endpoint);
        if (!keys) return; // 排队时这台设备退订了
        status = await send(url, message, keys);
        if (status >= 200 && status < 300) return;
      } catch (error) {
        console.error("实时活动发送失败：", error instanceof Error ? error.message : String(error));
        status = 0;
      }
      if (stopped) return;
      if (status) console.error(`实时活动发送失败：中转返回 ${status}`);
      const kind = message.event === "start" ? "start" : "update";
      if (status === 410) {
        runtime.push.dropLive(endpoint, kind, url);
        // 更新地址失效多半是用户自己划掉的
        if (message.event === "update") phone.blocked = true;
      }
      if (message.event === "start") {
        phone.startedAt = undefined;
        phone.failedAt = Date.now();
        evaluate();
      }
    }).catch((error: unknown) => console.error("实时活动处理失败：", error));
  }

  /** 全部跑完：状态取最后结束的那件。用户停掉的直接从锁屏上拿掉。 */
  function end(endpoint: string, url: string, jobs: Job[]): void {
    const phone = phoneOf(endpoint);
    const latest = (list: Job[]) => list.filter((job) => !isLive(job)).sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
    const job = latest(jobs) ?? latest(runtime.store.jobs());
    const state: LiveState = job
      ? { phase: job.status === "done" ? "done" : "failed", title: name(job.title), job: job.id, ...progress(todos(job)), since: seconds(began(job)), others: 0 }
      : { phase: "failed", title: "Hob", since: seconds(Date.now()), others: 0 };
    runtime.push.dropLive(endpoint, "update", url);
    phone.sent = undefined;
    phone.startedAt = undefined;
    post(endpoint, url, { event: "end", state, dismiss: seconds(Date.now()) + (!job || job.status === "stopped" ? 0 : DISMISS_SECONDS) });
  }

  function evaluate(): void {
    if (stopped) return;
    clearTimeout(timer);
    const devices = runtime.push.liveDevices();
    if (!devices.length) return;
    const now = Date.now();
    const jobs = runtime.jobs.bootstrapJobs(new Date(now - 24 * 3600_000).toISOString());
    const state = liveState(jobs, runtime.store.pendingApprovals(), todos);
    let wake = Infinity;
    const later = (at: number) => void (wake = Math.min(wake, at));
    const message = (event: "start" | "update", current: LiveState, urgent = false): LiveMessage =>
      ({ event, state: current, ...(urgent ? { urgent } : {}), stale: seconds(now + STALE_MS) });

    for (const { endpoint, start, update } of devices) {
      const phone = phoneOf(endpoint);
      if (!state) {
        phone.blocked = false;
        if (update) end(endpoint, update, jobs);
      } else if (update) {
        const { sent } = phone;
        const changed = !sent || JSON.stringify(sent.state) !== JSON.stringify(state);
        // 等用户处理、恢复进行立刻发；进度类合并
        const urgent = !!sent && sent.state.phase !== state.phase;
        if (changed ? !sent || urgent || now - sent.at >= MERGE_MS : now - sent.at >= KEEP_MS) {
          phone.sent = { state, at: now };
          post(endpoint, update, message("update", state, urgent));
        } else if (changed) later(sent!.at + MERGE_MS);
        later(phone.sent!.at + KEEP_MS);
      } else if (start && !phone.blocked && !(phone.startedAt && now - phone.startedAt < STALE_MS)) {
        const due = Math.min(...jobs.filter((job) => isLive(job) && job.startedAt).map(began)) + START_AFTER_MS;
        if (due > now) later(due);
        else if (runtime.push.hasAnyVisible()) continue; // 离开应用时会再算一次
        else if (phone.failedAt && now - phone.failedAt < RETRY_MS) later(phone.failedAt + RETRY_MS);
        else {
          phone.startedAt = now;
          phone.sent = { state, at: now };
          post(endpoint, start, message("start", state));
        }
      }
    }
    if (wake < Infinity) {
      timer = setTimeout(() => runInUserContext(context, evaluate), wake - now);
      timer.unref?.();
    }
  }

  const watched = new Set<HobEvent["type"]>(["job", "approval", "assistant", "assistant_topic", "group"]); // 后三种带着待办
  const unsubscribe = runtime.bus.subscribe((event) => {
    if (watched.has(event.type)) evaluate();
  });
  runtime.push.onLive = (change) => runInUserContext(context, () => {
    if (change) {
      const phone = phoneOf(change.endpoint);
      if (typeof change.update === "string") {
        phone.startedAt = undefined;
        // 开始到现在状态变了的话马上补一次
        if (phone.sent) phone.sent.at = Math.min(phone.sent.at, Date.now() - MERGE_MS);
      } else if (change.update === null && change.had) {
        phone.sent = undefined;
        phone.startedAt = undefined;
        phone.blocked = true;
      }
    }
    evaluate();
  });
  evaluate();

  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
    runtime.push.onLive = undefined;
  };
}
