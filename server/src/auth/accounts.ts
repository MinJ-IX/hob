// 多用户的账号：谁是谁、登录、设备。只在打开多用户时加载（better-auth 要多占约 60 MB 内存）。
//
// 库放在服务自己的目录里，不在任何一个用户的目录里。对外的路由在 routes.ts，这里只管账号本身。
import { createHash, randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import { betterAuth, getCurrentAdapter, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { makeSignature, verifyPassword as verifyAuthPassword } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { bearer } from "better-auth/plugins";
import type { Device, DeviceView, LoginLink, Role, SignInMethod, SignUp } from "../../../shared/accounts.ts";
import { isPasswordHash, verifyPassword } from "../password.ts";
import { localKv, type SharedKv } from "../shared-kv.ts";
import type { Mailer } from "./mail.ts";
import { isPlaceholderEmail, VOUCHES, type LoginProviders } from "./providers.ts";
import type { SignUpRules } from "./sign-up.ts";

/** 服务的主人：单机时就在用的那个人，数据目录是 HOB_HOME 本身，不能停用、不能删。 */
export const OWNER_ID = "owner";

/** 网关写给 better-auth 看的客户端地址；请求里自带的一律盖掉。 */
export const CLIENT_IP_HEADER = "x-hob-client-ip";

export interface Account {
  id: string;
  /** 从微信、飞书来的没有邮箱，是空字符串 */
  email: string;
  name: string;
  role: Role;
  disabled: boolean;
  emailVerified: boolean;
  createdAt: Date;
  /** 停着的时候，下一次要在什么时候把他的服务加载起来 */
  wakeAt?: Date;
  /** 上次来是什么时候，差几分钟 */
  seenAt?: Date;
}

/** 账号库里的一行 */
export type Row = Record<string, any>;

/** 接别的实现时，账号库里多记的东西，和一个人来的时候多看的。见 gateway.ts 的 Hosted */
export interface AccountsMore {
  /** 多出来的表、列和建号的规矩。接了它，「注册开着没有」由插件的钩子决定 */
  plugin: BetterAuthPlugin;
  /** 账号这一行里多出来的几列读成什么，并进 Account */
  read: (row: Row) => Partial<Account>;
  /** 登录了、但现在还不能用：回给他看的错误。应用域名、Webhook、电脑、实时连接、签证书也都先问它 */
  refuse: (account: Account) => { code: string; error: string } | undefined;
  /** 他的服务要建起来了 */
  starting: (account: Account, home: string) => void;
  /** 他来过，几分钟一次 */
  visited: (userId: string) => Promise<void>;
}

export interface Identity {
  account: Account;
  sessionId: string;
  /** 从 iPhone 应用来的，包括它里面内嵌的网页 */
  fromApp: boolean;
  /** 续期时要写回浏览器的 Cookie */
  setCookies: string[];
}

export interface AccountsOptions {
  /** SQLite 文件；不填就在内存里（测试） */
  file?: string;
  /** 配了 PostgreSQL 就放在那边，和用户数据同一个库；第一次接上时把 file 里已有的账号搬过去 */
  pool?: Pool;
  /** 浏览器打开 Hob 用的地址，例如 https://hob.example.com */
  publicUrl: string;
  secret: string;
  signUp: () => SignUp;
  /** 名单上的邮箱，注册关着也能进（sign-up.ts） */
  listed?: SignUpRules["listed"];
  /** 填 false 就关掉邮箱密码，只留第三方登录 */
  password?: boolean;
  mail?: Mailer;
  providers?: LoginProviders;
  /** 数试了几次用的，几个进程共用；不填就在内存里。会话不放这里：它清空了也不该让人掉线 */
  kv?: SharedKv;
  more?: Pick<AccountsMore, "plugin" | "read">;
}

const DAY = 86_400;
const SESSION_DAYS = 30;
const APP_CODE_MS = 60_000;
const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

const randomText = (length: number) => Array.from({ length }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export function cookieOf(headers: Headers, name: string): string | undefined {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim());
  }
  return undefined;
}

const withoutTokens = <T extends object>(account: T): T => ({ ...account, ...Object.fromEntries(["accessToken", "refreshToken", "idToken"].filter((key) => key in account).map((key) => [key, null])) });

function openDatabase(file: string | undefined): DatabaseSync {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  if (file) mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file ?? ":memory:");
  if (file) chmodSync(file, 0o600);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  return db;
}

