// Telegram。发出去的是普通消息，基本排版用它的 HTML 写法；表格和只看的卡片 Hob 已经画成图了。
// 收消息用长轮询，家里没有公网地址也能用。协议见 https://core.telegram.org/bots/api（照 10.5 写的）。
import { setTimeout as sleep } from "node:timers/promises";
import type { ApiMethods, ApiResponse, InlineKeyboardButton, Message, Opts, ReactionTypeEmoji, Update, BotFullInfo } from "@grammyjs/types";
import { t } from "../../../shared/i18n.ts";
import { bullet, indent } from "./blocks.ts";
import { bodyOf, PlatformError, request, stayConnected } from "./net.ts";
import type { ChannelBlock, ChannelButton, ChannelFile, ChannelInbound, ChannelPlatform, ChannelSpan, ChatRef } from "./types.ts";

type Api = ApiMethods<ChannelFile>;

/** 图片超过这么大只能当文件发 */
const MAX_PHOTO = 10_000_000;
/** 别人能发给机器人的文件可以更大，但机器人最多取回这么多 */
const MAX_DOWNLOAD = 20 * 1024 * 1024;
/** 边写边显示的那一次最多等这么久：排在后面的正式消息在等 */
const DRAFT_MS = 10_000;
/** 别的程序也在收同一个机器人的消息：两边轮流收到，不是每次都报错，所以这么久没再撞上才当它停了 */
const CLASH = 409, CLASH_MS = 10 * 60_000;

function explain(code: number, description: string): string {
  if (code === 401 || code === 404) return t("令牌无效，请在 @BotFather 中核对。");
  if (code === 403 && /blocked/i.test(description)) return t("该机器人已在 Telegram 中被停用，请打开与其的聊天并重新启用。");
  if (code === CLASH) return t("另一个程序也在使用该机器人接收消息，部分消息不会送达 Hob。请停用该程序，或为 Hob 单独创建机器人。");
  return t("Telegram 返回 {code}：{reason}", { code, reason: description });
}

function client(root: string, token: string) {
  return async <M extends keyof Api>(method: M, args: Opts<ChannelFile>[M], signal?: AbortSignal): Promise<ReturnType<Api[M]>> => {
    // 要上传的文件不管在哪一层，都换成 attach:// 另外附上
    const files: ChannelFile[] = [];
    const json = JSON.stringify(args, (_key, value) => (value?.data instanceof Uint8Array ? `attach://f${files.push(value) - 1}` : value));
    const form = new FormData();
    if (files.length) for (const [key, value] of Object.entries(JSON.parse(json))) form.append(key, typeof value === "string" ? value : JSON.stringify(value));
    files.forEach((file, index) => form.append(`f${index}`, new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.mime }), file.name));
    for (let tries = 0; ; tries += 1) {
      const response = await request("Telegram", `${root}/bot${token}/${method}`, {
        method: "POST", signal, timeout: files.length ? 600_000 : 90_000, repeat: !/^(send(?!ChatAction)|create)/.test(method),
        ...(files.length ? { body: form } : { body: json, headers: { "content-type": "application/json" } }),
      });
      const reply = await response.json().catch(() => ({ ok: false, error_code: response.status, description: response.statusText })) as ApiResponse<ReturnType<Api[M]>>;
      if (reply.ok) return reply.result;
      const wait = reply.parameters?.retry_after;
      if (!wait || wait > 30 || tries >= 3) throw new PlatformError(reply.error_code, reply.description, explain(reply.error_code, reply.description));
      await sleep(wait * 1000, undefined, { signal });
    }
  };
}

// ---------- 发 ----------

