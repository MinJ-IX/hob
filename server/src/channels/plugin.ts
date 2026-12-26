// 插件带来的渠道。plugin.json 的 extensions["com.hob.plugins"].channel 写要填什么、平台会什么；
// 收发是插件自己 MCP 服务里标了 _meta["hob/channel"] 的工具，每次调用都带上线路（凭据、上次存的状态），插件不用自己存。
// 收消息两种办法：平台推到网址上的，Hob 收到请求再叫 webhook 工具，插件平时不用运行；
// 只能自己连出去收的，用 start 工具开始，之后用 notifications/hob/channel 推给 Hob。
import { Readable } from "node:stream";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import type { PluginHost } from "../plugin-host.ts";
import { PlatformError } from "./net.ts";
import type { ChannelCapabilities, ChannelConfigField, ChannelConnection, ChannelFile, ChannelInbound, ChannelLineContext, ChannelLoginStep, ChannelMessage, ChannelPlatform, ChannelStatus, ChannelWebhookRequest, ChatRef } from "./types.ts";

export interface ChannelDeclaration {
  name?: string;
  icon?: true;
  /** 点开就能配对的网址，{bot} 换成机器人名（去掉开头的 @），{code} 换成配对码 */
  pairingUrl?: string;
  /** 要填的东西怎么弄到（Markdown） */
  setup?: string;
  config: ChannelConfigField[];
  capabilities: ChannelCapabilities;
}

const ROLES = ["test", "send", "draft", "edit", "notice", "download", "webhook", "start", "stop", "typing", "react", "ensure-chat", "thread", "commands", "profile", "login-start", "login-poll", "login-submit", "login-cancel"] as const;
type Role = (typeof ROLES)[number];

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 读清单里的 channel；没写返回 undefined，写得不对抛出原因。 */
export function channelDeclaration(manifest: unknown): ChannelDeclaration | undefined {
  const extensions = isRecord(manifest) ? manifest.extensions : undefined;
  const hob = isRecord(extensions) ? extensions["com.hob.plugins"] : undefined;
  const { channel, icon } = isRecord(hob) ? hob : {};
  if (channel === undefined) return undefined;
  if (!isRecord(channel)) throw new Error("channel 必须是对象");
  const { capabilities, config = [], name, pairingUrl, setup } = channel;
  if (!isRecord(capabilities) || !Number.isInteger(capabilities.maxText) || (capabilities.maxText as number) < 20) throw new Error("channel.capabilities.maxText 必须是不小于 20 的整数：一条消息最多多少字");
  if (capabilities.buttons !== undefined && !(isRecord(capabilities.buttons) && Number.isInteger(capabilities.buttons.perRow) && Number.isInteger(capabilities.buttons.max))) throw new Error("channel.capabilities.buttons 要写 perRow（一行几个）和 max（一条消息最多几个）");
  if (capabilities.fields !== undefined && !(isRecord(capabilities.fields) && Array.isArray(capabilities.fields.kinds) && Number.isInteger(capabilities.fields.max))) throw new Error("channel.capabilities.fields 要写 kinds（哪些种类）和 max（一条消息最多几个）");
  if (!Array.isArray(config) || !config.every((field) => isRecord(field) && typeof field.key === "string" && typeof field.title === "string")) throw new Error("channel.config 必须是数组，每项至少有 key 和 title");
  if (pairingUrl !== undefined && !(typeof pairingUrl === "string" && /^https?:\/\/.*\{code\}/.test(pairingUrl))) throw new Error("channel.pairingUrl 要以 http:// 或 https:// 开头，并且带 {code}");
  return { ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}), ...(typeof icon === "string" ? { icon: true } : {}), ...(typeof pairingUrl === "string" ? { pairingUrl } : {}), ...(typeof setup === "string" ? { setup } : {}), config: config as unknown as ChannelConfigField[], capabilities: capabilities as unknown as ChannelCapabilities };
}

/** 文件内容走 JSON：发出去写成 base64，收回来还原。 */
const encode = (value: unknown): unknown =>
  value instanceof Uint8Array ? Buffer.from(value).toString("base64")
  : Array.isArray(value) ? value.map(encode)
  : isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, encode(item)]))
  : value;

