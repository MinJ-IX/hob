// 钩子测试用的 stdio MCP 服务：handle 收到什么就记一行到 HOOK_LOG，按 HOOK_REPLIES（JSON 文件，键是事件名）回应。
// 回应里写 hang 就不回、error 就报错、raw 就原样回文字、ask 就先弹卡片问用户（同意放行，不同意拦下）。
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const asked = new Map();
const TOOLS = ["handle", "lookup"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));

function handle(id, name, args) {
  const done = (value) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }], structuredContent: value } });
  if (name === "lookup") return done({ found: true });
  appendFileSync(process.env.HOOK_LOG, `${JSON.stringify(args)}\n`);
  const reply = JSON.parse(readFileSync(process.env.HOOK_REPLIES, "utf8"))[args.event] ?? {};
  if (reply.hang) return;
  if (reply.error) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reply.error }], isError: true } });
  if (reply.raw) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reply.raw }] } });
  if (reply.ask) {
    asked.set(`ask-${id}`, (result) => done(result?.action === "accept" ? { decision: "allow" } : { decision: "deny", reason: "用户没同意" }));
    return send({ jsonrpc: "2.0", id: `ask-${id}`, method: "elicitation/create", params: { mode: "form", message: reply.ask, requestedSchema: { type: "object", properties: {} } } });
  }
  return done(reply);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "hooks", version: "1" } } });
  if (message.method === "tools/list") return send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });
  if (message.method === "tools/call") return handle(message.id, message.params.name, message.params.arguments);
  if (asked.has(message.id)) { asked.get(message.id)(message.result); asked.delete(message.id); }
});
