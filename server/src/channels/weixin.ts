// 微信。走腾讯官方的 iLink 接口（和官方插件 @tencent-weixin/openclaw-weixin 2.4.10 同一套，协议见
// https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md）：扫码登录，长轮询收消息，不用公网地址。
// 它只让机器人回话：用户说过一句以后的一天里能发十来条，超了就拒收，等他再开口。只有私聊，没有按钮，发出去的改不了。
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mimeOf } from "../../../shared/files.ts";
import { t } from "../../../shared/i18n.ts";
import { blocksText } from "./blocks.ts";
import { bodyOf, PlatformError, request, stayConnected } from "./net.ts";
import type { ChannelBlock, ChannelFile, ChannelInbound, ChannelLoginStep, ChannelPlatform } from "./types.ts";

/** 照哪一版官方插件写的：接口按它认客户端，太旧的不收 */
const VERSION = [2, 4, 10] as const;
/** 登录失效了 */
const LOGGED_OUT = -14;
/** 他一阵没说话，或者发得太多 */
const NOT_NOW = -2;
const HOUR = 3600_000;
const MAX_FILE = 100_000_000;

async function* decrypted(body: AsyncIterable<Uint8Array>, key: string): AsyncGenerator<Uint8Array> {
  const decipher = createDecipheriv("aes-128-ecb", Buffer.from(key, "hex"), null);
  for await (const part of body) yield decipher.update(part);
  yield decipher.final();
}

interface Media { encrypt_query_param?: string; aes_key?: string; full_url?: string }
interface MessageItem {
  type?: number;
  msg_id?: string;
  text_item?: { text?: string };
  image_item?: { media?: Media; aeskey?: string };
  voice_item?: { media?: Media; text?: string };
  file_item?: { media?: Media; file_name?: string; len?: string };
  video_item?: { media?: Media };
  ref_msg?: { svr_id?: string; message_item?: MessageItem };
}
interface WeixinMessage { message_id?: string; from_user_id?: string; message_type?: number; context_token?: string; item_list?: MessageItem[] }
interface QrStatus { status: string; bot_token?: string; baseurl?: string; ilink_user_id?: string; redirect_host?: string }

/** 线路要记的。contexts：每个人最近一句话带来的凭证，回他时要带上 */
type State = { api?: string; cursor?: string; contexts?: Record<string, string>; loggedOut?: boolean };

const relogin = () => t("微信登录已失效，请在「设置 → 渠道」中重新登录。");
const speakFirst = () => t("微信限制机器人主动发送消息。请先在微信中向其发送一条消息，待发送的内容随后会继续发送。");

async function api<T extends object>(root: string, path: string, options: { token?: string; body?: object; signal?: AbortSignal; timeout?: number; repeat?: boolean }): Promise<T> {
  const { token, body, ...rest } = options;
  const response = await request(t("微信"), `${root}/ilink/bot/${path}`, {
    ...rest,
    headers: {
      "iLink-App-Id": "bot", "iLink-App-ClientVersion": String((VERSION[0] << 16) | (VERSION[1] << 8) | VERSION[2]),
      ...(body ? { "content-type": "application/json", AuthorizationType: "ilink_bot_token", "X-WECHAT-UIN": Buffer.from(String(randomInt(2 ** 32))).toString("base64") } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(token ? { ...body, base_info: { channel_version: VERSION.join("."), bot_agent: "Hob/1.0" } } : body) } : {}),
  });
  const said = await response.text();
  if (!response.ok) throw new Error(t("微信返回 {code}：{reason}", { code: response.status, reason: said.slice(0, 200) || response.statusText }));
  // 消息编号比 JavaScript 的整数大，先加上引号
  const reply = JSON.parse(said.replace(/"(message_id|msg_id|svr_id)"(\s*:\s*)(\d+)/g, '"$1"$2"$3"') || "{}") as T & { ret?: number; errcode?: number; errmsg?: string };
  const code = reply.errcode || reply.ret;
  if (code) throw new PlatformError(code, reply.errmsg ?? "", code === LOGGED_OUT ? relogin() : code === NOT_NOW ? speakFirst() : t("微信返回 {code}：{reason}", { code, reason: reply.errmsg ?? "" }), code === NOT_NOW);
  return reply;
}

// ---------- 文件：上传前加密，取回来解密 ----------

/** 媒体类型在上传时和消息里的编号不一样 */
const kindOf = (mime: string) => (/^image\/(png|jpe?g|webp|gif)$/.test(mime) ? "image" : mime.startsWith("video/") ? "video" : "file");