function readResult(result: CallToolResult): Record<string, unknown> {
  const text = result.content.find((item) => item.type === "text");
  const said = text && text.type === "text" ? text.text.trim() : "";
  if (result.isError) throw new Error(said || "插件没有说明原因");
  if (isRecord(result.structuredContent)) return result.structuredContent;
  if (!said) return {};
  let value: unknown;
  try { value = JSON.parse(said); } catch { throw new Error(`返回的不是 JSON：${said.slice(0, 120)}`); }
  if (!isRecord(value)) throw new Error("返回的必须是对象");
  return value;
}

/** 插件交来的事件先核对形状：少了必要的字段就不收，并说清缺什么。 */
function readEvent(event: unknown): ChannelInbound {
  if (!isRecord(event) || !isRecord(event.chat) || typeof event.chat.chatId !== "string") throw new Error("事件要有 chat.chatId");
  if (event.kind === "thread") return event as unknown as ChannelInbound;
  if (!isRecord(event.from) || typeof event.from.userId !== "string") throw new Error("事件要有 from.userId：谁发的");
  if (typeof event.messageId !== "string") throw new Error("事件要有 messageId");
  if (event.kind === "message") return { ...event, text: typeof event.text === "string" ? event.text : "", private: event.private === true } as unknown as ChannelInbound;
  if (event.kind === "action" && typeof event.token === "string") return event as unknown as ChannelInbound;
  throw new Error("事件的 kind 只能是 message、action（要带 token）或 thread");
}

