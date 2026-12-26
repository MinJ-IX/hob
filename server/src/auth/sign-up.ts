// 谁能注册、能不能用密码登录。写了环境变量就以它为准，页面上改不了。
import type { AuthInfo, SignUp } from "../../../shared/accounts.ts";
import { VOUCHES } from "./providers.ts";

export interface SignUpRules {
  /** HOB_SIGN_UP；没写就用 config.json 里的 */
  mode?: SignUp;
  /** HOB_ALLOWED_EMAILS：名单上的邮箱，注册关着也能进。只有确认过是本人的邮箱才拿来问（见 accounts.ts 的 passes） */
  listed?: (email: string) => boolean;
  /** 名单原样，给主人看 */
  allowed: string[];
  /** HOB_PASSWORD_LOGIN=0 时是 false：只留第三方登录 */
  password: boolean;
}

export function signUpRules(providers: AuthInfo["providers"], env: NodeJS.ProcessEnv = process.env): SignUpRules {
  const mode = env.HOB_SIGN_UP?.trim();
  if (mode && mode !== "closed" && mode !== "open") throw new Error(`HOB_SIGN_UP 只能是 closed（不开放注册）或 open（开放注册）。当前值：${mode}`);

  const list = (env.HOB_ALLOWED_EMAILS ?? "").toLowerCase().split(/[\s,，]+/).filter(Boolean).map((item) => item.replace(/^@/, ""));
  const wrong = list.find((item) => !/^([^\s@]+@)?[^\s@.]+(\.[^\s@.]+)+$/.test(item));
  if (wrong) throw new Error(`HOB_ALLOWED_EMAILS 里的「${wrong}」不是邮箱也不是域名。写法例：lin@example.com,example.org`);
  const allowed = new Set(list);

  const password = !["0", "false"].includes(env.HOB_PASSWORD_LOGIN?.trim() ?? "");
  if (!password && !providers.some(({ kind }) => VOUCHES.has(kind))) {
    throw new Error(`HOB_PASSWORD_LOGIN=0 已关闭密码登录，但${providers.length ? "微信和飞书不提供已验证的邮箱，服务所有者无法使用它们登录" : "未配置任何第三方登录"}。先配好 Apple、Google、GitHub 或 OIDC 中的一家（HOB_OAUTH_…）。`);
  }
  return {
    password,
    allowed: list,
    ...(mode ? { mode: mode as SignUp } : {}),
    // 子域名要单独写：写了 example.org 不等于信任它下面所有的主机
    ...(list.length ? { listed: (email) => allowed.has(email.toLowerCase()) || allowed.has(email.toLowerCase().split("@")[1] ?? "") } : {}),
  };
}