const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const words = (spans: readonly ChannelSpan[]): string => spans.map(({ text, href, bold, italic, strike, code }) => {
  let out = escape(text);
  // 代码里不能再有别的样式
  if (code) out = `<code>${out}</code>`;
  else {
    if (strike) out = `<s>${out}</s>`;
    if (italic) out = `<i>${out}</i>`;
    if (bold) out = `<b>${out}</b>`;
  }
  // 邮箱、电话的链接 Telegram 会去掉：写出来，它自己认得
  const [, address] = /^(?:mailto|tel):(.*)/i.exec(href ?? "") ?? [];
  if (address) return text.includes(address) ? out : `${out} ${escape(address)}`;
  return href ? `<a href="${escape(href)}">${out}</a>` : out;
}).join("");

/** 普通消息：只用粗体、列表、代码、引用、链接。inside：已经在引用里，引用不能再套引用 */
function html(blocks: readonly ChannelBlock[], between = "\n\n", inside = false): string {
  return blocks.map((block): string => {
    switch (block.type) {
      case "text": return block.role === "heading" ? `<b>${words(block.spans)}</b>` : words(block.spans);
      case "list": return block.items.map((item, index) => indent(html(item.blocks, "\n", inside), block.start === undefined ? bullet(item) : `${block.start + index}. `)).join("\n");
      case "code": return `<pre><code${block.language ? ` class="language-${escape(block.language)}"` : ""}>${escape(block.text)}</code></pre>`;
      case "quote": return inside ? html(block.blocks, "\n", inside) : `<blockquote>${html(block.blocks, "\n", true)}</blockquote>`;
      default: throw new Error(`Telegram 不画 ${block.type}`); // 没声明会画，Hob 不会发来
    }
  }).filter(Boolean).join(between);
}

const isPhoto = (file: ChannelFile): boolean => /^image\/(png|jpe?g|webp)$/.test(file.mime) && file.data.length <= MAX_PHOTO;

/** 图片当照片发。有的 Telegram 不肯当照片收（太长、太扁、格式少见），那就当文件发。 */
async function asPhoto<T>(file: ChannelFile, run: (type: "photo" | "document") => Promise<T>): Promise<T> {
  if (!isPhoto(file)) return run("document");
  try {
    return await run("photo");
  } catch (error) {
    if (!(error instanceof PlatformError) || !/photo|image/i.test(error.reason)) throw error;
    return run("document");
  }
}

const keyboard = (rows: ChannelButton[][] | undefined, chat: ChatRef) => ({
  inline_keyboard: (rows ?? []).map((row) => row.map(({ label: text, token, url, page, style }): InlineKeyboardButton => ({
    text, ...(style ? { style } : {}),
    // 在 Telegram 里直接打开网页只有私聊能用（私聊的编号是正数），而且要 https
    ...(url ? (page && url.startsWith("https:") && !chat.chatId.startsWith("-") ? { web_app: { url } } : { url }) : { callback_data: token! }),
  } as InlineKeyboardButton))),
});

// ---------- 收 ----------

// 消息编号只在一个聊天里不重复，带上聊天编号
const messageId = (chatId: number | string, id: number): string => `${chatId}/${id}`;
const numberOf = (id: string): number => Number(id.split("/").at(-1));

function filesOf(message: Message) {
  const { photo, document, voice, audio, video, video_note } = message;
  const file = photo?.at(-1) ?? document ?? voice ?? audio ?? video ?? video_note;
  if (!file) return undefined;
  const mime = "mime_type" in file ? file.mime_type : undefined;
  return [{
    ref: file.file_id,
    name: ("file_name" in file && file.file_name) || (photo ? "photo.jpg" : voice ? "voice.ogg" : audio ? "audio.mp3" : "video.mp4"),
    ...(mime ? { mime } : {}), ...(file.file_size ? { size: file.file_size } : {}),
  }];
}

/** 转发来的富消息没有现成的文字，把里面的字挑出来。 */
function wordsIn(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(wordsIn).join(value.some((item) => item?.type && item.blocks) ? "\n" : "");
  if (!value || typeof value !== "object") return "";
  const { text, summary, blocks, items, cells } = value as Record<string, unknown>;
  return [text, summary].map(wordsIn).join("") + [blocks, items, cells].filter(Array.isArray).map((list) => list.map(wordsIn).join("\n")).join("\n");
}

