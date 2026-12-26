import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SharedLoginStore,
  changedCookies,
  filterSyncableCookies,
  isNonSyncableCookie,
  isSyncableCookie,
  mergeCookies,
  pushCookiesToBrowsers,
  queuePendingCookiePush,
  removedCookies,
  resolveDeferredPush,
  withoutCookies,
} from "../desktopd/shared-login.mjs";

const cookie = (name, value, domain = "shop.example") => ({
  name,
  value,
  domain,
  path: "/",
  secure: false,
  httpOnly: false,
  session: true,
});

function makeTempDir(prefix = "hob-desktop-shared-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("pushCookiesToBrowsers 跳过 isolated 屏幕，只推送给共享且就绪的浏览器", async () => {
  const entries = new Map([
    ["src", { settledOk: true, isolated: false, stopping: false }],
    ["shared", { settledOk: true, isolated: false, stopping: false }],
    ["iso", { settledOk: true, isolated: true, stopping: false }],
    ["stopping", { settledOk: true, isolated: false, stopping: true }],
    ["pending", { settledOk: false, isolated: false, stopping: false }],
  ]);
  const pushed = [];
  await pushCookiesToBrowsers(
    "src",
    entries,
    [cookie("sid", "S1")],
    async (entry, cookies, removed) => {
      pushed.push({ entry, cookies, removed });
    },
    [{ name: "old", domain: "shop.example", path: "/" }],
  );
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].entry, entries.get("shared"));
  assert.equal(pushed[0].cookies.length, 1);
  assert.equal(pushed[0].removed.length, 1);
});

test("SharedLoginStore.forgetProfile 只清除该 profile 追踪标记并保留共享 Cookie 本体", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SharedLoginStore(dir);

  // 未写入任何数据时 forgetProfile 幂等返回 false 且不凭空创建目录
  assert.equal(await store.forgetProfile("missing"), false);
  assert.equal(fs.existsSync(store.paths.dir), false);

  await store.migrateProfile("a", [cookie("session", "from-a", "a.example")]);
  await store.migrateProfile("b", [cookie("token", "from-b", "b.example")]);

  const removed = await store.forgetProfile("a");
  assert.equal(removed, true);
  assert.equal(await store.forgetProfile("a"), false);

  const state = JSON.parse(fs.readFileSync(store.paths.state, "utf8"));
  assert.deepEqual(state.profiles, { b: true });

  // 共享 Cookie 本体必须完整保留（包含原本由 a 同步进去的 session）
  const snap = store.snapshot();
  assert.equal(snap.length, 2);
  assert.ok(snap.some((c) => c.name === "session" && c.value === "from-a"));
  assert.ok(snap.some((c) => c.name === "token" && c.value === "from-b"));

  // 被遗忘的 profile 重建后走首次迁移逻辑：不会覆盖已有共享同名 cookie
  const afterRejoin = await store.migrateProfile("a", [
    cookie("session", "stale-local", "a.example"),
    cookie("extra", "new-local", "c.example"),
  ]);
  assert.equal(afterRejoin.find((c) => c.name === "session")?.value, "from-a");
  assert.equal(afterRejoin.find((c) => c.name === "extra")?.value, "new-local");
});

test("反爬/WAF Cookie 精确名与前缀（含大小写变体）全量排除，普通认证与业务 Cookie 正常同步", () => {
  const blockedNames = [
    "cf_clearance",
    "CF_CLEARANCE",
    "__cf_bm",
    "__cfruid",
    "_cfuvid",
    "__cfwaitingroom",
    "__cflb",
    "_abck",
    "bm_sz",
    "bm_sv",
    "bm_mi",
    "ak_bmsc",
    "_px",
    "_px2",
    "_px3",
    "_pxde",
    "_pxvid",
    "_pxhd",
    "pxcts",
    "datadome",
    "DataDome",
    "aws-waf-token",
    "AWS-WAF-TOKEN",
    "reese84",
    "cf_chl_2",
    "CF_CHL_RC_NI",
    "__cf_chl_tk",
    "__CF_CHL_RT_TK",
    "incap_ses_123_456",
    "INCAP_SES_999",
    "visid_incap_12345",
    "nlbi_9876",
  ];
  for (const name of blockedNames) {
    const c = cookie(name, "v");
    assert.equal(isNonSyncableCookie(c), true, `${name} 应判定为不可同步`);
    assert.equal(isSyncableCookie(c), false, `${name} 不应通过 isSyncableCookie`);
  }

  const allowedNames = ["sid", "session_id", "auth_token", "theme", "cf_user_pref", "my_cf_clearance", "px_note"];
  for (const name of allowedNames) {
    const c = cookie(name, "v");
    assert.equal(isNonSyncableCookie(c), false, `${name} 不应被误拦`);
    assert.equal(isSyncableCookie(c), true, `${name} 应正常同步`);
  }

  // 非法 cookie 对象同样被 isSyncableCookie 拒绝
  assert.equal(isSyncableCookie({ name: "sid", domain: "shop.example", path: "/" }), false);
  assert.equal(isSyncableCookie(null), false);

  const mixed = [
    cookie("sid", "S1"),
    cookie("cf_clearance", "bot1"),
    cookie("bm_sz", "bot2"),
    cookie("incap_ses_42", "bot3"),
    cookie("theme", "dark"),
  ];
  assert.deepEqual(filterSyncableCookies(mixed).map((c) => c.name), ["sid", "theme"]);
  assert.deepEqual(changedCookies([], mixed).map((c) => c.name), ["sid", "theme"]);
  assert.deepEqual(removedCookies(mixed, []).map((c) => c.name), ["sid", "theme"]);
  assert.deepEqual(mergeCookies([], mixed).map((c) => c.name), ["sid", "theme"]);
  assert.deepEqual(withoutCookies(mixed, [{ name: "theme", domain: "shop.example", path: "/" }]).map((c) => c.name), ["sid"]);
});