/** 钥匙有两种写法：16 个字节，或者它的十六进制文字。 */
function keyOf({ aes_key: packed }: Media, hex?: string): Buffer | undefined {
  if (hex) return Buffer.from(hex, "hex");
  const key = packed ? Buffer.from(packed, "base64") : undefined;
  return key?.length === 32 ? Buffer.from(key.toString("latin1"), "hex") : key;
}

// ---------- 收 ----------

function filesOf(item: MessageItem): NonNullable<Extract<ChannelInbound, { kind: "message" }>["files"]> {
  const file = (media: Media | undefined, name: string, hex?: string) => {
    if (!media?.full_url && !media?.encrypt_query_param) return [];
    return [{ ref: JSON.stringify({ url: media.full_url, param: media.encrypt_query_param, key: keyOf(media, hex)?.toString("hex"), name }), name }];
  };
  if (item.image_item) return file(item.image_item.media, "photo.jpg", item.image_item.aeskey);
  if (item.video_item) return file(item.video_item.media, "video.mp4");
  if (item.file_item) return file(item.file_item.media, item.file_item.file_name || "file");
  // 微信把语音转好了文字就用文字
  return item.voice_item && !item.voice_item.text ? file(item.voice_item.media, "voice.silk") : [];
}

function readMessages(messages: readonly WeixinMessage[]): ChannelInbound[] {
  const out: Extract<ChannelInbound, { kind: "message" }>[] = [];
  for (const { from_user_id: from, message_id: id, message_type: type, item_list: items = [] } of messages) {
    if (!from || type === 2) continue;
    const text = items.map((item) => item.text_item?.text ?? item.voice_item?.text ?? "").filter(Boolean).join("\n"), files = items.flatMap(filesOf);
    if (!text && !files.length) continue;
    const last = out.at(-1), quoted = items.map((item) => item.ref_msg).find(Boolean), replyTo = quoted?.svr_id ?? quoted?.message_item?.msg_id;
    // 一次发的几张图是分开来的几条，合成一条
    // ponytail: 只合同一批收到的；隔了一批才到的当成另一条消息，要更准得等上一两秒
    if (last && !last.text && !text && last.from.userId === from) { last.files!.push(...files); continue; }
    out.push({ kind: "message", chat: { chatId: from }, private: true, from: { userId: from }, messageId: id ?? items.find((item) => item.msg_id)?.msg_id ?? randomUUID(), text, ...(files.length ? { files } : {}), ...(replyTo ? { replyTo } : {}) });
  }
  return out;
}

// ---------- 登录 ----------

