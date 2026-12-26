import { createCipheriv, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import { createBackupStream } from "../src/backup-archive.ts";
import { applyPendingRestore, stageRestoreFromArchive } from "../src/backup-restore.ts";
import { isExcludedHomePath, storageCategoryForHomePath } from "../src/backup-scope.ts";
import { collectDoctorReport } from "../src/cli-doctor.ts";
import { closeDb, dbFile, userDb } from "../src/db.ts";
import { prepareRemote, syncWith, type RemoteDb, type Sql } from "../src/db-remote.ts";
import { runDbCli } from "../src/storage-cli.ts";
import { importJsonFiles } from "../src/storage-files.ts";
import {
  deletePassword,
  ensurePasswordsMigrated,
  exportPasswordsCsv,
  generatePassword,
  getCredentialSecret,
  getPasswordCode,
  getPasswordSecret,
  importPasswords,
  listLogins,
  listPasswords,
  PASSWORDS_PATH,
  restorePassword,
  saveCredential,
  savePassword,
  VAULT_BACKUP_PREFIX,
} from "../src/passwords.ts";
import { parsePasswordCsv } from "../../web/src/components/password-utils.ts";

const homes: string[] = [];
const makeHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "hob-passwords-"));
  homes.push(dir);
  return dir;
};

function writeLegacyVault(home: string, payload: unknown, key: Buffer = randomBytes(32)): { vaultPath: string; keyPath: string; key: Buffer } {
  const dir = join(home, "plugin-data", "vault");
  mkdirSync(dir, { recursive: true });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const envelope = JSON.stringify({
    version: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  });
  const vaultPath = join(dir, "vault.json");
  const keyPath = join(dir, "vault.key");
  writeFileSync(vaultPath, `${envelope}\n`, { mode: 0o600 });
  writeFileSync(keyPath, key, { mode: 0o600 });
  return { vaultPath, keyPath, key };
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    closeDb(home);
    rmSync(home, { recursive: true, force: true });
  }
});

