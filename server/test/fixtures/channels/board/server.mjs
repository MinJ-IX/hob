// 示例：有自己卡片格式的平台。消息由平台推到 Hob 的网址上，验过签名再交给 Hob；平时不用运行。
import { createHmac } from "node:crypto";
import { serve } from "../mcp.mjs";

const sign = (line, body) => createHmac("sha256", line.secrets.secret).update(body).digest("hex");
const request = async (line, path, body) => {
  const text = JSON.stringify(body);
  const response = await fetch(`${line.config.api}${path}`, { method: "POST", headers: { signature: sign(line, text) }, body: text });
  if (!response.ok) throw new Error(`公告板返回 ${response.status}：${await response.text()}`);
  return response.json();
};
const runs = (spans) => spans.map((span) => ({ t: span.text, ...(span.bold ? { bold: true } : {}), ...(span.href ? { link: span.href } : {}), ...(span.tone ? { color: span.tone } : {}) }));

// Hob 的块 → 公告板的卡片
async function section(line, block) {
  const inside = async (blocks) => (await Promise.all(blocks.map((child) => section(line, child)))).flat();
  switch (block.type) {
    case "text": return [{ is: block.role ?? "line", runs: runs(block.spans) }];
    case "list": return [{ is: "bullets", from: block.start, items: await Promise.all(block.items.map((item) => inside(item.blocks))) }];
    case "table": return [{ is: "grid", head: block.columns.map((column) => column.title), rows: block.rows.map((row) => row.map(runs)) }];
    case "code": return [{ is: "code", text: block.text }];
    case "details": return [{ is: "fold", title: block.title, inside: await inside(block.blocks) }];
    case "divider": return [{ is: "rule" }];
    case "image": return [{ is: "picture", key: (await request(line, "/upload", { name: block.file.name, data: block.file.data })).key, note: block.alt }];
    case "field": {
      const { name, kind, label, value, options } = block.field;
      return [{ is: "input", id: name, form: kind, label, value, options: options?.map((option) => [option.value, option.label]), token: block.token }];
    }
    case "component": return [{ is: "bar", label: String(block.element.label?.content ?? block.element.label ?? ""), done: block.element.current ?? 0, of: block.element.total ?? 1 }];
  }
}
const card = async (line, message) => ({
  sections: (await Promise.all(message.blocks.map((block) => section(line, block)))).flat(),
  keys: (message.buttons ?? []).map((row) => row.map((button) => ({ text: button.label, ...(button.url ? { open: button.url } : { send: button.token }), ...(button.confirm ? { sure: `${button.confirm.title} ${button.confirm.text}` } : {}) }))),
});

serve({
  test: async ({ values }) => ({ botName: (await request({ config: values, secrets: values }, "/me", {})).name }),
  send: async ({ line, message }) => request(line, "/post", { room: message.chat.chatId, quiet: message.silent, card: await card(line, message) }),
  edit: async ({ line, id, message }) => request(line, "/replace", { id, card: await card(line, message) }),
  notice: async ({ line, callbackId, text }) => request(line, "/toast", { callback: callbackId, text }),
  webhook: async ({ line, request: { headers, body } }) => {
    if (headers.signature !== sign(line, body)) return { status: 401 };
    const event = JSON.parse(body), chat = { chatId: event.room }, from = { userId: event.who };
    if (event.type === "hello") return { body: event.challenge };
    if (event.type === "said") return { events: [{ kind: "message", chat, from, private: false, messageId: event.id, text: event.text }] };
    return { events: [{ kind: "action", chat, from, messageId: event.id, token: event.send, values: event.inputs, callbackId: event.callback }] };
  },
});
