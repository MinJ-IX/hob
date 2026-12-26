// 数据目录换了位置：搬进 Docker、换台机器恢复备份。知识库、任务、应用、定时任务记的完整路径都要跟着换。
import { createWriteStream, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import { createBackupStream } from "../src/backup-archive.ts";
import { applyPendingRestore, stageRestoreFromArchive } from "../src/backup-restore.ts";
import { movesFile } from "../src/config.ts";
import { closeDb, userDb } from "../src/db.ts";
import { lookupFile } from "../src/files.ts";
import { relocate } from "../src/relocate.ts";
import { importJsonFiles } from "../src/storage-files.ts";

const temps: string[] = [];
const temp = (): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "hob-move-"))); temps.push(dir); return dir; };
afterEach(() => { vi.restoreAllMocks(); for (const dir of temps.splice(0)) { closeDb(dir); rmSync(dir, { recursive: true, force: true }); } });

const JOB = "assistants/hob/jobs/t-1", BLOB = `knowledge/blobs/${"a".repeat(64)}.md`, APP = "assistants/hob/apps/shop";
/** 一份在 home 里用过的数据；outside 是数据目录外面的项目 */
function used(home: string): void {
  const db = userDb(home);
  for (const [path, body] of [[`${JOB}/work/out.md`, "结果"], [BLOB, "资料"], [`${APP}/index.html`, "<p>店</p>"], ["system/config.json", "{}"]] as const) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), body);
  }
  db.write("assistants/hob/profile.json", { id: "hob", name: "Hob", primary: true, cwd: "/srv/project" });
  db.write(`${JOB}/job.json`, { id: "t-1", assistantId: "hob", cwd: join(home, JOB, "work"), files: [join(home, JOB, "work/out.md")], summary: `写好了，见 [结果](file://${home}/${JOB}/work/out.md)。`, inputs: [`${home}-other/a.md`, "/srv/project/b.md"] });
  db.write("knowledge/entries.json", [{ id: "k-1", name: "资料", path: join(home, BLOB), sourceKey: join(home, JOB, "work/out.md") }]);
  db.write("assistants/hob/apps.json", [{ id: "shop", assistantId: "hob", name: "店", dir: join(home, APP) }]);
  db.write("assistants/hob/routines.json", [{ id: "r-1", script: `cd ${home}/${JOB}/work && cat out.md; ls ${home}/没有这个目录; ls nas:${home}/${JOB}` }]);
  db.append("assistants/hob/router.jsonl", { type: "session", cwd: join(home, "assistants/hob/work") });
}
const job = (home: string) => userDb(home).read<{ cwd: string; files: string[]; summary: string; inputs: string[] }>(`${JOB}/job.json`, {} as never);

describe("数据目录换了位置", () => {
  it("旧版的 JSON 数据直接放到新地方：先搬进数据库再改路径", () => {
    const home = temp(), old = "/srv/old-hob";
    mkdirSync(join(home, JOB, "work"), { recursive: true });
    writeFileSync(join(home, JOB, "job.json"), JSON.stringify({ id: "t-1", assistantId: "hob", cwd: join(old, JOB, "work"), files: [join(old, JOB, "work/out.md")] }));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    relocate(home);
    expect(job(home)).toMatchObject({ cwd: join(home, JOB, "work"), files: [join(home, JOB, "work/out.md")] });
  });

  it("整个目录抄到别处：记录里的路径都换过来，会话原文和目录外的不动，旧链接照样打开", () => {
    const old = temp(), home = temp();
    used(old);
    relocate(old);
    expect(job(old).cwd).toBe(join(old, JOB, "work"));
    const at = userDb(old).updatedAt(`${JOB}/job.json`);
    closeDb(old);
    cpSync(old, home, { recursive: true });
    rmSync(old, { recursive: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    relocate(home);

    const db = userDb(home);
    expect(job(home)).toMatchObject({
      cwd: join(home, JOB, "work"), files: [join(home, JOB, "work/out.md")], summary: `写好了，见 [结果](file://${home}/${JOB}/work/out.md)。`,
      inputs: [`${old}-other/a.md`, "/srv/project/b.md"],
    });
    expect(db.updatedAt(`${JOB}/job.json`)).toBe(at);
    expect(db.read("knowledge/entries.json", [])).toEqual([{ id: "k-1", name: "资料", path: join(home, BLOB), sourceKey: join(home, JOB, "work/out.md") }]);
    expect(db.read("assistants/hob/apps.json", [])).toMatchObject([{ dir: join(home, APP) }]);
    expect(db.read("assistants/hob/routines.json", [])).toEqual([{ id: "r-1", script: `cd ${home}/${JOB}/work && cat out.md; ls ${old}/没有这个目录; ls nas:${old}/${JOB}` }]);
    expect(db.read("assistants/hob/profile.json", {})).toMatchObject({ cwd: "/srv/project" });
    expect(db.lines("assistants/hob/router.jsonl")).toEqual([{ type: "session", cwd: join(old, "assistants/hob/work") }]);
    expect(lookupFile(home, join(old, JOB, "work/out.md"))).toMatchObject({ ok: true, info: { path: join(home, JOB, "work/out.md") } });

    // 再搬一次，最早的路径也还认得；没换位置时什么都不写
    const third = temp();
    closeDb(home);
    cpSync(home, third, { recursive: true });
    rmSync(home, { recursive: true });
    relocate(third);
    expect(job(third).cwd).toBe(join(third, JOB, "work"));
    expect(lookupFile(third, join(old, JOB, "work/out.md"))).toMatchObject({ ok: true });
    const before = readFileSync(movesFile(third), "utf8");
    relocate(third);
    expect(readFileSync(movesFile(third), "utf8")).toBe(before);
  });

  it("以前的版本没记数据目录在哪：从任务自己的目录看出来", () => {
    const old = temp(), home = temp();
    used(old);
    closeDb(old);
    cpSync(old, home, { recursive: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    relocate(home);
    expect(job(home).files).toEqual([join(home, JOB, "work/out.md")]);
  });

  it("恢复另一台机器的备份：应用恢复到现在的数据目录里，不写到旧地址去", async () => {
    const old = temp(), home = temp(), out = temp();
    used(old);
    relocate(old);
    const backup = createBackupStream({ home: old, encrypt: false, includeAssistantWork: true, hobVersion: "1.0.0" });
    const archivePath = join(out, backup.archiveName);
    await pipeline(backup.stream, createWriteStream(archivePath));
    closeDb(old);
    rmSync(old, { recursive: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    relocate(home);
    await stageRestoreFromArchive({ home, archivePath, archiveName: backup.archiveName, categories: [...BACKUP_CATEGORIES], currentVersion: "1.0.0" });
    closeDb(home);
    applyPendingRestore(home);
    importJsonFiles(home);
    relocate(home);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(join(home, APP, "index.html"), "utf8")).toBe("<p>店</p>");
    expect(userDb(home).read("assistants/hob/apps.json", [])).toMatchObject([{ dir: join(home, APP) }]);
    expect(job(home).cwd).toBe(join(home, JOB, "work"));
  });
});
