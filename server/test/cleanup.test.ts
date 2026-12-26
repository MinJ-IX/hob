import { lstatSync, mkdirSync, mkdtempSync, symlinkSync, truncateSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Job } from "../../shared/types.ts";
import { DEFAULT_CLEANUP, cleanupSettings } from "../../shared/cleanup.ts";
import { CleanupService, measureEntry, type DiskStats } from "../src/cleanup.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, fileOf, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const DAY_MS = 86_400_000;
const GB = 1024 * 1024 * 1024;

function makeEndedJob(
  hob: ReturnType<typeof makeHob>,
  id: string,
  overrides: Partial<Job> = {},
): Job {
  const work = hob.runtime.store.workDir(id, overrides.assistantId ?? "hob");
  const job: Job = {
    id,
    assistantId: "hob",
    assistantName: "Hob",
    title: `任务 ${id}`,
    instruction: "做点什么",
    status: "done",
    createdAt: new Date(Date.now() - 10 * DAY_MS).toISOString(),
    startedAt: new Date(Date.now() - 10 * DAY_MS + 1000).toISOString(),
    endedAt: new Date(Date.now() - 8 * DAY_MS).toISOString(),
    stats: { reads: 1, commands: 1, edits: 0 },
    cwd: work,
    summary: "做完了",
    activity: [],
    ...overrides,
  };
  hob.runtime.store.saveJob(job);
  const reportPath = hob.runtime.store.writeReport(id, "# 报告\n\n结果在这里");
  writeFileSync(fileOf(hob.runtime.store.workerLog(id)), '{"type":"session"}\n');
  hob.runtime.store.writeStepOutput(id, "s-1", "步骤完整输出");
  const withReport: Job = { ...job, reportPath };
  hob.runtime.store.saveJob(withReport);
  return withReport;
}

async function authHeader(app: ReturnType<typeof createApp>): Promise<Record<string, string>> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { cookie };
}

function writeSparseFile(path: string, bytes: number): void {
  writeFileSync(path, "");
  truncateSync(path, bytes);
}

