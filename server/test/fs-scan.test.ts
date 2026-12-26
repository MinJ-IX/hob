import { mkdirSync, mkdtempSync, symlinkSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setCustomFaces } from "../../shared/faces.ts";
import { setGeneratedAvatarCharacters } from "../../shared/avatar-series.ts";
import { importJsonFiles } from "../src/storage-files.ts";
import { userDb } from "../src/db.ts";
import { AvatarStore } from "../src/avatars.ts";
import { calculateAssistantWorkBytes, discoverApps, discoverDeliverables, walkTree } from "../src/backup-scope.ts";
import { runDoctor } from "../src/cli-doctor.ts";
import { buildOfflineStatusSummary } from "../src/cli-status.ts";
import { seedHacker } from "../src/dev-team.ts";
import { FaceStore } from "../src/faces.ts";
import { isDirectoryPath, isFilePath, isOsMetadataFile, listFiles, listSubdirs } from "../src/fs-scan.ts";
import { buildMigrationPlan, migrateHome } from "../src/layout.ts";
import { readLocalKiokuConnections } from "../src/memory/providers/kioku-client.ts";
import { PluginStore } from "../src/plugin-store.ts";
import { saveSkillDirectory } from "../src/save-skill.ts";
import { inspectSkill } from "../src/sediment.ts";
import { listImportSkills, skillViews, syncGeneralIndex } from "../src/skills.ts";
import { assistantSkillsDir, listSkills, rollbackSkill } from "../src/assistant-skills.ts";
import { Store } from "../src/store.ts";
import { makeHob } from "./helpers.ts";

function makeTempDir(prefix = "hob-fs-scan-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 在目录里放入一组典型干扰项：macOS/Windows 元数据文件、普通文件、悬空/环状/指向文件的符号链接。 */
function plantNonDirNoise(dir: string, targetFile: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".DS_Store"), "finder-meta");
  writeFileSync(join(dir, "Thumbs.db"), "win-thumb");
  writeFileSync(join(dir, "desktop.ini"), "[.ShellClassInfo]\n");
  writeFileSync(join(dir, "._resource"), "appledouble");
  writeFileSync(join(dir, "plain-note.txt"), "plain");
  symlinkSync(join(dir, "does-not-exist"), join(dir, "dangling-link"));
  symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"));
  symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"));
  symlinkSync(targetFile, join(dir, "file-link"));
}

