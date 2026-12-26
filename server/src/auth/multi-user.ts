// 设置 → 多用户：自己部署给家人、同事用的服务器，主人在这一页管人、定共用。
// 只有主人的服务里装着它，别人问到就是「接口不存在」。
import type { Context, Hono } from "hono";
import { t } from "../../../shared/i18n.ts";
import { SHARED_WAYS, type MultiUserPatch, type MultiUserView, type SharedWay } from "../../../shared/accounts.ts";
import type { HobRuntime } from "../runtime.ts";
import { OWNER_ID } from "./accounts.ts";
import { Manage, ManageError, type ManageCode, type ManageHost } from "./manage.ts";
import type { ShareableModel } from "./shared-models.ts";
import type { OwnerSharing } from "./sharing.ts";

export interface MultiUserHost extends ManageHost {
  /** 注册关着也能注册的邮箱和域名，HOB_ALLOWED_EMAILS 里写的 */
  allowed: string[];
  sharing: Pick<OwnerSharing, "models" | "choose">;
  shareable: () => Promise<ShareableModel[]>;
  /** 联网搜索、图像生成、语义检索：开没开，主人那边配好没有 */
  way: (what: SharedWay) => { on: boolean; ready: boolean };
  setWay: (what: SharedWay, on: boolean) => Promise<void>;
  /** problem 是想开云桌面却开不了的原因 */
  desktops: () => Promise<{ problem?: string }>;
}

/** 一页最多列多少人；再多的靠搜名字和邮箱找 */
const PAGE = 100;

export class MultiUser {
  private readonly manage: Manage;
  constructor(private readonly host: MultiUserHost, private readonly owner: HobRuntime) { this.manage = new Manage(host); }

  async view(search = ""): Promise<MultiUserView> {
    const { host, owner } = this, { accounts } = host, shared = host.sharing.models(owner.home);
    const [found, shareable, mine, vendors, desktops] = await Promise.all([accounts.search({ text: search.trim().slice(0, 200), limit: PAGE + 1, offset: 0 }), host.shareable(), owner.models.get(), owner.providers.view(), host.desktops()]);
    const people = found.accounts.filter(({ id }) => id !== OWNER_ID), can = new Set(shareable.map(({ ref }) => ref));
    const vendor = new Map([...vendors.builtin, ...vendors.pluginProviders ?? [], ...vendors.providers.flatMap((item) => (item.kind === "custom" ? [{ id: item.id, name: item.name }] : []))].map(({ id, name }) => [id, name]));
    const names = new Map(mine.map((model) => [model.ref, model])), chosen = new Set(shared.map(({ ref }) => ref));
    // 照主人「可用模型」的次序；已经在给大家用、名单里又没有的接在后面
    const refs = [...new Set([...owner.settings.settings.models.roster.map(({ ref }) => ref), ...chosen])].filter((ref) => names.has(ref) || chosen.has(ref));
    return {
      signUp: host.signUp(), ...(host.signUpFixed ? { signUpFixed: true as const } : {}), ...(host.allowed.length ? { allowed: host.allowed } : {}),
      users: this.manage.views(people).slice(0, PAGE), total: found.total - (found.accounts.length - people.length),
      models: refs.map((ref) => {
        const provider = ref.slice(0, ref.indexOf("/"));
        return { ref, name: names.get(ref)?.name ?? ref, provider: vendor.get(provider) || provider, shared: chosen.has(ref), ...(names.has(ref) ? can.has(ref) ? {} : { personal: true as const } : { gone: true as const }) };
      }),
      ways: Object.fromEntries(SHARED_WAYS.map((what) => [what, host.way(what)])) as MultiUserView["ways"],
      ...(desktops.problem ? { desktopProblem: desktops.problem } : {}),
      ...(host.password === false ? { password: false as const } : {}),
    };
  }

  /** 写了哪项改哪项 */
  async change(patch: Partial<Record<keyof MultiUserPatch, unknown>>): Promise<void> {
    const { manage, host } = this;
    if (patch.signUp !== undefined) manage.setSignUp(patch.signUp);
    if (patch.models !== undefined) {
      if (!Array.isArray(patch.models)) throw new ManageError("bad_request");
      if (!(await host.sharing.choose([...new Set(patch.models as string[])]))) throw new ManageError("no_model");
    }
    for (const what of SHARED_WAYS) {
      const on = patch[what];
      if (on === undefined) continue;
      if (typeof on !== "boolean") throw new ManageError("bad_request");
      await host.setWay(what, on);
    }
  }

  readonly patchUser = (id: string, input: Record<string, unknown>) => this.manage.patchUser(id, input);
  readonly removeUser = (id: string) => this.manage.removeUser(id);
  readonly resetLink = (id: string) => this.manage.resetLink(id);
}

/** 不列出来就是照原样；这一页里做得到的几种 */
function explain(code: ManageCode): string {
  switch (code) {
    case "no_user": return t("该用户不存在。");
    case "owner": return t("无法对服务所有者进行此操作。");
    case "sign_up_fixed": return t("注册方式由环境变量 {name} 设置，无法在此修改。", { name: "HOB_SIGN_UP" });
    case "no_password": return t("已关闭密码登录，无需重设密码。");
    case "no_email": return t("该用户没有邮箱，无法发送重设密码的邮件。");
    case "no_model": return t("该模型已不可用，请刷新后重试。");
    default: return t("填写的内容无效，请检查后重试。");
  }
}

export function registerMultiUserRoutes(app: Hono, runtime: HobRuntime): void {
  const base = "/api/multi-user";
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const value: unknown = await c.req.json().catch(() => undefined);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  };
  const route = (method: "GET" | "PATCH" | "POST" | "DELETE", path: string, run: (page: MultiUser, c: Context) => Promise<object | void>) =>
    app.on(method, `${base}${path}`, async (c) => {
      if (!runtime.multiUser) return c.json({ error: t("接口不存在"), code: "not_found" }, 404);
      try { return c.json(await run(runtime.multiUser, c) ?? await runtime.multiUser.view(), 200, { "cache-control": "no-store" }); }
      catch (error) {
        if (!(error instanceof ManageError)) throw error;
        return c.json({ error: explain(error.code), code: error.code }, error.status);
      }
    });
  // 没有别的可回的，都回最新的一整份
  route("GET", "", (page, c) => page.view(c.req.query("search")));
  route("PATCH", "", async (page, c) => page.change(await body(c)));
  route("PATCH", "/users/:id", async (page, c) => { await page.patchUser(c.req.param("id")!, await body(c)); });
  route("DELETE", "/users/:id", (page, c) => page.removeUser(c.req.param("id")!));
  route("POST", "/users/:id/reset-link", (page, c) => page.resetLink(c.req.param("id")!));
}