describe("定期清理与存储空间", () => {
  it("量目录大小时按时间让出主线程：盘慢的时候翻几个文件就让一次", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-measure-"));
    for (let i = 0; i < 5; i += 1) { mkdirSync(join(dir, `d${i}`)); writeFileSync(join(dir, `d${i}`, "f"), "x".repeat(10)); }
    // 每看一次钟都过了 30 毫秒：每一步都算慢
    let clock = 0, turns = 0, measuring = true;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 30));
    const others = () => { turns += 1; if (measuring) setImmediate(others); };
    setImmediate(others);
    try {
      expect((await measureEntry(dir)).bytes).toBe(50);
      expect(turns).toBeGreaterThanOrEqual(10);
    } finally { measuring = false; now.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("到期的已结束任务删除工作目录中间产物，保留记录、报告、会话和交付文件", async () => {
    const hob = makeHob();
    try {
      const now = Date.now();
      const job = makeEndedJob(hob, "t-expired", {
        endedAt: new Date(now - 8 * DAY_MS).toISOString(),
      });
      const work = hob.runtime.store.workDir(job.id, job.assistantId);
      const delivered = join(work, "deliver", "chart.png");
      mkdirSync(join(work, "deliver"), { recursive: true });
      writeFileSync(delivered, "PNGDATA");
      writeFileSync(join(work, "deliver", "temp.log"), "TEMP_LOG_123456");
      mkdirSync(join(work, "build"), { recursive: true });
      writeFileSync(join(work, "build", "bundle.js"), "X".repeat(2048));
      hob.runtime.store.saveJob({ ...job, files: [delivered] });

      const logs: string[] = [];
      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        bus: hob.runtime.bus,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: (line) => logs.push(line),
      });

      const result = await cleanup.runCleanup("auto");
      expect(result.jobsCleaned).toBe(1);
      expect(result.jobBytesFreed).toBe(2048 + "TEMP_LOG_123456".length);

      // 交付文件还在，中间产物和空目录被删
      expect(existsSync(delivered)).toBe(true);
      expect(existsSync(join(work, "deliver", "temp.log"))).toBe(false);
      expect(existsSync(join(work, "build"))).toBe(false);

      // 任务记录、报告、步骤、worker 会话都在，且写上 workCleaned
      const updated = hob.runtime.store.job(job.id)!;
      expect(updated.workCleaned).toEqual({
        at: new Date(now).toISOString(),
        reason: "age",
        bytes: 2048 + "TEMP_LOG_123456".length,
      });
      expect(existsSync(updated.reportPath!)).toBe(true);
      expect(existsSync(fileOf(hob.runtime.store.workerLog(job.id)))).toBe(true);
      expect(existsSync(join(hob.runtime.store.jobDir(job.id), "steps", "s-1.txt"))).toBe(true);
      expect(logs.some((line) => line.includes("t-expired") && line.includes("到期"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("未到期、进行中、已钉住、含应用目录、外部 cwd 的任务都受保护", async () => {
    const hob = makeHob();
    const externalDir = mkdtempSync(join(tmpdir(), "hob-ext-cwd-"));
    try {
      const now = Date.now();
      writeFileSync(join(externalDir, "user-code.ts"), "export const x = 1;\n");

      // 1. 没到期（3 天前结束）
      const freshJob = makeEndedJob(hob, "t-fresh", { endedAt: new Date(now - 3 * DAY_MS).toISOString() });
      writeFileSync(join(freshJob.cwd!, "keep.tmp"), "fresh");

      // 2. 运行中 / 排队中 / 等待中
      const runningJob = makeEndedJob(hob, "t-running", {
        status: "running",
        endedAt: undefined,
      });
      writeFileSync(join(runningJob.cwd!, "running.tmp"), "running");

      // 3. 用户钉住
      const pinnedJob = makeEndedJob(hob, "t-pinned", {
        keepWork: true,
        endedAt: new Date(now - 20 * DAY_MS).toISOString(),
      });
      writeFileSync(join(pinnedJob.cwd!, "pinned.tmp"), "pinned");

      // 4. 工作目录里放着应用目录
      const appJob = makeEndedJob(hob, "t-app", {
        endedAt: new Date(now - 20 * DAY_MS).toISOString(),
      });
      const appDir = join(appJob.cwd!, "my-app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<h1>App</h1>");
      writeFileSync(
        join(hob.home, "assistants", "hob", "apps.json"),
        JSON.stringify([{ id: "demo", name: "Demo", dir: appDir }]),
      );

      // 5. 指定外部 cwd 的到期任务：外部目录原样不动，只删任务自己的 work/
      const extJob = makeEndedJob(hob, "t-ext", {
        cwd: externalDir,
        endedAt: new Date(now - 10 * DAY_MS).toISOString(),
      });
      const ownWork = hob.runtime.store.workDir(extJob.id, "hob");
      writeFileSync(join(ownWork, "scratch.bin"), "SCRATCH");

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });

      const result = await cleanup.runCleanup("auto");
      expect(result.jobsCleaned).toBe(1);

      expect(existsSync(join(freshJob.cwd!, "keep.tmp"))).toBe(true);
      expect(existsSync(join(runningJob.cwd!, "running.tmp"))).toBe(true);
      expect(existsSync(join(pinnedJob.cwd!, "pinned.tmp"))).toBe(true);
      expect(existsSync(join(appDir, "index.html"))).toBe(true);

      // 外部 cwd 原样不动，任务自己的 work/ 被删
      expect(existsSync(join(externalDir, "user-code.ts"))).toBe(true);
      expect(existsSync(ownWork)).toBe(false);
      expect(hob.runtime.store.job("t-ext")?.workCleaned?.reason).toBe("age");
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
      hob.close();
    }
  });

  it("指向 HOB_HOME 外面的符号链接不被跟着删", async () => {
    const hob = makeHob();
    const outsideDir = mkdtempSync(join(tmpdir(), "hob-symlink-out-"));
    try {
      const now = Date.now();
      const outsideSecret = join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "DO_NOT_DELETE");

      // 用例 A：work 本身是指向 HOB_HOME 外部的符号链接
      const jobA = makeEndedJob(hob, "t-sym-root", {
        endedAt: new Date(now - 20 * DAY_MS).toISOString(),
      });
      const workA = hob.runtime.store.workDirPath(jobA.id, "hob");
      rmSync(workA, { recursive: true, force: true });
      symlinkSync(outsideDir, workA);

      // 用例 B：work 里面包含指向外部的符号链接
      const jobB = makeEndedJob(hob, "t-sym-inner", {
        endedAt: new Date(now - 20 * DAY_MS).toISOString(),
      });
      const workB = hob.runtime.store.workDir(jobB.id, "hob");
      symlinkSync(outsideDir, join(workB, "escape-dir"));
      symlinkSync(outsideSecret, join(workB, "escape-file"));
      writeFileSync(join(workB, "normal.tmp"), "12345");

      const logs: string[] = [];
      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: (line) => logs.push(line),
      });

      await cleanup.runCleanup("auto");

      // 外部目标完好无损
      expect(readFileSync(outsideSecret, "utf8")).toBe("DO_NOT_DELETE");
      // work 本身是符号链接时被跳过并记录日志
      expect(lstatSync(workA).isSymbolicLink()).toBe(true);
      expect(hob.runtime.store.job(jobA.id)?.workCleaned).toBeUndefined();
      expect(logs.some((l) => l.includes("t-sym-root"))).toBe(true);
      // work 内部符号链接只解除链接本身，不删目标
      expect(existsSync(workB)).toBe(false);
      expect(readFileSync(outsideSecret, "utf8")).toBe("DO_NOT_DELETE");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      hob.close();
    }
  });

  it("水位清理：超工作目录上限或磁盘剩余低于下限时按最早结束顺序清理", async () => {
    const hob = makeHob({}, {
      settings: {
        cleanup: {
          enabled: true,
          jobWorkDays: 30, // 均未到期，只靠水位触发
          jobWorkMaxGb: 1, // 1 GB 上限
          diskFreeMinPercent: 10,
        },
      },
    });
    try {
      const now = Date.now();
      const j1 = makeEndedJob(hob, "t-old", { endedAt: new Date(now - 5 * DAY_MS).toISOString() });
      const j2 = makeEndedJob(hob, "t-mid", { endedAt: new Date(now - 3 * DAY_MS).toISOString() });
      const j3 = makeEndedJob(hob, "t-new", { endedAt: new Date(now - 1 * DAY_MS).toISOString() });

      // 稀疏文件：每个 600 MB（合计 1.8 GB > 1 GB）
      writeSparseFile(join(j1.cwd!, "big.bin"), 600 * 1024 * 1024);
      writeSparseFile(join(j2.cwd!, "big.bin"), 600 * 1024 * 1024);
      writeSparseFile(join(j3.cwd!, "big.bin"), 600 * 1024 * 1024);

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });

      await cleanup.runCleanup("auto");
      // 删掉 j1 (600MB) 和 j2 (600MB) 后剩余 600MB <= 1GB，停止删除 j3
      expect(hob.runtime.store.job("t-old")?.workCleaned?.reason).toBe("disk");
      expect(hob.runtime.store.job("t-mid")?.workCleaned?.reason).toBe("disk");
      expect(hob.runtime.store.job("t-new")?.workCleaned).toBeUndefined();
      expect(existsSync(j3.cwd!)).toBe(true);

      // 测试磁盘剩余低于 10% 的注入函数触发
      const j4 = makeEndedJob(hob, "t-newest", { endedAt: new Date(now - 1000).toISOString() });
      writeFileSync(join(j4.cwd!, "small.bin"), "abcd");
      let simulatedFree = 5 * GB; // 5% < 10%
      const diskCleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: (): DiskStats => ({ totalBytes: 100 * GB, freeBytes: simulatedFree }),
        log: () => {},
      });
      // 删除 t-new 之后释放足够空间回到 15%
      hob.runtime.store.saveJob({ ...hob.runtime.store.job("t-new")!, endedAt: new Date(now - DAY_MS).toISOString() });
      // 在第一次删除后模拟释放磁盘（t-new 有 600MB；用函数根据是否还存在 j3 计算剩余空间）
      const dynamicCleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({
          totalBytes: 100 * GB,
          freeBytes: existsSync(j3.cwd!) ? 5 * GB : 15 * GB,
        }),
        log: () => {},
      });
      void diskCleanup;
      await dynamicCleanup.runCleanup("auto");
      expect(hob.runtime.store.job("t-new")?.workCleaned?.reason).toBe("disk");
      expect(hob.runtime.store.job("t-newest")?.workCleaned).toBeUndefined();
      void simulatedFree;
    } finally {
      hob.close();
    }
  });

  it("被清理过的任务接着做时重建空工作目录并在给 worker 的话里写明事实", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([call("report", { outcome: "done", result: "第一轮做完了" }), text("好"), text("第一轮好了")]);
      const started = await hob.runtime.jobs.start("hob", { title: "整理数据", instruction: "先整理一遍" });
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");

      const now = Date.parse("2026-12-09T08:00:00.000Z");
      const first = hob.runtime.store.job(started.id)!;
      hob.runtime.store.saveJob({ ...first, endedAt: new Date(now - 8 * DAY_MS).toISOString() });
      const workPath = hob.runtime.store.workDirPath(first.id, "hob");
      writeFileSync(join(workPath, "temp.tar"), "ARCHIVE");

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });
      await cleanup.runCleanup("auto");
      expect(existsSync(workPath)).toBe(false);
      expect(hob.runtime.store.job(first.id)?.workCleaned?.at).toBe(new Date(now).toISOString());

      // 查询工作目录接口不会重建已清理目录
      const app = createApp(hob.runtime, { home: hob.home });
      const filesRes = await app.request(`/api/jobs/${first.id}/files`, { headers: await authHeader(app) });
      expect(filesRes.status).toBe(200);
      expect(existsSync(workPath)).toBe(false);

      hob.faux.setResponses([call("report", { outcome: "done", result: "重新获取并做完了" }), text("好")]);
      hob.faux.appendResponses([text("已重新完成。")]);

      await hob.runtime.jobs.reply(first.id, "请继续补充图表", "router");

      // 重建空目录且清除了 workCleaned
      expect(existsSync(workPath)).toBe(true);
      expect(hob.runtime.store.job(first.id)?.workCleaned).toBeUndefined();

      await hob.runtime.jobs.waitIdle();
      await waitFor(() => hob.runtime.store.job(first.id)?.status === "done");

      // worker 收到的消息里写明了清理日期与事实
      const workerTranscript = readFileSync(fileOf(hob.runtime.store.workerLog(first.id)), "utf8");
      expect(workerTranscript).toContain("这个任务的工作目录在 12月9日 清理过，之前下载、解包、编译的中间文件已经没了，交付文件还在。需要的东西重新获取。");
    } finally {
      hob.close();
    }
  });

  it("缓存清理：超过 30 天未动的条目删掉，超过 5 GB 时按最新修改时间从旧到新删", async () => {
    const hob = makeHob();
    try {
      const now = Date.now();
      const cacheRoot = join(hob.home, "cache");
      mkdirSync(cacheRoot, { recursive: true });

      // 1. 超过 30 天未动的文件夹
      const oldDir = join(cacheRoot, "thumbs");
      mkdirSync(oldDir, { recursive: true });
      const oldFile = join(oldDir, "a.jpg");
      writeFileSync(oldFile, "old-thumb");
      const oldTime = new Date(now - 31 * DAY_MS);
      utimesSync(oldFile, oldTime, oldTime);
      utimesSync(oldDir, oldTime, oldTime);

      // 2. 文件夹本身超过 30 天，但里面文件 2 天前改过（递归最新时间判断，不应删）
      const mixedDir = join(cacheRoot, "previews");
      mkdirSync(mixedDir, { recursive: true });
      const recentFile = join(mixedDir, "recent.png");
      writeFileSync(recentFile, "recent");
      const twoDaysAgo = new Date(now - 2 * DAY_MS);
      utimesSync(recentFile, twoDaysAgo, twoDaysAgo);
      utimesSync(mixedDir, oldTime, oldTime);

      // 3. 两个大稀疏缓存项合计 > 5 GB（分别 3 GB 和 3 GB），较旧的 10 天前、较新的 1 天前
      const olderBig = join(cacheRoot, "github");
      mkdirSync(olderBig, { recursive: true });
      const olderBigFile = join(olderBig, "pack.bin");
      writeFileSync(olderBigFile, "");
      truncateSync(olderBigFile, 3 * GB);
      const tenDaysAgo = new Date(now - 10 * DAY_MS);
      utimesSync(olderBigFile, tenDaysAgo, tenDaysAgo);
      utimesSync(olderBig, tenDaysAgo, tenDaysAgo);

      const newerBig = join(cacheRoot, "bun");
      mkdirSync(newerBig, { recursive: true });
      const newerBigFile = join(newerBig, "pkg.bin");
      writeFileSync(newerBigFile, "");
      truncateSync(newerBigFile, 3 * GB);
      const oneDayAgo = new Date(now - 1 * DAY_MS);
      utimesSync(newerBigFile, oneDayAgo, oneDayAgo);
      utimesSync(newerBig, oneDayAgo, oneDayAgo);

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });

      const result = await cleanup.runCleanup("auto");
      // thumbs 超过 30 天被删；github (3GB) 因超 5GB 且较旧被删；bun (3GB) 与 previews 留下
      expect(existsSync(oldDir)).toBe(false);
      expect(existsSync(olderBig)).toBe(false);
      expect(existsSync(mixedDir)).toBe(true);
      expect(existsSync(newerBig)).toBe(true);
      expect(result.cacheEntriesRemoved).toBe(2);
    } finally {
      hob.close();
    }
  });

  it("迁移备份清理：仅在迁移完成、带 .hob-backup.json 标记且超过 30 天时删除", async () => {
    const hob = makeHob();
    try {
      const now = Date.now();
      const layoutFile = join(hob.home, "layout.json");
      const expiredMarked = join(hob.home, "backup-v1-2026-01-01");
      const freshMarked = join(hob.home, "backup-v1-2026-12-01");
      const unmarked = join(hob.home, "backup-v1-faces-2026-01-01");
      const userBackup = join(hob.home, "backup-manual");

      for (const dir of [expiredMarked, freshMarked, unmarked, userBackup]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "data.txt"), "123456");
      }
      writeFileSync(
        join(expiredMarked, ".hob-backup.json"),
        JSON.stringify({ version: 1, createdAt: new Date(now - 35 * DAY_MS).toISOString(), files: 1 }),
      );
      writeFileSync(
        join(freshMarked, ".hob-backup.json"),
        JSON.stringify({ version: 1, createdAt: new Date(now - 5 * DAY_MS).toISOString(), files: 1 }),
      );

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });

      // 迁移未完成时（无 layout.json）一份都不删
      const incompleteResult = await cleanup.runCleanup("auto");
      expect(incompleteResult.backupsRemoved).toBe(0);
      expect(existsSync(expiredMarked)).toBe(true);

      // 写入 v2 layout.json 表示迁移已完成
      writeFileSync(layoutFile, JSON.stringify({ version: 2 }));
      const completeResult = await cleanup.runCleanup("auto");
      expect(completeResult.backupsRemoved).toBe(1);
      expect(existsSync(expiredMarked)).toBe(false);
      expect(existsSync(freshMarked)).toBe(true);
      expect(existsSync(unmarked)).toBe(true);
      expect(existsSync(userBackup)).toBe(true);

      // 统计占用里仍然包含剩余的备份目录
      const stats = await cleanup.computeStorageStats();
      const backupCat = stats.categories.find((c) => c.key === "backups");
      expect(backupCat?.bytes).toBeGreaterThan(0);
    } finally {
      hob.close();
    }
  });

  it("设置默认值、校验、钉住接口、存储空间和手动清理接口", async () => {
    const hob = makeHob();
    try {
      expect(cleanupSettings(hob.runtime.settings.settings)).toEqual(DEFAULT_CLEANUP);

      const app = createApp(hob.runtime, { home: hob.home });
      const headers = { ...(await authHeader(app)), "content-type": "application/json" };

      // 校验非法参数
      const badDays = await app.request("/api/settings", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          revision: hob.runtime.settings.get().revision,
          patch: { cleanup: { jobWorkDays: 91 } },
        }),
      });
      expect(badDays.status).toBe(400);

      // 保存合法参数（关闭自动清理、保留 14 天、上限 50 GB、磁盘下限 15%）
      const okPut = await app.request("/api/settings", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          revision: hob.runtime.settings.get().revision,
          patch: { cleanup: { enabled: false, jobWorkDays: 14, jobWorkMaxGb: 50, diskFreeMinPercent: 15 } },
        }),
      });
      expect(okPut.status).toBe(200);
      const saved = await okPut.json() as { settings: { cleanup: typeof DEFAULT_CLEANUP } };
      expect(saved.settings.cleanup).toEqual({
        enabled: false,
        jobWorkDays: 14,
        jobWorkMaxGb: 50,
        diskFreeMinPercent: 15,
        jobWork: true,
        cache: true,
        migrationBackups: true,
      });

      // 自动清理关闭时 runAuto 不执行，但手动 POST /api/storage/cleanup 会执行
      const job = makeEndedJob(hob, "t-manual", {
        endedAt: new Date(Date.now() - 20 * DAY_MS).toISOString(),
      });
      writeFileSync(join(job.cwd!, "temp.txt"), "hello-cleanup");

      expect(await hob.runtime.cleanup.runAuto()).toBeUndefined();
      expect(existsSync(job.cwd!)).toBe(true);

      // 钉住接口：先钉住、取消钉住，已清理后不能再钉住
      const pinRes = await app.request(`/api/jobs/${job.id}/keep-work`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ keepWork: true }),
      });
      expect(pinRes.status).toBe(200);
      expect((await pinRes.json() as { job: Job }).job.keepWork).toBe(true);

      const unpinRes = await app.request(`/api/jobs/${job.id}/keep-work`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ keepWork: false }),
      });
      expect(unpinRes.status).toBe(200);
      expect((await unpinRes.json() as { job: Job }).job.keepWork).toBeUndefined();

      const manualRes = await app.request("/api/storage/cleanup", { method: "POST", headers });
      expect(manualRes.status).toBe(200);
      const manualBody = await manualRes.json() as { result: { jobsCleaned: number }; stats: { categories: unknown[]; lastCleanup?: unknown } };
      expect(manualBody.result.jobsCleaned).toBe(1);
      expect(manualBody.stats.lastCleanup).toBeTruthy();

      // 已清理后再开保留工作目录应拒绝
      const pinAfter = await app.request(`/api/jobs/${job.id}/keep-work`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ keepWork: true }),
      });
      expect(pinAfter.status).toBe(400);

      // 存储空间接口与刷新接口
      const storageRes = await app.request("/api/storage", { headers });
      expect(storageRes.status).toBe(200);
      const storageBody = await storageRes.json() as { stats: { categories: { key: string }[] } | null };
      expect(storageBody.stats?.categories.map((c) => c.key)).toEqual([
        "conversations",
        "knowledge",
        "avatars",
        "skills",
        "apps",
        "settings",
        "assistantWork",
        "jobWork",
        "desktop",
        "cache",
        "backups",
        "other",
      ]);

      const refreshRes = await app.request("/api/storage/refresh", { method: "POST", headers });
      expect(refreshRes.status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("默认值关、保留旧设置 enabled=true、按类别开关清理（含水位保护）且统计分类与 categoryForHomePath 一致", async () => {
    const hob = makeHob();
    try {
      expect(DEFAULT_CLEANUP.enabled).toBe(false);
      expect(cleanupSettings(hob.runtime.settings.settings)).toEqual({
        enabled: false,
        jobWorkDays: 7,
        jobWorkMaxGb: 20,
        diskFreeMinPercent: 10,
        jobWork: true,
        cache: true,
        migrationBackups: true,
      });

      // 已存了 enabled: true 的旧 settings.json 照旧保持开启
      const legacyHome = mkdtempSync(join(tmpdir(), "hob-cleanup-legacy-"));
      try {
        mkdirSync(join(legacyHome, "system"), { recursive: true });
        writeFileSync(
          join(legacyHome, "system", "settings.json"),
          JSON.stringify({ revision: 2, settings: { cleanup: { enabled: true } } }),
        );
        const { SettingsStore } = await import("../src/settings.ts");
        const legacyStore = new SettingsStore(legacyHome);
        expect(cleanupSettings(legacyStore.settings).enabled).toBe(true);
        expect(cleanupSettings(legacyStore.settings).jobWork).toBe(true);
        expect(cleanupSettings(legacyStore.settings).cache).toBe(true);
        expect(cleanupSettings(legacyStore.settings).migrationBackups).toBe(true);
      } finally {
        rmSync(legacyHome, { recursive: true, force: true });
      }

      // 准备超期任务工作目录（且设超小水位）、超期缓存、超期迁移备份
      const now = Date.now();
      const job = makeEndedJob(hob, "t-cat-off", {
        endedAt: new Date(now - 20 * DAY_MS).toISOString(),
      });
      writeFileSync(join(job.cwd!, "big.bin"), Buffer.alloc(1024));

      const cacheDir = join(hob.home, "cache", "old-cache");
      mkdirSync(cacheDir, { recursive: true });
      const oldFile = join(cacheDir, "item.bin");
      writeFileSync(oldFile, "old-cache-data");
      const oldTime = new Date(now - 40 * DAY_MS);
      utimesSync(oldFile, oldTime, oldTime);
      utimesSync(cacheDir, oldTime, oldTime);

      writeFileSync(join(hob.home, "layout.json"), JSON.stringify({ version: 2 }));
      const oldMig = join(hob.home, "backup-v1-20260101");
      mkdirSync(oldMig, { recursive: true });
      writeFileSync(join(oldMig, "legacy.dat"), "legacy-data");
      writeFileSync(
        join(oldMig, ".hob-backup.json"),
        JSON.stringify({ version: 1, createdAt: new Date(now - 40 * DAY_MS).toISOString(), files: 1 }),
      );

      // 三类清理开关全部关掉；即使水位超限（diskFreeMinPercent=90、freeBytes=1%）也不清理
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        cleanup: {
          enabled: true,
          jobWorkDays: 1,
          jobWorkMaxGb: 0.0000001,
          diskFreeMinPercent: 90,
          jobWork: false,
          cache: false,
          migrationBackups: false,
        },
      });

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 1 * GB }),
        log: () => {},
      });

      const skippedRes = await cleanup.runCleanup("auto");
      expect(skippedRes.jobsCleaned).toBe(0);
      expect(skippedRes.cacheEntriesRemoved).toBe(0);
      expect(skippedRes.backupsRemoved).toBe(0);
      expect(existsSync(join(job.cwd!, "big.bin"))).toBe(true);
      expect(existsSync(oldFile)).toBe(true);
      expect(existsSync(oldMig)).toBe(true);

      // 统计分类与 categoryForHomePath 一致（覆盖 avatars, skills, knowledge, conversations, settings, apps, other）
      const beforeStats = await cleanup.computeStorageStats();
      const beforeMap = Object.fromEntries(beforeStats.categories.map((c) => [c.key, c.bytes]));
      mkdirSync(join(hob.home, "avatars"), { recursive: true });
      writeFileSync(join(hob.home, "avatars", "f.png"), "12345");
      mkdirSync(join(hob.home, "skills", "s1"), { recursive: true });
      writeFileSync(join(hob.home, "skills", "s1", "SKILL.md"), "123456");
      mkdirSync(join(hob.home, "knowledge"), { recursive: true });
      writeFileSync(join(hob.home, "knowledge", "k.md"), "1234567");
      writeFileSync(join(hob.home, "custom-other.bin"), "12345678");

      const stats = await cleanup.computeStorageStats();
      const map = Object.fromEntries(stats.categories.map((c) => [c.key, c.bytes]));
      expect(map.avatars - beforeMap.avatars).toBe(5);
      expect(map.skills - beforeMap.skills).toBe(6);
      expect(map.knowledge - beforeMap.knowledge).toBe(7);
      expect(map.other - beforeMap.other).toBe(8);
      expect(map.jobWork).toBe(1024);
      expect(map.cache).toBe("old-cache-data".length);
      expect(map.backups).toBeGreaterThan(0);
      expect(map.settings).toBeGreaterThan(0);
    } finally {
      hob.close();
    }
  });

  it("hides cleanup lastError when disabled, succeeded later, settings modified, or re-enabled", async () => {
    const hob = makeHob();
    try {
      let now = Date.parse("2026-12-07T04:00:00Z");
      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });

      await cleanup.refreshStats();
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { cleanup: { enabled: true } });
      cleanup.noteSettingsChanged({ becameEnabled: true });

      now += 60_000;
      writeFileSync(
        join(hob.home, "system", "storage-stats.json"),
        JSON.stringify({
          ...(await cleanup.refreshStats()),
          lastErrorAt: new Date(now).toISOString(),
          lastError: "清理时磁盘只读",
        }),
      );
      const cleanup2 = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });
      expect(cleanup2.storageView().stats?.lastError).toBe("清理时磁盘只读");

      // 关掉清理后不显示
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { cleanup: { enabled: false } });
      expect(cleanup2.storageView().stats?.lastError).toBeUndefined();

      // 重新打开后仍不显示旧报错
      now += 60_000;
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { cleanup: { enabled: true } });
      cleanup2.noteSettingsChanged({ becameEnabled: true });
      expect(cleanup2.storageView().stats?.lastError).toBeUndefined();

      // 新报错之后若成功清理一次，旧报错也不显示
      now += 60_000;
      const cleanup3 = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });
      writeFileSync(
        join(hob.home, "system", "storage-stats.json"),
        JSON.stringify({
          ...(await cleanup3.refreshStats()),
          lastErrorAt: new Date(now).toISOString(),
          lastError: "临时错误",
        }),
      );
      const cleanup4 = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * GB, freeBytes: 80 * GB }),
        log: () => {},
      });
      expect(cleanup4.storageView().stats?.lastError).toBe("临时错误");

      now += 60_000;
      await cleanup4.runCleanup("manual");
      expect(cleanup4.storageView().stats?.lastError).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
