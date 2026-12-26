// 账号放在 PostgreSQL：注册、登录照常；原来在本机的账号第一次接上时搬过去，插件多记的列和表也一起。
// 平时用内嵌的 PostgreSQL（pglite），填 HOB_TEST_DATABASE_URL 连真的再跑一遍。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetterAuthPlugin } from "better-auth";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Accounts, OWNER_ID, type AccountsOptions } from "../src/auth/accounts.ts";
import { hashPassword } from "../src/password.ts";

const URL_ = "https://hob.example.com";
const url = process.env.HOB_TEST_DATABASE_URL;
let pool: Pool, close: () => Promise<unknown>, dir: string;

/** 多记一列、多带一张表的插件 */
const plugin = {
  id: "fake-more",
  schema: {
    note: { fields: { userId: { type: "string", required: true }, text: { type: "string", required: true } } },
    user: { fields: { held: { type: "boolean", required: false, input: false } } },
  },
} satisfies BetterAuthPlugin;
const more: AccountsOptions["more"] = { plugin, read: (row) => (row.held ? { held: true } as object : {}) };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hob-accounts-pg-"));
  if (url) {
    const { default: pg } = await import("pg");
    pool = new pg.Pool({ connectionString: url });
    await pool.query(`DROP TABLE IF EXISTS "note", "verification", "account", "session", "user" CASCADE`);
    close = () => pool.end();
    return;
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  // pglite 只有一条连接：借出去的还回来，下一个才能用
  let last = Promise.resolve();
  pool = {
    connect: async () => {
      const before = last;
      let release = () => {};
      last = new Promise<void>((done) => { release = done; });
      await before;
      return { release, query: async (text: string, values: unknown[] = []) => { const { rows, affectedRows } = await pg.query(text, values); return { rows, rowCount: affectedRows ?? rows.length, command: text.trim().split(/\s/)[0]!.toUpperCase() }; } };
    },
  } as unknown as Pool;
  close = () => pg.close();
}, 60_000);
afterAll(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });

const open = (extra: Partial<AccountsOptions>) => Accounts.open({ publicUrl: URL_, secret: "auth-secret-for-tests-0123456789", signUp: () => "open", file: join(dir, "accounts.db"), more, ...extra });
const post = (accounts: Accounts, path: string, body: object) => accounts.handle(path, new Headers({ origin: URL_, "x-hob-client-ip": "203.0.113.9" }), body);

it("本机的账号搬过去：密码、停用、插件的列和表都在；再打开不重复搬；之后的注册写在新地方", async () => {
  const local = await open({});
  await local.ensureOwner({ email: "owner@example.com", name: "主人", passwordHash: hashPassword("owner-password") });
  expect((await post(local, "/sign-up/email", { email: "a@example.com", password: "member-password", name: "甲" })).status).toBe(200);
  const a = (await local.search({ text: "a@example.com", limit: 1, offset: 0 })).accounts[0]!;
  await local.update(a.id, { disabled: true });
  await (await local.store()).update({ model: "user", where: [{ field: "id", value: a.id }], update: { held: true } });
  await (await local.store()).create({ model: "note", data: { userId: a.id, text: "记着" } });
  local.close();

  const remote = await open({ pool });
  await remote.ensureOwner({ email: "owner@example.com", name: "主人", passwordHash: hashPassword("another") });
  expect((await remote.search({ limit: 10, offset: 0 })).total).toBe(2);
  expect(await remote.get(a.id)).toMatchObject({ name: "甲", disabled: true, email: "a@example.com", held: true });
  expect(await (await remote.store()).findMany({ model: "note", where: [{ field: "userId", value: a.id }] })).toMatchObject([{ text: "记着" }]);
  expect(await remote.checkPassword(OWNER_ID, "owner-password")).toBe(true);
  const joined = await post(remote, "/sign-up/email", { email: "b@example.com", password: "member-password", name: "乙" });
  expect(joined.status, await joined.clone().text()).toBe(200);
  const cookie = joined.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
  expect((await remote.identify(new Headers({ cookie })))?.account.name).toBe("乙");
  await remote.update(a.id, { disabled: false });
  await remote.setWake(a.id, new Date(1000));
  expect(await remote.dueWakes(new Date(2000))).toEqual([a.id]);
  remote.close();

  const again = await open({ pool });
  expect((await again.search({ limit: 10, offset: 0 })).total).toBe(3);
  again.close();
}, 60_000);