function login(root: string): NonNullable<ChannelPlatform["login"]> {
  const sessions = new Map<string, { qrcode: string; qrUrl: string; root: string; code?: string; scanned?: boolean; waiting: AbortController }>();
  const showQr = ({ qrUrl, scanned }: { qrUrl: string; scanned?: boolean }): ChannelLoginStep => ({
    kind: "qr", qrUrl, message: scanned ? t("已扫码，请在手机上确认。") : t("请使用手机微信扫码。每个微信账号只能连接一个 ClawBot，扫码后原有连接（例如 OpenClaw）将断开。"),
  });
  const poll = async (id: string): Promise<ChannelLoginStep> => {
    const session = sessions.get(id);
    if (!session) return { kind: "error", message: t("登录已过期，请重新开始。") };
    const quiet = AbortSignal.timeout(30_000), { code } = session;
    // 等的时候没有动静，或者网络断了一下：接着等
    const step = await api<QrStatus>(session.root, `get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}${code ? `&verify_code=${encodeURIComponent(code)}` : ""}`, { signal: AbortSignal.any([session.waiting.signal, quiet]), repeat: true })
      .catch((error): QrStatus => { if (error instanceof PlatformError) throw error; return { status: "wait" }; });
    if (step.redirect_host) session.root = `https://${step.redirect_host}`;
    if (step.status.includes("need_verifycode")) {
      delete session.code;
      return { kind: "code", message: code ? t("数字不正确，请核对手机上的显示。") : t("请输入手机上显示的数字。"), needsInput: { key: "code", label: t("手机上的数字") } };
    }
    if (step.status === "scaned" || step.status === "scaned_but_redirect") {
      delete session.code;
      session.scanned = true;
    }
    if (step.status === "wait" || step.status.startsWith("scaned")) return showQr(session);
    sessions.delete(id);
    const { ilink_user_id: user } = step;
    if (step.status === "confirmed" && step.bot_token) {
      return {
        kind: "done", botName: "ClawBot", secrets: { token: step.bot_token }, state: { api: step.baseurl || session.root, cursor: "", contexts: {}, loggedOut: false } satisfies State,
        ...(user ? { owner: { userId: user, name: t("扫码的微信账号"), chatId: user } } : {}),
      };
    }
    // 就是现在连着的这个，凭据还是原来那份
    if (step.status === "binded_redirect") return { kind: "done" };
    return { kind: "error", message: step.status === "verify_code_blocked" ? t("错误次数过多，请稍后重新开始。") : t("二维码已过期，请点击「重新开始」。") };
  };
  return {
    start: async ({ secrets, state }) => {
      // 带上现在的凭据：还有效的话微信就不另发一份。反复换新的，微信会开始丢消息
      const known = secrets.token && !(state as State).loggedOut ? [secrets.token] : [];
      const { qrcode, qrcode_img_content: qrUrl } = await api<{ qrcode?: string; qrcode_img_content?: string }>(root, "get_bot_qrcode?bot_type=3", { body: { local_token_list: known } });
      if (!qrcode || !qrUrl) throw new Error(t("获取微信二维码失败，请稍后重试。"));
      const sessionId = randomUUID();
      sessions.set(sessionId, { qrcode, qrUrl, root, waiting: new AbortController() });
      return { sessionId, step: showQr({ qrUrl }) };
    },
    poll,
    submit: (id, { code }) => { const session = sessions.get(id); if (session && code) session.code = code; return poll(id); },
    cancel: async (id) => { sessions.get(id)?.waiting.abort(); sessions.delete(id); },
  };
}

// ---------- 平台 ----------

/** 它的 Markdown 有两处和别家不一样：< 当成网页标签的开头，后面一整行都会不见，换成全角的；中文的斜体不认，星号会露出来。 */
const wording = (blocks: readonly ChannelBlock[]): string => blocksText(JSON.parse(JSON.stringify(blocks), (key, value) =>
  (key === "text" || key === "title") && typeof value === "string" ? value.replaceAll("<", "＜") : value?.italic && /\p{Script=Han}/u.test(value.text) ? { ...value, italic: undefined } : value) as ChannelBlock[], true);

