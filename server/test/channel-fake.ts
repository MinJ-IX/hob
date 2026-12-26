// 一个只在内存里的聊天平台：发来什么、按了哪个按钮由测试说，发出去的消息都记着。
import { PlatformError } from "../src/channels/net.ts";
import { pluginChannel } from "../src/channels/plugin.ts";
import type { PluginHost } from "../src/plugin-host.ts";
import type { ChannelCapabilities, ChannelConnection, ChannelInbound, ChannelLineContext, ChannelMessage, ChannelPlatform } from "../src/channels/types.ts";

export const ME = { userId: "u-1", name: "小满" };
const HOME = { chatId: "chat-1" };

/** 能点按钮、能改消息、能发图片文件的常见平台。 */
export const FULL: ChannelCapabilities = { maxText: 4000, format: "markdown", images: true, caption: 1024, files: true, edit: true, buttons: { perRow: 3, max: 30 }, blocks: ["list", "code"] };
/** 只会收发文字。 */
export const PLAIN: ChannelCapabilities = { maxText: 300 };

export interface Sent extends ChannelMessage {
  id: string;
}

/** 把一个平台放到插件通道后面：每次收发都变成 JSON，对面只有标了角色的工具，和真装了插件一样。 */
function asPlugin(platform: ChannelPlatform, roles: string[]): ChannelPlatform {
  const lines = new Map<string, ChannelConnection>();
  let listeners: ((event: Record<string, unknown>) => void)[] = [];
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? {}));
  const tools: Record<string, (args: any, conn: ChannelConnection) => unknown> = {
    test: async ({ values }) => { const result = await platform.test(values); return result.ok ? { botName: result.botName } : { error: result.error }; },
    start: async ({ line }) => {
      const tell = (event: Record<string, unknown>) => { for (const listener of listeners) listener(wire({ line: line.id, ...event })); };
      const conn = platform.connect({ ...line, saveState: (state) => tell({ state }), inbound: (event) => tell({ events: [event] }), status: (status) => tell({ status }) });
      lines.set(line.id, conn);
      await conn.start();
      return { status: { state: "online", botName: "纸鹤机器人" } };
    },
    stop: (_args, conn) => conn.stop(),
    send: ({ message }, conn) => conn.send(message).catch((error) => { if (error instanceof PlatformError && error.later) return { later: error.message }; throw error; }),
    draft: async ({ id, message, messageId }, conn) => { const shown = await conn.draft!(id, message, messageId); return shown === false ? { shown } : shown; },
    edit: ({ id, message }, conn) => conn.edit!(id, message),
    notice: ({ callbackId, text }, conn) => conn.notice!(callbackId, text),
    typing: ({ chat }, conn) => conn.typing!(chat),
    react: ({ id, emoji }, conn) => conn.react!(id, emoji),
  };
  const host = {
    states: () => [{ name: "chat", tools: ["test", "start", "stop", "send", "notice", "typing", ...roles].map((role) => ({ name: role, _meta: { "hob/channel": role } })) }],
    call: async (_plugin: string, _service: string, role: string, args: { line?: { id: string } }) => {
      try { return { content: [], structuredContent: wire(await tools[role]!(wire(args), lines.get(args.line?.id ?? "")!)) }; } catch (error) { return { isError: true, content: [{ type: "text", text: (error as Error).message }] }; }
    },
    onChannel: (_plugin: string, listener: (event: Record<string, unknown>) => void) => { listeners.push(listener); return () => { listeners = listeners.filter((item) => item !== listener); }; },
    displayName: () => platform.name,
  };
  return pluginChannel(host as unknown as PluginHost, platform.id, { name: platform.name, config: [...platform.config], capabilities: platform.capabilities });
}

export function fakePlatform(capabilities: ChannelCapabilities, more: { connection?: Partial<ChannelConnection>; platform?: Partial<ChannelPlatform>; plugin?: boolean } = {}) {
  const sent: Sent[] = [], notices: (string | undefined)[] = [], typing: string[] = [];
  let line: ChannelLineContext | undefined, count = 0;
  const fake = {
    sent, notices, typing,
    /** 设了就发不出去 */
    broken: undefined as string | undefined,
    /** 只让机器人回话的平台：还能发几条，用完了要等用户开口 */
    quota: Infinity,
    connects: 0,
    get line() { return line!; },
    /** 平台上现在看到的每条消息（改过的是改后的样子） */
    texts: () => sent.map((message) => message.text),
    say: (text: string, extra: Partial<Extract<ChannelInbound, { kind: "message" }>> = {}) =>
      line!.inbound({ kind: "message", chat: HOME, private: true, from: ME, messageId: `in-${++count}`, text, ...extra }),
    /** 按最近一条带这个按钮的消息；label 写开头几个字就行 */
    press: (label: string, values?: Record<string, unknown>) => {
      const message = sent.findLast((item) => item.buttons?.flat().some((button) => button.label.startsWith(label)));
      const button = message?.buttons!.flat().find((item) => item.label.startsWith(label));
      if (!button?.token) throw new Error(`没有「${label}」这个按钮：${sent.at(-1)?.buttons?.flat().map((item) => item.label).join(" / ")}`);
      line!.inbound({ kind: "action", chat: message!.chat, from: ME, messageId: message!.id, token: button.token, ...(values ? { values } : {}), callbackId: `cb-${++count}` });
    },
    platform: {
      id: "fake", name: "纸鹤",
      config: [{ key: "server", title: "服务器" }, { key: "token", title: "令牌", sensitive: true, required: true }],
      capabilities,
      test: async (values) => (values.token === "good-token" ? { ok: true, botName: "纸鹤机器人" } : { ok: false, error: `令牌 ${values.token} 不对` }),
      connect: (context) => {
        line = context;
        fake.connects += 1;
        return {
          start: async () => context.status({ state: "online", botName: "纸鹤机器人" }),
          stop: async () => {},
          send: async (message) => {
            if (fake.broken) throw new Error(fake.broken);
            if (fake.quota <= 0) throw new PlatformError(1, "quota", "你先说句话", true);
            fake.quota -= 1;
            const id = `out-${sent.length + 1}`;
            sent.push({ ...message, id });
            return { id };
          },
          ...(capabilities.edit ? { edit: async (id, message) => { if (fake.broken) throw new Error(fake.broken); Object.assign(sent.find((item) => item.id === id)!, { buttons: undefined, ...message }); } } : {}),
          notice: async (_callback, text) => { notices.push(text); },
          typing: async (chat) => { typing.push(chat.threadId ?? chat.chatId); },
          ...more.connection,
        };
      },
      ...more.platform,
    } as ChannelPlatform,
  };
  if (more.plugin) fake.platform = asPlugin(fake.platform, [...(capabilities.edit ? ["edit"] : []), ...Object.keys(more.connection ?? {})]);
  return fake;
}