/** 账号库没有回应：不知道他登没登录 */
export class AccountsUnavailable extends Error {}

export class Accounts {
  readonly secure: boolean;
  readonly sessionCookie: string;
  readonly kv: SharedKv;
  /** 踢下线、停用、删号时叫一声，网关去断开已经连着的连接。 */
  onSessionsEnded: (sessionIds: string[]) => void = () => undefined;

  private constructor(
    private readonly options: AccountsOptions,
    private readonly db: DatabaseSync | Pool,
    private readonly auth: ReturnType<typeof betterAuth>,
    private readonly ctx: Awaited<ReturnType<typeof betterAuth>["$context"]>,
    cookieName: string,
    kv: SharedKv,
  ) {
    this.secure = options.publicUrl.startsWith("https:");
    this.sessionCookie = cookieName;
    this.kv = kv;
  }

  static async open(options: AccountsOptions): Promise<Accounts> {
    const db = options.pool ?? openDatabase(options.file);
    const secure = options.publicUrl.startsWith("https:");
    // __Host-：只认本主机种的，同一主域名下别的站点（比如用户做的应用）盖不掉它
    const cookieName = secure ? "__Host-hob-session" : "hob-session";
    const kv = options.kv ?? localKv();
    let accounts: Accounts;
    const config = {
      appName: "Hob",
      baseURL: options.publicUrl,
      secret: options.secret,
      database: db,
      telemetry: { enabled: false },
      logger: { level: "error" },
      trustedOrigins: [new URL(options.publicUrl).origin],
      emailAndPassword: {
        enabled: options.password !== false,
        minPasswordLength: 8,
        maxPasswordLength: 128,
        // 主人的密码是单机时设的，哈希格式不一样
        password: { verify: async (input) => (isPasswordHash(input.hash) ? verifyPassword(input.hash, input.password) : verifyAuthPassword(input)) },
        requireEmailVerification: Boolean(options.mail),
        revokeSessionsOnPasswordReset: true,
        ...(options.mail ? { sendResetPassword: async ({ user, token }) => options.mail!.resetPassword(user.email, `${options.publicUrl}/?reset=${encodeURIComponent(token)}`) } : {}),
      },
      emailVerification: {
        sendOnSignUp: true,
        sendOnSignIn: true,
        autoSignInAfterVerification: true,
        ...(options.mail ? { sendVerificationEmail: async ({ user, url }) => options.mail!.verifyEmail(user.email, url) } : {}),
      },
      user: {
        additionalFields: {
          role: { type: "string", required: true, defaultValue: "member", input: false },
          disabled: { type: "boolean", required: true, defaultValue: false, input: false },
          wakeAt: { type: "date", required: false, input: false },
          seenAt: { type: "date", required: false, input: false },
        },
      },
      session: {
        expiresIn: SESSION_DAYS * DAY,
        updateAge: DAY,
        additionalFields: {
          kind: { type: "string", required: true, defaultValue: "web", input: false },
          deviceName: { type: "string", required: false, input: false },
          // App 里内嵌的网页用的会话记着是哪台设备开的，那台被踢时一起失效
          parentId: { type: "string", required: false, input: false },
        },
      },
      // 同一个邮箱从第三方登录进来：两边都验证过这个邮箱才并到原来的账号，否则要先登录再手动绑定
      account: {
        accountLinking: { enabled: true, trustedProviders: [], allowDifferentEmails: true },
        additionalFields: {
          email: { type: "string", required: false },
          usedAt: { type: "date", required: false, input: false },
        },
      },
      socialProviders: options.providers?.social ?? {},
      rateLimit: {
        enabled: true,
        window: 60,
        max: 100,
        customStorage: { consume: async (key, rule) => ((await kv.increment(`login-rate:${key}`, rule.window)) <= rule.max ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: rule.window }) },
        customRules: {
          "/sign-in/email": { window: 60, max: 10 },
          "/sign-up/email": { window: 3600, max: 20 },
          "/request-password-reset": { window: 3600, max: 10 },
          "/send-verification-email": { window: 3600, max: 10 },
        },
      },
      databaseHooks: {
        user: {
          create: {
            before: async (user, context) => {
              // 接了 more 的由插件的钩子决定。不能回 403：配了发信时 better-auth 会把它说成注册成功
              if (!options.more && !accounts.passes(user, context) && options.signUp() !== "open") throw new APIError("BAD_REQUEST", { code: "SIGN_UP_CLOSED", message: "sign up refused" });
              // 苹果只在第一次给名字，有的人干脆没填
              return { data: { ...user, name: user.name?.trim() || (isPlaceholderEmail(user.email) ? "Hob" : user.email.split("@")[0]!) } };
            },
          },
        },
        // 只用第三方认人，不替用户调它们的接口：令牌不留在库里
        account: { create: { before: async (account) => {
          // 同一家里换了个人、用着同一个邮箱（离职的人的邮箱给了新人）：不能并进原来那个人的账号
          if (await accounts.hasProvider(account.userId, account.providerId)) throw new APIError("FORBIDDEN", { code: "account_not_linked", message: "another person of this provider is linked" });
          return { data: withoutTokens(account) };
        } }, update: { before: async (account) => ({ data: withoutTokens(account) }) } },
        session: {
          create: {
            before: async (session) => {
              const user = await accounts.row("user", session.userId);
              if (user?.disabled) throw new APIError("FORBIDDEN", { code: "ACCOUNT_DISABLED", message: "account disabled" });
            },
            after: async (session, context) => accounts.markUsed(session.userId, context),
          },
        },
      },
      advanced: {
        useSecureCookies: false,
        cookies: { session_token: { name: cookieName, attributes: { secure, path: "/", httpOnly: true, sameSite: "lax" } } },
        ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
        // 用户 id 会出现在目录名和应用的主机名里，只用小写字母和数字
        database: { generateId: ({ model }) => (model === "user" ? `u${randomText(11)}` : randomBytes(16).toString("hex")) },
      },
      // 只收签过名的令牌：光拿到数据库里的内容登不进来
      plugins: [bearer({ requireSignature: true }), ...(options.more ? [options.more.plugin] : []), ...(options.providers?.plugins ?? [])],
    } satisfies BetterAuthOptions;
    await (await getMigrations(config)).runMigrations();
    const auth = betterAuth(config) as unknown as ReturnType<typeof betterAuth>;
    accounts = new Accounts(options, db, auth, await auth.$context, cookieName, kv);
    if (options.pool && options.file && existsSync(options.file)) await accounts.bringOver(options.file, config);
    return accounts;
  }

  /** 以前账号存在本机，现在换成 PostgreSQL：那边还没有人的话搬过去。登录会话不搬，重新登录一次就好。 */
  private async bringOver(file: string, config: BetterAuthOptions): Promise<void> {
    if (await this.ctx.adapter.count({ model: "user" })) return;
    const db = openDatabase(file);
    try {
      const old = { ...config, database: db };
      await (await getMigrations(old)).runMigrations();
      const from = (await betterAuth(old).$context).adapter;
      await this.ctx.adapter.transaction(async (to) => {
        // 账号本身，加上插件自己带的表
        const own = Object.keys(this.options.more?.plugin.schema ?? {}).filter((model) => !["user", "account", "session", "verification"].includes(model));
        for (const model of ["user", "account", ...own]) {
          // ponytail: 一次读完，几万个账号以内够用
          for (const data of await from.findMany<Row>({ model, limit: 1_000_000 })) await to.create({ model, data, forceAllowId: true });
        }
      });
    } finally { db.close(); }
  }

  /** 连接池是整个进程共用的，不在这里关。 */
  close(): void {
    if (!this.options.pool) (this.db as DatabaseSync).close();
  }

  /** 交给 better-auth 自己的一条路由；它负责来源检查、限速和 Cookie。 */
  handle(path: string, headers: Headers, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Response> {
    const forwarded = new Headers();
    for (const name of ["cookie", "authorization", "origin", "referer", "user-agent", "accept-language", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", CLIENT_IP_HEADER]) {
      const value = headers.get(name);
      if (value !== null) forwarded.set(name, value);
    }
    if (body !== undefined) forwarded.set("content-type", "application/json");
    return this.auth.handler(new Request(`${this.options.publicUrl}/api/auth${path}`, { method, headers: forwarded, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  }

  // ---------- 认人 ----------

  /** 带着的 Cookie 或令牌是谁的；没登录、过期、停用都是 undefined。查不了的抛 AccountsUnavailable：当成没登录，网页和 App 会让人重新登录。 */
  async identify(headers: Headers): Promise<Identity | undefined> {
    if (!headers.has("authorization") && !cookieOf(headers, this.sessionCookie)) return undefined;
    const result = await this.auth.api.getSession({ headers, returnHeaders: true }).catch((error: unknown) => {
      if (error instanceof APIError && error.statusCode < 500) return undefined;
      throw new AccountsUnavailable("账号库没有回应", { cause: error });
    });
    const found = result?.response as { user: Row; session: Row } | null | undefined;
    if (!found || found.user.disabled) return undefined;
    // App 里内嵌的网页：开它的那台设备已经退出或过期，它也不算数
    if (found.session.parentId && !(await this.row("session", found.session.parentId))) return undefined;
    return { account: this.account(found.user), sessionId: found.session.id, fromApp: Boolean(found.session.parentId) || found.session.kind === "ios", setCookies: result!.headers.getSetCookie() };
  }

  private account(row: Row): Account {
    return {
      id: row.id, email: isPlaceholderEmail(row.email) ? "" : row.email, name: row.name, role: row.role, disabled: Boolean(row.disabled), emailVerified: Boolean(row.emailVerified), createdAt: new Date(row.createdAt),
      ...(row.wakeAt ? { wakeAt: new Date(row.wakeAt) } : {}),
      ...(row.seenAt ? { seenAt: new Date(row.seenAt) } : {}),
      ...this.options.more?.read(row),
    };
  }

  /** 读写账号库都走这里：注册时 better-auth 开着事务，SQLite 只有一条连接，绕开这个事务去查会互相等死。 */
  store() {
    return getCurrentAdapter(this.ctx.adapter);
  }

  async row(model: string, id: string): Promise<Row | null> {
    return (await this.store()).findOne<Row>({ model, where: [{ field: "id", value: id }] });
  }

  async get(id: string): Promise<Account | undefined> {
    const row = await this.row("user", id);
    return row ? this.account(row) : undefined;
  }

  /** 按名字或邮箱找人，新来的在前；不写就是全部。 */
  async search({ text, limit, offset }: { text?: string; limit: number; offset: number }): Promise<{ accounts: Account[]; total: number }> {
    const store = await this.store();
    const where = text ? (["email", "name"] as const).map((field) => ({ field, operator: "contains" as const, value: field === "email" ? text.toLowerCase() : text, connector: "OR" as const })) : [];
    const [rows, total] = await Promise.all([
      store.findMany<Row>({ model: "user", where, sortBy: { field: "createdAt", direction: "desc" }, limit, offset }),
      store.count({ model: "user", where }),
    ]);
    return { accounts: rows.map((row) => this.account(row)), total };
  }

  // ---------- 建号 ----------

  /** 打开多用户时把原来那个人登记成主人；密码沿用原来的哈希。 */
  async ensureOwner(owner: { email: string; name: string; passwordHash: string }): Promise<void> {
    if (await this.row("user", OWNER_ID)) return;
    const now = new Date();
    await (await this.store()).create({ model: "user", forceAllowId: true, data: { id: OWNER_ID, email: owner.email.toLowerCase(), name: owner.name, emailVerified: true, role: "owner", disabled: false, createdAt: now, updatedAt: now } });
    await this.ctx.internalAdapter.linkAccount({ userId: OWNER_ID, providerId: "credential", accountId: OWNER_ID, password: owner.passwordHash });
  }

  /**
   * 不看注册开没开就能进：邮箱在名单上，或者是从主人自己管的那一家登录回来的。
   * 名单上的邮箱要确认过是他的：对方说验证过，或者用密码注册、点了验证邮件才能登录。不然谁都能冒填一个名单上的。
   */
  passes(user: { email: string; emailVerified: boolean }, context?: { path?: string; params?: Row } | null): boolean {
    if (context?.path?.startsWith("/callback/") && this.options.providers?.trusted.has(context.params?.id)) return true;
    const proven = user.emailVerified || (context?.path === "/sign-up/email" && Boolean(this.options.mail));
    return proven && Boolean(this.options.listed?.(user.email));
  }

  /** 用密码注册之前先问让不让进。要在查这个邮箱有没有人用之前问：不然能靠回答不同，试出谁注册过。 */
  signUpRefusal(email: string): string | undefined {
    if (this.options.more || this.passes({ email, emailVerified: false }, { path: "/sign-up/email" })) return undefined;
    return this.options.signUp() === "open" ? undefined : "SIGN_UP_CLOSED";
  }

  // ---------- 管理 ----------

  async update(id: string, patch: { name?: string; disabled?: boolean; seenAt?: Date }): Promise<Account | undefined> {
    const row = await (await this.store()).update<Row>({ model: "user", where: [{ field: "id", value: id }], update: { ...patch, updatedAt: new Date() } });
    if (patch.disabled) await this.endSessions(id);
    return row ? this.account(row) : undefined;
  }

  async setWake(id: string, at: Date | undefined): Promise<void> {
    await (await this.store()).update({ model: "user", where: [{ field: "id", value: id }], update: { wakeAt: at ?? null } });
  }

  /** 到这个时间为止该加载起来的人。 */
  async dueWakes(before: Date): Promise<string[]> {
    const rows = await (await this.store()).findMany<Row>({ model: "user", where: [{ field: "wakeAt", operator: "lte", value: before }, { field: "disabled", value: false }], limit: 1000 });
    return rows.filter((row) => row.wakeAt).map((row) => row.id);
  }

  /** 给忘了密码的人一个重设链接，一小时有效。没配发信时才交给管的人转交，配了用下面的直接寄给本人。 */
  async resetLink(id: string): Promise<string> {
    const token = randomBytes(24).toString("base64url");
    await this.ctx.internalAdapter.createVerificationValue({ identifier: `reset-password:${token}`, value: id, expiresAt: new Date(Date.now() + 3600_000) });
    return `${this.options.publicUrl}/?reset=${token}`;
  }

  async mailResetLink({ id, email }: Account): Promise<void> {
    await this.options.mail!.resetPassword(email, await this.resetLink(id));
  }

  async checkPassword(id: string, password: string): Promise<boolean> {
    const credential = await this.ctx.internalAdapter.findCredentialAccount(id);
    return Boolean(credential?.password) && this.ctx.password.verify({ hash: credential!.password!, password });
  }

  /** 换密码：其他设备都退出，正在用的这台（和它开的内嵌网页）接着用。 */
  async changePassword(id: string, password: string, keepSession: string): Promise<void> {
    await this.ctx.internalAdapter.updatePassword(id, await this.ctx.password.hash(password));
    await this.end((await this.sessions(id)).filter((row) => row.id !== keepSession && row.parentId !== keepSession));
  }

  private async hasProvider(userId: string, providerId: string): Promise<boolean> {
    return (await (await this.store()).count({ model: "account", where: [{ field: "userId", value: userId }, { field: "providerId", value: providerId }] })) > 0;
  }

  // ---------- 登录方式 ----------

  /** 这次登录用的是哪一种。App 换来的会话不是一次登录，没有 context。 */
  private async markUsed(userId: string, context: { path?: string; params?: Row; body?: Row } | null | undefined): Promise<void> {
    const path = context?.path ?? "";
    const providerId = path.startsWith("/callback/") ? context?.params?.id : path === "/sign-in/social" ? context?.body?.provider : ["/sign-in/email", "/sign-up/email", "/verify-email"].includes(path) ? "credential" : undefined;
    if (providerId) await (await this.store()).updateMany({ model: "account", where: [{ field: "userId", value: userId }, { field: "providerId", value: providerId }], update: { usedAt: new Date() } });
  }

  /** 每个人有哪几种登录方式，先有的在前；关掉了密码登录，以前设过的密码不算。 */
  async signIns(userIds: string[]): Promise<Map<string, SignInMethod[]>> {
    const found = new Map<string, SignInMethod[]>(userIds.map((id) => [id, []])), names = new Map(this.options.providers?.views.map(({ id, name }) => [id, name]));
    const rows = await (await this.store()).findMany<Row>({ model: "account", where: [{ field: "userId", operator: "in", value: userIds }], sortBy: { field: "createdAt", direction: "asc" }, limit: 1_000_000 });
    for (const { userId, providerId, password, email, createdAt, usedAt } of rows) {
      const own = providerId === "credential";
      if (own && (!password || this.options.password === false)) continue;
      found.get(userId)!.push({ id: own ? "password" : providerId, name: own ? "Password" : names.get(providerId) ?? providerId, ...(email && !isPlaceholderEmail(email) ? { email } : {}), since: new Date(createdAt).toISOString(), ...(usedAt ? { usedAt: new Date(usedAt).toISOString() } : {}) });
    }
    return found;
  }

  /** 设置里「第三方登录」那几行：开着的每一家绑了没有。绑定要对方说明邮箱验证过，微信和飞书不说明，只有原来就用它注册的才列。 */
  async links(userId: string): Promise<LoginLink[]> {
    const views = this.options.providers?.views ?? [], methods = (await this.signIns([userId])).get(userId)!;
    const usable = methods.filter(({ id }) => id === "password" || views.some((view) => view.id === id));
    return views.flatMap(({ app: _, ...view }) => {
      const linked = usable.find(({ id }) => id === view.id);
      return linked ? [{ ...view, since: linked.since, ...(linked.email ? { email: linked.email } : {}), ...(usable.length === 1 ? { only: true as const } : {}) }] : VOUCHES.has(view.kind) ? [view] : [];
    });
  }

  async unlink(userId: string, providerId: string): Promise<void> {
    await (await this.store()).deleteMany({ model: "account", where: [{ field: "userId", value: userId }, { field: "providerId", value: providerId }] });
  }

  /** 关掉密码登录以后，以前设过的也当没有：改密码的入口不出现，注销时也不问 */
  async hasPassword(id: string): Promise<boolean> {
    return this.options.password !== false && Boolean((await this.ctx.internalAdapter.findCredentialAccount(id))?.password);
  }

  /** 删掉账号本身；数据目录由网关收拾。 */
  async remove(id: string): Promise<void> {
    if (id === OWNER_ID) throw new Error("不能删除服务所有者");
    await this.endSessions(id);
    await this.ctx.internalAdapter.deleteUser(id);
  }

  // ---------- 设备 ----------

  private async sessions(userId: string): Promise<Row[]> {
    return (await this.store()).findMany<Row>({ model: "session", where: [{ field: "userId", value: userId }, { field: "expiresAt", operator: "gt", value: new Date() }], sortBy: { field: "updatedAt", direction: "desc" }, limit: 1000 });
  }

  async devices(userId: string, currentSession: string): Promise<DeviceView[]> {
    return (await this.sessions(userId)).filter((row) => !row.parentId).map((row) => ({
      id: row.id, kind: row.kind === "ios" ? "ios" : "web", name: row.deviceName || row.userAgent || "", current: row.id === currentSession,
      createdAt: new Date(row.createdAt).toISOString(), lastSeenAt: new Date(row.updatedAt).toISOString(),
    }));
  }

  /** 结束这个人的会话：给了 id 就只结束那台设备（连同它开的内嵌网页），没给就是全部。 */
  async endSessions(userId: string, sessionId?: string): Promise<boolean> {
    return this.end((await this.sessions(userId)).filter((row) => sessionId === undefined || row.id === sessionId || row.parentId === sessionId));
  }

  private async end(ended: Row[]): Promise<boolean> {
    if (!ended.length) return false;
    await this.ctx.internalAdapter.deleteSessions(ended.map((row) => row.token));
    this.onSessionsEnded(ended.map((row) => row.id));
    return true;
  }

  /** 开一个会话，返回能放进 Authorization 头或 Cookie 的签名令牌。 */
  private async openSession(userId: string, fields: Row): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const session = await this.ctx.internalAdapter.createSession(userId, false, fields, true) as Row | null;
    if (!session) throw new Error("没能建立登录会话");
    return { token: `${session.token}.${await makeSignature(session.token, this.ctx.secret)}`, sessionId: session.id, expiresAt: new Date(session.expiresAt) };
  }

  /** 网页登录好的人点了「登录 App」：给一个一次性的码，App 拿它和自己的 verifier 来换令牌。 */
  async createAppCode(userId: string, challenge: string): Promise<string> {
    const code = randomBytes(32).toString("base64url");
    await this.ctx.internalAdapter.createVerificationValue({ identifier: `app-code:${sha256(code)}`, value: JSON.stringify({ userId, challenge }), expiresAt: new Date(Date.now() + APP_CODE_MS) });
    return code;
  }

  async exchangeAppCode(code: string, verifier: string, device: Device): Promise<AppLogin | undefined> {
    const stored = await this.ctx.internalAdapter.consumeVerificationValue(`app-code:${sha256(code)}`);
    if (!stored || new Date(stored.expiresAt).getTime() < Date.now()) return undefined;
    const { userId, challenge } = JSON.parse(stored.value) as { userId: string; challenge: string };
    if (createHash("sha256").update(verifier).digest("base64url") !== challenge) return undefined;
    return this.appLogin(userId, device);
  }

  async appLogin(userId: string, device: Device): Promise<AppLogin | undefined> {
    const account = await this.get(userId);
    if (!account || account.disabled) return undefined;
    const label = [device.name, device.model].filter(Boolean).join(" · ").slice(0, 100);
    const opened = await this.openSession(userId, { kind: "ios", deviceName: label || "iPhone", userAgent: device.appVersion ? `Hob iOS ${device.appVersion.slice(0, 20)}` : "Hob iOS" });
    return { ...opened, account };
  }

  /** App 里内嵌的网页要的 Cookie：一天有效，跟着开它的那台设备。 */
  async webSession(userId: string, parentId: string): Promise<{ name: string; value: string; path: string; secure: boolean; expiresAt: string }> {
    const { token } = await this.openSession(userId, { kind: "web", parentId, userAgent: "Hob iOS WebView" });
    const expiresAt = new Date(Date.now() + DAY * 1000);
    return { name: this.sessionCookie, value: encodeURIComponent(token), path: "/", secure: this.secure, expiresAt: expiresAt.toISOString() };
  }
}

export interface AppLogin { token: string; sessionId: string; expiresAt: Date; account: Account }