function readMessage(message: Message, me: BotFullInfo): ChannelInbound | undefined {
  const { from, reply_to_message: reply, message_thread_id: thread } = message, chatId = String(message.chat.id), isPrivate = message.chat.type === "private";
  if (!from) return undefined;
  const user = { userId: String(from.id), name: [from.first_name, from.last_name].filter(Boolean).join(" ") };
  const topic = (action: "created" | "renamed" | "closed" | "reopened", title?: string): ChannelInbound => ({ kind: "thread", chat: { chatId, ...(thread ? { threadId: String(thread) } : {}) }, action, ...(title ? { title } : {}), from: user });
  // 直接打字开出来的串，名字是 Telegram 随手取的，让 Hob 自己起
  if (message.forum_topic_created) return topic("created", message.forum_topic_created.is_name_implicit ? undefined : message.forum_topic_created.name);
  if (message.forum_topic_edited) return topic("renamed", message.forum_topic_edited.name);
  if (message.forum_topic_closed) return topic("closed");
  if (message.forum_topic_reopened) return topic("reopened");

  const files = filesOf(message);
  let text = message.text ?? message.caption ?? (message.rich_message ? wordsIn(message.rich_message.blocks) : undefined) ?? message.sticker?.emoji ?? (message.location ? `${message.location.latitude}, ${message.location.longitude}` : "");
  if (!isPrivate) {
    // 群里只理点了名的、回复它的和命令
    const name = new RegExp(`@${me.username}\\b`, "gi");
    if (!name.test(text) && reply?.from?.id !== me.id && !text.startsWith("/")) return undefined;
    if (!text.startsWith("/")) text = text.replace(name, "").trim();
  }
  if (!text && !files) return undefined;
  // 串里的每条消息都自动「回复」着开头那条，那不是用户回的
  const replied = reply && reply.message_id !== thread && !reply.forum_topic_created ? messageId(chatId, reply.message_id) : undefined;
  return {
    kind: "message", chat: { chatId, ...(message.is_topic_message && thread ? { threadId: String(thread) } : {}) }, private: isPrivate, from: user,
    messageId: messageId(chatId, message.message_id), text, ...(files ? { files } : {}), ...(replied ? { replyTo: replied } : {}),
  };
}

function readUpdates(updates: readonly Update[], me: BotFullInfo): ChannelInbound[] {
  const out: ChannelInbound[] = [];
  let album: string | undefined;
  for (const { message, callback_query: press } of updates) {
    if (press?.message && press.data) {
      const { chat, message_id: id } = press.message, thread = "is_topic_message" in press.message && press.message.is_topic_message ? press.message.message_thread_id : undefined;
      out.push({ kind: "action", chat: { chatId: String(chat.id), ...(thread ? { threadId: String(thread) } : {}) }, from: { userId: String(press.from.id) }, messageId: messageId(chat.id, id), token: press.data, callbackId: press.id });
    }
    const event = message && readMessage(message, me), last = out.at(-1);
    // 一次发的几张图是分开来的几条，合成一条
    // ponytail: 只合同一批收到的；隔了一批才到的当成另一条消息，要更准得等上一两秒
    if (album && message?.media_group_id === album && event?.kind === "message" && last?.kind === "message") {
      (last.files ??= []).push(...event.files ?? []);
      last.text ||= event.text;
    } else if (event) out.push(event);
    album = message?.media_group_id;
  }
  return out;
}

// ---------- 平台 ----------

