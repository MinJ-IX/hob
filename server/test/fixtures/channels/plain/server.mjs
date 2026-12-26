// 示例：只有文字的平台。没有网址可推，插件自己连着服务器收消息，收到哪一条记在线路状态里。
import { serve } from "../mcp.mjs";

const request = async (line, path, body) => {
  const response = await fetch(`${line.config.api}${path}`, { method: body ? "POST" : "GET", headers: { authorization: line.secrets.token }, body: body && JSON.stringify(body) });
  if (!response.ok) throw new Error(`服务器返回 ${response.status}：${await response.text()}（令牌 ${line.secrets.token}）`);
  return response.json();
};
const running = new Map();

const push = serve({
  test: async ({ values }) => ({ botName: (await request({ config: values, secrets: values }, "/me")).name }),
  send: async ({ line, message }) => request(line, "/send", { to: message.chat.chatId, text: message.text }),
  stop: async ({ line }) => { running.delete(line.id); },
  start: async ({ line }) => {
    const { name } = await request(line, "/me"), turn = Symbol();
    running.set(line.id, turn);
    let after = line.state.after ?? 0;
    void (async () => {
      while (running.get(line.id) === turn) {
        try {
          for (const item of await request(line, `/updates?after=${after}`)) {
            after = item.id;
            push({ line: line.id, state: { after }, events: [{ kind: "message", chat: { chatId: item.from }, private: true, from: { userId: item.from }, messageId: String(item.id), text: item.text }] });
            if (item.text === "断电") process.exit(1);
          }
        } catch (error) {
          push({ line: line.id, status: { state: "error", detail: error.message } });
          await new Promise((done) => setTimeout(done, 1000));
        }
      }
    })();
    return { status: { state: "online", botName: name } };
  },
});
