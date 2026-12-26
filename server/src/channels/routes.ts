// 渠道的接口：设置页用的那些，和平台推消息进来的网址。
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { userError } from "../user-facing.ts";
import type { OwnerNode } from "../ownership.ts";
import type { HobRuntime } from "../runtime.ts";
import { CHANNEL_HOOK_PATH, ChannelError } from "./manager.ts";

/** 平台推来的一次请求最多多大 */
const MAX_HOOK_BYTES = 5 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const texts = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

/** 请求体读成对象交给 run；ChannelError 里写着给用户看的原因。 */
const answer = (run: (c: Context, body: Record<string, unknown>) => unknown) => async (c: Context) => {
  try {
    const { status = 200, ...result } = (await run(c, record(await c.req.json().catch(() => ({}))))) as { status?: number };
    return c.json(result, status as 200);
  } catch (error) {
    return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, (error instanceof ChannelError ? error.status : 500) as 400);
  }
};

function nodeInput(value: unknown): OwnerNode | null {
  const { kind, assistantId, topicId, groupId } = texts(value);
  const node = value === null ? null
    : kind === "assistant" && assistantId ? { kind, assistantId } as const
    : kind === "assistantTopic" && assistantId && topicId ? { kind, assistantId, topicId } as const
    : kind === "group" && groupId ? { kind, groupId } as const
    : kind === "groupTopic" && topicId ? { kind, topicId } as const
    : undefined;
  if (node === undefined) throw new ChannelError("node 要写明是哪个对话，解绑写 null。");
  return node;
}

export function registerChannelRoutes(app: Hono, { channels }: HobRuntime): void {
  app.get("/api/channels", answer(() => channels.view()));
  /** 从接入卡来的：平台和对话以卡上写的为准 */
  const cardOf = (body: Record<string, unknown>) => (text(body.card) ? channels.mustOpenCard(text(body.card)) : undefined);
  app.post("/api/channels", answer(async (_c, body) => {
    const card = cardOf(body);
    return { line: await channels.createLine(card?.platform ?? text(body.platform), texts(body.values), text(body.botName), card), status: 201 };
  }));
  app.post("/api/channels/test", answer((_c, body) => channels.test(text(body.platform), texts(body.values))));
  app.put("/api/channels/public-url", answer((_c, body) => { channels.setPublicUrl(text(body.url)); return channels.view(); }));
  app.post("/api/channels/login/start", answer((_c, body) => {
    const card = cardOf(body);
    return channels.logins.start(card?.platform ?? text(body.platform), texts(body.values), card ? undefined : text(body.lineId) || undefined, card && { ...card, again: body.again === true });
  }));
  app.get("/api/channels/login/:session", answer((c) => channels.logins.poll(c.req.param("session")!)));
  app.post("/api/channels/login/:session/submit", answer((c, body) => channels.logins.submit(c.req.param("session")!, texts(body.values))));
  app.post("/api/channels/login/:session/cancel", answer(async (c) => { await channels.logins.cancel(c.req.param("session")!); return { ok: true }; }));
  app.patch("/api/channels/:id", answer(async (c, body) => ({
    line: await channels.updateLine(c.req.param("id")!, { ...(body.values === undefined ? {} : { values: texts(body.values) }), ...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {}), ...(typeof body.name === "string" ? { name: body.name } : {}) }),
  })));
  app.delete("/api/channels/:id", answer(async (c) => { await channels.deleteLine(c.req.param("id")!); return { ok: true }; }));
  app.post("/api/channels/:id/pairing", answer((c) => ({ line: channels.pairAgain(c.req.param("id")!) })));
  app.delete("/api/channels/:id/owner", answer((c) => ({ line: channels.pairAgain(c.req.param("id")!, true) })));
  app.put("/api/channels/:id/binding", answer((c, body) => {
    const result = channels.bindLine(c.req.param("id")!, nodeInput(body.node), body.takeover === true);
    if (!result.ok) return { error: result.error, status: result.status, ...(result.takeover ? { takeover: result.takeover } : {}) };
    return { line: channels.lineView(c.req.param("id")!), ...(result.takenOver.length ? { takenOver: result.takenOver } : {}) };
  }));

  // 平台推来的消息：不看登录，交给平台自己验签。回什么由插件定，而这里是 Hob 自己的域名：
  // 只带 content-type 出去，再让浏览器什么都不执行，插件就没法借这个网址给别人看一个能操作 Hob 的网页。
  const limit = bodyLimit({ maxSize: MAX_HOOK_BYTES });
  const hook = async (c: Context): Promise<Response> => {
    const url = new URL(c.req.url), id = c.req.param("id")!, { cookie: _login, ...headers } = c.req.header();
    const { status, headers: given = {}, body } = await channels.webhook(id, {
      method: c.req.method, path: url.pathname.slice(CHANNEL_HOOK_PATH.length + id.length), query: Object.fromEntries(url.searchParams), headers, body: await c.req.text(),
    });
    const type = Object.entries(given).find(([name]) => name.toLowerCase() === "content-type")?.[1];
    const safe = Number.isInteger(status) && status >= 200 && status <= 599 ? status : 502;
    return new Response([204, 205, 304].includes(safe) ? null : body ?? null, {
      status: safe,
      headers: { ...(type ? { "content-type": type } : {}), "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" },
    });
  };
  app.all(`${CHANNEL_HOOK_PATH}:id/*`, limit, hook);
  app.all(`${CHANNEL_HOOK_PATH}:id`, limit, hook);
}
