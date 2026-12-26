// 数据住在数据库里以后，整套来回：聊天 → 备份 → 继续聊 → 恢复 → 启动导入；以及 hob db export / import。
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackupStream } from "../src/backup-archive.ts";
import { applyPendingRestore, stageRestoreFromArchive } from "../src/backup-restore.ts";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import { closeDb, userDb } from "../src/db.ts";
import { runDbCli } from "../src/storage-cli.ts";
import { importJsonFiles } from "../src/storage-files.ts";
import { makeHob, text } from "./helpers.ts";

const temps: string[] = [];
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), "hob-cycle-")); temps.push(dir); return dir; };
afterEach(() => { vi.restoreAllMocks(); for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ROUTER = "assistants/hob/router.jsonl";

describe("数据库里的数据：备份、恢复、导出、导入", () => {
  it("备份时还在聊：包里是开始那一刻的样子；恢复后回到那一刻，会话逐行一样，还能接着聊", async () => {
    const hob = makeHob({}, { memory: "off" });
    const { home } = hob;
    try {
      hob.faux.setResponses([text("第一答"), text("第二答")]);
      await hob.runtime.router.send("hob", { text: "第一句" });
      await hob.runtime.router.waitIdle("hob");
      const db = userDb(home);
      db.append("assistants/hob/worklog.jsonl", { at: "2026-12-01T00:00:00.000Z", text: "x".repeat(3 * 1024 * 1024) });
      const lines = db.rawLines(ROUTER);
      const theme = hob.runtime.settings.settings.general.theme;

      const backup = createBackupStream({ home, encrypt: false, includeAssistantWork: false, includeCredentialsInUnencryptedBackup: true, hobVersion: "1.0.0" });
      // 清单已经定下，内容还没读：这时候又聊了一轮，还改了设置
      await hob.runtime.router.send("hob", { text: "备份开始以后的一句" });
      await hob.runtime.router.waitIdle("hob");
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { theme: theme === "dark" ? "light" : "dark" } });
      expect(db.rawLines(ROUTER).length).toBeGreaterThan(lines.length);
      const archivePath = join(temp(), backup.archiveName);
      await pipeline(backup.stream, createWriteStream(archivePath));

      await stageRestoreFromArchive({ home, archivePath, archiveName: backup.archiveName, categories: [...BACKUP_CATEGORIES], currentVersion: "1.0.0" });
      hob.runtime.router.disposeAll();
      closeDb(home);
      expect(applyPendingRestore(home)?.archiveName).toBe(backup.archiveName);
      importJsonFiles(home);
      expect(userDb(home).rawLines(ROUTER)).toEqual(lines);
      expect(userDb(home).lines<{ text: string }>("assistants/hob/worklog.jsonl")[0]!.text).toHaveLength(3 * 1024 * 1024);
      expect(userDb(home).read<{ settings: { general?: { theme?: string } } }>("system/settings.json", { settings: {} }).settings.general?.theme ?? theme).toBe(theme);

      hob.faux.setResponses([text("恢复后的回答")]);
      await hob.runtime.router.send("hob", { text: "接着聊" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.allItems("hob").flatMap((item) => (item.kind === "user" || item.kind === "assistant" ? [item.text] : []))).toEqual(["第一句", "第一答", "接着聊", "恢复后的回答"]);
    } finally {
      hob.close();
    }
  });

  it("只恢复一部分：没选的类别（对话）留着现在的", async () => {
    const hob = makeHob({}, { memory: "off" });
    const { home } = hob;
    try {
      const db = userDb(home);
      db.write("rules.json", [{ id: "r-1", text: "旧规则", changedAt: "2026-12-01T00:00:00.000Z" }]);
      db.append(ROUTER, { type: "session", id: "s" });
      const backup = createBackupStream({ home, encrypt: false, includeAssistantWork: false, hobVersion: "1.0.0" });
      const archivePath = join(temp(), backup.archiveName);
      await pipeline(backup.stream, createWriteStream(archivePath));
      db.write("rules.json", []);
      db.append(ROUTER, { type: "custom", id: "后来的" });
      const now = db.rawLines(ROUTER);
      await stageRestoreFromArchive({ home, archivePath, archiveName: backup.archiveName, categories: ["settings"], currentVersion: "1.0.0" });
      closeDb(home);
      applyPendingRestore(home);
      importJsonFiles(home);
      expect(userDb(home).read("rules.json", [])).toMatchObject([{ id: "r-1" }]);
      expect(userDb(home).rawLines(ROUTER)).toEqual(now);
    } finally {
      hob.close();
    }
  });

  it("hob db export 写出原来的文件，改完 import 回来生效，导入前的留一份", () => {
    const home = temp();
    const env = { HOB_HOME: home };
    const log = vi.fn();
    expect(() => runDbCli(["export", join(home, "out")], env, log)).toThrow("还没有数据库");
    userDb(home).write("system/secrets.json", { api: "密钥" });
    userDb(home).append(ROUTER, { type: "session", id: "s" });
    const out = join(temp(), "out");
    expect(runDbCli(["export", out], env, log)).toBe(0);
    expect(readFileSync(join(out, ROUTER), "utf8")).toBe('{"type":"session","id":"s"}\n');
    expect(statSync(join(out, "system/secrets.json")).mode & 0o777).toBe(0o600);
    expect(() => runDbCli(["export", out], env, log)).toThrow("不是空的");

    writeFileSync(join(out, "system/secrets.json"), '{"api":"改过的"}');
    expect(runDbCli(["import", out], env, log)).toBe(0);
    expect(userDb(home).read("system/secrets.json", {})).toEqual({ api: "改过的" });
    expect(userDb(home).lines(ROUTER)).toEqual([{ type: "session", id: "s" }]);
    const before = readdirSync(home).find((name) => name.startsWith("backup-json-before-import-"))!;
    expect(JSON.parse(readFileSync(join(home, before, "system/secrets.json"), "utf8"))).toEqual({ api: "密钥" });
    // 导出的目录是用户的，不挪走
    expect(existsSync(join(out, ROUTER))).toBe(true);
    expect(() => runDbCli(["import", temp()], env, log)).toThrow("没有认得的数据文件");
    closeDb(home);
  });

  // 新版会换掉自带密码库的程序和文件。退回旧版的办法只有「把 backup-json 整个复制回去」，少了这两处，存过的密码在旧版里就用不了
  it("搬进数据库时把旧密码库和它的插件一起留下", () => {
    const home = temp();
    const files = { "rules.json": "[]", "plugins/vault/mcp.json": '{"mcpServers":{"vault":{}}}', "plugin-data/vault/vault.json": "密文", "plugin-data/vault/vault.key": "钥匙" };
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), content); }
    const { backupDir } = importJsonFiles(home);
    closeDb(home);
    for (const [path, content] of Object.entries(files)) expect(readFileSync(join(backupDir!, path), "utf8")).toBe(content);
  });
});