export function pluginChannel(host: PluginHost, pluginId: string, declaration: ChannelDeclaration): ChannelPlatform {
  const tool = (role: Role): { service: string; name: string } | undefined => {
    for (const state of host.states(pluginId)) {
      const found = state.tools.find((item) => (item._meta as Record<string, unknown> | undefined)?.["hob/channel"] === role);
      if (found) return { service: state.name, name: found.name };
    }
    return undefined;
  };
  const call = async (role: Role, args: Record<string, unknown>, secrets: Record<string, string> = {}): Promise<Record<string, unknown>> => {
    const target = tool(role);
    if (!target) throw new Error(`插件没有提供 ${role} 工具（在工具的 _meta["hob/channel"] 里写 "${role}"）`);
    try {
      return readResult(await host.call(pluginId, target.service, target.name, encode(args) as Record<string, unknown>));
    } catch (error) {
      // 报错会显示在线路状态里，凭据不能跟着出去
      let message = error instanceof Error ? error.message : String(error);
      for (const secret of Object.values(secrets)) if (secret.length >= 6) message = message.replaceAll(secret, "••••••");
      throw new Error(message);
    }
  };
  /** 有这个工具才有这个方法，Hob 靠方法在不在判断平台会不会；插件随时会断开、更新，所以每次用到时现看 */
  const when = <T>(role: Role, method: T): T | undefined => (tool(role) ? method : undefined);

  return {
    id: pluginId,
    name: declaration.name ?? host.displayName(pluginId),
    config: declaration.config,
    ...(declaration.setup ? { setup: declaration.setup } : {}),
    capabilities: declaration.capabilities,
    ...(declaration.icon ? { icon: true } : {}),
    pairingUrl: (botName, code) => declaration.pairingUrl?.replace("{bot}", encodeURIComponent(botName.replace(/^@/, ""))).replace("{code}", encodeURIComponent(code)),
    test: async (values) => {
      try {
        if (!tool("test")) return { ok: true, botName: host.displayName(pluginId) };
        const result = await call("test", { values }, values);
        return typeof result.error === "string" ? { ok: false, error: result.error } : { ok: true, botName: String(result.botName ?? host.displayName(pluginId)), ...(Array.isArray(result.notes) ? { notes: result.notes.map(String) } : {}) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    get login() {
      return when("login-start", {
        start: async (line) => {
          const result = await call("login-start", { line }, line.secrets);
          return { sessionId: String(result.sessionId), step: result.step as ChannelLoginStep };
        },
        poll: async (sessionId) => (await call("login-poll", { sessionId })).step as ChannelLoginStep,
        ...(tool("login-submit") ? { submit: async (sessionId: string, values: Record<string, string>) => (await call("login-submit", { sessionId, values }, values)).step as ChannelLoginStep } : {}),
        ...(tool("login-cancel") ? { cancel: async (sessionId: string) => { await call("login-cancel", { sessionId }); } } : {}),
      } satisfies ChannelPlatform["login"]);
    },
    connect: (line) => connect(line),
  };

  function connect(line: ChannelLineContext): ChannelConnection {
    const context = () => ({ id: line.id, config: line.config, secrets: line.secrets, state: line.state, ...(line.webhookUrl ? { webhookUrl: line.webhookUrl } : {}) });
    /** 任何一次返回、推送都可以带 events（收到的）、state（要记的）、status（线路状态） */
    const absorb = (value: Record<string, unknown>) => {
      if (isRecord(value.state)) line.saveState(value.state);
      if (isRecord(value.status)) line.status(value.status as unknown as ChannelStatus);
      for (const event of Array.isArray(value.events) ? value.events : []) line.inbound(readEvent(event));
    };
    const run = async (role: Role, args: Record<string, unknown> = {}) => {
      const result = await call(role, { line: context(), ...args }, line.secrets);
      absorb(result);
      return result;
    };
    let ready = false, beginning = false;
    const begin = async () => {
      beginning = true;
      line.status({ state: "connecting" });
      try {
        ready = Boolean(tool("send"));
        if (!ready) throw new Error(host.states(pluginId).find((state) => state.error)?.error ?? "插件还没启动好。");
        const result = tool("start") ? await run("start") : {};
        if (!isRecord(result.status)) line.status({ state: "online" });
      } catch (error) {
        line.status({ state: "error", detail: error instanceof Error ? error.message : String(error) });
      } finally {
        beginning = false;
      }
    };
    let stop: (() => void) | undefined;
    const optional = <A extends unknown[]>(role: Role, args: (...given: A) => Record<string, unknown>) => when(role, async (...given: A) => { await run(role, args(...given)); });
    const thread = (action: string) => optional("thread", (chat: { chatId: string; threadId?: string }, title?: string) => ({ action, chat, title }));
    return {
      start: async () => {
        // 插件刚启动好，或者进程断了又连上以后，要（重新）开始收
        stop = host.onChannel(pluginId, (event) => {
          if (event === "connected") { if (!beginning && (!ready || tool("start"))) void begin(); return; }
          if (event.line !== line.id) return;
          try { absorb(event); } catch (error) { line.status({ state: "error", detail: error instanceof Error ? error.message : String(error) }); }
        });
        await begin();
      },
      stop: async () => {
        stop?.();
        stop = undefined;
        if (tool("stop")) await run("stop").catch(() => {});
      },
      send: async (message) => {
        const { id, later } = await run("send", { message });
        if (typeof later === "string") throw new PlatformError(0, later, later, true);
        return { id: String(id ?? "") };
      },
      get edit() { return optional("edit", (id: string, message: ChannelMessage) => ({ id, message })); },
      get draft() {
        return when("draft", async (id: string, message?: ChannelMessage, messageId?: string) => {
          const result = await run("draft", { id, message, messageId });
          return result.shown === false ? false : typeof result.id === "string" ? { id: result.id } : undefined;
        });
      },
      get notice() { return optional("notice", (callbackId: string, text: string) => ({ callbackId, text })); },
      get typing() { return optional("typing", (chat: ChatRef) => ({ chat })); },
      get react() { return optional("react", (id: string, emoji: string) => ({ id, emoji })); },
      get download() {
        return when("download", async (ref: string) => {
          const { data } = await run("download", { ref });
          return Readable.from([Buffer.from(String(data ?? ""), "base64")]);
        });
      },
      get webhook() {
        return when("webhook", async (request: ChannelWebhookRequest) => {
          const { status, headers, body } = await run("webhook", { request });
          return { status: Number(status ?? 200), ...(isRecord(headers) ? { headers: headers as Record<string, string> } : {}), ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) };
        });
      },
      get ensureChat() { return when("ensure-chat", async (request: Parameters<NonNullable<ChannelConnection["ensureChat"]>>[0]) => String((await run("ensure-chat", { request })).chatId)); },
      get createThread() { return when("thread", async (chatId: string, title: string) => String((await run("thread", { action: "create", chat: { chatId }, title })).threadId)); },
      get renameThread() { return thread("rename"); },
      get closeThread() { return thread("close"); },
      get reopenThread() { return thread("reopen"); },
      get setCommands() { return optional("commands", (chatId: string | null, commands: { name: string; description: string }[]) => ({ chatId, commands })); },
      get setProfile() { return optional("profile", (profile: { name: string }) => ({ profile })); },
    };
  }
}
