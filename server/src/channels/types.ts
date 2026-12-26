// 聊天渠道的接口：内置平台和插件用同一套。平台只管收发和画法；内容怎么拆、卡片怎么答、
// 放不下时退到哪一步，都由 Hob 决定（content.ts、card-chat.ts），所以接一个新平台不用改 Hob。
// 出站内容全是 JSON 能表示的（文件除外），插件在别的进程里也能照样收到。
import type { CardBadgeTone } from "simple-intelligent-ui";
import type { CardFieldNode } from "simple-intelligent-ui/render";

/** 一个平台。 */
export interface ChannelPlatform {
  id: string; // "telegram"
  name: string; // 界面上的名字，中文原文
  /** 添加线路时要填的项，和插件 userConfig 同形 */
  readonly config: ChannelConfigField[];
  /** 要填的东西怎么弄到，写给第一次用的人（Markdown），加线路时显示在输入框上面 */
  readonly setup?: string;
  capabilities: ChannelCapabilities;
  /** 只检查凭据能不能用，返回机器人名；不保存 */
  test(values: Record<string, string>): Promise<{ ok: true; botName: string; notes?: string[] } | { ok: false; error: string }>;
  /** 可选：根据机器人名和配对码构造配对链接，界面画成二维码 */
  pairingUrl?(botName: string, code: string): string | undefined;
  /** 插件带了图标 */
  icon?: true;
  /** 没有静态令牌、要扫码或验证码登录的平台才有。登录拿到的凭据随 done.secrets 存成密钥，非敏感状态存进 state */
  login?: {
    start(line: { id: string; config: Record<string, string>; secrets: Record<string, string>; state: Record<string, unknown> }): Promise<{ sessionId: string; step: ChannelLoginStep }>;
    poll(sessionId: string): Promise<ChannelLoginStep>;
    submit?(sessionId: string, values: Record<string, string>): Promise<ChannelLoginStep>;
    cancel?(sessionId: string): Promise<void>;
  };
  connect(line: ChannelLineContext): ChannelConnection;
}

export interface ChannelLoginStep {
  kind: "qr" | "code" | "done" | "error";
  qrUrl?: string; // 界面画成二维码
  message?: string; // 给用户看的中文提示
  needsInput?: { key: string; label: string };
  botName?: string; // done 时
  owner?: ChannelUser & { chatId: string }; // 登录即认主的平台直接带回主人，不再走配对码
  secrets?: Record<string, string>; // done 时要存成密钥的凭据
  state?: Record<string, unknown>; // done 时要存进线路 state 的东西（不放凭据）
}

export interface ChannelConfigField {
  key: string;
  title: string;
  description?: string;
  sensitive?: boolean;
  required?: boolean;
}

/**
 * 平台会什么。只有 maxText 必填，其余没写就是不会：只写 maxText 的平台收到的是纯文字，也能用全部卡片。
 * Hob 只会发平台说了会的东西。
 */
export interface ChannelCapabilities {
  /** 一条消息最多多少字（按 JavaScript 的字符串长度） */
  maxText: number;
  /** 一条消息最多几个块：里面套的、列表的每一项、表格的每一行都算 */
  maxBlocks?: number;
  /** message.text 用 Markdown 写；没写就是纯文字 */
  format?: "markdown";
  /** 自己会画的块。没列的先改成文字块再发；text 块不用列，永远会有 */
  blocks?: ("list" | "table" | "code" | "quote" | "details" | "divider" | "thumb")[];
  /** 会画表格时最多几列，默认 6；更宽的、不会画表格的都出图 */
  tableColumns?: number;
  /** 能发图片。只看的卡片整张画成图发，要操作的才用下面的按钮和输入项 */
  images?: boolean;
  /** 图片的高最多是宽的几倍还看得清（有的聊天软件按高度缩）。更长的卡片从内容之间拆成几张图；没写就不拆 */
  imageRatio?: number;
  /** 图片能和文字放在同一条消息里（作为 image 块）；不能的话图片单独一条 */
  mixed?: boolean;
  /** 图片（单独成条的）和文件能带一段说明，最多多少字；没写就是不能，要说的另发一条 */
  caption?: number;
  /** 能发文件 */
  files?: boolean;
  /** 图片和文件最大多少字节，更大的换成 Hob 里的链接；没写就是不限 */
  maxFile?: number;
  /** 消息底下能带按钮：一行几个、一条消息最多几个；confirm：自己会弹确认框 */
  buttons?: { perRow: number; max: number; confirm?: boolean };
  /**
   * 能放输入项：哪些种类、一条消息最多几个。dialog：输入项不在消息里，而是按下按钮以后弹窗填（button.form）。
   * options：一条消息里的选项加起来最多几个；prefill：输入框里最多能先填好多少字。超了就不用输入项，免得整条被拒收、字被截掉
   */
  fields?: { kinds: CardFieldNode["kind"][]; max: number; dialog?: boolean; options?: number; prefill?: number };
  /** 发出去的消息能改（有 connection.edit） */
  edit?: boolean;
  /** 有原生话题串，能建、改名、关闭、重开 */
  threads?: boolean;
  /** 每条消息能换名字和头像（群成员各说各的） */
  identity?: boolean;
  /** 能发静音消息 */
  silent?: boolean;
  /** 能注册原生命令菜单 */
  commandsMenu?: boolean;
}

