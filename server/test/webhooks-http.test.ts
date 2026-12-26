// 入站 Webhook 的 HTTP 端到端测试：真起一个 Hob（假模型），走 createApp 的 Hono 路由。
// 覆盖：管理接口要登录、新建时给一次密钥、接收端要 Webhook 自己的密钥（不是 Cookie）、
// 投递真的排上了一个任务、界面的「试跑」、换密钥后旧密钥立即失效、投消息进会话。
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWebhookSecretProvider } from "../../shared/redact.ts";
import type { Job } from "../../shared/types.ts";
import type { WebhookCredential, WebhookView, WebhooksView } from "../../shared/webhooks.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, mtimeOf } from "./stored-files.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** 登录拿 Cookie（管理接口都要它）。 */
async function login(app: ReturnType<typeof createApp>): Promise<Record<string, string>> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return { cookie, "content-type": "application/json" };
}

/** 假模型：任务那一轮直接交结果，对话那一轮说一句收尾。 */
function fits() {
  return (context: any) => {
    const messages: any[] = context.messages ?? [];
    if (!JSON.stringify(messages[0] ?? "").includes("派出的后台任务")) return text("收到。");
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    const reported = lastAssistant?.content?.some((block: any) => block.type === "toolCall" && block.name === "report");
    return reported ? text("好。") : call("report", { outcome: "done", result: "看到了，结果已读。" });
  };
}

