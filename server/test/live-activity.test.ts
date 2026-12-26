import { createECDH, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, Job } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { installLiveActivity, sealed, type LiveMessage } from "../src/live-activity.ts";
import { sessionTodos, writeTodos } from "../src/todos.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const START = "https://relay.example/v1/live/sandbox/start";
const UPDATE = "https://relay.example/v1/live/sandbox/update";
const DEVICE = "https://relay.example/v1/sandbox/phone";
const MINUTE = 60_000;

describe("实时活动", () => {
  let hob: TestHob;
  let sent: { url: string; message: LiveMessage }[];
  let status: (url: string) => number;
  let stop: () => void;

  const install = () => installLiveActivity(hob.runtime, async (url, message) => (sent.push({ url, message }), status(url)));
  const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const job = (id: string, patch: Partial<Job> = {}): Job => {
    const next: Job = {
      id, assistantId: "hob", title: `整理行程 ${id}`, instruction: "x", status: "running",
      createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 }, activity: [], ...hob.runtime.store.job(id), ...patch,
    };
    hob.runtime.store.saveJob(next);
    hob.runtime.bus.emit({ type: "job", job: next });
    return next;
  };
  const finish = (id: string, outcome: Job["status"] = "done") => job(id, { status: outcome, endedAt: new Date().toISOString() });
  const register = (patch: { start?: string | null; update?: string | null }) => hob.runtime.push.registerLive(DEVICE, patch);
  const events = () => sent.map((item) => item.message.event);
  const last = () => sent.at(-1)!.message;
  /** 跑满两分钟、开出活动并登记上更新地址 */
  async function started(id = "t-1") {
    job(id);
    await wait(2 * MINUTE);
    register({ update: UPDATE });
    await wait();
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-03-01T08:00:00Z") });
    hob = makeHob();
    hob.runtime.push.subscribe({ endpoint: DEVICE, keys: { p256dh: "p", auth: "a" } }, "手机");
    register({ start: START });
    sent = [];
    status = () => 201;
    stop = install();
  });
  afterEach(() => {
    stop();
    hob.close();
    vi.useRealTimers();
  });

  it("跑满两分钟且没人在前台才开；离开前台后补开", async () => {
    hob.runtime.push.setVisibility("c1", true);
    job("t-1");
    await wait(3 * MINUTE);
    expect(sent).toEqual([]);
    hob.runtime.push.setVisibility("c1", false);
    await wait();
    expect(events()).toEqual(["start"]);
    expect(sent[0]).toMatchObject({ url: START, message: { state: { phase: "running", job: "t-1", others: 0 }, stale: Math.floor(Date.now() / 1000) + 1800 } });
    // 还没拿到更新地址：不再开第二个
    job("t-2");
    await wait(5 * MINUTE);
    expect(events()).toEqual(["start"]);
    // 登记上来时状态已经变了，马上补
    register({ update: UPDATE });
    await wait();
    expect(sent[1]).toMatchObject({ url: UPDATE, message: { event: "update", state: { others: 1 } } });
  });

  it("两分钟内做完的不开", async () => {
    job("t-1");
    await wait(MINUTE);
    finish("t-1");
    await wait(5 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("进度 15 秒内合并一次；等用户处理、恢复进行立刻发；过期前补一次", async () => {
    await started();
    expect(events()).toEqual(["start"]);
    job("t-2");
    await wait();
    expect(last()).toMatchObject({ state: { others: 1 } });
    job("t-3");
    await wait(15_000);
    expect(sent).toHaveLength(3);
    expect(last()).toMatchObject({ state: { others: 2 } });
    writeTodos(sessionTodos(hob.home, "hob"), [{ text: "订票", status: "done" }, { text: "订房", status: "doing" }]);
    job("t-4");
    job("t-5");
    await wait(14_000);
    expect(sent).toHaveLength(3);
    await wait(1_000);
    expect(sent).toHaveLength(4);
    expect(last()).toMatchObject({ state: { others: 4, done: 1, total: 2 } });
    expect(last().urgent).toBeUndefined();

    job("t-2", { status: "waiting" });
    await wait();
    expect(last()).toMatchObject({ urgent: true, state: { phase: "waiting", job: "t-2", others: 4 } });
    job("t-2", { status: "running" });
    await wait();
    expect(last()).toMatchObject({ urgent: true, state: { phase: "running", job: "t-1" } });

    const count = sent.length;
    await wait(25 * MINUTE);
    expect(sent).toHaveLength(count + 1);
    expect(last().stale).toBe(Math.floor(Date.now() / 1000) + 1800);
  });

  it("对话里的提问算等处理，但问题原文不发出去", async () => {
    await started();
    const approval: Approval = { id: "q-1", assistantId: "hob", title: "要把这份清单发给全组吗？", options: [], status: "pending", source: "router", createdAt: new Date().toISOString() };
    hob.runtime.store.saveApproval(approval);
    hob.runtime.bus.emit({ type: "approval", approval });
    await wait();
    expect(last()).toMatchObject({ urgent: true, state: { phase: "waiting", title: "有问题等你回答", chat: "assistant:hob", others: 1 } });
    expect(JSON.stringify(last())).not.toContain("清单");
  });

  it("全部跑完发结束：停留十分钟，用户停掉的立刻拿掉", async () => {
    await started();
    job("t-2");
    finish("t-1");
    await wait(MINUTE);
    expect(events()).not.toContain("end");
    finish("t-2", "failed");
    await wait();
    expect(last()).toMatchObject({ event: "end", state: { phase: "failed", job: "t-2", others: 0 }, dismiss: Math.floor(Date.now() / 1000) + 600 });
    expect(hob.runtime.push.liveDevices()).toEqual([{ endpoint: DEVICE, start: START }]);

    await started("t-3");
    finish("t-3", "stopped");
    await wait();
    expect(last()).toMatchObject({ event: "end", dismiss: Math.floor(Date.now() / 1000) });
  });

  it("开始后、登记前就做完了：登记上来直接结束", async () => {
    job("t-1");
    await wait(2 * MINUTE);
    finish("t-1");
    await wait(MINUTE);
    expect(events()).toEqual(["start"]);
    register({ update: UPDATE });
    await wait();
    expect(last()).toMatchObject({ event: "end", state: { phase: "done", job: "t-1" } });
  });

  it("更新地址 410 或活动被划掉：这一轮不再开，下一轮照常", async () => {
    await started();
    status = (url) => (url === UPDATE ? 410 : 201);
    job("t-2");
    await wait(10 * MINUTE);
    expect(events()).toEqual(["start", "update"]);
    expect(hob.runtime.push.liveDevices()).toEqual([{ endpoint: DEVICE, start: START }]);
    finish("t-1");
    finish("t-2");
    status = () => 201;
    await started("t-3");
    expect(events()).toEqual(["start", "update", "start"]);
    register({ update: null });
    await wait(40 * MINUTE);
    expect(sent).toHaveLength(3);
  });

  it("开始地址 410 就清掉；发送失败隔一分钟再开", async () => {
    status = () => 502;
    job("t-1");
    await wait(2 * MINUTE);
    expect(sent).toHaveLength(1);
    status = () => 410;
    await wait(MINUTE);
    expect(sent).toHaveLength(2);
    expect(hob.runtime.push.liveDevices()).toEqual([]);
    expect(hob.runtime.push.view().devices).toHaveLength(1);
  });

  it("重启后设备还存着更新地址就当有活动：有任务就更新，没有就结束", async () => {
    await started();
    stop();
    sent = [];
    stop = install();
    await wait();
    expect(events()).toEqual(["update"]);
    stop();
    finish("t-1");
    sent = [];
    stop = install();
    await wait();
    expect(events()).toEqual(["end"]);
    expect(sent[0]!.url).toBe(UPDATE);
  });

  it("任务开始以前就没回答的提问不算等你处理", async () => {
    hob.runtime.store.saveApproval({ id: "q-0", assistantId: "hob", title: "旧问题", options: [], status: "pending", source: "router", createdAt: new Date().toISOString() });
    await wait(MINUTE);
    await started();
    expect(sent[0]!.message.state).toMatchObject({ phase: "running", job: "t-1" });
  });

  it("接口登记：地址要在同一个中转上，设备要订阅过，视图里不带出来", async () => {
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const put = async (body: unknown) => (await app.request("/api/push/live", { method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) })).status;
    expect(await put({ endpoint: DEVICE, update: UPDATE })).toBe(200);
    expect(await put({ endpoint: DEVICE, update: "http://127.0.0.1:8080/v1/live/sandbox/ab" })).toBe(400);
    expect(await put({ endpoint: DEVICE, update: "nonsense" })).toBe(400);
    expect(await put({ endpoint: DEVICE, start: 3 })).toBe(400);
    expect(await put({ endpoint: "https://relay.example/v1/sandbox/none", start: START })).toBe(404);
    expect(await put({ endpoint: DEVICE, update: null })).toBe(200);
    expect(hob.runtime.push.liveDevices()).toEqual([{ endpoint: DEVICE, start: START }]);
    // 同一台重新订阅不丢
    hob.runtime.push.subscribe({ endpoint: DEVICE, keys: { p256dh: "p2", auth: "a2" } }, "手机");
    expect(hob.runtime.push.liveDevices()).toHaveLength(1);
    expect(JSON.stringify(hob.runtime.push.view())).not.toContain("v1/live");
    hob.runtime.push.unsubscribe(DEVICE);
    expect(hob.runtime.push.liveDevices()).toEqual([]);
  });

  it("发出去的那份：任务名、任务和对话编号只有手机解得开，外面看得到的是状态、进度和时间", () => {
    const phone = createECDH("prime256v1"), auth = randomBytes(16);
    phone.generateKeys();
    const keys = { p256dh: phone.getPublicKey("base64url"), auth: auth.toString("base64url") };
    const state = { phase: "running", title: "整理六月的行程", job: "t-9", chat: "chat-7", done: 1, total: 3, since: 1_700_000_000, others: 2 } as const;
    const out = sealed({ event: "update", state, stale: 1_700_001_800 }, keys);
    expect(JSON.stringify(out)).not.toMatch(/行程|t-9|chat-7/);
    expect(out).toMatchObject({ event: "update", stale: 1_700_001_800, state: { phase: "running", title: "后台任务", done: 1, total: 3, since: 1_700_000_000, others: 2 } });
    const ece = createRequire(import.meta.url)("http_ece") as { decrypt(body: Buffer, how: object): Buffer };
    const plain = ece.decrypt(Buffer.from(out.state.sealed, "base64url"), { version: "aes128gcm", privateKey: phone, authSecret: auth.toString("base64url") });
    expect(JSON.parse(plain.toString())).toEqual({ title: "整理六月的行程", job: "t-9", chat: "chat-7" });
  });
});