/** root 只给测试换成假服务器。 */
export function telegramPlatform(root = "https://api.telegram.org"): ChannelPlatform {
  return {
    id: "telegram",
    name: "Telegram",
    get config() { return [{ key: "token", title: t("机器人令牌"), description: t("@BotFather 回复中的完整字符串，形如 123456789:AAH…"), sensitive: true, required: true }]; },
    get setup() {
      return t("1. 在 Telegram 中打开 [@BotFather](https://t.me/BotFather)（Telegram 官方用于创建机器人的账号），发送 `/newbot`。\n2. 按提示依次填写机器人的名称和用户名。名称不限；用户名须为英文，并以 `bot` 结尾，例如 `my_helper_bot`。\n3. 创建完成后会收到一串令牌，请完整复制并填写到下方。\n\n请为 Hob 单独创建机器人。同一个机器人连接多个程序时，每条消息只会送达其中一个。");
    },
    capabilities: {
      maxText: 4096, blocks: ["list", "code", "quote"], images: true, imageRatio: 1.5, caption: 1024, files: true, maxFile: 50_000_000,
      buttons: { perRow: 3, max: 100 }, edit: true, threads: true, silent: true, commandsMenu: true,
    },
    test: async ({ token = "" }) => {
      try {
        const call = client(root, token.trim()), { username } = await call("getMe", {}), { url } = await call("getWebhookInfo", {});
        return { ok: true, botName: `@${username}`, ...(url ? { notes: [t("该机器人当前已连接其他程序（{host}）。连接 Hob 后，该程序将无法接收消息。", { host: new URL(url).host })] } : {}) };
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    },
    pairingUrl: (botName, code) => `https://t.me/${botName.replace(/^@/, "")}?start=${code}`,
    connect(line) {
      const token = (line.secrets.token ?? "").trim(), call = client(root, token), closing = new AbortController();
      let me: BotFullInfo | undefined, receiving: Promise<void> | undefined, clash = 0;

      const online = (notes: string[] = []) => line.status({ state: "online", botName: `@${me!.username}`, notes: clash ? [...notes, explain(CLASH, "")] : notes, capabilities: { threads: me!.has_topics_enabled } });

      const receive = async (alive: () => void) => {
        const { signal } = closing;
        if (!me) {
          me = await call("getMe", {}, signal);
          // 这个机器人以前要是接过别的程序，推送开着就收不到
          await call("deleteWebhook", {}, signal);
        }
        // 头一次不等，马上回：真的收得到才算连好
        for (let timeout = 0; ; timeout = 30) {
          const updates = await call("getUpdates", { offset: Number(line.state.offset ?? 0), timeout, allowed_updates: ["message", "callback_query"] }, signal);
          alive();
          if (clash && Date.now() - clash > CLASH_MS) { clash = 0; online(); }
          for (const event of readUpdates(updates, me)) line.inbound(event);
          if (updates.length) line.saveState({ offset: updates.at(-1)!.update_id + 1 });
        }
      };

      const where = ({ chatId, threadId }: ChatRef) => ({ chat_id: chatId, ...(threadId ? { message_thread_id: Number(threadId) } : {}) });
      return {
        start: async () => {
          receiving = stayConnected(closing.signal, receive, (error) => {
            if (error instanceof PlatformError && error.code === CLASH) clash = Date.now();
            if (error) line.status({ state: "error", detail: error.message }); else online();
          });
        },
        stop: async () => { closing.abort(); await receiving; },
        send: async ({ chat, blocks, file, buttons, silent, replyTo }) => {
          const common = {
            ...where(chat), parse_mode: "HTML" as const, ...(silent ? { disable_notification: true } : {}), ...(buttons ? { reply_markup: keyboard(buttons, chat) } : {}),
            ...(replyTo ? { reply_parameters: { message_id: numberOf(replyTo), allow_sending_without_reply: true } } : {}),
          };
          const text = html(blocks);
          const sending: Promise<{ message_id: number }> = file
            ? asPhoto<{ message_id: number }>(file, (type) => (type === "photo" ? call("sendPhoto", { ...common, caption: text, photo: file }) : call("sendDocument", { ...common, caption: text, document: file })))
            : call("sendMessage", { ...common, text, link_preview_options: { is_disabled: true } });
          const sent = await sending.catch((error) => {
            // 串在 Telegram 里删掉了不会来通知，发的时候才知道
            if (chat.threadId && error instanceof PlatformError && /thread not found|topic.?(deleted|id.?invalid)/i.test(error.reason)) line.inbound({ kind: "thread", chat, action: "deleted" });
            throw error;
          });
          return { id: messageId(chat.chatId, sent.message_id) };
        },
        // 草稿像打字一样往后长，正式的一条到了自己消失；只有私聊有。它和「正在输入」合着算，30 秒最多 40 次
        draft: async (id, message) => {
          if (!message) return undefined;
          if (message.chat.chatId.startsWith("-")) return false;
          await call("sendMessageDraft", { ...where(message.chat), chat_id: Number(message.chat.chatId), draft_id: Number(id), text: html(message.blocks), parse_mode: "HTML" }, AbortSignal.any([closing.signal, AbortSignal.timeout(DRAFT_MS)]));
          return undefined;
        },
        edit: async (id, { chat, blocks, file, buttons }) => {
          const common = { chat_id: chat.chatId, message_id: numberOf(id), reply_markup: keyboard(buttons, chat) }, text = html(blocks);
          await (file ? asPhoto(file, (type) => call("editMessageMedia", { ...common, media: { type, media: file, caption: text, parse_mode: "HTML" } }))
            : call("editMessageText", { ...common, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } }))
            .catch((error) => { if (!(error instanceof PlatformError) || !/not modified/i.test(error.reason)) throw error; });
        },
        notice: async (callbackId, text) => { await call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text: text.slice(0, 200) } : {}) }); },
        react: async (id, emoji) => {
          await call("setMessageReaction", { chat_id: id.split("/")[0]!, message_id: numberOf(id), reaction: [{ type: "emoji", emoji: emoji as ReactionTypeEmoji["emoji"] }] });
        },
        typing: async (chat) => { await call("sendChatAction", { ...where(chat), action: "typing" }); },
        download: async (ref) => {
          const { file_path: path, file_size: size = 0 } = await call("getFile", { file_id: ref }).catch((error) => { throw /too big/i.test(error.reason) ? new Error(t("Telegram 机器人只能获取 20 MB 以内的文件")) : error; });
          if (!path || size > MAX_DOWNLOAD) throw new Error(t("Telegram 机器人只能获取 20 MB 以内的文件"));
          const response = await request("Telegram", `${root}/file/bot${token}/${path}`, { timeout: 600_000, repeat: true });
          if (!response.ok) throw new Error(explain(response.status, response.statusText));
          return bodyOf(response);
        },
        // 一直用私聊；对话分话题时，把机器人的话题开关打开。不让用户自己开串：
        // 让的话，他在主界面打的每句话（命令也算）都会另开一个串，就没法和主对话说话了
        ensureChat: async ({ topics, owner }) => {
          if (topics && me && !me.has_topics_enabled) {
            try {
              await call("setMySettings", { has_topics_enabled: true, allows_users_to_create_topics: false });
              me = await call("getMe", {});
              online();
            } catch {
              online([t("话题功能未能自动启用。请在 @BotFather 中为该机器人启用话题（Threads），然后重新连接。")]);
            }
          }
          return owner.chatId;
        },
        // 私聊里的串不能关闭，Hob 里关了的话题在那边留着
        createThread: async (chatId, title) => String((await call("createForumTopic", { chat_id: chatId, name: title.slice(0, 128) })).message_thread_id),
        renameThread: async (chat, title) => { await call("editForumTopic", { chat_id: chat.chatId, message_thread_id: Number(chat.threadId), name: title.slice(0, 128) }); },
        setCommands: async (chatId, commands) => {
          await call("setMyCommands", { commands: commands.map(({ name, description }) => ({ command: name, description })), ...(chatId ? { scope: { type: "chat", chat_id: chatId } } : {}) });
        },
        setProfile: async ({ name }) => { await call("setMyName", { name: name.slice(0, 64) }); },
      };
    },
  };
}