describe("入站 Webhook 的 HTTP 接口", () => {
  it("管理接口要登录；接收端不要登录，但要这条 Webhook 的密钥", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });

    // 没登录：管理接口挡住
    expect((await app.request("/api/webhooks")).status).toBe(401);

    const headers = await login(app);
    const created = await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "手机脚本结束", assistantId: "hob", instruction: "读日志判结果" }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as WebhookCredential & { webhook: WebhookView & { secretHash?: string } };
    expect(body.secret.startsWith("whsec_")).toBe(true);
    expect(body.url).toContain(`/api/webhooks/in/${body.webhook.endpointId}`);
    // 返回里不能有哈希（那是服务端的事）
    expect(body.webhook.secretHash).toBeUndefined();
    expect(JSON.stringify(body.webhook)).not.toContain(body.secret.slice(4, 20));

    const path = `/api/webhooks/in/${body.webhook.endpointId}`;
    // 带 Cookie、不带密钥：401（接收端不吃登录 Cookie）
    expect((await app.request(path, { method: "POST", headers: { cookie: headers.cookie, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // 密钥不对：401
    expect((await app.request(path, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // 对：202，并且真的起了一个任务
    const ok = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${body.secret}`, "content-type": "application/json", "x-webhook-event": "script.done", "x-webhook-id": "run-1" },
      body: JSON.stringify({ script: "shuabao", status: "done" }),
    });
    expect(ok.status).toBe(202);
    const receipt = (await ok.json()) as { runId?: string; duplicate: boolean };
    expect(receipt.duplicate).toBe(false);
    expect(receipt.runId).toBeTruthy();
    const job = hob.runtime.store.job(receipt.runId!) as Job;
    expect(job.assistantId).toBe("hob");
    expect(job.webhookId).toBe(body.webhook.id);
    expect(job.title).toContain("手机脚本结束");
    expect(job.instruction).toContain("读日志判结果");
    expect(job.instruction).toContain("shuabao");

    // 同一个投递 id 再来一次：不重复起任务
    const again = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${body.secret}`, "content-type": "application/json", "x-webhook-id": "run-1" },
      body: JSON.stringify({ script: "shuabao", status: "done" }),
    });
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);
    expect(hob.runtime.store.jobs().filter((item) => item.webhookId === body.webhook.id)).toHaveLength(1);

    // 列表：有这条，密钥只剩掩码，投递记录看得到
    const listed = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    const mine = listed.webhooks.find((item) => item.id === body.webhook.id)!;
    expect(mine.secretMasked).toBe(`whsec_••••${body.secret.slice(-4)}`);
    expect(mine.deliveryCount).toBe(1);
    // 新的在前：先是重复投递那条，再是收下那条；401 的那两次也算记录
    const mine_attempts = listed.attempts.filter((attempt) => attempt.webhookId === body.webhook.id);
    expect(mine_attempts.map((attempt) => attempt.outcome).slice(0, 2)).toEqual(["duplicate", "accepted"]);
    expect(mine_attempts.filter((attempt) => attempt.outcome === "rejected").every((attempt) => attempt.status === 401)).toBe(true);
    expect(listed.baseUrl).toContain("://");
  });

  it("换密钥后旧密钥立刻失效，地址不变", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const rotated = (await (await app.request(`/api/webhooks/${created.webhook.id}/rotate`, { method: "POST", headers })).json()) as WebhookCredential;
    expect(rotated.secret).not.toBe(created.secret);
    expect(rotated.webhook.endpointId).toBe(created.webhook.endpointId);
    expect((await app.request(path, { method: "POST", headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await app.request(path, { method: "POST", headers: { authorization: `Bearer ${rotated.secret}`, "content-type": "application/json" }, body: "{}" })).status).toBe(202);
  });

  it("HMAC 签名校验：签名对正文算，改正文就 401；切换 auth 模式返回新凭据", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "带签名", assistantId: "hob", auth: "hmac" }),
    })).json()) as WebhookCredential;
    expect(created.secret.startsWith("whsec_")).toBe(true);
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const body = JSON.stringify({ ok: 1 });
    const sign = (secret: string, payload: string) => `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
    expect((await app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": sign(created.secret, body) }, body })).status).toBe(202);
    expect((await app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": sign(created.secret, '{"ok":2}') }, body })).status).toBe(401);

    // 切到 bearer 时自动轮换密钥并返回新 credential
    const switched = (await (await app.request(`/api/webhooks/${created.webhook.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ auth: "bearer" }),
    })).json()) as { webhook: WebhookView; credential?: WebhookCredential };
    expect(switched.webhook.auth).toBe("bearer");
    expect(switched.credential?.secret).toBeTruthy();
    expect(switched.credential!.secret).not.toBe(created.secret);
    expect((await app.request(path, { method: "POST", headers: { authorization: `Bearer ${switched.credential!.secret}`, "content-type": "application/json" }, body })).status).toBe(202);
  });

  it("界面上的试跑会起任务，停用的也能试跑", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "定时试跑", assistantId: "hob", enabled: false }),
    })).json()) as WebhookCredential;
    const dry = await app.request(`/api/webhooks/${created.webhook.id}/test`, { method: "POST", headers });
    expect(dry.status).toBe(202);
    const receipt = (await dry.json()) as { receipt?: { runId?: string }; runId?: string };
    const runId = receipt.runId ?? receipt.receipt?.runId;
    expect(runId).toBeTruthy();
    expect(hob.runtime.store.job(runId!)?.webhookId).toBe(created.webhook.id);
    // 停用状态下真投递照样被拒
    expect((await app.request(`/api/webhooks/in/${created.webhook.endpointId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" },
      body: "{}",
    })).status).toBe(409);
  });

  it("投消息的 Webhook 把内容打进助手的对话，不起任务", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    hob.faux.setResponses(Array.from({ length: 8 }, () => (context: any) => (String(JSON.stringify(context.messages?.[0] ?? "")).includes("派出的后台任务") ? text("好。") : text("收到。"))));
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "路由器事件", assistantId: "hob", delivery: "message" }),
    })).json()) as WebhookCredential;
    const before = hob.runtime.store.jobs().length;
    const res = await app.request(`/api/webhooks/in/${created.webhook.endpointId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ event: "wifi.reconnected", clients: 12 }),
    });
    expect(res.status).toBe(202);
    const receipt = (await res.json()) as { runId?: string };
    expect(receipt.runId).toBeUndefined();
    // 会话里多了一条简短摘要 note（图标是 webhook，不含完整 promptFor 包装）
    await waitFor(() => hob.runtime.router.allItems("hob").some((item) => item.kind === "note" && item.icon === "webhook" && item.text.includes("路由器事件")));
    const noteItem = hob.runtime.router.allItems("hob").find((item) => item.kind === "note" && item.icon === "webhook")!;
    expect(noteItem.text).not.toContain("[WEBHOOK 内容");
    expect(noteItem.text.length).toBeLessThan(260);
    expect(hob.runtime.store.jobs().length).toBe(before);
    await hob.runtime.router.disposeAll?.();
  });

  it("正文过大会被挡（413，含流式超限与 Content-Length 预检），流异常/JSON 坏了回 400", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const auth = { authorization: `Bearer ${created.secret}`, "content-type": "application/json" };
    // Content-Length 预检 413
    expect((await app.request(path, { method: "POST", headers: { ...auth, "content-length": String(300 * 1024) }, body: "{}" })).status).toBe(413);
    // 不带 Content-Length 的流式超限：触发 reader.cancel() 并返回 413
    let canceled = false;
    let sentChunks = 0;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sentChunks += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
      cancel() {
        canceled = true;
      },
    });
    const streamRes = await app.request(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: auth,
      body: bigStream,
      duplex: "half",
    } as RequestInit));
    expect(streamRes.status).toBe(413);
    expect(canceled).toBe(true);
    expect(sentChunks).toBeLessThanOrEqual(6);
    // 流读取异常返回 400，不静默当空正文
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("boom"));
      },
    });
    const brokenRes = await app.request(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: auth,
      body: brokenStream,
      duplex: "half",
    } as RequestInit));
    expect(brokenRes.status).toBe(400);
    expect((await app.request(path, { method: "POST", headers: auth, body: "{not json" })).status).toBe(400);
  });

  it("B5/M3/B1/B4：收紧免登录白名单、校验 webhookBase、路径隔离且 429 锁定不写盘", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "guard", assistantId: "hob" }),
    })).json()) as WebhookCredential;

    // B1: webhooks.json 落在 hob.home/system/webhooks.json
    const diskPath = join(hob.home, "system", "webhooks.json");
    expect(existsSync(diskPath)).toBe(true);

    // B5: 非 POST /api/webhooks/in 以及 /rotate、/test 未登录一律 401
    expect((await app.request("/api/webhooks/in", { method: "GET" })).status).toBe(401);
    expect((await app.request("/api/webhooks/in", { method: "PATCH", body: "{}" })).status).toBe(401);
    expect((await app.request("/api/webhooks/in", { method: "DELETE" })).status).toBe(401);
    expect((await app.request("/api/webhooks/in/rotate", { method: "POST" })).status).toBe(401);
    expect((await app.request("/api/webhooks/in/test", { method: "POST" })).status).toBe(401);
    expect((await app.request(`/api/webhooks/in/${created.webhook.endpointId}`, { method: "GET" })).status).toBe(401);

    // M3: 恶意 x-forwarded-proto / x-forwarded-host 不能注入协议或 shell 字符
    const malicious = (await (await app.request("/api/webhooks", {
      headers: {
        ...headers,
        "x-forwarded-proto": "javascript",
        "x-forwarded-host": "evil.com'$(id)",
      },
    })).json()) as WebhooksView;
    expect(malicious.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // B4: 连续 10 次 401 锁定后，后续 429 不再写盘
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const mtimeBefore = mtimeOf(diskPath);
    for (let i = 0; i < 10; i += 1) {
      expect((await app.request(path, { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" })).status).toBe(401);
    }
    for (let i = 0; i < 5; i += 1) {
      expect((await app.request(path, { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" })).status).toBe(429);
    }
    expect(mtimeOf(diskPath)).toBe(mtimeBefore);
  });

  it("删掉以后接收端回 404，列表里也没有了", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);
    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x", assistantId: "hob" }),
    })).json()) as WebhookCredential;
    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const auth = { authorization: `Bearer ${created.secret}`, "content-type": "application/json" };
    expect((await app.request(path, { method: "POST", headers: auth, body: "{}" })).status).toBe(202);
    expect((await app.request(`/api/webhooks/${created.webhook.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await app.request(path, { method: "POST", headers: auth, body: "{}" })).status).toBe(404);
    const listed = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    // 别的用例在同一个临时数据目录里留下的不算：只看这一条和它的记录
    expect(listed.webhooks.some((item) => item.id === created.webhook.id)).toBe(false);
    expect(listed.attempts.some((attempt) => attempt.webhookId === created.webhook.id)).toBe(false);
  });

  it("PATCH /api/webhooks/assistants/:assistantId 调整助手总并发上限并在 GET /api/webhooks 快照返回", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);

    const patchRes = await app.request("/api/webhooks/assistants/hob", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxPendingRuns: 6 }),
    });
    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toMatchObject({
      assistantId: "hob",
      maxPendingRuns: 6,
      customized: true,
      pendingRuns: 0,
    });

    const snap = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    expect(snap.assistantLimits).toEqual({ hob: 6 });
    expect(snap.defaultAssistantMaxPendingRuns).toBe(3);
    expect(snap.assistantPendingRuns.hob).toBe(0);

    expect((await app.request("/api/webhooks/assistants/hob", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxPendingRuns: 99 }),
    })).status).toBe(400);

    const resetRes = await app.request("/api/webhooks/assistants/hob", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxPendingRuns: null }),
    });
    expect(resetRes.status).toBe(200);
    expect(await resetRes.json()).toMatchObject({ assistantId: "hob", maxPendingRuns: 3, customized: false });

    const snapAfter = (await (await app.request("/api/webhooks", { headers })).json()) as WebhooksView;
    expect(snapAfter.assistantLimits).toEqual({});
  });

  it("B6：单聊/群聊对话导出脱敏，且 SSE /api/events 对象级脱敏可拦截含引号与反斜杠的自定义密钥", async () => {
    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);

    const created = hob.runtime.webhooks.create({ name: "导出脱敏", assistantId: "hob" });
    const secret = created.secret;
    const masked = `whsec_••••${secret.slice(-4)}`;

    // 1. 单聊导出（通过直接写入带未脱敏摘要的旧任务条目来验证 export 出口兜底脱敏）
    hob.runtime.store.saveJob({
      id: "t-legacy-leak",
      assistantId: "hob",
      title: "历史任务",
      instruction: "检查",
      status: "done",
      summary: `旧摘要含密钥 ${secret}`,
      createdAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    });
    await hob.runtime.router.addItem("hob", { kind: "job", jobId: "t-legacy-leak" });
    const dmExportRes = await app.request("/api/assistants/hob/export", { headers });
    expect(dmExportRes.status).toBe(200);
    const dmExport = (await dmExportRes.json()) as { content: string };
    expect(dmExport.content).not.toContain(secret);
    expect(dmExport.content).toContain(masked);

    // 2. 群聊导出
    const group = hob.runtime.groups.create({ name: "导出群", purpose: "测试", ownerId: "hob", members: ["hob"] });
    hob.runtime.store.appendGroupItem(group.id, {
      id: "g-leak-1",
      kind: "user",
      speaker: "user",
      at: new Date().toISOString(),
      text: `群消息含密钥 ${secret}`,
    });
    const groupExportRes = await app.request(`/api/groups/${group.id}/export`, { headers });
    expect(groupExportRes.status).toBe(200);
    const groupExport = (await groupExportRes.json()) as { content: string };
    expect(groupExport.content).not.toContain(secret);
    expect(groupExport.content).toContain(masked);

    // 3. SSE /api/events：含引号和反斜杠的自定义活跃密钥在 JSON 序列化前做对象级脱敏，不被 \" / \\ 转义绕过
    const specialSecret = 'my"Sec\\retKey1234';
    const unregister = registerWebhookSecretProvider(() => [specialSecret]);
    cleanups.push(unregister);
    const ac = new AbortController();
    const sseRes = await app.request("/api/events?clientId=test-sse", {
      headers: { cookie: headers.cookie },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    // 读掉初始 : ok 并等 streamSSE 完成 bus.subscribe 注册
    await reader.read();
    await new Promise((r) => setTimeout(r, 20));
    hob.runtime.bus.emit({
      type: "item",
      assistantId: "hob",
      item: { kind: "note", id: "n-special", at: new Date().toISOString(), icon: "info", text: `token=${specialSecret}` },
    });
    let sseText = "";
    for (let i = 0; i < 8; i += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseText += decoder.decode(chunk.value);
      if (sseText.includes("n-special")) break;
    }
    ac.abort();
    await reader.cancel().catch(() => undefined);
    expect(sseText).toContain("n-special");
    expect(sseText).not.toContain('my\\"Sec\\\\retKey1234');
    expect(sseText).not.toContain(specialSecret);
    expect(sseText).toContain("token=••••••");
  });

  it("B7 端到端：真实 jobs.start 在 saveJob 后挂起 router.addItem，上限 2 时并发 2 条返回 202、第 3 条返回 429", async () => {
    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = await login(app);

    const created = (await (await app.request("/api/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "真实并发", assistantId: "hob", maxPendingRuns: 2 }),
    })).json()) as WebhookCredential;
    await app.request("/api/webhooks/assistants/hob", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxPendingRuns: 2 }),
    });

    let releaseAddItem!: () => void;
    const addItemGate = new Promise<void>((resolve) => { releaseAddItem = resolve; });
    let enteredAddItem = 0;
    const origAddItem = hob.runtime.router.addItem.bind(hob.runtime.router);
    const spy = vi.spyOn(hob.runtime.router, "addItem").mockImplementation(async (...args) => {
      enteredAddItem += 1;
      await addItemGate;
      return origAddItem(...args);
    });

    const path = `/api/webhooks/in/${created.webhook.endpointId}`;
    const post = (id: string) => app.request(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${created.secret}`,
        "content-type": "application/json",
        "x-webhook-id": id,
      },
      body: JSON.stringify({ seq: id }),
    });

    try {
      const p1 = post("e2e-1");
      await waitFor(() => enteredAddItem >= 1, 5_000);
      const p2 = post("e2e-2");
      await waitFor(() => enteredAddItem >= 2, 5_000);
      const r3 = await post("e2e-3");
      expect(r3.status).toBe(429);

      releaseAddItem();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(202);
      expect(r2.status).toBe(202);
    } finally {
      releaseAddItem();
      spy.mockRestore();
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
    }
  });
});
