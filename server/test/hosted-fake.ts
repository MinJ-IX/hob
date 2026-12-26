// 测试里扮另一套实现接进入口（gateway.ts 的 Hosted）：账号多记一列「先扣着」，给大家用什么由测试说了算。
import type { BetterAuthPlugin } from "better-auth";
import type { SharedModel, SharedWay } from "../../shared/accounts.ts";
import { Manage, ManageError, type ManageCode } from "../src/auth/manage.ts";
import type { Sharing } from "../src/auth/sharing.ts";
import type { GatewayInside, Hosted } from "../src/gateway.ts";

export const heldPlugin = { id: "fake-held", schema: { user: { fields: { held: { type: "boolean", required: false, input: false } } } } } satisfies BetterAuthPlugin;
type Held = { held?: true };

export function fakeHosted() {
  let inside!: GatewayInside, manage!: Manage;
  const state = { models: [] as SharedModel[], ways: new Set<SharedWay>(), started: [] as string[], visited: [] as string[] };
  const sharing: Sharing = { models: () => state.models, defaults: () => ({}), on: (what) => state.ways.has(what) };
  const hosted: Hosted = {
    accounts: {
      plugin: heldPlugin,
      read: (row) => (row.held ? { held: true } as Held : {}),
      refuse: (account) => ((account as Held).held ? { code: "account.held", error: "账号还不能用" } : undefined),
      starting: (account) => { state.started.push(account.id); },
      visited: async (id) => { state.visited.push(id); },
    },
    sharing,
    extras: { paths: [], routes: () => undefined, info: () => ({}), me: ({ account }) => ((account as Held).held ? { held: true } : {}), explain: () => undefined },
    attach: (given) => { inside = given; manage = new Manage(given); },
  };
  return {
    hosted, sharing, state,
    get inside() { return inside; },
    get manage() { return manage; },
    /** 扣住或放开一个人 */
    hold: async (id: string, held: boolean) => (await inside.accounts.store()).update({ model: "user", where: [{ field: "id", value: id }], update: { held } }),
  };
}

/** 不收的话是哪个原因；收了就没有 */
export const refusal = async (work: () => unknown): Promise<ManageCode | undefined> => {
  try { await work(); return undefined; }
  catch (error) { if (error instanceof ManageError) return error.code; throw error; }
};
