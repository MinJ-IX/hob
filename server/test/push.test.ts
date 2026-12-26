import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Approval, Place, PushSubscriptionJson } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { createWebPushSender, pushApproval, pushAssistantTurnEnd, pushAsk, pushInteractiveCard, PUSH_DEFER_MS, PushService, type PushDefer, type PushSender } from "../src/push.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { makeHob } from "./helpers.ts";
import { readFileSync, rmSync, rawDb } from "./stored-files.ts";

const requirePush = createRequire(import.meta.url);
const webpush = requirePush("web-push") as typeof import("web-push");

function realCryptoKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

/** 假的推送发送器：记下发了什么，可以按 endpoint 让某台设备返回 410/404，或带原因的错误（Apple 的写法）。 */
function fakeSender() {
  const sent: { endpoint: string; payload: { title: string; body: string; url: string }; subject: string }[] = [];
  const gone = new Map<string, number>();
  const reject = new Map<string, { status: number; reason: string }>();
  const sender: PushSender = async (target, payload, vapid) => {
    const status = gone.get(target.endpoint);
    const rejected = reject.get(target.endpoint);
    if (status || rejected) {
      const error = new Error(`push service ${status ?? rejected?.status}`) as Error & { statusCode: number; body?: string };
      error.statusCode = status ?? rejected!.status;
      if (rejected) error.body = JSON.stringify({ reason: rejected.reason });
      throw error;
    }
    sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload), subject: vapid.subject });
  };
  return { sent, gone, reject, sender };
}