describe("passwords store (system/passwords.json)", () => {
  it("stores encrypted in hob.db and never leaks secrets into raw db or list views", async () => {
    const home = makeHome();
    const secretPass = "ultra-secret-password-98a1";
    const secretTotp = "JBSWY3DPEHPK3PXP";
    const secretNotes = "recovery-code-7741";
    const saved = await savePassword(home, {
      name: "Example Mail",
      uris: ["https://mail.example.com/inbox", "https://webmail.example.com"],
      username: "alex@example.com",
      password: secretPass,
      folder: "工作",
      totp: secretTotp,
      notes: secretNotes,
    });

    const view = await listPasswords(home);
    expect(view.folders).toEqual(["工作"]);
    expect(view.deleted).toEqual([]);
    expect(view.logins).toHaveLength(1);
    expect(view.logins[0]).toMatchObject({
      id: saved.id,
      name: "Example Mail",
      username: "alex@example.com",
      uris: ["https://mail.example.com/inbox", "https://webmail.example.com"],
      folder: "工作",
      hasPassword: true,
      hasTotp: true,
      hasPasskey: false,
    });
    expect(view.logins[0]!.createdAt).toBeTruthy();
    expect(view.logins[0]!.updatedAt).toBeTruthy();
    expect(JSON.stringify(view)).not.toContain(secretPass);
    expect(JSON.stringify(view)).not.toContain(secretTotp);
    expect(JSON.stringify(view)).not.toContain(secretNotes);

    // 确认数据库文件中是密文，不含明文密码/密钥/备注
    userDb(home).sync();
    const rawDb = readFileSync(dbFile(home));
    expect(rawDb.includes(Buffer.from(secretPass))).toBe(false);
    expect(rawDb.includes(Buffer.from(secretTotp))).toBe(false);
    expect(rawDb.includes(Buffer.from(secretNotes))).toBe(false);

    const secret = await getPasswordSecret(home, saved.id);
    expect(secret).toEqual({
      username: "alex@example.com",
      password: secretPass,
      totp: secretTotp,
      notes: secretNotes,
      history: [],
    });

    // 不在 plugin-data/vault/ 下创建任何文件
    expect(existsSync(join(home, "plugin-data", "vault"))).toBe(false);
  });

  it("tracks password history up to 10 entries (newest first) and skips unchanged passwords", async () => {
    const home = makeHome();
    const baseTime = Date.parse("2026-12-01T00:00:00.000Z");
    const saved = await savePassword(home, {
      name: "Example Bank",
      uris: ["https://bank.example.com"],
      username: "pat@example.com",
      password: "pw-0",
    }, baseTime);

    // 密码不变，不记历史
    await savePassword(home, {
      id: saved.id,
      name: "Example Bank Renamed",
      uris: ["https://bank.example.com"],
      username: "pat@example.com",
      password: "pw-0",
    }, baseTime + 1000);
    expect((await getPasswordSecret(home, saved.id)).history).toEqual([]);

    // 连续换 12 次密码，最多留 10 个，新的在前
    for (let i = 1; i <= 12; i += 1) {
      await savePassword(home, {
        id: saved.id,
        name: "Example Bank Renamed",
        uris: ["https://bank.example.com"],
        username: "pat@example.com",
        password: `pw-${i}`,
      }, baseTime + (i + 1) * 1000);
    }
    const secret = await getPasswordSecret(home, saved.id);
    expect(secret.password).toBe("pw-12");
    expect(secret.history).toHaveLength(10);
    expect(secret.history.map((h) => h.password)).toEqual([
      "pw-11", "pw-10", "pw-9", "pw-8", "pw-7", "pw-6", "pw-5", "pw-4", "pw-3", "pw-2",
    ]);
  });

  it("soft-deletes, restores, permanently deletes, and auto-purges after 30 days", async () => {
    const home = makeHome();
    const day0 = Date.parse("2026-11-01T00:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    const a = await savePassword(home, { name: "Alpha", uris: ["https://a.example.com"], username: "u1", password: "p1" }, day0);
    const b = await savePassword(home, { name: "Beta", uris: ["https://b.example.com"], username: "u2", password: "p2" }, day0);
    const c = await savePassword(home, { name: "Gamma", uris: ["https://c.example.com"], username: "u3", password: "p3" }, day0);

    // 软删除 a 和 b
    expect(await deletePassword(home, a.id, { nowMs: day0 })).toEqual({ forever: false });
    expect(await deletePassword(home, b.id, { nowMs: day0 })).toEqual({ forever: false });

    const afterDelete = await listPasswords(home, day0 + 1000);
    expect(afterDelete.logins.map((item) => item.id)).toEqual([c.id]);
    expect(afterDelete.deleted.map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
    expect(await listLogins(home, {}, day0 + 1000)).toHaveLength(1);

    // 恢复 a
    await restorePassword(home, a.id, day0 + 2000);
    const afterRestore = await listPasswords(home, day0 + 3000);
    expect(afterRestore.logins.map((item) => item.id)).toEqual([a.id, c.id]);
    expect(afterRestore.deleted.map((item) => item.id)).toEqual([b.id]);

    // 再次删除已在最近删除里的 b → 彻底删掉
    expect(await deletePassword(home, b.id, { nowMs: day0 + 4000 })).toEqual({ forever: true });
    expect((await listPasswords(home, day0 + 5000)).deleted).toEqual([]);

    // 带 forever=true 直接彻底删掉 c
    expect(await deletePassword(home, c.id, { forever: true, nowMs: day0 + 6000 })).toEqual({ forever: true });
    expect((await listPasswords(home, day0 + 7000)).deleted).toEqual([]);

    // 满 30 天读写时顺手清掉
    await deletePassword(home, a.id, { nowMs: day0 });
    expect((await listPasswords(home, day0 + 29 * day)).deleted).toHaveLength(1);
    expect((await listPasswords(home, day0 + 30 * day)).deleted).toEqual([]);
  });

  it("handles 40 concurrent saves without losing any entry", async () => {
    const home = makeHome();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        savePassword(home, {
          name: `Site ${String(i).padStart(2, "0")}`,
          uris: [`https://site-${i}.example.com`],
          username: `user-${i}@example.com`,
          password: `pass-${i}`,
        }),
      ),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(40);
    const listed = await listPasswords(home);
    expect(listed.logins).toHaveLength(40);
  });

  it("computes TOTP codes and rejects entries without totp", async () => {
    const home = makeHome();
    const withTotp = await savePassword(home, {
      name: "TOTP Site",
      uris: ["https://totp.example.com"],
      username: "user",
      password: "pw",
      totp: "JBSWY3DPEHPK3PXP",
    });
    const withoutTotp = await savePassword(home, {
      name: "Plain Site",
      uris: ["https://plain.example.com"],
      username: "user",
      password: "pw",
    });

    const now = Date.parse("2026-12-25T12:00:10.000Z");
    const code = await getPasswordCode(home, withTotp.id, now);
    expect(code.code).toMatch(/^\d{6}$/);
    expect(code.period).toBe(30);
    expect(code.expiresAt).toBe("2026-12-25T12:00:30.000Z");

    await expect(getPasswordCode(home, withoutTotp.id, now)).rejects.toThrow("没有保存两步验证密钥");
  });

  it("imports in batch skipping duplicates and round-trips through Bitwarden CSV export", async () => {
    const home = makeHome();
    const rows = [
      {
        name: "Example Forum",
        uris: ["https://forum.example.com", "https://community.example.com/login"],
        username: "sam@example.com",
        password: "p@ss,with\"quotes",
        folder: "社区",
        totp: "JBSWY3DPEHPK3PXP",
        notes: "line 1\nline 2",
      },
      {
        name: "Example Code",
        uris: ["https://git.example.com"],
        username: "dev",
        password: " dev password ",
      },
    ];
    expect(await importPasswords(home, rows)).toEqual({ added: 2, skipped: 0 });
    expect(await importPasswords(home, rows)).toEqual({ added: 0, skipped: 2 });
    // 网址写法不同、还在同一个网站的算同一条；换了用户名或网站的不算
    const again = { ...rows[1]!, password: "other" };
    expect(await importPasswords(home, [{ ...again, uris: ["https://git.example.com/login?next=1"] }, { ...again, uris: ["git.example.com"] }])).toEqual({ added: 0, skipped: 2 });
    expect(await importPasswords(makeHome(), [again, { ...again, username: "ops" }, { ...again, uris: ["https://ci.example.com"] }, { ...again, uris: [] }])).toEqual({ added: 4, skipped: 0 });

    const csv = await exportPasswordsCsv(home);
    expect(csv.split("\n")[0]).toBe("folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp");

    // 导出后导入另一个全新的库，全部字段一致
    const home2 = makeHome();
    const parsed = parsePasswordCsv(csv).rows;
    expect(parsed).toHaveLength(2);
    expect(await importPasswords(home2, parsed)).toEqual({ added: 2, skipped: 0 });

    const list1 = await listPasswords(home);
    const list2 = await listPasswords(home2);
    expect(list2.logins.map(({ id: _id, createdAt: _c, updatedAt: _u, ...rest }) => rest)).toEqual(
      list1.logins.map(({ id: _id, createdAt: _c, updatedAt: _u, ...rest }) => rest),
    );
    for (let i = 0; i < list1.logins.length; i += 1) {
      expect(await getPasswordSecret(home2, list2.logins[i]!.id)).toEqual(
        await getPasswordSecret(home, list1.logins[i]!.id),
      );
    }
  });

  it("keeps how an address is matched when the login is edited, and checks a new TOTP key", async () => {
    const home = makeHome();
    await importPasswords(home, [{ name: "Example Mail", uris: [{ uri: "https://mail.example.com/login", match: 3 }, "https://example.com"], username: "sam", password: "one" }]);
    const id = (await listPasswords(home)).logins[0]!.id;
    const edit = { id, name: "Example Mail", username: "sam", password: "one" };
    await savePassword(home, { ...edit, uris: ["https://mail.example.com/login", "https://new.example.com"] });
    const stored = userDb(home).read<{ items: { login: { uris: unknown[] } }[] }>("system/passwords.json", { items: [] });
    expect(stored.items[0]!.login.uris).toEqual([{ uri: "https://mail.example.com/login", match: 3 }, { uri: "https://new.example.com" }]);

    await expect(savePassword(home, { ...edit, uris: [], totp: "123456" })).rejects.toThrow("不是当前的验证码");
    await expect(savePassword(home, { ...edit, uris: [], totp: "not a key!" })).rejects.toThrow();
    await savePassword(home, { ...edit, uris: [], totp: "JBSWY3DPEHPK3PXP" });
    expect((await getPasswordCode(home, id)).code).toMatch(/^\d{6}$/);
  });

  it("migrates legacy vault files to DB, keeps backup under system/, and recovers from interrupted migration", async () => {
    const home = makeHome();
    writeLegacyVault(home, {
      folders: [{ id: "f1", name: "常用" }],
      items: [
        { id: "old-1", type: 1, name: "旧站一", folderId: "f1", login: { username: "a@example.com", password: "old-pass-1", uris: [{ uri: "https://one.example.com" }], totp: "JBSWY3DPEHPK3PXP", notes: "备注一" } },
        { id: "old-2", type: 1, name: "旧站二", login: { username: "b@example.com", password: "old-pass-2", uris: [{ uri: "https://two.example.com" }] } },
      ],
    });

    const view = await listPasswords(home);
    expect(view.logins.map((l) => l.id).sort()).toEqual(["old-1", "old-2"]);
    expect(await getPasswordSecret(home, "old-1")).toMatchObject({ username: "a@example.com", password: "old-pass-1", totp: "JBSWY3DPEHPK3PXP", notes: "备注一" });

    // 旧位置已拿走，备份留在 system/backup-vault-* 下（0700 / 0600，含 .hob-backup.json）
    expect(existsSync(join(home, "plugin-data", "vault", "vault.json"))).toBe(false);
    expect(existsSync(join(home, "plugin-data", "vault", "vault.key"))).toBe(false);
    const sysEntries = readdirSync(join(home, "system")).filter((name) => name.startsWith(VAULT_BACKUP_PREFIX));
    expect(sysEntries).toHaveLength(1);
    const backupDir = join(home, "system", sysEntries[0]!);
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(backupDir, "vault.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(backupDir, "vault.key")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(backupDir, ".hob-backup.json"))).toBe(true);

    // 模拟搬到一半中断（数据库已写入 + 标记还在 + 旧文件还在）：再启动能完成清理且不重复搬
    const home2 = makeHome();
    writeLegacyVault(home2, {
      folders: [],
      items: [{ id: "mid-1", type: 1, name: "中途站", login: { username: "m@example.com", password: "mid-password", uris: [{ uri: "https://mid.example.com" }] } }],
    });
    const db2 = userDb(home2);
    db2.write("system/passwords-migrating.json", { at: "2026-12-25T00:00:00.000Z" });
    db2.write(PASSWORDS_PATH, {
      folders: [],
      items: [{ id: "mid-1", type: 1, name: "中途站", login: { username: "m@example.com", password: "mid-password", uris: [{ uri: "https://mid.example.com" }] } }],
    });
    await ensurePasswordsMigrated(home2);
    expect(existsSync(join(home2, "plugin-data", "vault", "vault.json"))).toBe(false);
    expect((await listPasswords(home2)).logins.map((l) => l.id)).toEqual(["mid-1"]);
  });

  it("refuses corrupted, symlinked, or oversized legacy vault without treating it as empty", async () => {
    // 1. 损坏的旧文件（密钥不对）
    const badKeyHome = makeHome();
    const { keyPath } = writeLegacyVault(badKeyHome, { folders: [], items: [{ id: "x", type: 1, name: "X", login: { username: "u", password: "p", uris: [] } }] });
    writeFileSync(keyPath, randomBytes(32));
    await expect(listPasswords(badKeyHome)).rejects.toThrow("无法迁移旧密码库");
    // 不能当成空库继续写入把旧的盖掉
    await expect(savePassword(badKeyHome, { name: "New", uris: [], username: "u", password: "p" })).rejects.toThrow("无法迁移旧密码库");
    expect(existsSync(join(badKeyHome, "plugin-data", "vault", "vault.json"))).toBe(true);
    expect(userDb(badKeyHome).has(PASSWORDS_PATH)).toBe(false);

    // 2. 符号链接拒绝
    const linkHome = makeHome();
    mkdirSync(join(linkHome, "plugin-data", "vault"), { recursive: true });
    const outside = join(linkHome, "decoy.txt");
    writeFileSync(outside, "not a vault");
    symlinkSync(outside, join(linkHome, "plugin-data", "vault", "vault.json"));
    await expect(ensurePasswordsMigrated(linkHome)).rejects.toThrow("符号链接");

    // 3. 缺少 vault.key
    const missingKeyHome = makeHome();
    const { keyPath: missingKey } = writeLegacyVault(missingKeyHome, { folders: [], items: [] });
    rmSync(missingKey);
    await expect(ensurePasswordsMigrated(missingKeyHome)).rejects.toThrow("找不到旧密码库文件 vault.key");

    // 4. 目录本身是符号链接
    const linkDirHome = makeHome();
    mkdirSync(join(linkDirHome, "plugin-data"), { recursive: true });
    const realOther = join(linkDirHome, "other-dir");
    mkdirSync(realOther, { recursive: true });
    symlinkSync(realOther, join(linkDirHome, "plugin-data", "vault"));
    await expect(ensurePasswordsMigrated(linkDirHome)).rejects.toThrow("符号链接");

    // 5. 超大稀疏 vault.json（拒绝读进内存）
    const bigHome = makeHome();
    const { vaultPath: bigVault } = writeLegacyVault(bigHome, { folders: [], items: [] });
    truncateSync(bigVault, 20 * 1024 * 1024);
    await expect(ensurePasswordsMigrated(bigHome)).rejects.toThrow("太大");

    // 6. vault.key 长度不对
    const badLenKeyHome = makeHome();
    const { keyPath: badLenKey } = writeLegacyVault(badLenKeyHome, { folders: [], items: [] });
    writeFileSync(badLenKey, Buffer.alloc(16));
    await expect(ensurePasswordsMigrated(badLenKeyHome)).rejects.toThrow("大小不对");

    // 7. system/backup-vault-* 排除出备份并归入迁移备份统计
    expect(isExcludedHomePath("system/backup-vault-2026-12-25/vault.key", { includeAssistantWork: false })).toBe(true);
    expect(storageCategoryForHomePath("system/backup-vault-2026-12-25/vault.json")).toBe("backups");
  });

  it("preserves saveCredential merge, passkeys merge, and generatePassword behavior", async () => {
    const home = makeHome();
    const first = { credentialId: "c1", rpId: "passkey.example.com", userHandle: "dQ==", keyValue: "key-1", counter: 1, discoverable: true };
    const saved = await saveCredential(home, {
      name: "Passkey Site",
      uris: ["https://passkey.example.com/login"],
      username: "u@example.com",
      password: "p1",
      passkeys: [first],
    });
    expect((await listLogins(home))[0]).toMatchObject({ uris: ["https://passkey.example.com"], hasPasskey: true, rpIds: ["passkey.example.com"] });
    // 同站同用户名更新，保留原 passkeys 并更新密码
    await saveCredential(home, {
      name: "Passkey Site",
      uris: ["https://passkey.example.com/settings"],
      username: "u@example.com",
      password: "p2",
    });
    expect(await getCredentialSecret(home, saved.id)).toMatchObject({ password: "p2", passkeys: [first] });
    expect((await getPasswordSecret(home, saved.id)).history.map((h) => h.password)).toEqual(["p1"]);
    expect(generatePassword({ length: 16, lowercase: true, uppercase: true, numbers: true, symbols: false }).password).toHaveLength(16);
  });

  it("handles encrypted/unencrypted backup & restore, db export/import, PostgreSQL sync, and cli-doctor checks", async () => {
    const home = makeHome();
    chmodSync(home, 0o700);
    const saved = await savePassword(home, {
      name: "Backup Site",
      uris: ["https://backup.example.com"],
      username: "bk@example.com",
      password: "backup-secret-password-42",
      totp: "JBSWY3DPEHPK3PXP",
      notes: "备份备注",
    });

    // 1. 不加密备份默认不带 system/passwords.json，恢复时保留本机已有密码
    const unenc = createBackupStream({ home, encrypt: false, includeAssistantWork: false, hobVersion: "1.0.0" });
    expect(unenc.manifest.credentialsExcluded).toBe(true);
    const unencPath = join(makeHome(), unenc.archiveName);
    await pipeline(unenc.stream, createWriteStream(unencPath));

    await stageRestoreFromArchive({ home, archivePath: unencPath, archiveName: unenc.archiveName, categories: ["settings"], currentVersion: "1.0.0" });
    closeDb(home);
    applyPendingRestore(home);
    importJsonFiles(home);
    expect(await getPasswordSecret(home, saved.id)).toMatchObject({ password: "backup-secret-password-42", totp: "JBSWY3DPEHPK3PXP", notes: "备份备注" });

    // 2. 加密备份包含 system/passwords.json，恢复到全新目录后数据完整回来且库里仍为密文
    const enc = createBackupStream({ home, encrypt: true, password: "archive-passphrase", includeAssistantWork: false, hobVersion: "1.0.0" });
    expect(enc.manifest.credentialsExcluded).toBeUndefined();
    const encPath = join(makeHome(), enc.archiveName);
    await pipeline(enc.stream, createWriteStream(encPath));

    const restoredHome = makeHome();
    await stageRestoreFromArchive({
      home: restoredHome,
      archivePath: encPath,
      archiveName: enc.archiveName,
      encrypted: true,
      password: "archive-passphrase",
      categories: [...BACKUP_CATEGORIES],
      currentVersion: "1.0.0",
    });
    applyPendingRestore(restoredHome);
    importJsonFiles(restoredHome);
    expect(await getPasswordSecret(restoredHome, saved.id)).toMatchObject({ password: "backup-secret-password-42", totp: "JBSWY3DPEHPK3PXP", notes: "备份备注" });
    userDb(restoredHome).sync();
    expect(readFileSync(dbFile(restoredHome)).includes(Buffer.from("backup-secret-password-42"))).toBe(false);

    // 3. hob db export / import 完整带上 system/passwords.json（导出权限 0600，导入后库中密文）
    const exportDir = join(makeHome(), "exported");
    const logs: string[] = [];
    expect(runDbCli(["export", exportDir], { HOB_HOME: home }, (line) => logs.push(line))).toBe(0);
    const exportedPasswords = join(exportDir, "system", "passwords.json");
    expect(existsSync(exportedPasswords)).toBe(true);
    expect(statSync(exportedPasswords).mode & 0o777).toBe(0o600);

    const importedHome = makeHome();
    expect(runDbCli(["import", exportDir], { HOB_HOME: importedHome }, (line) => logs.push(line))).toBe(0);
    expect(await getPasswordSecret(importedHome, saved.id)).toMatchObject({ password: "backup-secret-password-42" });
    userDb(importedHome).sync();
    expect(readFileSync(dbFile(importedHome)).includes(Buffer.from("backup-secret-password-42"))).toBe(false);

    // 4. 换成 PostgreSQL（pglite）：密文同步上去，另一处拉下来完整解开
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    try {
      const remote: RemoteDb = {
        transaction: (run) => pg.transaction((tx) => run({
          query: async (text: string, values?: unknown[]) => (values ? await tx.query(text, values) : (await tx.exec(text)).at(-1) ?? { rows: [] }) as { rows: never[] },
        } as Sql)),
      };
      await prepareRemote(remote);
      const sync1 = await syncWith(remote, home, "user-pg-520");
      // 同步连接建立后再新增一条，验证增量 outbox 也能同步到 PostgreSQL
      const extra = await savePassword(home, { name: "PG Extra", uris: ["https://pg.example.com"], username: "pg@example.com", password: "pg-live-secret-password" });
      await sync1.close();

      // PostgreSQL 里存的是密文，不含明文密码
      const pgRows = await pg.query<{ data: string }>("SELECT data FROM hob_records WHERE user_id = $1 AND dir = 'system' AND name = 'passwords.json'", ["user-pg-520"]);
      expect(pgRows.rows).toHaveLength(1);
      expect(pgRows.rows[0]!.data).not.toContain("backup-secret-password-42");
      expect(pgRows.rows[0]!.data).not.toContain("pg-live-secret-password");

      // 另一台机器用同一把 master-key 拉下来，两条都完整解出
      const home2 = makeHome();
      mkdirSync(join(home2, "system"), { recursive: true, mode: 0o700 });
      copyFileSync(join(home, "system", "master-key"), join(home2, "system", "master-key"));
      const sync2 = await syncWith(remote, home2, "user-pg-520");
      await sync2.close();
      expect(await getPasswordSecret(home2, saved.id)).toMatchObject({ password: "backup-secret-password-42", totp: "JBSWY3DPEHPK3PXP", notes: "备份备注" });
      expect(await getPasswordSecret(home2, extra.id)).toMatchObject({ password: "pg-live-secret-password" });
    } finally {
      await pg.close();
    }

    // 5. cli-doctor 检查 system/backup-vault-* 权限过宽时给出告警
    const doctorHome = makeHome();
    chmodSync(doctorHome, 0o700);
    const badBackupDir = join(doctorHome, "system", `${VAULT_BACKUP_PREFIX}2026-12-25`);
    mkdirSync(badBackupDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(badBackupDir, "vault.key"), randomBytes(32), { mode: 0o644 });
    chmodSync(join(badBackupDir, "vault.key"), 0o644);
    const report = await collectDoctorReport({
      home: doctorHome,
      env: { HOB_HOME: doctorHome },
      fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch,
    });
    const permCheck = report.checks.find((c) => c.id === "permissions")!;
    expect(permCheck.level).toBe("warn");
    expect(permCheck.message).toContain("backup-vault-2026-12-25/vault.key");
  });
});
