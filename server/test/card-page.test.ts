// 单张卡的网页：登录后按 id 或消息位置打开；聊天软件里的链接带票，票只管一张卡、24 小时、不碰密码。
import { expect, it } from "vitest";
import type { CardRecord } from "../../shared/types.ts";
import { issueCardTicket } from "../src/card-page.ts";
import { createApp } from "../src/http.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const REPLY = [
  "先看人数，再选时间。",
  '<card title="报名人数"><trend title="每天报名"><point label="周一" value="3" /><point label="周二" value="8" /></trend></card>',
  '<card title="合唱排练"><input name="note" label="备注" /><button primary submit>就这个时间</button></card>',
].join("\n");

it("一张票只能看和填一张卡", async () => {
  const hob = makeHob({}, { memory: "off" });
  try {
    hob.faux.setResponses([text(REPLY), text("好的。")]);
    await hob.runtime.router.send("hob", { text: "排练定在什么时候" });
    await hob.runtime.router.waitIdle("hob");
    await waitFor(() => hob.runtime.store.cards().length === 1);
    const record = hob.runtime.store.cards()[0]!;
    const app = createApp(hob.runtime, { home: hob.home });
    const json = { "content-type": "application/json" };
    const url = (ticket: string) => `/api/card-view/${ticket}`;

    const ticket = issueCardTicket(hob.runtime, { id: record.id })!;
    const opened = await (await app.request(url(ticket))).json() as { record: CardRecord };
    expect(opened.record.id).toBe(record.id);
    expect((await app.request(url(ticket), { method: "PATCH", headers: json, body: JSON.stringify({ values: { note: "带谱子" } }) })).status).toBe(200);
    expect(hob.runtime.store.card(record.id)?.values).toEqual({ note: "带谱子" });

    // 票只管这一张：别的接口照样要登录；改过的、过期的都不认
    expect((await app.request(`/api/cards?id=${record.id}`)).status).toBe(401);
    expect((await app.request(`/api/cards/${record.id}`, { method: "POST", headers: json, body: "{}" })).status).toBe(401);
    expect((await app.request(url(`${ticket.slice(0, -2)}AA`))).status).toBe(410);
    expect((await app.request(url("nonsense"))).status).toBe(410);
    expect((await app.request(url(issueCardTicket(hob.runtime, { id: record.id }, Date.now() - 25 * 3600_000)!))).status).toBe(410);

    const done = await app.request(url(ticket), { method: "POST", headers: json, body: JSON.stringify({ action: { tag: "button" }, action_id: record.actions![0]!.id, form_value: { note: "带谱子" } }) });
    expect(done.status).toBe(200);
    expect(hob.runtime.store.card(record.id)?.status).toBe("done");
    // 交完还看得到结果，再交就不收
    expect((await app.request(url(ticket), { method: "POST", headers: json, body: JSON.stringify({ action: { tag: "button" } }) })).status).toBe(409);

    // 只展示的卡没有记录，按消息位置打开
    const item = hob.runtime.router.items("hob").items.find((entry) => entry.kind === "assistant")!;
    const shown = await (await app.request(url(issueCardTicket(hob.runtime, { assistant: "hob", item: item.id, index: 0 })!))).json() as { card: { header: { title: string } } };
    expect(shown.card.header.title).toBe("报名人数");
    expect(issueCardTicket(hob.runtime, { assistant: "hob", item: item.id, index: 9 })).toBeUndefined();
    await hob.runtime.router.waitIdle("hob");
  } finally {
    hob.close();
  }
});

it("要填密码、密钥的卡不发票，后来变成这样的旧票也作废", async () => {
  const hob = makeHob({}, { memory: "off" });
  try {
    const { store } = hob.runtime;
    const now = new Date().toISOString();
    const record = { id: "c1", assistantId: "hob", owner: { type: "assistant", assistantId: "hob" }, status: "open", card: { schema: "2.0", body: { elements: [{ tag: "input", name: "key", label: "Key" }] } }, createdAt: now, updatedAt: now } as unknown as CardRecord;
    store.saveCard(record);
    const ticket = issueCardTicket(hob.runtime, { id: "c1" })!;
    const app = createApp(hob.runtime, { home: hob.home });
    expect((await app.request(`/api/card-view/${ticket}`)).status).toBe(200);
    store.saveCard({ ...record, card: { schema: "2.0", body: { elements: [{ tag: "form", name: "f", elements: [{ tag: "input", name: "key", label: "Key", input_type: "password" }] }] } } });
    expect(issueCardTicket(hob.runtime, { id: "c1" })).toBeUndefined();
    expect((await app.request(`/api/card-view/${ticket}`)).status).toBe(410);
  } finally {
    hob.close();
  }
});