function subscription(id: string): PushSubscriptionJson {
  return { endpoint: `https://push.example/${id}`, keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` } };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

/** 假时钟：延迟推送的定时器手动拨，不真等两分钟。 */
function fakeClock(ms = PUSH_DEFER_MS) {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const defer: PushDefer = {
    ms,
    set: (fn) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clear: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    defer,
    waiting: () => timers.size,
    /** 拨到下一个到点时间，跑掉到点的定时器，再让异步发送落定 */
    async advance(): Promise<void> {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= now + ms).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        now = Math.max(now, timer.at);
        timer.fn();
      }
      await flush();
    },
  };
}

function approvalOf(assistantId: string, title = "发到公众号吗？"): Approval {
  return {
    id: "q-1",
    assistantId,
    title,
    options: [
      { key: "A", label: "发" },
      { key: "B", label: "先别发" },
    ],
    status: "pending",
    source: "router",
    createdAt: new Date().toISOString(),
  };
}

async function appWithCookie(runtime: HobRuntime, home: string) {
  const app = createApp(runtime, { home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return { app, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

describe("推送存储", () => {
  it("首次读就生成 VAPID，私钥不以明文落盘，订阅和退订都落盘", () => {
    const hob = makeHob();
    try {
      const view = hob.runtime.push.view();
      expect(view.publicKey.length).toBeGreaterThan(20);
      expect(view.devices).toEqual([]);
      const file = join(hob.home, "system", "push.json");
      expect(statSync(join(hob.home, "system", "hob.db")).mode & 0o777).toBe(0o600);
      const stored = JSON.parse(readFileSync(file, "utf8")) as { vapid: { privateKey: string } };
      expect(stored.vapid.privateKey.length).toBeGreaterThan(20);
      expect(rawDb(hob.home)).not.toContain(stored.vapid.privateKey);
      // 密钥是存下来的，不是每次生成
      expect(hob.runtime.push.view().publicKey).toBe(view.publicKey);

      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      hob.runtime.push.subscribe(subscription("b"), "Mac");
      expect(hob.runtime.push.view().devices.map((device) => device.label)).toEqual(["Mac", "iPhone"]);
      // 同一台重新订阅：只剩一条，时间还是第一次的
      const first = hob.runtime.push.view().devices.find((device) => device.label === "iPhone")!;
      hob.runtime.push.subscribe(subscription("a"), "iPhone 15");
      const devices = hob.runtime.push.view().devices;
      expect(devices.filter((device) => device.endpoint === subscription("a").endpoint)).toHaveLength(1);
      expect(devices.find((device) => device.endpoint === subscription("a").endpoint)?.createdAt).toBe(first.createdAt);

      hob.runtime.push.unsubscribe(subscription("b").endpoint);
      expect(hob.runtime.push.view().devices.map((device) => device.label)).toEqual(["iPhone 15"]);
    } finally {
      hob.close();
    }
  });

  it("订阅信息不全直接报错，不写半条", () => {
    const hob = makeHob();
    try {
      expect(() => hob.runtime.push.subscribe({ endpoint: "", keys: { p256dh: "x", auth: "y" } }, "x")).toThrow(
        /订阅信息不完整/,
      );
      expect(hob.runtime.push.view().devices).toHaveLength(0);
    } finally {
      hob.close();
    }
  });

  it("VAPID subject 用设置里的邮箱，没填就用项目主页（Apple 不认 localhost）", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      await hob.runtime.push.test();
      expect(fake.sent[0]?.subject).toBe("https://github.com/FFatTiger/hob");

      const current = hob.runtime.settings.get();
      hob.runtime.settings.patch(current.revision, { push: { email: "me@example.com" } });
      await hob.runtime.push.test();
      expect(fake.sent[1]?.subject).toBe("mailto:me@example.com");
    } finally {
      hob.close();
    }
  });
});

describe("通知上直接答的卡", () => {
  const base = approvalOf("hob");

  it("普通单问题卡带选项；去掉「以后都允许」", () => {
    expect(pushAsk({ ...base, recommended: "A", options: [...base.options, { key: "C", label: "以后都发", always: true }] })).toEqual({ id: "q-1", options: base.options });
  });

  it.each<[string, Partial<Approval>]>([
    ["已答", { status: "answered" }],
    ["多问题", { questions: [{ title: "几点", options: [] }], options: [] }],
    ["登录", { login: { site: "example.com", reason: "登录" } }],
    ["应用", { app: { id: "a" } }],
    ["浏览器交接", { browserHandoff: {} as Approval["browserHandoff"] }],
    ["以后新加的特殊卡", { somethingNew: {} } as Partial<Approval>],
    ["只剩一个选项", { options: [base.options[0]!, { key: "B", label: "以后都发", always: true }] }],
    ["说明太长", { detail: "长".repeat(161) }],
    ["选项太长", { options: [base.options[0]!, { key: "B", label: "长".repeat(21) }] }],
  ])("%s：不带", (_, extra) => {
    expect(pushAsk({ ...base, ...extra })).toBeUndefined();
  });
});

describe("推送触发规则", () => {
  it("助手开了通知才推审批；页面在看着的时候不推", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      pushApproval(deps, approvalOf("hob", "发到公众号吗？"));
      await flush();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toMatchObject({ title: "发到公众号吗？", body: "Hob · 等待你的回答", url: "/?a=hob", ask: { id: "q-1", options: [{ key: "A", label: "发" }, { key: "B", label: "先别发" }] } });

      // 能直接答的带上说明：点之前要看得到
      pushApproval(deps, { ...approvalOf("hob"), detail: "发出去就**撤不回**了。" });
      await flush();
      expect(fake.sent[1]?.payload).toMatchObject({ body: "Hob · 发出去就撤不回了。" });
      fake.sent.pop();

      // 页面在前台：一个可见客户端就够了
      hob.runtime.push.setVisibility("c1", true);
      pushApproval(deps, approvalOf("hob", "换个标题"));
      await flush();
      expect(fake.sent).toHaveLength(1);

      // 关掉可见性（页面切到后台）就继续推
      hob.runtime.push.setVisibility("c1", false);
      pushApproval(deps, approvalOf("hob", "再来一次"));
      await flush();
      expect(fake.sent).toHaveLength(2);

      // 群里提的问题：点开去群聊页
      pushApproval(deps, { ...approvalOf("hob", "群里问"), groupId: "g-1" });
      await flush();
      expect(fake.sent[2]?.payload).toMatchObject({ title: "群里问", body: "Hob · 等待你的回答", url: "/#/group/g-1" });

      // 助手关了「需要我回答或做完时通知我」
      const hobAssistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...hobAssistant, notify: false });
      pushApproval(deps, approvalOf("hob", "不该推"));
      await flush();
      expect(fake.sent).toHaveLength(3);
    } finally {
      hob.close();
    }
  });

  it("延迟到点时按调用方的判断重看：对话已读、审批答过、卡片回过了都不推", async () => {
    const fake = fakeSender();
    const clock = fakeClock();
    const hob = makeHob({}, { pushSender: fake.sender, pushDefer: clock.defer });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      // 人在前台，但停在首页：推送先排队，等一会儿再看
      hob.runtime.push.setVisibility("c1", true, null);
      const deps = {
        push: hob.runtime.push,
        store: hob.runtime.store,
        unread: (id: string, place?: Place) => hob.runtime.router.unread(id, place),
      };
      hob.runtime.store.saveState("hob", { readAt: "2020-01-01T00:00:00.000Z" });

      // 对话：到点还有未读 -> 推
      await hob.runtime.router.addItem("hob", { kind: "assistant", text: "报表做好了" });
      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "报表做好了" });
      expect(fake.sent).toHaveLength(0);
      await clock.advance();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toMatchObject({ title: "Hob", body: "报表做好了", tag: "assistant:hob" });

      // 对话：到点前用户读了 -> 不推
      await hob.runtime.router.addItem("hob", { kind: "assistant", text: "还有一个附件" });
      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "还有一个附件" });
      hob.runtime.router.read("hob");
      await clock.advance();
      expect(fake.sent).toHaveLength(1);

      // 审批：到点前答了 -> 不推
      const answered: Approval = { ...approvalOf("hob", "要发布吗"), id: "q-answered" };
      hob.runtime.store.saveApproval(answered);
      pushApproval(deps, answered);
      hob.runtime.store.saveApproval({ ...answered, status: "answered", chosen: "A", answeredAt: new Date().toISOString() });
      await clock.advance();
      expect(fake.sent).toHaveLength(1);

      // 审批：到点还没答 -> 推
      const waiting: Approval = { ...approvalOf("hob", "要重启吗"), id: "q-waiting" };
      hob.runtime.store.saveApproval(waiting);
      pushApproval(deps, waiting);
      await clock.advance();
      expect(fake.sent).toHaveLength(2);
      expect(fake.sent[1]?.payload).toMatchObject({ title: "要重启吗", body: "Hob · 等待你的回答" });

      // 交互卡片：到点前已经回过（status 不再 open）-> 不推；还开着 -> 推
      const card = { id: "card-done", owner: { type: "assistant" as const, assistantId: "hob" }, card: { body: { elements: [] } }, status: "done" as const, createdAt: new Date().toISOString() };
      hob.runtime.store.saveCard(card);
      pushInteractiveCard(deps, { assistantId: "hob", cardId: card.id });
      await clock.advance();
      expect(fake.sent).toHaveLength(2);

      const openCard = { ...card, id: "card-open", status: "open" as const };
      hob.runtime.store.saveCard(openCard);
      pushInteractiveCard(deps, { assistantId: "hob", cardId: openCard.id });
      await clock.advance();
      expect(fake.sent).toHaveLength(3);
      expect(fake.sent[2]?.payload).toMatchObject({ body: "Hob · 等待你的操作" });
    } finally {
      hob.close();
    }
  });

  it("SSE 断开就当作看不见：重连计数归零才清掉可见性", async () => {
    const hob = makeHob();
    try {
      hob.runtime.push.setVisibility("c1", true);
      const detachFirst = hob.runtime.push.attachClient("c1");
      const detachSecond = hob.runtime.push.attachClient("c1");
      expect(hob.runtime.push.hasVisible()).toBe(true);
      detachFirst();
      expect(hob.runtime.push.hasVisible()).toBe(true);
      detachSecond();
      expect(hob.runtime.push.hasVisible()).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("推送服务回 410/404 的订阅自动删掉", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("alive"), "Mac");
      hob.runtime.push.subscribe(subscription("dead"), "iPhone");
      fake.gone.set(subscription("dead").endpoint, 410);
      const result = await hob.runtime.push.send({ title: "Hob", body: "x", url: "/" });
      expect(result.sent).toBe(1);
      expect(result.removed).toBe(1);
      expect(hob.runtime.push.view().devices.map((device) => device.label)).toEqual(["Mac"]);
    } finally {
      hob.close();
    }
  });

  it("旧密钥订的（Apple 回 400 VapidPkHashMismatch）也删掉；其他拒绝如实带回原因、设备留着", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("stale"), "iPhone");
      hob.runtime.push.subscribe(subscription("jwt"), "iPad");
      fake.reject.set(subscription("stale").endpoint, { status: 400, reason: "VapidPkHashMismatch" });
      fake.reject.set(subscription("jwt").endpoint, { status: 403, reason: "BadJwtToken" });
      const result = await hob.runtime.push.send({ title: "Hob", body: "x", url: "/" });
      expect(result).toEqual({ sent: 0, removed: 1, error: "推送服务拒绝（403 BadJwtToken）" });
      expect(hob.runtime.push.view().devices.map((device) => device.label)).toEqual(["iPad"]);
    } finally {
      hob.close();
    }
  });
});

describe("推送接口", () => {
  it("GET 返回 publicKey 和设备，没登录 401", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      expect((await app.request("/api/push")).status).toBe(401);
      const response = await app.request("/api/push", { headers: { cookie } });
      expect(response.status).toBe(200);
      const view = (await response.json()) as { publicKey: string; email: string; devices: unknown[] };
      expect(view.publicKey.length).toBeGreaterThan(20);
      expect(view.email).toBe("");
      expect(view.devices).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("订阅、测试、删除一条龙；坏订阅 400，没订阅的设备测试 404", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      const post = (path: string, body: unknown) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });

      expect((await post("/api/push/subscribe", { subscription: { endpoint: "x" }, label: "x" })).status).toBe(400);

      const added = await post("/api/push/subscribe", { subscription: subscription("a"), label: "iPhone" });
      expect(added.status).toBe(200);
      const view = (await added.json()) as { device: { endpoint: string; label: string }; push: { devices: unknown[] } };
      expect(view.device.label).toBe("iPhone");
      expect(view.push.devices).toHaveLength(1);

      expect((await post("/api/push/test", { endpoint: "https://push.example/other" })).status).toBe(404);
      const tested = await post("/api/push/test", { endpoint: subscription("a").endpoint });
      expect(tested.status).toBe(200);
      expect(await tested.json()).toEqual({ sent: 1, removed: 0 });
      expect(fake.sent[0]?.payload.body).toContain("测试通知");

      // 推送服务拒收：不是「发了 0 条」，是带原因的失败
      fake.reject.set(subscription("a").endpoint, { status: 403, reason: "BadJwtToken" });
      const refused = await post("/api/push/test", { endpoint: subscription("a").endpoint });
      expect(refused.status).toBe(502);
      expect(await refused.json()).toEqual({ error: "发送失败：推送服务拒绝（403 BadJwtToken）" });
      fake.reject.clear();

      const deleted = await app.request("/api/push/subscribe", {
        method: "DELETE",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ endpoint: subscription("a").endpoint }),
      });
      expect(deleted.status).toBe(200);
      expect(((await deleted.json()) as { devices: unknown[] }).devices).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("可见性上报：缺 clientId 400，旧客户端不传 target 按全局可见跳过", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const post = (body: unknown) =>
        app.request("/api/visibility", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });
      expect((await post({ visible: true })).status).toBe(400);
      expect((await post({ clientId: "old", visible: true })).status).toBe(200);
      const result = await hob.runtime.push.send({ title: "Hob", body: "x", url: "/" }, "group:g1");
      expect(result).toMatchObject({ sent: 0, skipped: "visible" });
      expect(fake.sent).toHaveLength(0);
    } finally {
      hob.close();
    }
  });

  it("按会话目标与焦点细粒度静默：正看着的对话不推，人在别的对话上先等一会儿，离开或断线后马上推", async () => {
    const fake = fakeSender();
    const clock = fakeClock();
    const hob = makeHob({}, { pushSender: fake.sender, pushDefer: clock.defer });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const post = (body: unknown) =>
        app.request("/api/visibility", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });
      const send = (title: string, body: string, url: string, target: string) => hob.runtime.push.send({ title, body, url }, target);

      const detach = hob.runtime.push.attachClient("c1");

      // 客户端 A 正看着 group:g1 -> 只有这一条不推
      expect((await post({ clientId: "c1", visible: true, target: "group:g1" })).status).toBe(200);
      expect(await send("G1", "1", "/#/group/g1", "group:g1")).toMatchObject({ sent: 0, skipped: "visible" });

      // 人在前台但停在别的对话上：先不打扰另一台设备，到点还有未读才推
      expect(await send("G2", "2", "/#/group/g2", "group:g2")).toMatchObject({ sent: 0, skipped: "deferred" });
      expect(fake.sent).toHaveLength(0);
      await clock.advance();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toMatchObject({ url: "/#/group/g2", tag: "group:g2", body: "2" });

      // 同一个对话连着来几条：到点只推最新的一条
      expect(await send("Hob", "3", "/?a=hob", "assistant:hob")).toMatchObject({ skipped: "deferred" });
      expect(await send("Hob", "4", "/?a=hob", "assistant:hob")).toMatchObject({ skipped: "deferred" });
      await clock.advance();
      expect(fake.sent).toHaveLength(2);
      expect(fake.sent[1]?.payload).toMatchObject({ tag: "assistant:hob", body: "4" });

      // 客户端 A 窗口失焦/后台（visible: false）-> 马上推
      expect((await post({ clientId: "c1", visible: false, target: "group:g1" })).status).toBe(200);
      expect(await send("G1", "5", "/#/group/g1", "group:g1")).toMatchObject({ sent: 1 });
      expect(fake.sent).toHaveLength(3);

      // 重新聚焦看 group:g1，随后 SSE 断线 detach() -> 清除可见性，group:g1 恢复推送
      expect((await post({ clientId: "c1", visible: true, target: "group:g1" })).status).toBe(200);
      expect(await send("G1", "6", "/#/group/g1", "group:g1")).toMatchObject({ sent: 0, skipped: "visible" });
      detach();
      expect(await send("G1", "7", "/#/group/g1", "group:g1")).toMatchObject({ sent: 1 });
      expect(fake.sent).toHaveLength(4);
    } finally {
      hob.close();
    }
  });

  it("设置里填的邮箱：格式不对 400，改完 subject 跟着变", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      const current = hob.runtime.settings.get();
      const put = (email: string) =>
        app.request("/api/settings", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ revision: current.revision, patch: { push: { email } } }),
        });
      expect((await put("not-an-email")).status).toBe(400);
      const ok = await put("me@example.com");
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { settings: { push: { email: string } } }).settings.push.email).toBe(
        "me@example.com",
      );
    } finally {
      hob.close();
    }
  });
});

describe("PushService 单独用", () => {
  it("没有设备时发送直接跳过，不报错", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-push-"));
    try {
      const service = new PushService({ home, email: () => "" });
      const result = await service.send({ title: "Hob", body: "x", url: "/" });
      expect(result).toMatchObject({ sent: 0, skipped: "no-devices" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("延迟推送：人在别的对话上先等一会儿，到点还有未读才推，正看着的不推，没人用就马上推", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-push-defer-"));
    try {
      const fake = fakeSender();
      const clock = fakeClock();
      const service = new PushService({ home, email: () => "", sender: fake.sender, defer: clock.defer });
      service.subscribe(subscription("a"), "iPhone");
      service.setVisibility("c1", true, "group:g2");

      let unread = 1;
      const payload = { title: "G1", body: "第一条", url: "/#/group/g1" };
      expect(await service.send(payload, "group:g1", { stillNeeded: () => unread > 0 })).toMatchObject({ sent: 0, skipped: "deferred" });
      expect(fake.sent).toHaveLength(0);
      // 到点前用户已经在这个对话里读过了 -> 不推
      unread = 0;
      await clock.advance();
      expect(fake.sent).toHaveLength(0);

      // 到点还有未读 -> 推，并带上会话目标作 tag
      unread = 1;
      expect(await service.send(payload, "group:g1", { stillNeeded: () => unread > 0 })).toMatchObject({ skipped: "deferred" });
      await clock.advance();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toMatchObject({ body: "第一条", tag: "group:g1" });

      // 到点时客户端已经切到这个对话上看着了 -> 不推
      expect(await service.send(payload, "group:g1", { stillNeeded: () => true })).toMatchObject({ skipped: "deferred" });
      service.setVisibility("c1", true, "group:g1");
      await clock.advance();
      expect(fake.sent).toHaveLength(1);

      // 没有客户端开着 Hob：不看 stillNeeded，马上推
      service.setVisibility("c1", false);
      expect(await service.send(payload, "group:g1", { stillNeeded: () => false })).toMatchObject({ sent: 1 });
      expect(fake.sent).toHaveLength(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("同一个对话的延迟推送合并成一条，正文用最新的那条", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-push-merge-"));
    try {
      const fake = fakeSender();
      const clock = fakeClock();
      const service = new PushService({ home, email: () => "", sender: fake.sender, defer: clock.defer });
      service.subscribe(subscription("a"), "iPhone");
      service.setVisibility("c1", true, null);
      for (const body of ["一", "二", "三"]) {
        expect(await service.send({ title: "Hob", body, url: "/?a=hob" }, "assistant:hob")).toMatchObject({ skipped: "deferred" });
      }
      expect(clock.waiting()).toBe(1);
      await clock.advance();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toMatchObject({ body: "三", tag: "assistant:hob" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("传输层与瞬断重试", () => {
  it("createWebPushSender 经 fetch 发送加密 payload 与 VAPID 头，非 2xx 抛出带 statusCode 和 body 的错误", async () => {
    const vapid = { ...webpush.generateVAPIDKeys(), subject: "mailto:test@example.com" };
    const keys = realCryptoKeys();
    const calls: { url: string; init?: RequestInit }[] = [];
    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("", { status: 201 });
    }) as typeof fetch;

    const sender = createWebPushSender(okFetch);
    await sender({ endpoint: "https://push.example/device-1", ...keys }, JSON.stringify({ title: "Hob", body: "你好", url: "/" }), vapid);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://push.example/device-1");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBeInstanceOf(Uint8Array);
    expect((calls[0]?.init?.body as Uint8Array).byteLength).toBeGreaterThan(0);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    const lowerKeys = Object.keys(headers).map((key) => key.toLowerCase());
    expect(lowerKeys).not.toContain("content-length");
    expect(headers.Authorization ?? headers.authorization).toMatch(/^vapid /i);
    expect(headers.TTL ?? headers.ttl).toBeDefined();
    expect(headers["Content-Encoding"] ?? headers["content-encoding"]).toBe("aes128gcm");

    const failFetch = (async () => new Response('{"reason":"BadJwtToken"}', { status: 403 })) as typeof fetch;
    const failingSender = createWebPushSender(failFetch);
    await expect(
      failingSender({ endpoint: "https://push.example/device-1", ...keys }, JSON.stringify({ title: "Hob", body: "你好", url: "/" }), vapid),
    ).rejects.toMatchObject({ statusCode: 403, body: '{"reason":"BadJwtToken"}' });
  });

  it("瞬断错误（ECONNRESET / EAI_AGAIN / 503）最多重试两次，第三次成功则发送成功；连续失败返回错误", async () => {
    const cases: { name: string; makeError: () => Error }[] = [
      {
        name: "ECONNRESET",
        makeError: () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      },
      {
        name: "EAI_AGAIN via cause",
        makeError: () => new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }) }),
      },
      {
        name: "503",
        makeError: () => Object.assign(new Error("Service Unavailable"), { statusCode: 503, body: "try later" }),
      },
    ];

    for (const item of cases) {
      const home = mkdtempSync(join(tmpdir(), "hob-push-retry-"));
      try {
        let attempts = 0;
        const sender: PushSender = async () => {
          attempts += 1;
          if (attempts < 3) throw item.makeError();
        };
        const service = new PushService({ home, email: () => "", sender, retryDelaysMs: [0, 0] });
        service.subscribe(subscription("a"), "iPhone");
        const okResult = await service.send({ title: "Hob", body: item.name, url: "/" });
        expect(okResult).toEqual({ sent: 1, removed: 0 });
        expect(attempts).toBe(3);

        // 连续 3 次均失败：不再继续重试，返回失败原因并保留设备
        let alwaysFailAttempts = 0;
        const alwaysFail: PushSender = async () => {
          alwaysFailAttempts += 1;
          throw item.makeError();
        };
        const failingService = new PushService({ home, email: () => "", sender: alwaysFail, retryDelaysMs: [0, 0] });
        const failResult = await failingService.send({ title: "Hob", body: item.name, url: "/" });
        expect(failResult.sent).toBe(0);
        expect(failResult.removed).toBe(0);
        expect(failResult.error).toBeTruthy();
        expect(alwaysFailAttempts).toBe(3);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it("404/410/400 VapidPkHashMismatch 与 403 BadJwtToken 绝不重试，失效订阅立即删除，403 保留设备", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-push-noretry-"));
    try {
      const counts = new Map<string, number>();
      const sender = vi.fn<PushSender>(async (target) => {
        counts.set(target.endpoint, (counts.get(target.endpoint) ?? 0) + 1);
        if (target.endpoint.endsWith("/404")) throw Object.assign(new Error("Not Found"), { statusCode: 404 });
        if (target.endpoint.endsWith("/410")) throw Object.assign(new Error("Gone"), { statusCode: 410 });
        if (target.endpoint.endsWith("/400")) throw Object.assign(new Error("Bad"), { statusCode: 400, body: '{"reason":"VapidPkHashMismatch"}' });
        if (target.endpoint.endsWith("/403")) throw Object.assign(new Error("Forbidden"), { statusCode: 403, body: '{"reason":"BadJwtToken"}' });
      });
      const service = new PushService({ home, email: () => "", sender, retryDelaysMs: [0, 0] });
      service.subscribe(subscription("404"), "D404");
      service.subscribe(subscription("410"), "D410");
      service.subscribe(subscription("400"), "D400");
      service.subscribe(subscription("403"), "D403");

      const result = await service.send({ title: "Hob", body: "x", url: "/" });
      expect(result).toEqual({ sent: 0, removed: 3, error: "推送服务拒绝（403 BadJwtToken）" });
      expect(counts.get(subscription("404").endpoint)).toBe(1);
      expect(counts.get(subscription("410").endpoint)).toBe(1);
      expect(counts.get(subscription("400").endpoint)).toBe(1);
      expect(counts.get(subscription("403").endpoint)).toBe(1);
      expect(service.view().devices.map((d) => d.label)).toEqual(["D403"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
