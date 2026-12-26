// 飞书和它的国际版 Lark。收消息、按按钮都走一条长连接（feishu-socket.ts），家里没有公网地址也能用；
// 普通消息发富文本气泡，用它的基本排版；有按钮、要填的才发成卡片。协议见 https://open.feishu.cn/document 。
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { CUSTOM_OPTION_VALUE } from "simple-intelligent-ui";
import type { CardFieldNode } from "simple-intelligent-ui/render";
import { t } from "../../../shared/i18n.ts";
import { blocksText, line as textLine, type Tint } from "./blocks.ts";
import { listen } from "./feishu-socket.ts";
import { bodyOf, PlatformError, request, stayConnected } from "./net.ts";
import type { ChannelBlock, ChannelButton, ChannelFile, ChannelInbound, ChannelLoginStep, ChannelPlatform, ChatRef } from "./types.ts";

/** 国内版和国际版是两套地址，接口一样 */
interface Host { open: string; accounts: string }
const HOSTS: Host[] = [
  { open: "https://open.feishu.cn", accounts: "https://accounts.feishu.cn" },
  { open: "https://open.larksuite.com", accounts: "https://accounts.larksuite.com" },
];
const MAX_IMAGE = 10_000_000;
/** 输入框里最多这么多字 */
const MAX_INPUT = 1000;
/** 按了按钮要在 3 秒内回话，过了就弹不出提示 */
const ANSWER_MS = 2500;
/** 边写边显示的那一次最多等这么久：排在后面的正式消息在等 */
const DRAFT_MS = 10_000;
/** 卡片里正在写的那一块 */
const WRITING = "writing";
const name = () => t("飞书");

/** 平台自己记的 */
interface State {
  appId?: string;
  open?: string;
  /** 分话题时专门建的群，和它是给谁建的 */
  group?: { id: string; user: string };
}

// ---------- 接口 ----------

const WRONG_APP = [10003, 10014];
/** 平台不让这个账号的应用调接口。凭据没错，再试也一样；飞书没有写明原因，个人账号、豆包账号常这样 */
const NOT_ALLOWED = 21001;
const NO_SCOPE = 99991672;
/** 飞书的表情有自己的名字，常用的对上；对不上的由 Hob 当消息发 */
const REACTIONS: Record<string, string> = {
  "👍": "THUMBSUP", "👎": "ThumbsDown", "❤": "HEART", "👏": "APPLAUSE", "🙏": "THANKS", "💪": "MUSCLE", "👌": "OK", "✅": "CheckMark", "❌": "CrossMark", "🎉": "PARTY",
  "🔥": "Fire", "😂": "LOL", "😄": "LAUGH", "😊": "SMILE", "👀": "GLANCE", "💯": "Hundred", "🤔": "THINKING", "😢": "CRY", "😮": "WOW", "🌹": "ROSE", "🏆": "Trophy",
};

function explain(code: number, reason: string): string {
  if (WRONG_APP.includes(code)) return t("App ID 或 App Secret 无效，请在飞书开放平台核对。");
  if (code === NOT_ALLOWED) return t("飞书限制了该账号的机器人收发消息（21001），常见于与豆包关联的个人账号。请在飞书中创建企业并切换到该企业账号，然后重新扫码。");
  if ([11205, 230006, 232025].includes(code)) return t("该应用未启用「机器人」能力。请在飞书开放平台启用，并发布新版本。");
  if (code === 230013) return t("当前账号不在该机器人的可用范围内。请在飞书开放平台添加，并发布新版本。");
  if (code === 230053) return t("该机器人已在飞书中被停用，请打开与其的聊天并重新启用。");
  if ([230027, NO_SCOPE].includes(code)) return t("机器人缺少权限。请在飞书开放平台添加，并发布新版本：{reason}", { reason });
  return t("飞书返回 {code}：{reason}", { code, reason });
}

interface CallOptions { signal?: AbortSignal; repeat?: boolean; timeout?: number; file?: boolean }

