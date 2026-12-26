// 第三方登录：填了哪家的环境变量就开哪家（HOB_OAUTH_<哪家>_ID、_SECRET），登录页照着列出来。
//
// 各家给的邮箱不都可信：谷歌、GitHub、苹果和公司的单点登录会说明验证过没有；微信不给，飞书的是管理员导入的、
// 本人没确认过。后两家不用它们的邮箱，只认各自的用户编号，免得有人借一个没验证的邮箱进到别人的账号里。
import { createPrivateKey, sign } from "node:crypto";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { genericOAuth, type GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import type { AuthInfo } from "../../../shared/accounts.ts";

export interface LoginProviders {
  views: AuthInfo["providers"];
  social: NonNullable<BetterAuthOptions["socialProviders"]>;
  plugins: BetterAuthPlugin[];
  /** 主人自己管的那几家：里面的人都是他加的，从它登录回来建号，注册关着也行 */
  trusted: Set<string>;
}

/** 会说明邮箱验证过没有的几家：主人靠它们认回自己的账号，绑到已有账号上也要验证过。微信不给邮箱，飞书的没确认过。 */
export const VOUCHES = new Set<string>(["apple", "google", "github", "oidc"]);

const NO_EMAIL = ".placeholder.invalid";
/** 没有邮箱的账号在库里占位用的地址，和 better-auth 给微信用的是同一种写法。 */
const placeholderEmail = (id: string, provider: string): string => `${id.toLowerCase()}@${provider}${NO_EMAIL}`;
export const isPlaceholderEmail = (email: string): boolean => email.endsWith(NO_EMAIL);

/** 苹果不发固定的密钥，要用下载的私钥自己签一个，最长半年；每次用到时现签。 */
function appleSecret({ teamId, keyId, clientId, key }: { teamId: string; keyId: string; clientId: string; key: string }): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: teamId, iat: now, exp: now + 3600, aud: "https://appleid.apple.com", sub: clientId })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key: createPrivateKey(key), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function feishuJson(url: string, init: RequestInit): Promise<Record<string, any>> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const body = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok || body.code) throw new Error(`飞书登录失败：${response.status} ${body.code ?? ""} ${body.error_description ?? body.msg ?? ""}`);
  return body;
}

function feishu(clientId: string, clientSecret: string): GenericOAuthConfig {
  return {
    providerId: "feishu",
    name: "飞书",
    clientId,
    clientSecret,
    authorizationUrl: "https://accounts.feishu.cn/open-apis/authen/v1/authorize",
    getToken: async ({ code, redirectURI, codeVerifier }) => {
      const body = await feishuJson("https://accounts.feishu.cn/oauth/v3/token", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectURI, ...(codeVerifier ? { code_verifier: codeVerifier } : {}) }),
      });
      return { tokenType: "Bearer", accessToken: body.access_token as string };
    },
    getUserInfo: async (tokens) => {
      const { data } = await feishuJson("https://open.feishu.cn/open-apis/authen/v1/user_info", { headers: { authorization: `Bearer ${tokens.accessToken}` } });
      // union_id 同一家开发者的应用里都一样，以后换应用也还是这个人
      return data?.union_id ? { id: data.union_id, name: data.name, email: placeholderEmail(data.union_id, "feishu"), emailVerified: false } : null;
    },
  };
}

/** 记下那一家账号的邮箱，绑了几个时分得清是哪一个。ponytail: 单点登录的插件不走这里，只显示名字 */
const getAccountFields = (_: unknown, { email }: { email?: string | null }) => ({ email });