/** root、cdn 只给测试换成假服务器。 */
export function weixinPlatform(root = "https://ilinkai.weixin.qq.com", cdn = "https://novac2c.cdn.weixin.qq.com/c2c"): ChannelPlatform {
  return {
    id: "weixin",
    get name() { return t("微信"); },
    config: [],
    capabilities: { maxText: 4000, format: "markdown", blocks: ["list", "table", "code", "quote", "divider"], images: true, files: true, maxFile: MAX_FILE },
    test: async () => ({ ok: false, error: t("微信无需填写凭据，扫码登录即可。") }),
    login: login(root),
    connect(line) {
      const state = () => line.state as State, closing = new AbortController();
      let receiving: Promise<void> | undefined, ticket: string | undefined;
      const call = <T extends object>(path: string, body: object, options: { signal?: AbortSignal; timeout?: number; repeat?: boolean } = {}) => api<T>(state().api ?? root, path, { ...options, token: line.secrets.token, body });
      const spoken = () => Object.keys(state().contexts ?? {}).length > 0;
      const online = () => line.status({ state: "online", botName: "ClawBot", ...(spoken() ? {} : { notes: [speakFirst()] }) });

      const receive = async (alive: () => void) => {
        const { signal } = closing;
        if (state().loggedOut || !line.secrets.token) {
          // 等他重新登录；也有自己好了的，隔一小时看一眼（官方插件也这样）
          line.status({ state: "error", detail: relogin() });
          await sleep(HOUR, undefined, { signal });
        }
        await call("msg/notifystart", {}, { signal, repeat: true }).catch((error) => { if (!(error instanceof PlatformError) || error.code === LOGGED_OUT) throw error; });
        for (let wait = 35_000; ; ) {
          alive();
          const quiet = AbortSignal.timeout(wait + 5000);
          const reply = await call<{ msgs?: WeixinMessage[]; get_updates_buf?: string; longpolling_timeout_ms?: number }>("getupdates", { get_updates_buf: state().cursor ?? "" }, { signal: AbortSignal.any([signal, quiet]) })
            .catch((error) => { if (!quiet.aborted) throw error; return undefined; }); // 一直没有消息
          if (!reply) continue;
          wait = reply.longpolling_timeout_ms || wait;
          for (const { from_user_id: from, context_token: token } of reply.msgs ?? []) {
            if (!from || !token) continue;
            const first = !spoken();
            line.saveState({ contexts: { ...state().contexts, [from]: token } });
            if (first) online();
          }
          for (const event of readMessages(reply.msgs ?? [])) line.inbound(event);
          if (reply.get_updates_buf) line.saveState({ cursor: reply.get_updates_buf });
        }
      };

      const upload = async (to: string, file: ChannelFile, kind: "image" | "video" | "file") => {
        const data = Buffer.from(file.data), key = randomBytes(16), filekey = randomBytes(16).toString("hex"), cipher = createCipheriv("aes-128-ecb", key, null);
        const packed = Buffer.concat([cipher.update(data), cipher.final()]);
        const { upload_full_url: url, upload_param: param } = await call<{ upload_full_url?: string; upload_param?: string }>("getuploadurl", {
          filekey, media_type: { image: 1, video: 2, file: 3 }[kind], to_user_id: to, rawsize: data.length, rawfilemd5: createHash("md5").update(data).digest("hex"), filesize: packed.length, no_need_thumb: true, aeskey: key.toString("hex"),
        }, { repeat: true });
        const response = await request(t("微信"), url || `${cdn}/upload?encrypted_query_param=${encodeURIComponent(param ?? "")}&filekey=${filekey}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: packed, timeout: 600_000, repeat: true });
        const download = response.headers.get("x-encrypted-param");
        if (!response.ok || !download) throw new Error(t("微信拒收该文件：{reason}", { reason: response.headers.get("x-error-message") ?? `${response.status} ${response.statusText}` }));
        return { size: packed.length, media: { encrypt_query_param: download, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 } };
      };

      return {
        start: async () => {
          receiving = stayConnected(closing.signal, receive, (error) => {
            if (!error) { line.saveState({ loggedOut: false }); online(); return; }
            if (error instanceof PlatformError && error.code === LOGGED_OUT) line.saveState({ loggedOut: true });
            line.status({ state: "error", detail: error.message });
          });
        },
        stop: async () => {
          closing.abort();
          await receiving;
          await call("msg/notifystop", {}, { timeout: 3000 }).catch(() => undefined);
        },
        send: async ({ chat: { chatId }, blocks, file }) => {
          const context = state().contexts?.[chatId];
          if (!context) throw new PlatformError(NOT_NOW, "", speakFirst(), true);
          const post = async (item: object) => {
            const { message_id: id } = await call<{ message_id?: string }>("sendmessage", {
              msg: { from_user_id: "", to_user_id: chatId, client_id: `hob-${randomUUID()}`, message_type: 2, message_state: 2, context_token: context, item_list: [item] },
            });
            // 它说成功却不给编号的，用户在微信里都看不到
            if (!id) throw new Error(t("微信已接收消息，但未送达聊天。"));
            return { id };
          };
          if (!file) return post({ type: 1, text_item: { text: wording(blocks) } });
          const kind = kindOf(file.mime), { size, media } = await upload(chatId, file, kind);
          return post(kind === "image" ? { type: 2, image_item: { media, mid_size: size } }
            : kind === "video" ? { type: 5, video_item: { media, video_size: size } }
            : { type: 4, file_item: { media, file_name: file.name, len: String(file.data.length) } });
        },
        typing: async ({ chatId }) => {
          ticket ??= (await call<{ typing_ticket?: string }>("getconfig", { ilink_user_id: chatId, context_token: state().contexts?.[chatId] }, { repeat: true })).typing_ticket ?? "";
          if (ticket) await call("sendtyping", { ilink_user_id: chatId, typing_ticket: ticket, status: 1 }).catch(() => { ticket = undefined; });
        },
        download: async (ref) => {
          const { url, param, key } = JSON.parse(ref) as { url?: string; param?: string; key?: string };
          const response = await request(t("微信"), url ?? `${cdn}/download?encrypted_query_param=${encodeURIComponent(param!)}`, { timeout: 600_000, repeat: true });
          if (!response.ok) throw new Error(t("微信返回 {code}：{reason}", { code: response.status, reason: response.statusText }));
          return key ? decrypted(bodyOf(response), key) : bodyOf(response);
        },
      };
    },
  };
}

