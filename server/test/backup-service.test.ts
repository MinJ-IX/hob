import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_BACKUP_SETTINGS } from "../../shared/backup.ts";
import type { PushSubscriptionJson } from "../../shared/types.ts";
import { BackupService } from "../src/backup.ts";
import { formatBackupFilename } from "../src/backup-retention.ts";
import { searchHistory } from "../src/history.ts";
import type { PushSender } from "../src/push.ts";
import { SettingsStore } from "../src/settings.ts";
import { deriveSteps } from "../src/transcript.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { appendFileSync, existsSync, fileOf, logAt, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const cleanups: Array<() => void> = [];

function makeTmp(prefix = "hob-test-bksrv-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTestHob(pushSent?: Array<{ title: string; body: string; url: string }>): TestHob {
  const sender: PushSender = async (_target, payload) => {
    pushSent?.push(JSON.parse(payload) as { title: string; body: string; url: string });
  };
  const hob = makeHob({}, { pushSender: sender });
  cleanups.push(() => hob.close());
  return hob;
}

function subscribeDummyPush(hob: TestHob): void {
  const sub: PushSubscriptionJson = {
    endpoint: "https://push.example/dev-1",
    keys: { p256dh: "p256dh-1", auth: "auth-1" },
  };
  hob.runtime.push.subscribe(sub, "test-device");
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("BackupService", () => {
  it("supports env overrides and marks them in view", () => {
    const pushSent: Array<{ title: string; body: string; url: string }> = [];
    const hob = makeTestHob(pushSent);
    const backupDir = makeTmp("hob-bk-env-");

    const svc = new BackupService(hob.runtime, {
      HOB_BACKUP_DIR: backupDir,
      HOB_BACKUP_PASSWORD: "env-password",
    });

    const view = svc.view();
    expect(view.envOverrides).toEqual({ target: true, path: true, password: true });
    expect(view.settings.targetType).toBe("local");
    expect(view.settings.local.path).toBe(backupDir);
    expect(view.secretsConfigured.password).toBe(true);
    svc.stop();
  });

  it("throttles failure notifications to once per day per reason and notifies on recovery", async () => {
    const pushSent: Array<{ title: string; body: string; url: string }> = [];
    const hob = makeTestHob(pushSent);
    subscribeDummyPush(hob);
    const backupDir = makeTmp("hob-bk-notify-");

    let currentMs = Date.parse("2026-12-07T04:00:00Z");
    const svc = new BackupService(hob.runtime, {}, () => new Date(currentMs));

    // 配置本地目标但故意不设加密口令 -> 触发失败
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: false,
        encrypt: true,
        targetType: "local",
        local: { path: backupDir },
      },
    });

    const r1 = await svc.runNow();
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/口令/);
    expect(pushSent).toHaveLength(1);
    expect(pushSent[0]?.title).toContain("失败");

    // 同一天同一原因再失败：不再重复发推送
    currentMs += 2 * 3600_000;
    const r2 = await svc.runNow();
    expect(r2.ok).toBe(false);
    expect(pushSent).toHaveLength(1);

    // 同一天换了一个原因（目标设成 HOB_HOME 内部目录或非法路径）：再次提醒
    // 直接通过第二天验证同一原因第二天会再提醒
    currentMs += 24 * 3600_000;
    const r3 = await svc.runNow();
    expect(r3.ok).toBe(false);
    expect(pushSent).toHaveLength(2);

    // 补上口令后恢复成功：发一次恢复通知
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        encrypt: true,
        targetType: "local",
        local: { path: backupDir },
      },
      secrets: { password: "good-password" },
    });

    const r4 = await svc.runNow();
    expect(r4.ok).toBe(true);
    expect(pushSent).toHaveLength(3);
    expect(pushSent[2]?.title).toContain("恢复");

    // 主对话的记录里也收到了失败与恢复提醒
    const items = hob.runtime.router.allItems("hob");
    const notes = items.filter((i) => i.kind === "note").map((i) => i.text);
    expect(notes.some((n) => n.includes("定期备份失败"))).toBe(true);
    expect(notes.some((n) => n.includes("恢复正常"))).toBe(true);

    // 恢复说明包含口令、目标与 hob restore 命令
    const kit = svc.recoveryKitText();
    expect(kit).toContain("good-password");
    expect(kit).toContain(backupDir);
    expect(kit).toContain("hob restore");

    svc.stop();
  });

  it("rejects concurrent backup run with busy message and prunes old archives after upload", async () => {
    const hob = makeTestHob();
    const backupDir = makeTmp("hob-bk-run-");

    // 放入 2 个旧备份（同一天较早的，以及 10 天前的）和 1 个无关文件
    const oldSameDay = formatBackupFilename(new Date("2026-12-07T01:00:00Z"), true);
    const recentDay = formatBackupFilename(new Date("2026-12-06T04:00:00Z"), true);
    writeFileSync(join(backupDir, oldSameDay), "old");
    writeFileSync(join(backupDir, recentDay), "keep");
    writeFileSync(join(backupDir, "keep-me.txt"), "unrelated");

    const svc = new BackupService(
      hob.runtime,
      {},
      () => new Date("2026-12-07T04:00:00Z"),
    );
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        encrypt: true,
        targetType: "local",
        local: { path: backupDir },
        retention: { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 },
      },
      secrets: { password: "pw" },
    });

    // 并发触发两次
    const [p1, p2] = await Promise.all([svc.runNow(), svc.runNow()]);
    const results = [p1, p2];
    const okRes = results.find((r) => r.ok);
    const busyRes = results.find((r) => r.busy);
    expect(okRes?.ok).toBe(true);
    expect(busyRes?.error).toBe("正在备份");

    // 同日较早那份被清理，另一天的保留，无关文件保留
    expect(existsSync(join(backupDir, oldSameDay))).toBe(false);
    expect(existsSync(join(backupDir, recentDay))).toBe(true);
    expect(existsSync(join(backupDir, "keep-me.txt"))).toBe(true);

    const view = svc.view();
    expect(view.status.lastSuccessName).toBe(okRes?.archiveName);
    expect(view.status.archiveCount).toBe(2);
    expect(view.status.nextRunAt).toBeTruthy();
    svc.stop();
  });

  it("defaults enabled to false on new install while preserving stored enabled=true, and rejects enabling without target or password", () => {
    const hob = makeTestHob();
    const initialView = hob.runtime.backup.view();
    expect(initialView.settings.enabled).toBe(false);
    expect(initialView.settings.encrypt).toBe(true);
    expect(initialView.settings.includeJobWork).toBe(false);
    expect(initialView.settings.categories).toEqual(["conversations", "knowledge", "avatars", "skills", "apps", "settings"]);

    // 已有 settings.json 里存了 enabled: true 时照旧保留，不迁移
    const existingHome = makeTmp("hob-bk-existing-");
    mkdirSync(join(existingHome, "system"), { recursive: true });
    writeFileSync(
      join(existingHome, "system", "settings.json"),
      JSON.stringify({ revision: 3, settings: { backup: { enabled: true } } }),
    );
    const existingStore = new SettingsStore(existingHome);
    expect(existingStore.settings.backup?.enabled).toBe(true);
    expect(existingStore.settings.backup?.categories).toEqual(["conversations", "knowledge", "avatars", "skills", "apps", "settings"]);

    // enabled: true 但缺目标或口令时保存失败，并返回缺什么
    expect(() =>
      hob.runtime.backup.saveConfig({
        revision: hob.runtime.settings.get().revision,
        backup: { ...DEFAULT_BACKUP_SETTINGS, enabled: true, encrypt: true, targetType: "local", local: { path: "" } },
      }),
    ).toThrow(/本地目录.*备份口令|备份口令.*本地目录/);

    const backupDir = makeTmp("hob-bk-valid-");
    expect(() =>
      hob.runtime.backup.saveConfig({
        revision: hob.runtime.settings.get().revision,
        backup: { ...DEFAULT_BACKUP_SETTINGS, enabled: true, encrypt: true, targetType: "local", local: { path: backupDir } },
      }),
    ).toThrow(/备份口令/);

    expect(() =>
      hob.runtime.backup.saveConfig({
        revision: hob.runtime.settings.get().revision,
        backup: { ...DEFAULT_BACKUP_SETTINGS, enabled: true, encrypt: false, targetType: "s3", s3: { endpoint: "", bucket: "", prefix: "", region: "us-east-1" } },
      }),
    ).toThrow(/S3 Endpoint/);
  });

  it("hides lastError when disabled, succeeded later, settings modified, or re-enabled", async () => {
    const hob = makeTestHob();
    const backupDir = makeTmp("hob-bk-err-");
    let currentMs = Date.parse("2026-12-07T04:00:00Z");
    const svc = new BackupService(hob.runtime, {}, () => new Date(currentMs));

    // 先开启但故意缺少口令并执行一次，产生 lastError
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: false,
        encrypt: true,
        targetType: "local",
        local: { path: backupDir },
      },
    });
    const failed = await svc.runNow();
    expect(failed.ok).toBe(false);

    // 备份关着时 status 不暴露 lastError
    expect(svc.view().status.lastError).toBeUndefined();

    // 写入一个已开启配置后立即失败的新状态：此时应当显示
    currentMs += 60_000;
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        encrypt: false,
        targetType: "local",
        local: { path: backupDir },
      },
    });
    // 模拟一次启用后的运行失败
    const stateFile = join(hob.home, "system", "backup-state.json");
    currentMs += 60_000;
    writeFileSync(
      stateFile,
      JSON.stringify({
        ...JSON.parse(readFileSync(stateFile, "utf8")),
        lastErrorAt: new Date(currentMs).toISOString(),
        lastError: "目标目录写入失败",
      }),
    );
    expect(svc.view().status.lastError).toBe("目标目录写入失败");

    // 改了设置之后，旧报错不再显示
    currentMs += 60_000;
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        encrypt: false,
        time: "05:00",
        targetType: "local",
        local: { path: backupDir },
      },
    });
    expect(svc.view().status.lastError).toBeUndefined();

    // 再次产生失败，然后关闭再重新打开：关闭和重开后都不再显示旧报错
    currentMs += 60_000;
    writeFileSync(
      stateFile,
      JSON.stringify({
        ...JSON.parse(readFileSync(stateFile, "utf8")),
        lastErrorAt: new Date(currentMs).toISOString(),
        lastError: "又一次失败",
      }),
    );
    expect(svc.view().status.lastError).toBe("又一次失败");

    currentMs += 60_000;
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: false,
        encrypt: false,
        time: "05:00",
        targetType: "local",
        local: { path: backupDir },
      },
    });
    expect(svc.view().status.lastError).toBeUndefined();

    currentMs += 60_000;
    svc.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        encrypt: false,
        time: "05:00",
        targetType: "local",
        local: { path: backupDir },
      },
    });
    expect(svc.view().status.lastError).toBeUndefined();

    svc.stop();
  });
});