export function loginProviders(env: NodeJS.ProcessEnv = process.env): LoginProviders {
  const views: LoginProviders["views"] = [];
  const social: LoginProviders["social"] = {};
  const generic: GenericOAuthConfig[] = [];
  const trusted: LoginProviders["trusted"] = new Set();
  /** 一家要填的几项：都没填就是不开；只填了一部分多半是漏了，启动时就说清楚，不要等有人点了才发现。 */
  const read = <K extends string>(name: string, keys: readonly K[]): Record<K, string> | undefined => {
    const values = Object.fromEntries(keys.map((key) => [key, env[`HOB_OAUTH_${name}_${key}`]?.trim() ?? ""])) as Record<K, string>;
    const missing = keys.filter((key) => !values[key]);
    if (missing.length === keys.length) return undefined;
    if (missing.length) throw new Error(`第三方登录配置不完整，缺少 ${missing.map((key) => `HOB_OAUTH_${name}_${key}`).join("、")}。`);
    return values;
  };

  const apple = read("APPLE", ["ID", "TEAM_ID", "KEY_ID", "PRIVATE_KEY"]);
  if (apple) {
    const key = apple.PRIVATE_KEY.replace(/\\n/g, "\n");
    const secret = () => appleSecret({ teamId: apple.TEAM_ID, keyId: apple.KEY_ID, clientId: apple.ID, key });
    try { secret(); } catch { throw new Error("HOB_OAUTH_APPLE_PRIVATE_KEY 不是有效的私钥：请填写从 Apple 下载的 .p8 文件的完整内容，换行可写成 \\n。"); }
    const app = env.HOB_OAUTH_APPLE_APP_ID?.trim();
    social.apple = { clientId: apple.ID, get clientSecret() { return secret(); }, audience: [apple.ID, ...(app ? [app] : [])], getAccountFields };
    views.push({ id: "apple", name: "Apple", kind: "apple", ...(app ? { app } : {}) });
  }
  const google = read("GOOGLE", ["ID", "SECRET"]);
  if (google) {
    social.google = { clientId: google.ID, clientSecret: google.SECRET, prompt: "select_account", getAccountFields };
    views.push({ id: "google", name: "Google", kind: "google" });
  }
  const github = read("GITHUB", ["ID", "SECRET"]);
  if (github) {
    social.github = { clientId: github.ID, clientSecret: github.SECRET, getAccountFields };
    views.push({ id: "github", name: "GitHub", kind: "github" });
  }
  const wechat = read("WECHAT", ["ID", "SECRET"]);
  if (wechat) {
    social.wechat = { clientId: wechat.ID, clientSecret: wechat.SECRET };
    views.push({ id: "wechat", name: "微信", kind: "wechat" });
  }
  const lark = read("FEISHU", ["ID", "SECRET"]);
  if (lark) {
    generic.push(feishu(lark.ID, lark.SECRET));
    views.push({ id: "feishu", name: "飞书", kind: "feishu" });
  }
  const oidc = read("OIDC", ["ID", "SECRET", "ISSUER"]);
  if (oidc) {
    const name = env.HOB_OAUTH_OIDC_NAME?.trim() || "SSO";
    // 自己管的单点登录，邮箱是管理员填的、本人改要验证码，可它多半不标「已验证」（Casdoor 后台加的人就是），这时由部署的人担保
    const vouched = ["1", "true"].includes(env.HOB_OAUTH_OIDC_TRUST_EMAIL?.trim() ?? "");
    if (vouched) trusted.add("oidc");
    generic.push({
      providerId: "oidc", name, clientId: oidc.ID, clientSecret: oidc.SECRET, scopes: ["openid", "email", "profile"],
      // 填的是发现文档的完整地址也认
      discoveryUrl: `${oidc.ISSUER.replace(/(\/\.well-known\/openid-configuration)?\/*$/, "")}/.well-known/openid-configuration`, requireIdTokenVerification: true,
      // 有的单点登录不给 name，只给用户名；都没有的话建号时用邮箱前半段
      mapProfileToUser: (profile) => ({ name: (profile.name || profile.preferred_username || profile.username) as string, ...(vouched ? { emailVerified: Boolean(profile.email) } : {}) }),
    });
    views.push({ id: "oidc", name, kind: "oidc" });
  }
  return { views, social, plugins: generic.length ? [genericOAuth({ config: generic })] : [], trusted };
}