describe("fs-scan helpers", () => {
  it("识别常见系统元数据垃圾文件", () => {
    for (const name of [".DS_Store", ".ds_store", "Thumbs.db", "THUMBS.DB", "desktop.ini", "Desktop.ini", "._profile.json", "._a.jsonl"]) {
      expect(isOsMetadataFile(name), name).toBe(true);
    }
    for (const name of ["profile.json", ".history", ".git", "notes.txt", "hob"]) {
      expect(isOsMetadataFile(name), name).toBe(false);
    }
  });

  it("listSubdirs 与 listFiles 正确区分真实目录/文件、合法符号链接、损坏链接与元数据文件", () => {
    const root = makeTempDir();
    const external = makeTempDir("hob-fs-scan-ext-");
    try {
      const scanDir = join(root, "scan");
      const extDir = join(external, "linked-dir-target");
      const extFile = join(external, "linked-file-target.txt");
      mkdirSync(join(scanDir, "real-dir"), { recursive: true });
      mkdirSync(join(scanDir, ".hidden-dir"), { recursive: true });
      mkdirSync(extDir, { recursive: true });
      writeFileSync(extFile, "hello");
      plantNonDirNoise(scanDir, extFile);
      symlinkSync(extDir, join(scanDir, "symlink-dir"));

      expect(isDirectoryPath(join(scanDir, "real-dir"))).toBe(true);
      expect(isDirectoryPath(join(scanDir, "symlink-dir"))).toBe(true);
      expect(isDirectoryPath(join(scanDir, "symlink-dir"), { followSymlinks: false })).toBe(false);
      expect(isDirectoryPath(join(scanDir, ".DS_Store"))).toBe(false);
      expect(isDirectoryPath(join(scanDir, "dangling-link"))).toBe(false);
      expect(isDirectoryPath(join(scanDir, "loop-a"))).toBe(false);
      expect(isDirectoryPath(join(scanDir, "file-link"))).toBe(false);

      expect(isFilePath(join(scanDir, "plain-note.txt"))).toBe(true);
      expect(isFilePath(join(scanDir, "file-link"))).toBe(true);
      expect(isFilePath(join(scanDir, "file-link"), { followSymlinks: false })).toBe(false);
      expect(isFilePath(join(scanDir, "real-dir"))).toBe(false);
      expect(isFilePath(join(scanDir, "dangling-link"))).toBe(false);
      expect(isFilePath(join(scanDir, "loop-a"))).toBe(false);

      expect(listSubdirs(scanDir).sort()).toEqual([".hidden-dir", "real-dir", "symlink-dir"]);
      expect(listSubdirs(scanDir, { skipHidden: true }).sort()).toEqual(["real-dir", "symlink-dir"]);
      expect(listSubdirs(scanDir, { followSymlinks: false }).sort()).toEqual([".hidden-dir", "real-dir"]);
      expect(listSubdirs(join(scanDir, ".DS_Store"))).toEqual([]);
      expect(listSubdirs(join(scanDir, "loop-a"))).toEqual([]);
      expect(listSubdirs(join(scanDir, "missing"))).toEqual([]);

      expect(listFiles(scanDir).sort()).toEqual(["file-link", "plain-note.txt"]);
      expect(listFiles(scanDir, { followSymlinks: false }).sort()).toEqual(["plain-note.txt"]);
      expect(listFiles(scanDir, { skipOsMetadata: false }).sort()).toEqual([
        ".DS_Store",
        "._resource",
        "Thumbs.db",
        "desktop.ini",
        "file-link",
        "plain-note.txt",
      ]);
      expect(listFiles(join(scanDir, "plain-note.txt"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });
});

describe("Store 目录扫描对 .DS_Store 等非目录条目的容错与报错保留", () => {
  it("assistants/ 存在 .DS_Store、普通文件与损坏链接时不报 ENOTDIR，支持合法符号链接目录，损坏 profile.json 仍报错", () => {
    const hob = makeHob({ memory: "off" });
    const ext = makeTempDir("hob-linked-assistant-");
    try {
      const store = hob.runtime.store;
      const noiseTarget = join(ext, "target.txt");
      writeFileSync(noiseTarget, "x");
      const assistantsRoot = join(hob.home, "assistants");
      plantNonDirNoise(assistantsRoot, noiseTarget);

      // 合法符号链接目录指向一个真实助手目录
      const linkedTarget = join(ext, "helper-dir");
      mkdirSync(linkedTarget, { recursive: true });
      writeFileSync(join(linkedTarget, "profile.json"), JSON.stringify({
        id: "linked-helper",
        name: "外链助手",
        duty: "测试",
        sprite: "hob",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        createdAt: "2026-11-01T00:00:00.000Z",
      }));
      symlinkSync(linkedTarget, join(assistantsRoot, "linked-helper"));

      expect(() => store.init()).not.toThrow();
      expect(() => store.validate()).not.toThrow();
      const ids = store.assistants().map((a) => a.id);
      expect(ids).toContain("hob");
      expect(ids).toContain("linked-helper");
      // 重新从磁盘冷启动 Store 同样正常
      const reopened = new Store(hob.home);
      expect(() => reopened.validate()).not.toThrow();
      expect(reopened.assistants().map((a) => a.id)).toContain("linked-helper");

      // 负向断言：有效子目录内损坏的 profile.json 不得被吞错
      const brokenDir = join(assistantsRoot, "corrupt-assistant");
      mkdirSync(brokenDir, { recursive: true });
      const brokenProfile = join(brokenDir, "profile.json");
      writeFileSync(brokenProfile, "{not-valid-json");
      expect(() => store.init()).toThrow(brokenProfile);
      rmSync(brokenDir, { recursive: true, force: true });

      // 负向断言：合法符号链接目录内损坏的 profile.json 同样不得被吞错
      writeFileSync(join(linkedTarget, "profile.json"), "{broken-linked-json");
      expect(() => store.init()).toThrow("profile.json");
    } finally {
      hob.close();
      rmSync(ext, { recursive: true, force: true });
    }
  });

  it("archive/assistants、topics、groups、archive/groups、members 与 jobs 目录均安全跳过干扰文件并保留真实损坏报错", () => {
    const hob = makeHob({ memory: "off" });
    const ext = makeTempDir("hob-linked-entities-");
    try {
      const store = hob.runtime.store;
      const noiseTarget = join(ext, "target.txt");
      writeFileSync(noiseTarget, "x");

      // 1. archive/assistants：噪声 + 合法符号链接归档助手
      const archAssistants = join(hob.home, "archive", "assistants");
      plantNonDirNoise(archAssistants, noiseTarget);
      const linkedArchived = join(ext, "archived-helper");
      mkdirSync(linkedArchived, { recursive: true });
      writeFileSync(join(linkedArchived, "profile.json"), JSON.stringify({ id: "old-helper", name: "老助手" }));
      symlinkSync(linkedArchived, join(archAssistants, "old-helper-2026-11-01"));

      // 2. assistants/hob/topics：噪声 + 合法符号链接话题
      const topicsRoot = join(hob.home, "assistants", "hob", "topics");
      plantNonDirNoise(topicsRoot, noiseTarget);
      const linkedTopic = join(ext, "topic-target");
      mkdirSync(linkedTopic, { recursive: true });
      writeFileSync(join(linkedTopic, "topic.json"), JSON.stringify({
        id: "tp-linked",
        assistantId: "hob",
        name: "外链话题",
        createdAt: "2026-11-01T00:00:00.000Z",
      }));
      symlinkSync(linkedTopic, join(topicsRoot, "tp-linked"));

      // 3. groups & archive/groups & archive/groups/*/topics：噪声 + 合法符号链接群
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "协作", ownerId: "hob", members: ["hob"] });
      plantNonDirNoise(join(hob.home, "groups"), noiseTarget);
      const linkedGroupTarget = join(ext, "linked-group");
      mkdirSync(linkedGroupTarget, { recursive: true });
      writeFileSync(join(linkedGroupTarget, "group.json"), JSON.stringify({
        id: "g-linked",
        name: "外链群",
        purpose: "协作",
        ownerId: "hob",
        members: ["hob"],
        createdAt: "2026-11-01T00:00:00.000Z",
      }));
      symlinkSync(linkedGroupTarget, join(hob.home, "groups", "g-linked"));
      const archGroups = join(hob.home, "archive", "groups");
      plantNonDirNoise(archGroups, noiseTarget);
      const archGroupDir = join(archGroups, "g-old-2026-11-01");
      mkdirSync(join(archGroupDir, "topics", "g-old-topic"), { recursive: true });
      writeFileSync(join(archGroupDir, "group.json"), JSON.stringify({ id: "g-old", name: "旧群", purpose: "旧", ownerId: "hob", members: ["hob"], createdAt: "2026-11-01T00:00:00.000Z" }));
      writeFileSync(join(archGroupDir, "topics", "g-old-topic", "group.json"), JSON.stringify({ id: "g-old-topic", parentId: "g-old", name: "旧话题", createdAt: "2026-11-01T00:00:00.000Z" }));
      plantNonDirNoise(join(archGroupDir, "topics"), noiseTarget);

      // 4. groups/<id>/members：噪声、AppleDouble ._*.jsonl、意外 .jsonl 目录、合法符号链接会话
      const membersDir = join(hob.home, "groups", group.id, "members");
      plantNonDirNoise(membersDir, noiseTarget);
      writeFileSync(join(membersDir, "._hob.jsonl"), "appledouble-binary");
      mkdirSync(join(membersDir, "fake-dir.jsonl"), { recursive: true });
      writeFileSync(join(membersDir, "hob.jsonl"), '{"type":"session"}\n');
      const linkedMember = join(ext, "peer.jsonl");
      writeFileSync(linkedMember, '{"type":"session"}\n');
      symlinkSync(linkedMember, join(membersDir, "peer.jsonl"));

      // 5. assistants/hob/jobs：噪声 + 合法符号链接任务 + 另一助手的 jobs 是普通文件
      const jobsRoot = join(hob.home, "assistants", "hob", "jobs");
      plantNonDirNoise(jobsRoot, noiseTarget);
      const linkedJobDir = join(ext, "job-target");
      mkdirSync(linkedJobDir, { recursive: true });
      writeFileSync(join(linkedJobDir, "job.json"), JSON.stringify({
        id: "t-linked",
        assistantId: "hob",
        title: "外链任务",
        instruction: "测试",
        status: "done",
        createdAt: "2026-11-01T00:00:00.000Z",
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      }));
      symlinkSync(linkedJobDir, join(jobsRoot, "t-linked"));
      mkdirSync(join(hob.home, "assistants", "file-jobs"), { recursive: true });
      writeFileSync(join(hob.home, "assistants", "file-jobs", "jobs"), "not-a-dir");

      expect(() => store.init()).not.toThrow();
      expect(() => store.validate()).not.toThrow();
      expect(store.archivedAssistantName("old-helper")).toBe("老助手");
      // 归档助手的记录存在他归档的那个目录名下
      store.saveApproval({
        id: "ap-old",
        assistantId: "old-helper",
        title: "归档审批",
        options: [],
        status: "pending",
        source: "router",
        createdAt: "2026-11-01T00:00:00.000Z",
      });
      expect(userDb(hob.home).has("archive/assistants/old-helper-2026-11-01/approvals.json")).toBe(true);
      expect(store.assistantTopics("hob").map((t) => t.id)).toEqual(["tp-linked"]);
      const groupIds = store.groups().map((g) => g.id);
      expect(groupIds).toContain(group.id);
      expect(groupIds).toContain("g-linked");
      expect(userDb(hob.home).logNames(`groups/${group.id}/members`)).toEqual(["hob.jsonl", "peer.jsonl"]);
      expect(() => store.migrateInstructions()).not.toThrow();
      expect(store.jobs().map((j) => j.id)).toContain("t-linked");

      // 负向断言：有效归档助手目录内损坏的 profile.json 仍报错
      const badArchive = join(archAssistants, "corrupt-2026-11-02");
      mkdirSync(badArchive, { recursive: true });
      writeFileSync(join(badArchive, "profile.json"), "{broken");
      expect(() => store.init()).toThrow("profile.json");
      rmSync(badArchive, { recursive: true, force: true });

      // 负向断言：有效归档群目录内损坏的 group.json 仍报错
      writeFileSync(join(archGroupDir, "group.json"), "{broken-group");
      expect(() => store.init()).toThrow("group.json");
    } finally {
      hob.close();
      rmSync(ext, { recursive: true, force: true });
    }
  });
});

describe("Layout 迁移、Usage 统计与外围扫描路径对非目录/垃圾文件的处理", () => {
  it("全新目录仅有 .DS_Store / Thumbs.db 时不误触发 v1 迁移；老布局 jobs/pages 跳过垃圾文件且保留损坏 job.json 兜底", () => {
    const freshHome = makeTempDir("hob-layout-fresh-");
    const legacyHome = makeTempDir("hob-layout-legacy-");
    const ext = makeTempDir("hob-layout-ext-");
    try {
      // 全新安装但被 Finder 写入了 .DS_Store 等
      writeFileSync(join(freshHome, ".DS_Store"), "finder");
      writeFileSync(join(freshHome, "Thumbs.db"), "win");
      writeFileSync(join(freshHome, "desktop.ini"), "ini");
      writeFileSync(join(freshHome, "._layout.json"), "appledouble");
      const freshResult = migrateHome(freshHome, { log: () => {} });
      expect(freshResult.status).toBe("created");

      // 老布局：jobs/ 与 pages/ 中混入垃圾文件、损坏链接、合法符号链接任务目录、以及真实目录内损坏的 job.json
      const noiseTarget = join(ext, "target.txt");
      writeFileSync(noiseTarget, "x");
      mkdirSync(join(legacyHome, "assistants", "hob"), { recursive: true });
      writeFileSync(join(legacyHome, "assistants", "hob", "profile.json"), JSON.stringify({ id: "hob", name: "Hob" }));
      plantNonDirNoise(join(legacyHome, "assistants"), noiseTarget);
      plantNonDirNoise(join(legacyHome, "archive", "assistants"), noiseTarget);
      plantNonDirNoise(join(legacyHome, "jobs"), noiseTarget);

      // 合法符号链接任务目录
      const linkedJob = join(ext, "t-linked");
      mkdirSync(linkedJob, { recursive: true });
      writeFileSync(join(linkedJob, "job.json"), JSON.stringify({ id: "t-linked", assistantId: "hob" }));
      symlinkSync(linkedJob, join(legacyHome, "jobs", "t-linked"));

      // 真实子目录内损坏的 job.json 仍走兜底归属 hob 并记日志
      const corruptJob = join(legacyHome, "jobs", "t-corrupt");
      mkdirSync(corruptJob, { recursive: true });
      writeFileSync(join(corruptJob, "job.json"), "{broken-job");

      // pages/ 中含正常页面和垃圾文件
      mkdirSync(join(legacyHome, "pages"), { recursive: true });
      writeFileSync(join(legacyHome, "pages", ".DS_Store"), "finder");
      writeFileSync(join(legacyHome, "pages", "Thumbs.db"), "win");
      writeFileSync(join(legacyHome, "pages", "._page.html"), "appledouble");
      writeFileSync(join(legacyHome, "pages", "real.html"), "<p>ok</p>");

      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const plan = buildMigrationPlan(legacyHome);
      errors.mockRestore();

      const movedJobs = plan.moves.filter((m) => m.kind === "dir" && m.from.startsWith(join(legacyHome, "jobs")));
      expect(movedJobs.map((m) => m.from).sort()).toEqual([
        join(legacyHome, "jobs", "t-corrupt"),
        join(legacyHome, "jobs", "t-linked"),
      ]);
      const movedPages = plan.moves.filter((m) => m.from.startsWith(join(legacyHome, "pages")));
      expect(movedPages.map((m) => m.from)).toEqual([join(legacyHome, "pages", "real.html")]);
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
      rmSync(legacyHome, { recursive: true, force: true });
      rmSync(ext, { recursive: true, force: true });
    }
  });

  it("UsageService 跳过非目录噪声、AppleDouble .jsonl 与意外目录，并统计合法符号链接目录", async () => {
    const hob = makeHob({ memory: "off" });
    const ext = makeTempDir("hob-usage-ext-");
    try {
      const noiseTarget = join(ext, "target.txt");
      writeFileSync(noiseTarget, "x");
      plantNonDirNoise(join(hob.home, "assistants"), noiseTarget);
      plantNonDirNoise(join(hob.home, "archive", "assistants"), noiseTarget);
      plantNonDirNoise(join(hob.home, "groups"), noiseTarget);

      // 合法符号链接助手目录内有合法会话用量
      const linkedAssistant = join(ext, "linked-usage-assistant");
      mkdirSync(linkedAssistant, { recursive: true });
      writeFileSync(join(linkedAssistant, "profile.json"), JSON.stringify({
        id: "linked-u",
        name: "用量助手",
        duty: "测试",
        sprite: "hob",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        createdAt: "2026-11-01T00:00:00.000Z",
      }));
      writeFileSync(join(linkedAssistant, "router.jsonl"), `${JSON.stringify({
        type: "message",
        timestamp: "2026-11-06T03:00:00.000Z",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-4o",
          usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 },
        },
      })}\n`);
      symlinkSync(linkedAssistant, join(hob.home, "assistants", "linked-u"));

      // 群 members 目录放 AppleDouble 与意外 .jsonl 目录
      const group = hob.runtime.groups.create({ name: "用量群", purpose: "测", ownerId: "hob", members: ["hob"] });
      const membersDir = join(hob.home, "groups", group.id, "members");
      mkdirSync(membersDir, { recursive: true });
      writeFileSync(join(membersDir, "._hob.jsonl"), "appledouble");
      mkdirSync(join(membersDir, "phantom.jsonl"), { recursive: true });

      // feed 是普通文件而不是目录
      writeFileSync(join(hob.home, "assistants", "hob", "feed"), "not-a-dir");

      hob.runtime.store.init();
      const view = await hob.runtime.usage.view();
      expect(view.assistants.map((a) => a.id)).toContain("linked-u");
      expect(view.assistants.map((a) => a.id)).not.toContain("._hob");
      expect(view.assistants.map((a) => a.id)).not.toContain("phantom");
      expect(view.rows.some((r) => r.assistantId === "linked-u" && r.input === 120 && r.output === 30)).toBe(true);
    } finally {
      hob.close();
      rmSync(ext, { recursive: true, force: true });
    }
  });

  it("jobs.transcript、dev-team、avatars、faces、cli、backup-scope、skills 与 kioku 均安全处理干扰文件与符号链接", async () => {
    const hob = makeHob({ memory: "off" });
    const ext = makeTempDir("hob-other-scans-");
    try {
      const noiseTarget = join(ext, "target.txt");
      writeFileSync(noiseTarget, "x");

      // 1. jobs.transcript：sediment 里有 .DS_Store、._123.jsonl、意外目录 456.jsonl/
      const jobId = "t-sed-noise";
      hob.runtime.store.saveJob({
        id: jobId,
        assistantId: "hob",
        title: "测试",
        instruction: "测试",
        status: "done",
        createdAt: "2026-11-01T00:00:00.000Z",
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });
      const sedDir = join(hob.home, "assistants", "hob", "jobs", jobId, "sediment");
      plantNonDirNoise(sedDir, noiseTarget);
      writeFileSync(join(sedDir, "._1700000000000.jsonl"), "appledouble");
      mkdirSync(join(sedDir, "1700000000001.jsonl"), { recursive: true });
      expect(() => hob.runtime.jobs.transcript(jobId)).not.toThrow();

      // 2. dev-team.seedHacker：archive/assistants 中有 .DS_Store 不报错，且识别符号链接归档里的 hacker
      const archRoot = join(hob.home, "archive", "assistants");
      plantNonDirNoise(archRoot, noiseTarget);
      const linkedHacker = join(ext, "hacker-archived");
      mkdirSync(linkedHacker, { recursive: true });
      writeFileSync(join(linkedHacker, "profile.json"), JSON.stringify({ id: "hacker", name: "Hacker" }));
      symlinkSync(linkedHacker, join(archRoot, "hacker-2026-11-01"));
      hob.runtime.store.init();
      userDb(hob.home).remove("system/seeded.json");
      hob.runtime.store.deleteAssistant("hacker");
      expect(() => seedHacker(hob.runtime.store, "zh-CN")).not.toThrow();
      expect(hob.runtime.store.assistant("hacker")).toBeUndefined();

      // 3. AvatarStore & FaceStore：跳过 AppleDouble 与 .json 目录，不改名为 .bak；损坏真实 .json 仍改 .bak；支持符号链接系列目录
      const avatarsRoot = join(hob.home, "avatars");
      plantNonDirNoise(avatarsRoot, noiseTarget);
      const linkedSeries = join(ext, "user-linked");
      mkdirSync(linkedSeries, { recursive: true });
      writeFileSync(join(linkedSeries, "gen-abc123.json"), JSON.stringify({
        id: "gen-abc123",
        seriesId: "user-linked",
        face: "hob",
        createdAt: "2026-11-01T00:00:00.000Z",
        subject: "测试",
        character: { id: "gen-abc123", name: "角色" },
      }));
      writeFileSync(join(linkedSeries, "._gen-abc123.json"), "appledouble");
      mkdirSync(join(linkedSeries, "folder.json"), { recursive: true });
      writeFileSync(join(linkedSeries, "bad.json"), "{broken");
      symlinkSync(linkedSeries, join(avatarsRoot, "user-linked"));
      const avatarStore = new AvatarStore(hob.home);
      const loadedChars = avatarStore.load();
      expect(loadedChars.map((c) => c.id)).toEqual(["gen-abc123"]);
      expect(avatarStore.userSeriesDirs()).toContain("user-linked");
      expect(existsSync(join(linkedSeries, "._gen-abc123.json.bak"))).toBe(false);
      expect(existsSync(join(linkedSeries, "folder.json.bak"))).toBe(false);
      expect(existsSync(join(linkedSeries, "bad.json.bak"))).toBe(true);
      // runs 是普通文件时不抛 ENOTDIR
      writeFileSync(join(linkedSeries, "runs"), "not-a-dir");
      expect(avatarStore.runs()).toEqual([]);

      const facesRoot = join(hob.home, "avatars", "faces");
      plantNonDirNoise(facesRoot, noiseTarget);
      writeFileSync(join(facesRoot, "._f-abc123.json"), "appledouble");
      mkdirSync(join(facesRoot, "dir.json"), { recursive: true });
      writeFileSync(join(facesRoot, "f-broken.json"), "{broken");
      const faceStore = new FaceStore(hob.home);
      expect(faceStore.load()).toEqual([]);
      expect(existsSync(join(facesRoot, "._f-abc123.json.bak"))).toBe(false);
      expect(existsSync(join(facesRoot, "dir.json.bak"))).toBe(false);
      expect(existsSync(join(facesRoot, "f-broken.json.bak"))).toBe(true);

      // 4. cli-status 离线读取支持符号链接助手并跳过噪声；cli-doctor 忽略非目录 backup-v1-* 文件
      const linkedCliAsst = join(ext, "cli-asst");
      mkdirSync(linkedCliAsst, { recursive: true });
      writeFileSync(join(linkedCliAsst, "profile.json"), JSON.stringify({ id: "cli-linked", name: "离线外链", sprite: "hob" }));
      plantNonDirNoise(join(hob.home, "assistants"), noiseTarget);
      symlinkSync(linkedCliAsst, join(hob.home, "assistants", "cli-linked"));
      expect(importJsonFiles(hob.home)).toMatchObject({ imported: 1 });
      const offline = buildOfflineStatusSummary({ version: "1.0.0", url: "http://127.0.0.1:30148", home: hob.home, assistantId: "cli-linked" });
      expect(offline.assistant?.id).toBe("cli-linked");

      writeFileSync(join(hob.home, "backup-v1-stray-file"), "not-a-dir");
      writeFileSync(join(hob.home, "layout.json"), JSON.stringify({ version: 2 }));
      let doctorOut = "";
      await runDoctor({
        home: hob.home,
        json: true,
        stdout: (s) => { doctorOut += s; },
        hasCommand: () => true,
        fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch,
      });
      const parsedDoctor = JSON.parse(doctorOut) as { checks: Array<{ id: string; hint?: string }> };
      const homeCheck = parsedDoctor.checks.find((c) => c.id === "home");
      expect(homeCheck?.hint ?? "").not.toContain("backup-v1-stray-file");

      // 5. backup-scope：discoverApps / discoverDeliverables / calculateAssistantWorkBytes / walkTree
      writeFileSync(join(linkedCliAsst, "apps.json"), JSON.stringify([{ id: "demo-app", name: "演示", dir: ext }]));
      writeFileSync(join(linkedCliAsst, "jobs"), "not-a-dir");
      writeFileSync(join(hob.home, "assistants", "hob", "work"), "not-a-dir");
      expect(discoverApps(hob.home).some((a) => a.id === "demo-app")).toBe(true);
      expect(() => discoverDeliverables(hob.home)).not.toThrow();
      expect(() => calculateAssistantWorkBytes(hob.home)).not.toThrow();
      expect(walkTree(noiseTarget, () => false)).toEqual({ nodes: [], fileCount: 0, rawBytes: 0 });

      // 6. skills / save-skill / sediment / assistant-skills / plugin-store / kioku
      const cwd = join(ext, "skill-work");
      const draftDir = join(cwd, "my-skill");
      mkdirSync(join(draftDir, "scripts"), { recursive: true });
      writeFileSync(join(draftDir, "SKILL.md"), "---\nname: my-skill\ndescription: 处理日常检查\nmetadata:\n  title: 日常检查\n---\n\n步骤一\n");
      writeFileSync(join(draftDir, ".DS_Store"), "finder");
      writeFileSync(join(draftDir, "scripts", ".DS_Store"), "finder");
      writeFileSync(join(draftDir, "scripts", "run.sh"), "echo ok\n");
      const saved = saveSkillDirectory(hob.runtime, "hob", undefined, cwd, { name: "my-skill", from: "my-skill" }, { kind: "assistant", assistantId: "hob" });
      expect(saved.version).toBe(1);
      const savedDir = join(assistantSkillsDir(hob.home, "hob"), "my-skill");
      expect(existsSync(join(savedDir, ".DS_Store"))).toBe(false);
      expect(existsSync(join(savedDir, "scripts", ".DS_Store"))).toBe(false);

      // scripts 是普通文件时 inspectSkill 返回明确校验失败原因而不抛 ENOTDIR
      const badSkillRoot = join(ext, "bad-skill-root");
      mkdirSync(join(badSkillRoot, "bad-skill"), { recursive: true });
      writeFileSync(join(badSkillRoot, "bad-skill", "SKILL.md"), "---\nname: bad-skill\ndescription: 检查\nmetadata:\n  title: 检查\n---\n\n正文\n");
      writeFileSync(join(badSkillRoot, "bad-skill", "scripts"), "file-not-dir");
      const inspected = inspectSkill(badSkillRoot, "bad-skill", { existing: false });
      expect(inspected.ok).toBe(false);
      if (!inspected.ok) expect(inspected.reasons.join("\n")).toContain("要是文件夹");

      // .history 是普通文件时 skillViews 与 rollbackSkill 不抛 ENOTDIR
      writeFileSync(join(savedDir, ".history"), "not-a-dir");
      expect(() => rollbackSkill(assistantSkillsDir(hob.home, "hob"), "my-skill")).toThrow("没有上一版");
      syncGeneralIndex(join(hob.home, "skills"));
      const genSkillDir = join(hob.home, "skills", "gen-one");
      mkdirSync(genSkillDir, { recursive: true });
      writeFileSync(join(genSkillDir, "SKILL.md"), "---\nname: gen-one\ndescription: 通用技能\nmetadata:\n  title: 通用\n---\n\n步骤\n");
      writeFileSync(join(genSkillDir, ".history"), "not-a-dir");
      const views = skillViews(hob.home, [], [], ext);
      expect(views.find((v) => v.name === "gen-one")?.rollbackable).toBe(false);

      // 导入根目录是普通文件时返回 found: false 而不抛 ENOTDIR；~/.agents/skills 含 .DS_Store 与合法符号链接技能时正常加载
      const fakeUserHome = join(ext, "user-home");
      mkdirSync(join(fakeUserHome, ".claude"), { recursive: true });
      writeFileSync(join(fakeUserHome, ".claude", "skills"), "not-a-dir");
      expect(listImportSkills(hob.home, "claude", fakeUserHome)).toEqual({ found: false, skills: [], skipped: [] });

      const agentsSkillsRoot = join(fakeUserHome, ".agents", "skills");
      plantNonDirNoise(agentsSkillsRoot, noiseTarget);
      const linkedSkillTarget = join(ext, "linked-agent-skill");
      mkdirSync(linkedSkillTarget, { recursive: true });
      writeFileSync(join(linkedSkillTarget, "SKILL.md"), "---\nname: linked-agent-skill\ndescription: 外链只读技能\n---\n\n内容\n");
      symlinkSync(linkedSkillTarget, join(agentsSkillsRoot, "linked-agent-skill"));
      const viewsWithAgents = skillViews(hob.home, [], [], fakeUserHome);
      expect(viewsWithAgents.some((v) => v.name === "linked-agent-skill" && v.source === "common")).toBe(true);

      // PluginStore.skills 在 skills 为普通文件时不抛 ENOTDIR
      const pluginStore = new PluginStore(hob.home);
      const pluginSrc = join(ext, "p-src");
      mkdirSync(pluginSrc, { recursive: true });
      writeFileSync(join(pluginSrc, "plugin.json"), JSON.stringify({ name: "demo-plugin", version: "1.0.0" }));
      writeFileSync(join(pluginSrc, "mcp.json"), JSON.stringify({ mcpServers: {} }));
      writeFileSync(join(pluginSrc, "skills"), "not-a-dir");
      pluginStore.installLocal(pluginSrc, { name: "demo-plugin", version: "1.0.0" });
      expect(pluginStore.skills("demo-plugin")).toEqual([]);
      expect(listSkills(assistantSkillsDir(hob.home, "hob")).map((s) => s.name)).toContain("my-skill");

      // Kioku 配置目录含同名 .json 目录与 .DS_Store 不崩溃
      const kiokuCfg = join(ext, "kioku-cfg");
      plantNonDirNoise(kiokuCfg, noiseTarget);
      mkdirSync(join(kiokuCfg, "hob.json"), { recursive: true });
      writeFileSync(join(kiokuCfg, "valid.json"), JSON.stringify({ serverUrl: "https://example.invalid" }));
      const kioku = readLocalKiokuConnections(kiokuCfg);
      expect(kioku.view.items.map((i) => i.profile)).toEqual(["valid"]);
    } finally {
      setCustomFaces([]);
      setGeneratedAvatarCharacters([]);
      hob.close();
      rmSync(ext, { recursive: true, force: true });
    }
  });
});
