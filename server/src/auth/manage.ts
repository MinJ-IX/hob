// 管理别人的账号：停用、删除、重设密码、开不开放注册。怎样才算数、先后做什么都在这里，
// 设置里的「多用户」页（multi-user.ts）用它。不成的抛 ManageError，只带代码，怎么跟人说由用的那边定。
import type { MemberView, SignUp } from "../../../shared/accounts.ts";
import { OWNER_ID, type Account, type Accounts } from "./accounts.ts";

export interface ManageHost {
  accounts: Accounts;
  signUp: () => SignUp;
  setSignUp: (mode: SignUp) => void;
  /** 注册方式由环境变量 HOB_SIGN_UP 定死了，改不了 */
  signUpFixed?: boolean;
  password?: boolean;
  mailReady: boolean;
  /** 停掉这个人的服务；remove 时连账号和数据目录一起删 */
  unload: (userId: string, options?: { remove?: boolean }) => Promise<void>;
}

export type ManageCode = "bad_request" | "no_user" | "owner" | "sign_up_fixed" | "no_password" | "no_email" | "no_model";
const STATUS: Partial<Record<ManageCode, 404 | 409>> = { no_user: 404, sign_up_fixed: 409 };

export class ManageError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(readonly code: ManageCode) { super(code); this.status = STATUS[code] ?? 400; }
}
const bad = (): never => { throw new ManageError("bad_request"); };

export class Manage {
  constructor(private readonly host: ManageHost) {}

  view({ id, name, email, disabled, createdAt, seenAt }: Account): MemberView {
    return { id, name, email, disabled, createdAt: createdAt.toISOString(), ...(seenAt ? { lastSeenAt: seenAt.toISOString() } : {}) };
  }
  views(people: Account[]): MemberView[] { return people.map((person) => this.view(person)); }

  /** 找到这个人；不能是主人 */
  private async member(id: string): Promise<Account> {
    if (id === OWNER_ID) throw new ManageError("owner");
    return await this.host.accounts.get(id) ?? (() => { throw new ManageError("no_user"); })();
  }

  setSignUp(mode: unknown): SignUp {
    if (mode !== "closed" && mode !== "open") return bad();
    if (this.host.signUpFixed) throw new ManageError("sign_up_fixed");
    this.host.setSignUp(mode);
    return mode;
  }

  async patchUser(id: string, input: Record<string, unknown>): Promise<Account> {
    const { accounts } = this.host;
    if (!(await accounts.get(id))) throw new ManageError("no_user");
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 60) : undefined;
    if (name === "" || (input.disabled !== undefined && typeof input.disabled !== "boolean")) bad();
    if (id === OWNER_ID && input.disabled) throw new ManageError("owner");
    const user = await accounts.update(id, { ...(name ? { name } : {}), ...(typeof input.disabled === "boolean" ? { disabled: input.disabled } : {}) });
    if (input.disabled === true) await this.host.unload(id);
    return user!;
  }

  async removeUser(id: string): Promise<void> {
    await this.member(id);
    await this.host.unload(id, { remove: true });
  }

  /**
   * 拿到重设链接就等于能登录那个账号、看到他的对话。配了发信就直接寄给本人，管的人拿不到；没配时才交给管的人转交。
   * 主人的只能自己收邮件或在服务器上改。
   */
  async resetLink(id: string): Promise<{ url: string } | { sent: true }> {
    const { accounts, mailReady, password } = this.host;
    if (id !== OWNER_ID && password === false) throw new ManageError("no_password");
    const user = await this.member(id);
    if (!mailReady) return { url: await accounts.resetLink(id) };
    if (!user.email) throw new ManageError("no_email");
    await accounts.mailResetLink(user);
    return { sent: true };
  }
}