test("旧版 shared-login/cookies.json 残留风控 Cookie 读取即剥离、下次写入自动清除", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SharedLoginStore(dir);
  fs.mkdirSync(store.paths.dir, { recursive: true });
  fs.writeFileSync(
    store.paths.cookies,
    JSON.stringify({
      version: 1,
      cookies: [
        cookie("sid", "keep-me"),
        cookie("cf_clearance", "stale-bot"),
        cookie("__cf_bm", "stale-bm"),
        cookie("visid_incap_1", "stale-incap"),
      ],
    }),
  );

  // 读取快照时自动忽略残留风控 Cookie
  assert.deepEqual(store.snapshot().map((c) => c.name), ["sid"]);

  // 下次写入时彻底清除磁盘上的残留风控 Cookie
  await store.syncProfile("a", [cookie("cf_clearance", "new-bot"), cookie("pref", "compact")]);
  const disk = JSON.parse(fs.readFileSync(store.paths.cookies, "utf8"));
  assert.deepEqual(disk.cookies.map((c) => c.name), ["sid", "pref"]);
});

test("queuePendingCookiePush 与 resolveDeferredPush 合并增删最终态并保留本地优先改动", () => {
  // 纯函数：不修改旧对象；先增后删保留删除，先删后增保留新增
  const p0 = queuePendingCookiePush(
    null,
    [cookie("addThenDel", "v1"), cookie("keepRemote", "r1"), cookie("cf_clearance", "blocked")],
    [{ name: "delThenAdd", domain: "shop.example", path: "/" }],
  );
  const p1 = queuePendingCookiePush(
    p0,
    [cookie("delThenAdd", "v2"), cookie("localEdited", "remote-old")],
    [{ name: "addThenDel", domain: "shop.example", path: "/" }, { name: "localDeleted", domain: "shop.example", path: "/" }],
  );
  // 原 p0 未被变异
  assert.equal(p0.cookies.size, 2);
  assert.equal(p0.removed.size, 1);
  // p1 合并最终态且不含风控 Cookie
  assert.deepEqual([...p1.cookies.values()].map((c) => `${c.name}=${c.value}`), [
    "keepRemote=r1",
    "delThenAdd=v2",
    "localEdited=remote-old",
  ]);
  assert.deepEqual([...p1.removed.values()].map((c) => c.name), ["addThenDel", "localDeleted"]);

  // 目标屏忙碌期间本地修改了 localEdited、删除了 localDeleted（或本地删掉了远端要改的键）
  const resolved = resolveDeferredPush(
    p1,
    [cookie("localEdited", "local-new")],
    [{ name: "localDeleted", domain: "shop.example", path: "/" }],
  );
  assert.deepEqual(resolved.cookies.map((c) => `${c.name}=${c.value}`), [
    "keepRemote=r1",
    "delThenAdd=v2",
  ]);
  assert.deepEqual(resolved.removed.map((c) => c.name), ["addThenDel"]);
  assert.deepEqual([...resolved.sites], ["shop.example"]);
});

test("pushCookiesToBrowsers 过滤风控 Cookie，仅剩风控项时不触发推送回调", async () => {
  const entries = new Map([
    ["src", { settledOk: true, isolated: false, stopping: false }],
    ["shared", { settledOk: true, isolated: false, stopping: false }],
  ]);
  const calls = [];
  await pushCookiesToBrowsers(
    "src",
    entries,
    [cookie("cf_clearance", "bot")],
    async (entry, cookies, removed) => { calls.push({ cookies, removed }); },
    [{ name: "__cf_bm", domain: "shop.example", path: "/" }],
  );
  assert.equal(calls.length, 0);

  await pushCookiesToBrowsers(
    "src",
    entries,
    [cookie("cf_clearance", "bot"), cookie("sid", "S1")],
    async (entry, cookies, removed) => { calls.push({ cookies, removed }); },
    [{ name: "datadome", domain: "shop.example", path: "/" }, { name: "old_sid", domain: "shop.example", path: "/" }],
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].cookies.map((c) => c.name), ["sid"]);
  assert.deepEqual(calls[0].removed.map((c) => c.name), ["old_sid"]);
});