export interface ChannelSpan {
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
  href?: string;
  tone?: CardBadgeTone;
}

/** 消息内容的基本块，按顺序从上往下排。 */
export type ChannelBlock =
  | { type: "text"; role?: "heading" | "note"; spans: ChannelSpan[] }
  /** start：带编号的列表从几开始；没写就是不带编号的 */
  | { type: "list"; start?: number; items: { thumb?: ChannelFile; blocks: ChannelBlock[] }[] }
  | { type: "table"; columns: { title: string; align?: "right" }[]; rows: ChannelSpan[][][] }
  | { type: "code"; language?: string; text: string }
  | { type: "quote"; tone?: "info" | CardBadgeTone; blocks: ChannelBlock[] }
  | { type: "details"; title: string; open?: boolean; blocks: ChannelBlock[] }
  | { type: "divider" }
  /** drawn：Hob 画的，字都在图里了，alt 不用再写给用户看 */
  | { type: "image"; file: ChannelFile; alt: string; drawn?: true }
  /** 输入项。用户填完按按钮时在 action.values 里按 field.name 带回来；每改一次就能收到的平台也可以带 token 单独回一次 */
  | { type: "field"; field: CardFieldNode; token: string };

export interface ChannelFile {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface ChannelButton {
  label: string;
  /** 按下以后原样放进 inbound 的 action.token，最长 64 字节 */
  token?: string;
  /** 打开链接的按钮没有 token */
  url?: string;
  /** 这个链接是 Hob 给一张卡片做的网页，能在聊天里打开网页的平台优先这么打开 */
  page?: true;
  style?: "primary" | "danger";
  confirm?: { title: string; text: string };
  /** fields.dialog 的平台：按下后先弹窗填这些，填完再带 values 回来 */
  form?: CardFieldNode[];
}

/** 一次 send 就是平台上的一条消息，长度已经在 maxText 以内，平台不用再拆。 */
export interface ChannelMessage {
  chat: ChatRef;
  /** 整条消息的文字版（写法照 capabilities.format），带 file 时是它的说明。不自己画块的平台发它就够了 */
  text: string;
  /** 同样的内容拆成块，给自己排版的平台用 */
  blocks: ChannelBlock[];
  file?: ChannelFile;
  buttons?: ChannelButton[][];
  speaker?: { name: string; avatarUrl?: string }; // 群成员，只给 identity 的平台；别的平台 Hob 已经把名字写进正文
  replyTo?: string;
  silent?: boolean;
  /** 这一条是哪个草稿（connection.draft）写完的样子：能原地换上就换上，返回的 id 就是那条草稿的；换不上的照常另发，草稿由 Hob 来拿掉 */
  draft?: string;
}

export interface ChannelConnection {
  /** 开始收消息；连不上不抛错，用 status 报 error 并自己重试 */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 没发出去就抛错；平台现在不收、等用户开口才行的，抛 later 的 PlatformError */
  send(message: ChannelMessage): Promise<{ id: string }>;
  /** 把发过的一条换成新内容 */
  edit?(id: string, message: ChannelMessage): Promise<void>;
  /**
   * 回复还在写的时候，先把写好的部分显示出来；还没开始写时，是助手正在做什么。同一个 id 反复来，每次都是现在的整条，只有文字和放在文字里的图片；写完的那条走 send，带着同一个 draft。
   * 草稿在平台上是一条真消息的，第一次返回它的编号；Hob 记着，以后每次放在 shown 里带回来，Hob 重启过也靠它收掉留下的。会自己消失的不用返回。
   * 没有 message：不要了，拿掉。返回 false，或者抛错：这一次显示不了，Hob 改成写完一段发一段；没有这个方法的平台一直是这样
   */
  draft?(id: string, message?: ChannelMessage, shown?: string): Promise<void | false | { id: string }>;
  /** 对刚才那次按按钮的简短回应（多数平台是一个气泡提示）；没有这个方法时 Hob 有话要说就发一条消息 */
  notice?(callbackId: string, text?: string): Promise<void>;
  /** 按入站消息里的 ref 取文件 */
  download?(ref: string): Promise<AsyncIterable<Uint8Array>>;
  /** 平台把消息推到网址上的：Hob 收到请求原样交进来，返回什么就回什么。网址在 line.webhookUrl */
  webhook?(request: ChannelWebhookRequest): Promise<ChannelWebhookResponse>;
  typing?(chat: ChatRef): Promise<void>;
  /** 给用户的一条消息点个表情，换了就用新的。没有这个方法，或者平台没有这个表情（抛错）：Hob 把表情当消息发 */
  react?(id: string, emoji: string): Promise<void>;
  /** 给绑定的节点准备一个聊天：topics 是这个对话分不分话题，平台可能要建群、建频道，或者先打开自己的话题开关。没有这个方法就用主人的私聊 */
  ensureChat?(request: { title: string; topics: boolean; owner: ChannelUser & { chatId: string }; existing?: string }): Promise<string>;
  createThread?(chatId: string, title: string): Promise<string>;
  renameThread?(chat: ChatRef, title: string): Promise<void>;
  closeThread?(chat: ChatRef): Promise<void>;
  reopenThread?(chat: ChatRef): Promise<void>;
  setCommands?(chatId: string | null, commands: { name: string; description: string }[]): Promise<void>; // null = 默认范围
  setProfile?(profile: { name: string }): Promise<void>;
}

export interface ChannelWebhookRequest {
  method: string;
  /** webhookUrl 后面的那一段，没有就是空串 */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
}

export interface ChannelWebhookResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface ChannelLineContext {
  id: string;
  config: Record<string, string>; // 非敏感项
  secrets: Record<string, string>; // 敏感项
  state: Record<string, unknown>; // 平台自己要记的（如收到哪一条了），saveState 后下次启动还在
  /** 外面能访问到 Hob 时才有 */
  webhookUrl?: string;
  saveState(patch: Record<string, unknown>): void;
  inbound(event: ChannelInbound): void;
  status(status: ChannelStatus): void;
}

export interface ChannelStatus {
  state: "connecting" | "online" | "error";
  detail?: string; // 出错原因，给用户看的中文
  botName?: string;
  notes?: string[]; // 要提醒用户的，例如平台上有个开关没开
  capabilities?: Partial<ChannelCapabilities>; // 连接后按这条线路的实际情况更新
}

export interface ChatRef {
  chatId: string;
  threadId?: string;
}

export interface ChannelUser {
  userId: string;
  name?: string;
}

export type ChannelInbound =
  | {
      kind: "message";
      chat: ChatRef;
      private: boolean; // 私聊
      from: ChannelUser;
      messageId: string;
      text: string;
      files?: { ref: string; name: string; mime?: string; size?: number }[]; // ref 交给 download 取内容
      replyTo?: string; // 回复的是哪条平台消息
    }
  /** 按了按钮，或者改了一个输入项（token 是那个块的） */
  | { kind: "action"; chat: ChatRef; from: ChannelUser; messageId: string; token: string; values?: Record<string, unknown>; callbackId?: string }
  | { kind: "thread"; chat: ChatRef; action: "created" | "renamed" | "closed" | "reopened" | "deleted"; title?: string; from?: ChannelUser };