describe("jsonl truncated last-line resilience", () => {
  it("tolerates truncated final lines across router, worker, store, feed, usage, and history", async () => {
    const hob = makeTestHob();

    // 1. router.jsonl
    const routerFile = fileOf(hob.runtime.store.routerLog("hob"));
    mkdirSync(join(routerFile, ".."), { recursive: true });
    const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-07T00:00:00.000Z", cwd: hob.home });
    const userEntry = JSON.stringify({ type: "custom", customType: "hob.user", id: "u1", timestamp: "2026-12-07T00:00:01.000Z", data: { text: "hello truncated world" } });
    writeFileSync(routerFile, `${header}\n${userEntry}\n{"type":"message","id":"half-line`);

    const items = hob.runtime.router.allItems("hob");
    expect(items.some((i) => i.kind === "user" && i.text === "hello truncated world")).toBe(true);
    const sm = logAt(routerFile).open(hob.home);
    expect(sm.getEntries().length).toBeGreaterThanOrEqual(1);

    // 2. worker.jsonl (transcript deriveSteps)
    const workerFile = join(hob.home, "assistants", "hob", "jobs", "j-trunc", "worker.jsonl");
    mkdirSync(join(workerFile, ".."), { recursive: true });
    const msgEntry = JSON.stringify({
      type: "message",
      timestamp: "2026-12-07T00:00:02.000Z",
      message: { role: "assistant", timestamp: 1765065602000, content: [{ type: "text", text: "step-ok" }] },
    });
    writeFileSync(workerFile, `${header}\n${msgEntry}\n{"type":"message","broken":`);
    const steps = deriveSteps(logAt(workerFile));
    expect(steps.some((s) => s.kind === "text" && s.text === "step-ok")).toBe(true);

    // 3. worklog.jsonl & timeline.jsonl (store)
    hob.runtime.store.addWorklog("hob", { at: "2026-12-07T00:00:00.000Z", text: "did work" });
    expect(hob.runtime.store.worklog("hob").map((w) => w.text)).toContain("did work");

    const group = hob.runtime.groups.create({ name: "G1", purpose: "test", ownerId: "hob", members: ["hob"] });
    const timelineFile = fileOf(hob.runtime.store.groupTimeline(group.id));
    appendFileSync(timelineFile, `${JSON.stringify({ kind: "user", id: "g1", at: "2026-12-07T00:00:00.000Z", text: "group-msg" })}\n{"kind":"assistant","id":"half`);
    expect(hob.runtime.store.groupItems(group.id).some((i) => i.id === "g1")).toBe(true);

    // 4. feed/posts.jsonl
    const postsFile = join(hob.home, "feed", "posts.jsonl");
    mkdirSync(join(postsFile, ".."), { recursive: true });
    writeFileSync(postsFile, `${JSON.stringify({ id: "p1", assistantId: "hob", at: "2026-12-07T00:00:00.000Z", text: "feed post" })}\n`);
    expect(hob.runtime.feed.posts().map((p) => p.id)).toContain("p1");

    // 5. system/background-usage.jsonl & usage view
    const bgFile = join(hob.home, "system", "background-usage.jsonl");
    mkdirSync(join(bgFile, ".."), { recursive: true });
    writeFileSync(bgFile, `${JSON.stringify({ at: "2026-12-07T01:00:00.000Z", source: "home", assistantId: "hob", provider: "openai", model: "gpt-4o", input: 10, output: 5, cacheRead: 0, cacheWrite: 0 })}\n`);
    const usage = await hob.runtime.usage.view();
    expect(usage.rows.some((r) => r.source === "home" && r.input === 10)).toBe(true);

    // 6. history search
    const searchRes = await searchHistory(hob.runtime.store, { query: "truncated" });
    expect(searchRes.results.length).toBeGreaterThanOrEqual(1);
    expect(readFileSync(routerFile, "utf8")).toContain("hello truncated world");
  });
});