function client(open: string, appId: string, secret: string) {
  let token: Promise<string> | undefined;
  const read = async (response: Response): Promise<any> => response.json().catch(() => ({ code: response.status, msg: response.statusText }));
  const refuse = ({ code, msg = "" }: { code: number; msg?: string }): never => { throw new PlatformError(code, msg, explain(code, msg)); };
  const signIn = async (signal?: AbortSignal): Promise<string> => {
    const reply = await read(await request(name(), `${open}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST", signal, repeat: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: appId, app_secret: secret }),
    }));
    return reply.code ? refuse(reply) : reply.tenant_access_token;
  };
  /** 返回的内容在 data 里；file：要的是文件本身，返回整个响应 */
  return async <T>(method: string, path: string, body?: object, { file, ...options }: CallOptions = {}): Promise<T> => {
    for (let tries = 0, renewed = false; ; tries += 1) {
      token ??= signIn(options.signal).catch((error) => { token = undefined; throw error; });
      const response = await request(name(), `${open}/open-apis/${path}`, {
        ...options, method, headers: { authorization: `Bearer ${await token}`, ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
      });
      if (file && response.ok) return response as T;
      const reply = await read(response);
      if (!reply.code) return reply;
      // 令牌两小时一换
      if (!renewed && [99991661, 99991663, 99991664, 99991668, 99991677].includes(reply.code)) { renewed = true; token = undefined; continue; }
      const wait = Number(response.headers.get("x-ogw-ratelimit-reset")) || 1;
      if (![99991400, 230020, 232019].includes(reply.code) || wait > 30 || tries >= 3) refuse(reply);
      await sleep(wait * 1000, undefined, { signal: options.signal });
    }
  };
}
type Call = ReturnType<typeof client>;

interface Bot { app_name: string; open_id: string }
/** 机器人是谁。版本还没发布的时候问不到 */
const whoami = async (call: Call, signal?: AbortSignal): Promise<Bot> => (await call<{ bot: Bot }>("GET", "bot/v3/info", undefined, { signal, repeat: true })).bot;

/** 这个应用是哪一边的，两边挨个问。 */
async function find(hosts: readonly Host[], appId: string, secret: string, signal?: AbortSignal): Promise<{ open: string; call: Call; bot?: Bot }> {
  let refused: unknown;
  for (const { open } of hosts) {
    const call = client(open, appId, secret);
    try {
      return { open, call, bot: await whoami(call, signal) };
    } catch (error) {
      if (!(error instanceof PlatformError) || error.code === NOT_ALLOWED) throw error;
      // 凭据是对的，只是还没发布：先接上，飞书后台选「使用长连接」时要求已经连着
      if (!WRONG_APP.includes(error.code)) return { open, call };
      refused ??= error;
    }
  }
  throw refused;
}

const form = (values: Record<string, string | ChannelFile>): FormData => {
  const out = new FormData();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string") out.append(key, value);
    else out.append(key, new Blob([value.data as Uint8Array<ArrayBuffer>], { type: value.mime }), value.name);
  }
  return out;
};

/** 传一张图，返回它的编号。飞书不肯当图片收的（格式少见、太大、太长）没有编号。 */
async function uploadImage(call: Call, file: ChannelFile): Promise<string | undefined> {
  if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(file.mime) || file.data.length > MAX_IMAGE) return undefined;
  try {
    return (await call<{ data: { image_key: string } }>("POST", "im/v1/images", form({ image_type: "message", image: file }), { repeat: true, timeout: 600_000 })).data.image_key;
  } catch (error) {
    if (!(error instanceof PlatformError) || ![234011, 234039].includes(error.code)) throw error;
    return undefined;
  }
}

// ---------- 发 ----------

// 字里的特殊符号写成 &#编号;（飞书卡片只认这种）。先换成别处用不到的字，拼好 Markdown 再换回来，免得又被转一遍
const CHARS = 0xe000, IMAGES = 0xe100;
const hide = (text: string) => text.replace(/[&\\*_`~[\]|<]/g, (char) => String.fromCharCode(CHARS + char.charCodeAt(0)));

/** 图片已经传好（keys），放回它在文字里的位置；传不了的写个名字。 */
function markdown(blocks: readonly ChannelBlock[], keys: ReadonlyMap<ChannelFile, string | undefined>, tint: Tint | true): string {
  const images: string[] = [];
  const ready = JSON.parse(JSON.stringify(blocks, (_key, value) => {
    if (value?.type === "image") {
      const key = keys.get(value.file);
      return { type: "text", spans: [{ text: key ? String.fromCharCode(IMAGES + images.push(key) - 1) : t("[图片：{name}]", { name: value.alt || value.file.name }) }] };
    }
    return typeof value?.text === "string" && value.type !== "code" && !value.code ? { ...value, text: hide(value.text) } : value;
  })) as ChannelBlock[];
  return blocksText(ready, tint)
    .replace(/[\ue000-\ue0ff]/g, (char) => `&#${char.charCodeAt(0) - CHARS};`)
    .replace(/[\ue100-\uf8ff]/g, (char) => (images[char.charCodeAt(0) - IMAGES] ? `![](${images[char.charCodeAt(0) - IMAGES]})` : ""));
}

const COLORS = { success: "green", active: "blue", warning: "orange", danger: "red", neutral: "grey", note: "grey" };
const colored: Tint = (text, tone) => `<font color='${COLORS[tone]}'>${text}</font>`;
const words = (content: string) => ({ tag: "plain_text", content });

function button({ label, token, url, style, confirm }: ChannelButton, submit: boolean): object {
  return {
    tag: "button", text: words(label), type: style === "primary" ? "primary_filled" : style ?? "default",
    ...(url ? { behaviors: [{ type: "open_url", default_url: url }] } : { name: token, behaviors: [{ type: "callback", value: { token } }] }),
    ...(submit ? { form_action_type: "submit" } : {}),
    ...(confirm ? { confirm: { title: words(confirm.title || label), text: words(confirm.text || label) } } : {}),
  };
}
const row = (buttons: readonly ChannelButton[], submit = false) => ({
  tag: "column_set", flex_mode: "flow", columns: buttons.map((item) => ({ tag: "column", width: "auto", elements: [button(item, submit)] })),
});

/** 输入项的名字前面加上 f_，和按钮的分开。能自己写答案的单选，旁边多一个输入框。必填不交给飞书查：它会把「取消」这种按钮也拦住。 */
function inputs({ kind, name: key, label, value, options = [], allowCustom, placeholder, maxLength, multiline }: CardFieldNode): object[] {
  const id = `f_${key}`, said = value === undefined || value === null ? "" : String(value);
  const common = (hint: string) => ({ name: id, width: "fill", placeholder: words((placeholder || hint).slice(0, 100)) });
  const list = [...options, ...(allowCustom ? [{ label: t("自己写"), value: CUSTOM_OPTION_VALUE }] : [])];
  const choices = { options: list.map((option) => ({ text: words(option.label), value: option.value })) };
  switch (kind) {
    case "toggle": return [{ tag: "checker", name: id, checked: value === true, text: words(label) }];
    case "choice": return [
      { tag: "select_static", ...common(t("请选择")), ...choices, initial_index: list.findIndex((option) => option.value === said) + 1 },
      ...(allowCustom ? [{ tag: "input", name: `${id}__custom`, width: "fill", placeholder: words(t("选择「自己写」时，请在此输入")) }] : []),
    ];
    case "choices": return [{ tag: "multi_select_static", ...common(t("可多选")), ...choices, selected_values: Array.isArray(value) ? value.map(String) : [] }];
    case "date": return [{ tag: "date_picker", ...common(t("选择日期")), ...(said ? { initial_date: said } : {}) }];
    case "time": return [{ tag: "picker_time", ...common(t("选择时间")), ...(said ? { initial_time: said } : {}) }];
    case "datetime": return [{ tag: "picker_datetime", ...common(t("选择日期和时间")), ...(said ? { initial_datetime: said } : {}) }];
    default: return [{
      tag: "input", ...common(t("请输入")), default_value: said, max_length: Math.min(maxLength ?? MAX_INPUT, MAX_INPUT),
      ...(multiline ? { input_type: "multiline_text", rows: 3, auto_resize: true } : {}),
    }];
  }
}

/** 有按钮、要填的一条 → 卡片（JSON 2.0）。从第一个输入项往后都在表单里，按下按钮时一起交上来。 */
function card(blocks: readonly ChannelBlock[], rows: readonly ChannelButton[][], write: (blocks: ChannelBlock[]) => string): object {
  const elements: object[] = [], inside: object[] = [];
  let into = elements, run: ChannelBlock[] = [];
  const flush = () => {
    const content = write(run);
    if (content) into.push({ tag: "markdown", content });
    run = [];
  };
  const openForm = () => { if (into !== inside) { flush(); into = inside; } };
  for (const block of blocks) {
    if (block.type !== "field") { run.push(block); continue; }
    const { field } = block;
    openForm();
    if (field.kind !== "toggle") run.push({ type: "text", spans: [{ text: `${field.label}${field.unit ? `（${field.unit}）` : ""}`, bold: true }, ...(field.required ? [{ text: " *", tone: "danger" as const }] : [])] });
    if (field.hint) run.push(textLine(field.hint, "note"));
    flush();
    into.push(...inputs(field));
  }
  const submits = rows.map((items) => items.filter((item) => item.token)).filter((items) => items.length), links = rows.flat().filter((item) => item.url);
  const first = blocks.find((block) => block.type === "field");
  // 只有输入项的一条：填的要有个地方存
  if (first && !submits.length) submits.push([{ label: t("保存"), token: first.token, style: "primary" }]);
  // 按下先问一句的，飞书只对表单里的按钮管用
  if (submits.flat().some((item) => item.confirm)) openForm();
  flush();
  into.push(...submits.map((items) => row(items, into === inside)));
  if (inside.length) elements.push({ tag: "form", name: "form", elements: inside });
  if (links.length) elements.push(row(links));
  return { schema: "2.0", config: { summary: { content: blocksText(blocks).replace(/\s+/g, " ").slice(0, 100) } }, body: { elements } };
}

// ---------- 收 ----------

/** 富文本里的一段；图片和文件交给 file 记下来 */
function postText(parts: any[], file: (type: string, key: string, name: string) => void): string {
  return parts.map(({ tag, text = "", href, user_id: user, image_key: image, file_key: key, file_name: title, language = "", emoji_type: emoji }) => {
    switch (tag) {
      case "a": return !href || href === text ? text || href : `[${text}](${href})`;
      case "at": return user;
      case "img": file("image", image, "image.png"); return "";
      case "media": file("file", key, title || "video.mp4"); return "";
      case "emotion": return `[${emoji}]`;
      case "hr": return "---";
      case "code_block": return `\`\`\`${language.toLowerCase()}\n${text}\n\`\`\``;
      default: return text;
    }
  }).join("");
}

/** own：自己建的群，里面每句话都是对它说的；别的群只理点了名的。 */
function readMessage({ sender, message }: any, me: string | undefined, own: string | undefined): Extract<ChannelInbound, { kind: "message" }> | undefined {
  const { message_id: id, chat_id: chatId, chat_type: type, message_type: kind, root_id: root, parent_id: parent, thread_id: thread, mentions = [] } = message;
  const isPrivate = type === "p2p";
  if (sender.sender_type !== "user" || (!isPrivate && chatId !== own && !mentions.some((item: any) => me && item.id?.open_id === me))) return undefined;
  const content = JSON.parse(message.content), files: { ref: string; name: string }[] = [];
  const file = (type: string, key: string, name: string) => { files.push({ ref: JSON.stringify({ id, type, key, name }), name }); };
  let text = "";
  switch (kind) {
    case "text": text = content.text; break;
    case "post": text = [content.title, ...content.content.map((parts: any[]) => postText(parts, file))].filter(Boolean).join("\n"); break;
    case "image": file("image", content.image_key, "image.png"); break;
    case "file": case "audio": case "media": file("file", content.file_key, content.file_name || (kind === "audio" ? "voice.opus" : "video.mp4")); break;
    case "location": text = `${content.name} ${content.latitude}, ${content.longitude}`; break;
    // 表情包、合并转发、名片这些，机器人拿不到内容
    default: text = t("[飞书未向机器人提供该消息的内容：{kind}]", { kind });
  }
  // 点了名的地方是 @_user_1 这样的代号：自己的去掉，别人的换成名字
  text = text.replace(/@_user_\d+/g, (key) => { const who = mentions.find((item: any) => item.key === key); return !who || who.id?.open_id === me ? "" : `@${who.name}`; }).trim();
  if (!text && !files.length) return undefined;
  // 串用开头那条消息的编号记；私聊里不分串
  const threadId = thread && !isPrivate ? root || id : undefined;
  return {
    kind: "message", chat: { chatId, ...(threadId ? { threadId } : {}) }, private: isPrivate, from: { userId: sender.sender_id.open_id }, messageId: id, text,
    ...(files.length ? { files } : {}), ...(parent && parent !== threadId ? { replyTo: parent } : {}),
  };
}

/** 表单交上来的：名字去掉 f_，日期时间去掉后面的时区；没写自己的答案就当没有这一项。 */
const readForm = (given: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(given).flatMap(([key, value]) =>
  !key.startsWith("f_") || (key.endsWith("__custom") && !value) ? []
  : [[key.slice(2), typeof value === "string" ? value.replace(/^((?:\d{4}-\d\d-\d\d)? ?(?:\d\d:\d\d)?) [+-]\d{4}$/, "$1") : value]]));

// ---------- 登录 ----------

/** 扫码页面照这份给新应用开权限、订阅消息和按钮。 */
const ADDONS = {
  preset: false,
  scopes: { tenant: ["cardkit:card:write", "im:message", "im:message.p2p_msg:readonly", "im:message.group_at_msg:readonly", "im:message.group_msg", "im:resource", "im:chat"] },
  events: { items: { tenant: ["im.message.receive_v1"] } },
  callbacks: { items: ["card.action.trigger"] },
};

interface Registration { error?: string; error_description?: string; device_code?: string; verification_uri_complete?: string; interval?: number; client_id?: string; client_secret?: string; user_info?: { open_id?: string; tenant_brand?: string } }

function login(hosts: readonly Host[]): NonNullable<ChannelPlatform["login"]> {
  const sessions = new Map<string, { device: string; qrUrl: string; host: number; wait: number; appId?: string; closing: AbortController }>();
  const register = async (host: number, values: Record<string, string>, signal?: AbortSignal): Promise<Registration> => {
    // 还没扫的时候状态码是 400，原因在 error 里
    const reply = await (await request(name(), `${hosts[host]!.accounts}/oauth/v1/app/registration`, { method: "POST", body: new URLSearchParams(values), signal, repeat: true })).json().catch(() => ({ error: "bad response" }));
    return reply as Registration;
  };
  const showQr = (qrUrl: string): ChannelLoginStep => ({ kind: "qr", qrUrl, message: t("使用飞书扫码并按提示确认，将自动创建机器人。请先在飞书中切换到要使用的账号，建议使用企业账号：与豆包关联的个人账号创建的机器人，可能被飞书限制收发消息。") });
  /** 刚建好的应用要过几秒才能用 */
  const settled = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
    for (let tries = 0; tries < 6; tries += 1) {
      try { return await run(); } catch (error) {
        if (error instanceof PlatformError && error.code === NOT_ALLOWED) throw error;
        await sleep(1000);
      }
    }
    return undefined;
  };
  return {
    start: async ({ config, secrets, state }) => {
      const sessionId = randomUUID(), { appId: known, group } = state as State, { appId } = config, { secret } = secrets;
      if (appId || (secret && !known)) {
        if (!appId || !secret) return { sessionId, step: { kind: "error", message: t("App ID 和 App Secret 须同时填写；两项均留空时使用扫码方式。") } };
        const { open, bot } = await find(hosts, appId, secret);
        return { sessionId, step: { kind: "done", ...(bot ? { botName: bot.app_name } : {}), state: { appId, open, group: appId === known ? group : undefined } satisfies State } };
      }
      const { device_code: device, verification_uri_complete: page, interval = 5, error, error_description: why } = await register(0, { action: "begin", archetype: "PersonalAgent", auth_method: "client_secret", request_user_info: "open_id" });
      if (!device || !page) throw new Error(t("获取飞书二维码失败，请稍后重试：{reason}", { reason: why || error || "" }));
      const url = new URL(page);
      for (const [key, value] of Object.entries({
        from: "sdk", tp: "sdk", source: "node-sdk", name: "Hob",
        addons: gzipSync(JSON.stringify(ADDONS)).toString("base64url"),
        ...(known ? { clientID: known } : {}), // 重新登录还用原来那个机器人
      })) url.searchParams.set(key, value);
      sessions.set(sessionId, { device, qrUrl: url.href, host: 0, wait: interval, closing: new AbortController(), ...(known ? { appId: known } : {}) });
      return { sessionId, step: showQr(url.href) };
    },
    poll: async (id) => {
      const session = sessions.get(id);
      if (!session) return { kind: "error", message: t("登录已过期，请重新开始。") };
      await sleep(session.wait * 1000, undefined, { signal: session.closing.signal });
      const { error, client_id: appId, client_secret: secret, user_info: user, error_description: why } = await register(session.host, { action: "poll", device_code: session.device }, session.closing.signal)
        .catch((error): Registration => { if (session.closing.signal.aborted) throw error; return { error: "authorization_pending" }; }); // 网络断了一下：接着等
      // 扫码的是国际版的账号：去那边接着等
      if (user?.tenant_brand === "lark" && !session.host) { session.host = 1; return showQr(session.qrUrl); }
      if (error === "slow_down") session.wait += 5;
      if (error === "slow_down" || error === "authorization_pending" || (!error && !appId)) return showQr(session.qrUrl);
      sessions.delete(id);
      if (!appId || !secret) return { kind: "error", message: error === "access_denied" ? t("已在飞书中取消。") : error === "expired_token" ? t("二维码已过期，请点击「重新开始」。") : t("飞书创建机器人失败：{reason}", { reason: why || error || "" }) };
      const { open } = hosts[session.host]!, call = client(open, appId, secret);
      let bot: Bot | undefined;
      try {
        bot = await settled(() => whoami(call));
      } catch (error) {
        return { kind: "error", message: (error as Error).message };
      }
      // 发一句话，才知道和他的私聊是哪个；发不出去就让他发配对码
      const uuid = randomUUID(), hello = user?.open_id && bot ? await settled(() => call<{ data: { chat_id: string } }>("POST", "im/v1/messages?receive_id_type=open_id", { receive_id: user.open_id, msg_type: "text", content: JSON.stringify({ text: t("已连接到 Hob。") }), uuid })) : undefined;
      return {
        kind: "done", secrets: { secret }, state: { appId, open, ...(appId === session.appId ? {} : { group: undefined }) } satisfies State, ...(bot ? { botName: bot.app_name } : {}),
        ...(hello ? { owner: { userId: user!.open_id!, name: t("扫码的飞书账号"), chatId: hello.data.chat_id } } : {}),
      };
    },
    cancel: async (id) => { sessions.get(id)?.closing.abort(); sessions.delete(id); },
  };
}

// ---------- 平台 ----------

/** hosts 只给测试换成假服务器。 */
export function feishuPlatform(hosts: readonly Host[] = HOSTS): ChannelPlatform {
  return {
    id: "feishu",
    get name() { return name(); },
    get setup() {
      return [
        t("打开[飞书开放平台](https://open.feishu.cn/app)，点击「创建企业自建应用」。应用的名称和图标即机器人的名称和头像。"),
        t("进入「添加应用能力」，添加「机器人」。"),
        `${t("进入「权限管理」，点击「批量导入/导出权限」，粘贴以下全部内容，然后点击「申请开通」：")}\n\n   \`\`\`json\n   ${JSON.stringify({ scopes: { ...ADDONS.scopes, user: [] } })}\n   \`\`\`\n`,
        t("进入「凭证与基础信息」，将 App ID 和 App Secret 填写到下方，点击「下一步」。"),
        t("Hob 显示「在线」后，返回飞书并进入「事件与回调」。在「事件配置」中选择「使用长连接接收事件」并保存，添加事件「接收消息」（im.message.receive_v1）；在「回调配置」中同样选择长连接并保存，添加「卡片回传交互」（card.action.trigger）。"),
        t("进入「版本管理与发布」，点击「创建版本」，确认可用范围包含本人，然后发布。如需审批，请等待管理员通过。"),
        t("在飞书中搜索该机器人，通过私聊发送 Hob 显示的配对码。"),
      ].map((step, index) => `${index + 1}. ${step}`).join("\n");
    },
    get config() {
      return [
        { key: "appId", title: "App ID" },
        { key: "secret", title: "App Secret", sensitive: true },
      ];
    },
    capabilities: {
      maxText: 5000, maxBlocks: 100, format: "markdown", blocks: ["list", "code", "quote", "divider"],
      images: true, mixed: true, files: true, maxFile: 30_000_000, edit: true, threads: true,
      buttons: { perRow: 4, max: 20, confirm: true },
      fields: { kinds: ["choice", "choices", "toggle", "text", "number", "date", "time", "datetime"], max: 10, options: 60, prefill: MAX_INPUT },
    },
    test: async ({ appId = "", secret = "" }) => {
      try {
        return { ok: true, botName: (await find(hosts, appId.trim(), secret.trim())).bot?.app_name ?? appId.trim() };
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    },
    login: login(hosts),
    connect(line) {
      const state = () => line.state as State, closing = new AbortController(), appId = line.config.appId || state().appId || "", secret = line.secrets.secret ?? "";
      // 平时在哪一边是记着的；配置里换了应用就重新找
      const at = hosts.filter(({ open }) => state().appId === appId && state().open === open);
      let call = client(at[0]?.open ?? hosts[0]!.open, appId, secret), found: Awaited<ReturnType<typeof find>> | undefined, receiving: Promise<void> | undefined;
      /** 等着回话的按钮 */
      const waiting = new Map<string, (text?: string) => void>();
      /** 正在写的回复：一张边写边显示的卡片，写完换成定稿 */
      const writing = new Map<string, { card: string; message: string; sequence: number }>();
      /** 应用有没有「创建与更新卡片」权限；旧的机器人没有 */
      let writes = true;
      const uploaded = new WeakMap<ChannelFile, Promise<string | undefined>>();
      /** 每个聊天里他最后说的那句，和贴在上面的「正在输入」 */
      const heard = new Map<string, { id: string; asked?: true; reaction?: string }>();
      const keyOf = ({ chatId, threadId }: ChatRef) => `${chatId}/${threadId ?? ""}`;
      const unmark = ({ id, reaction }: { id: string; reaction?: string }) => { if (reaction) void call("DELETE", `im/v1/messages/${id}/reactions/${reaction}`, undefined, { repeat: true }).catch(() => undefined); };
      const quiet = (chat: ChatRef) => {
        const last = heard.get(keyOf(chat));
        heard.delete(keyOf(chat));
        if (last) unmark(last);
      };

      const online = () => line.status({ state: "online", ...(found?.bot ? { botName: found.bot.app_name } : {}), ...(writes ? {} : { notes: [t("机器人缺少「创建与更新卡片」权限（cardkit:card:write），回复无法边生成边显示，将分段发送。重新扫码登录即可补充权限。")] }) });

      const receive = async (alive: () => void) => {
        const { signal } = closing;
        if (!secret) throw new Error(t("缺少飞书登录信息，请在「设置 → 渠道」中重新登录。"));
        if (!found) {
          found = await find(at.length ? at : hosts, appId, secret, signal);
          line.saveState({ ...(state().appId === appId ? {} : { group: undefined }), appId, open: found.open } satisfies State);
          ({ call } = found);
        }
        await listen({
          base: state().open!, appId, secret, signal, onOpen: alive,
          onEvent: async ({ header, event }) => {
            if (header.event_type === "im.message.receive_v1") {
              if (!found!.bot) {
                found!.bot = await whoami(call, signal).catch(() => undefined);
                if (found!.bot) online();
              }
              const message = readMessage(event, found!.bot?.open_id, state().group?.id);
              if (!message) return undefined;
              quiet(message.chat);
              heard.set(keyOf(message.chat), { id: message.messageId });
              line.inbound(message);
            }
            if (header.event_type !== "card.action.trigger" || !event.action.value?.token) return undefined;
            const text = await new Promise<string | undefined>((done) => {
              waiting.set(event.token, done);
              setTimeout(() => done(undefined), ANSWER_MS).unref();
              line.inbound({
                kind: "action", chat: { chatId: event.context.open_chat_id }, from: { userId: event.operator.open_id }, messageId: event.context.open_message_id,
                token: event.action.value.token, ...(event.action.form_value ? { values: readForm(event.action.form_value) } : {}), callbackId: event.token,
              });
            });
            waiting.delete(event.token);
            return text ? { toast: { type: "info", content: text } } : undefined;
          },
        });
      };

      /** 一条消息的正文：有按钮、要填的是卡片，别的是富文本 */
      const compose = async (blocks: readonly ChannelBlock[], buttons: readonly ChannelButton[][] = []) => {
        const files: ChannelFile[] = [];
        JSON.stringify(blocks, (_key, value) => { if (value?.type !== "image") return value; files.push(value.file); return undefined; });
        // 边写边显示时同一张图会来好几次，只传一次
        const keyOfImage = (file: ChannelFile) => { const known = uploaded.get(file) ?? uploadImage(call, file); uploaded.set(file, known); known.catch(() => uploaded.delete(file)); return known; };
        const keys = new Map(await Promise.all(files.map(async (file) => [file, await keyOfImage(file)] as const)));
        return {
          text: () => markdown(blocks, keys, colored),
          interactive: blocks.some((block) => block.type === "field") || buttons.length > 0,
          card: () => JSON.stringify(card(blocks, buttons, (run) => markdown(run, keys, colored))),
          post: () => JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: markdown(blocks, keys, true) }]] } }),
        };
      };
      /** 一个文件单独一条：能当图片、视频看的就当图片、视频发 */
      const attach = async (file: ChannelFile) => {
        const image = await uploadImage(call, file);
        if (image) return { msg_type: "image", content: JSON.stringify({ image_key: image }) };
        const video = file.mime === "video/mp4";
        const { data } = await call<{ data: { file_key: string } }>("POST", "im/v1/files", form({ file_type: video ? "mp4" : "stream", file_name: file.name, file }), { repeat: true, timeout: 600_000 });
        return { msg_type: video ? "media" : "file", content: JSON.stringify({ file_key: data.file_key }) };
      };
      const send = async (chat: ChatRef, body: { msg_type: string; content: string }, to = chat.threadId): Promise<string> => {
        // 同一个 uuid 一小时内只会发出去一条，断了可以放心重来
        const { data } = await call<{ data?: { message_id?: string } }>("POST", to ? `im/v1/messages/${to}/reply` : "im/v1/messages?receive_id_type=chat_id", {
          ...body, uuid: randomUUID(), ...(to ? { reply_in_thread: Boolean(chat.threadId) } : { receive_id: chat.chatId }),
        }, { repeat: true });
        if (!data?.message_id) throw new Error(t("飞书已接收消息，但未送达聊天。"));
        return data.message_id;
      };
      /** 写完了：换成定稿，停掉打字的效果。换不了就没有，照常另发一条 */
      const finish = async (id: string, card: string): Promise<string | undefined> => {
        const open = writing.get(id);
        if (!open) return undefined;
        try {
          await call("PUT", `cardkit/v1/cards/${open.card}`, { card: { type: "card_json", data: card }, sequence: (open.sequence += 1) }, { repeat: true });
        } catch (error) {
          if (!(error instanceof PlatformError)) throw error;
          console.error(`飞书的卡片换不成定稿，另发一条：${error.message}`);
          return undefined;
        }
        writing.delete(id);
        const { config } = JSON.parse(card) as { config: object };
        // 停不掉也不要紧，十分钟后它自己停
        await call("PATCH", `cardkit/v1/cards/${open.card}/settings`, { settings: JSON.stringify({ config: { ...config, streaming_mode: false } }), sequence: (open.sequence += 1) }, { repeat: true }).catch((error) => console.error(`飞书的卡片没停下打字的效果：${error.message}`));
        return open.message;
      };
      const title = (text: string) => ({ msg_type: "post", content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: markdown([textLine(text, "heading")], new Map(), true) }]] } }) });

      return {
        start: async () => {
          receiving = stayConnected(closing.signal, receive, (error) => (error ? line.status({ state: "error", detail: error.message }) : online()));
        },
        stop: async () => { closing.abort(); await receiving; },
        draft: async (id, message, shown) => {
          const open = writing.get(id);
          if (!message) {
            writing.delete(id);
            if (shown) await call("DELETE", `im/v1/messages/${shown}`, undefined, { repeat: true });
            return undefined;
          }
          if (!writes) return false;
          const { text } = await compose(message.blocks);
          if (open) {
            await call("PUT", `cardkit/v1/cards/${open.card}/elements/${WRITING}/content`, { content: text(), sequence: (open.sequence += 1) }, { repeat: true, timeout: DRAFT_MS });
            return undefined;
          }
          const data = JSON.stringify({
            schema: "2.0", config: { streaming_mode: true, streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 4 }, print_strategy: "fast" } },
            body: { elements: [{ tag: "markdown", element_id: WRITING, content: text() }] },
          });
          let made;
          try {
            made = await call<{ data: { card_id: string } }>("POST", "cardkit/v1/cards", { type: "card_json", data }, { repeat: true, timeout: DRAFT_MS });
          } catch (error) {
            if (!(error instanceof PlatformError) || error.code !== NO_SCOPE) throw error;
            writes = false;
            online();
            return false;
          }
          const sent = await send(message.chat, { msg_type: "interactive", content: JSON.stringify({ type: "card", data: { card_id: made.data.card_id } }) });
          writing.set(id, { card: made.data.card_id, message: sent, sequence: 0 });
          quiet(message.chat);
          return { id: sent };
        },
        send: async ({ chat, blocks, buttons, file, replyTo, draft }) => {
          let body;
          if (file) body = await attach(file);
          else {
            const { interactive, card, post } = await compose(blocks, buttons), done = draft && !interactive ? await finish(draft, card()) : undefined;
            if (done) return { id: done };
            body = interactive ? { msg_type: "interactive", content: card() } : { msg_type: "post", content: post() };
          }
          const id = await send(chat, body, replyTo ?? chat.threadId).catch((error) => {
            // 串开头那条撤回了、删了：不会来通知，发的时候才知道
            if (chat.threadId && error instanceof PlatformError && [230011, 230019, 230110].includes(error.code)) line.inbound({ kind: "thread", chat, action: "deleted" });
            throw error;
          });
          quiet(chat);
          return { id };
        },
        edit: async (id, { blocks, buttons }) => {
          const { interactive, card, post } = await compose(blocks, buttons);
          await call("PATCH", `im/v1/messages/${id}`, { content: card() }, { repeat: true }).catch(async (error) => {
            // 发的时候没有按钮的是富文本，不是卡片，要用另一个接口改
            if (interactive || !(error instanceof PlatformError)) throw error;
            await call("PUT", `im/v1/messages/${id}`, { msg_type: "post", content: post() }, { repeat: true });
          });
        },
        notice: async (callbackId, text) => {
          const done = waiting.get(callbackId);
          if (!done) throw new Error("飞书按钮的回话过了时限");
          done(text);
        },
        react: async (id, emoji) => {
          const type = REACTIONS[emoji.replace(/\uFE0F/g, "")];
          if (!type) throw new Error(`飞书没有 ${emoji} 这个表情`);
          await call("POST", `im/v1/messages/${id}/reactions`, { reaction_type: { emoji_type: type } }, { repeat: true });
        },
        // 飞书没有「正在输入」，在他那句话上贴一个打字的表情，回了就拿掉
        typing: async (chat) => {
          const last = heard.get(keyOf(chat));
          if (!last || last.asked) return;
          last.asked = true;
          last.reaction = (await call<{ data: { reaction_id: string } }>("POST", `im/v1/messages/${last.id}/reactions`, { reaction_type: { emoji_type: "Typing" } }, { repeat: true })).data.reaction_id;
          if (heard.get(keyOf(chat)) !== last) unmark(last);
        },
        download: async (ref) => {
          const { id, type, key } = JSON.parse(ref) as { id: string; type: string; key: string };
          return bodyOf(await call<Response>("GET", `im/v1/messages/${id}/resources/${key}?type=${type}`, undefined, { file: true, repeat: true, timeout: 600_000 }));
        },
        // 私聊里不能分串：对话分话题时，建一个只有他和机器人的群
        ensureChat: async ({ title: chatName, topics, owner }) => {
          if (!topics) return owner.chatId;
          const { group } = state();
          if (group?.user === owner.userId) {
            const { data } = await call<{ data: { chat_status?: string } }>("GET", `im/v1/chats/${group.id}`, undefined, { repeat: true }).catch((error) => {
              if (!(error instanceof PlatformError)) throw error;
              return { data: { chat_status: "gone" } };
            });
            if ((data.chat_status ?? "normal") === "normal") return group.id;
          }
          const { data } = await call<{ data: { chat_id: string } }>("POST", `im/v1/chats?user_id_type=open_id&uuid=${randomUUID()}`, { name: chatName.slice(0, 60), user_id_list: [owner.userId] }, { repeat: true });
          line.saveState({ group: { id: data.chat_id, user: owner.userId } } satisfies State);
          return data.chat_id;
        },
        createThread: (chatId, threadName) => send({ chatId }, title(threadName)),
        renameThread: async ({ threadId }, threadName) => {
          // 他自己开的串、太久以前的，开头那条改不了，就留着
          await call("PUT", `im/v1/messages/${threadId}`, title(threadName), { repeat: true }).catch((error) => { if (!(error instanceof PlatformError)) throw error; });
        },
        // 机器人改不了自己的名字，改的是那个群的
        setProfile: async ({ name: chatName }) => { if (state().group) await call("PUT", `im/v1/chats/${state().group!.id}`, { name: chatName.slice(0, 60) }, { repeat: true }); },
      };
    },
  };
}
