// 登录和账号的接口形状，网页和 App 共用。
import type { ModelScores } from "./types.ts";

/** owner 是这台机器的主人，单机也是他 */
export type Role = "owner" | "member";
/** 谁能注册：不开放、谁都行 */
export type SignUp = "closed" | "open";

/** GET /api/auth/info：不用登录就能问，决定显示哪种登录页。 */
export interface AuthInfo {
  /** single：只有一个密码框；multi：邮箱登录 */
  mode: "single" | "multi";
  serverVersion: string;
  /** 能不能用密码登录；false 时只有 providers 里那几家 */
  password: boolean;
  signUp: SignUp;
  /** 有一份邮箱名单，上面的人注册关着也能注册：照样给「注册」入口 */
  listed?: true;
  /** 能不能自己收邮件重设密码；不能就找管理员要链接 */
  canResetPassword: boolean;
  /** app 只有苹果有：这台服务器认哪个 App 从系统里直接拿到的身份。是自己就用系统的登录框，不是就走网页 */
  providers: { id: string; name: string; kind: "apple" | "google" | "github" | "wechat" | "feishu" | "oidc"; app?: string }[];
}

/** GET /api/me */
export interface Me {
  id: string;
  name: string;
  /** 单机没有这一项；多用户里没有邮箱的（微信、飞书来的）是空字符串 */
  email?: string;
  /** 多用户才有：只用第三方登录的人没有密码 */
  hasPassword?: boolean;
  /** 单机恒为 owner */
  role: Role;
  /** 按它决定显示哪些设置页，不要自己按 role 推 */
  can: Can;
}

export interface Can {
  hostSettings: boolean;
  /** 能不能用自己的服务商和 Key；旧服务器没有这一项，都能 */
  ownKeys?: boolean;
  /** 联网搜索、图像生成、知识库这几页：能用自己的 Key、或者管理员提供了才有东西可看。没有这一项就显示 */
  search?: boolean;
  image?: boolean;
  knowledge?: boolean;
  /** 有「多用户」这一页：在这里管其他用户。App 不做，用网页 */
  multiUser?: true;
}

export interface Device { name?: string; model?: string; appVersion?: string }

/** App 登录成功后拿到的：POST /api/auth/app/password、/api/auth/app/token */
export interface AppSession {
  token: string;
  /** 单机没有：改密码之前一直有效 */
  expiresAt?: string;
  /** 单机没有：一个密码分不清是哪台设备 */
  deviceId?: string;
  user: Me;
}

/** GET /api/auth/devices 里的一项：已登录的设备 */
export interface DeviceView {
  id: string;
  /** App 是设备名，网页是浏览器的 User-Agent */
  name: string;
  kind: "web" | "ios";
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
}

/** GET /api/auth/links 里的一项：一家第三方登录。有 since 是绑定了，没有是可以绑定。POST /api/auth/links/<id> {password} 去绑定、回 {url}，DELETE 同一个地址解除；没有密码的人不用填 */
export interface LoginLink extends Omit<AuthInfo["providers"][number], "app"> {
  since?: string;
  /** 那一家账号的邮箱；没给过就没有 */
  email?: string;
  /** 只剩这一种登录方式，不能解除 */
  only?: true;
}

/** 管理的人看到的一种登录方式。id 是 password，或者 AuthInfo 的 providers 里的 */
export interface SignInMethod { id: string; name: string; email?: string; since: string; /** 上次用它登录；这一项加上以前的登录没有记 */ usedAt?: string }

/** 给大家用的一个模型。id 是别人那边看到、存进对话和设置的编号，换上游时留着它只换 ref；note、scores 是用途说明，没写就按名称推测 */
export interface SharedModel { id: string; ref: string; note?: string; scores?: ModelScores }

/** 除了模型，主人还能给大家用的几样 */
export const SHARED_WAYS = ["search", "image", "embedding"] as const;
export type SharedWay = (typeof SHARED_WAYS)[number];

/** GET /api/multi-user?search=：设置里的「多用户」页，只有主人有。改动都回最新的一整份 */
export interface MultiUserView {
  signUp: SignUp;
  /** 注册方式由环境变量定死了 */
  signUpFixed?: true;
  /** 注册关着也能注册的邮箱和域名，环境变量里写的 */
  allowed?: string[];
  /** 关掉了密码登录，没有密码可重设 */
  password?: false;
  /** 不含主人；人很多时只给前面的，靠 search 找 */
  users: MemberView[];
  total: number;
  /** 照主人「可用模型」的次序。personal 只许主人自己用；gone 是主人那边已经删掉了 */
  models: { ref: string; name: string; /** 服务商的名字 */ provider: string; shared: boolean; personal?: true; gone?: true }[];
  /** ready 是主人自己配好了 */
  ways: Record<SharedWay, { on: boolean; ready: boolean }>;
  /** 想开云桌面却开不了的原因 */
  desktopProblem?: string;
}
/** PATCH /api/multi-user：写了哪项改哪项。models 是给大家用的那几个的整张单子 */
export type MultiUserPatch = Partial<Pick<MultiUserView, "signUp"> & Record<SharedWay, boolean> & { models: string[] }>;

/** 新用户先选着哪几个共用模型，写编号；没写的 conversation、work 用第一个，辅助、动态、整理跟着对话或任务走 */
export type SharedDefaults = Partial<Record<"conversation" | "work" | "assist" | "feed" | "upkeep" | "proactive", string>>;

/** 管理的人看到的一个用户 */
export interface MemberView {
  id: string;
  name: string;
  email: string;
  disabled: boolean;
  createdAt: string;
  /** 上次来是什么时候，差几分钟；还没来过就没有 */
  lastSeenAt?: string;
}
