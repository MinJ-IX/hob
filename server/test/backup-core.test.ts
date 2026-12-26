import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import {
  calculateAssistantWorkBytes,
  createBackupStream,
  extractBackupArchive,
  inspectBackupArchive,
} from "../src/backup-archive.ts";
import { decryptBackupStream, encryptBackupStream } from "../src/backup-crypto.ts";
import { formatBackupFilename, planBackupRetention, planPreRestoreRetention } from "../src/backup-retention.ts";
import { createTarStream, extractTarToDirectory } from "../src/backup-tar.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

async function encryptBytes(payload: Buffer, password: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of encryptBackupStream(Readable.from([payload]), password)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function decryptBytes(encrypted: Buffer, password: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of decryptBackupStream(Readable.from([encrypted]), password)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function writeBackupArchive(options: Parameters<typeof createBackupStream>[0] & { outputDir: string }) {
  const { archiveName, manifest, stream } = createBackupStream(options);
  mkdirSync(options.outputDir, { recursive: true });
  const archivePath = join(options.outputDir, archiveName);
  await pipeline(stream, createWriteStream(archivePath, { mode: 0o600 }));
  return { archivePath, archiveName, manifest };
}

const tempDirs: string[] = [];
function makeTmp(prefix = "hob-test-backup-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("backup-crypto", () => {
  it("encrypts and decrypts a stream with scrypt + AES-256-GCM", async () => {
    const payload = Buffer.from("hello-hob-backup-" + "x".repeat(64 * 1024));

    const enc = await encryptBytes(payload, "secret-passphrase");
    expect(enc.subarray(0, 8).toString("ascii")).toBe("HOBBAK01");

    const dec = await decryptBytes(enc, "secret-passphrase");
    expect(dec).toEqual(payload);
  });

  it("rejects wrong password with a clear error", async () => {
    const enc = await encryptBytes(Buffer.from("top-secret"), "right-password");
    await expect(decryptBytes(enc, "wrong-password")).rejects.toThrow(/口令错误|解密失败/);
  });

  it("fails GCM authentication if header or ciphertext is tampered", async () => {
    const enc = await encryptBytes(Buffer.from("important-data"), "pw-123");

    // 篡改 header 中的 salt/iv 字节（索引 12 在 37 字节头部内）
    const tamperedHeader = Buffer.from(enc);
    tamperedHeader[12] ^= 0xff;
    await expect(decryptBytes(tamperedHeader, "pw-123")).rejects.toThrow(/解密失败/);

    // 篡改密文字节
    const tamperedBody = Buffer.from(enc);
    tamperedBody[40] ^= 0x01;
    await expect(decryptBytes(tamperedBody, "pw-123")).rejects.toThrow(/解密失败/);
  });
});

describe("backup-retention", () => {
  it("keeps daily, weekly, monthly backups and never deletes pre-restore or unrelated files", () => {
    const files: string[] = [];
    const base = Date.parse("2026-12-07T04:00:00Z");
    // 连续 10 天的每日备份（每天 1 份，其中第 0 天放 2 份）
    files.push(formatBackupFilename(new Date(base - 2 * 3600_000), true));
    for (let d = 0; d < 10; d += 1) {
      files.push(formatBackupFilename(new Date(base - d * 86_400_000), true));
    }
    // 过去 12 周每周一份（从第 14 天起往前）
    for (let w = 2; w < 12; w += 1) {
      files.push(formatBackupFilename(new Date(base - w * 7 * 86_400_000), true));
    }
    // 过去 10 个月每月一份（从 3 个月前起）
    for (let m = 3; m <= 9; m += 1) {
      const dt = new Date(Date.UTC(2026, 11 - m, 1, 4, 0, 0));
      files.push(formatBackupFilename(dt, true));
    }
    const preRestore = formatBackupFilename(new Date(base - 100 * 86_400_000), true, true);
    const unrelated = "readme.txt";
    const otherTar = "manual-copy.tar.gz";
    files.push(preRestore, unrelated, otherTar);

    const plan = planBackupRetention(files, { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }, "UTC");
    expect(plan.remove).not.toContain(preRestore);
    expect(plan.remove).not.toContain(unrelated);
    expect(plan.remove).not.toContain(otherTar);
    expect(plan.keep).toContain(preRestore);
    expect(plan.keep).not.toContain(unrelated);

    // 同一天较早的那份应被删掉，最新那份保留
    expect(plan.keep).toContain(formatBackupFilename(new Date(base), true));
    expect(plan.remove).toContain(formatBackupFilename(new Date(base - 2 * 3600_000), true));
    // 超出 6 个月的（第 9 个月，即 2026-03）应被删掉
    const march = formatBackupFilename(new Date(Date.UTC(2026, 2, 1, 4, 0, 0)), true);
    expect(plan.remove).toContain(march);
    // 最近 6 个月内（如 2026-07）应保留
    const july = formatBackupFilename(new Date(Date.UTC(2026, 6, 1, 4, 0, 0)), true);
    expect(plan.keep).toContain(july);
  });

  it("keeps only the 3 most recent pre-restore backups", () => {
    const base = Date.parse("2026-12-07T04:00:00Z");
    const preFiles = [0, 1, 2, 3, 4].map((i) =>
      formatBackupFilename(new Date(base - i * 3600_000), true, true),
    );
    const plan = planPreRestoreRetention([...preFiles, "unrelated.tar.gz"]);
    expect(plan.keep).toEqual(preFiles.slice(0, 3));
    expect(plan.remove).toEqual(preFiles.slice(3));

    const combined = planBackupRetention([...preFiles, "unrelated.tar.gz"], {
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 6,
    });
    expect(combined.keep).toEqual(preFiles.slice(0, 3));
    expect(combined.remove).toEqual(preFiles.slice(3));
  });
});

describe("streaming tar portability and zero tmpdir usage", () => {
  it("writes USTAR+PAX archives compatible with system tar and vice versa", async () => {
    const dir = makeTmp();
    const longPath = `deep/${"中文路径segment/".repeat(12)}file-with-long-name.txt`;
    const srcFile = join(dir, "payload.txt");
    writeFileSync(srcFile, "hello-pax-tar");

    const tarPath = join(dir, "node-made.tar");
    const outStream = createTarStream([
      {
        archivePath: "manifest.json",
        kind: "file",
        mode: 0o644,
        mtime: new Date("2026-12-07T00:00:00Z"),
        size: 2,
        content: Buffer.from("{}"),
      },
      {
        archivePath: longPath,
        kind: "file",
        mode: 0o644,
        mtime: new Date("2026-12-07T00:00:00Z"),
        size: Buffer.byteLength("hello-pax-tar"),
        sourcePath: srcFile,
      },
    ]);
    const chunks: Buffer[] = [];
    for await (const c of outStream) chunks.push(c as Buffer);
    writeFileSync(tarPath, Buffer.concat(chunks));

    // 用系统 tar 解开 Node 打出的包
    const sysExtract = join(dir, "sys-extract");
    mkdirSync(sysExtract, { recursive: true });
    const untar = spawnSync("tar", ["-xf", tarPath, "-C", sysExtract], { encoding: "utf8" });
    expect(untar.status, untar.stderr).toBe(0);
    expect(readFileSync(join(sysExtract, longPath), "utf8")).toBe("hello-pax-tar");

    // 用系统 tar 打包再用 Node tar 解包
    const sysTar = join(dir, "sys-made.tar.gz");
    const makeSys = spawnSync("tar", ["-czf", sysTar, "-C", sysExtract, "."], { encoding: "utf8" });
    expect(makeSys.status, makeSys.stderr).toBe(0);
    const nodeExtract = join(dir, "node-extract");
    const { createReadStream } = await import("node:fs");
    await extractTarToDirectory(createReadStream(sysTar).pipe(createGunzip()), nodeExtract);
    expect(readFileSync(join(nodeExtract, longPath), "utf8")).toBe("hello-pax-tar");
  });

  it("streams backups without creating temporary archive files in os.tmpdir()", async () => {
    const root = makeTmp();
    const home = join(root, "hob");
    const targetInsideHome = join(home, "my-backups");
    mkdirSync(join(home, "knowledge"), { recursive: true });
    mkdirSync(targetInsideHome, { recursive: true });
    writeFileSync(join(home, "knowledge", "big.bin"), Buffer.alloc(512 * 1024, 0x42));
    writeFileSync(join(targetInsideHome, "old.tar.gz"), "skip");
    const beforeTmpEntries = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("hob-backup-")));

    const { archiveName, manifest, stream } = createBackupStream({
      home,
      encrypt: true,
      password: "stream-pw",
      includeAssistantWork: false,
      excludeDirs: [targetInsideHome],
    });
    expect(manifest.fileCount).toBeGreaterThan(0);

    const outPath = join(root, archiveName);
    const streamedChunks: Buffer[] = [];
    for await (const chunk of stream) {
      streamedChunks.push(chunk as Buffer);
      // 流式消费中途检查 tmpdir 里没有新增 hob-backup- 临时目录或文件
      const midEntries = readdirSync(tmpdir()).filter((n) => n.startsWith("hob-backup-") && !beforeTmpEntries.has(n));
      expect(midEntries).toEqual([]);
    }
    writeFileSync(outPath, Buffer.concat(streamedChunks));

    const inspected = await inspectBackupArchive(outPath, "stream-pw");
    expect(inspected.hobVersion).toBe(manifest.hobVersion);
  });
});

describe("backup-archive exclusions and manifest", () => {
  function setupSampleHome() {
    const root = makeTmp();
    const home = join(root, "hob-home");
    const externalApp = join(root, "external-app");
    const targetInsideHome = join(home, "my-backups");

    mkdirSync(join(home, "system"), { recursive: true });
    mkdirSync(join(home, "cache"), { recursive: true });
    mkdirSync(join(home, "backup-v1-2026"), { recursive: true });
    mkdirSync(join(home, "knowledge"), { recursive: true });
    mkdirSync(join(home, "avatars"), { recursive: true });
    mkdirSync(join(home, "skills", "common"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "work", "nested-app"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "work", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "jobs", "j1", "work", "out"), { recursive: true });
    mkdirSync(join(home, "node_modules", "bad"), { recursive: true });
    mkdirSync(join(home, ".venv", "bin"), { recursive: true });
    mkdirSync(join(home, "__pycache__"), { recursive: true });
    mkdirSync(targetInsideHome, { recursive: true });
    mkdirSync(join(externalApp, "node_modules", "dep"), { recursive: true });
    mkdirSync(join(externalApp, "__pycache__"), { recursive: true });

    writeFileSync(join(home, "system", "settings.json"), '{"revision":1}');
    writeFileSync(join(home, "system", "secrets.json"), '{"backup:password":"pw"}');
    writeFileSync(join(home, "rules.json"), "[]");
    writeFileSync(join(home, "cache", "thumb.png"), "cached");
    writeFileSync(join(home, "backup-v1-2026", "old.json"), "old");
    writeFileSync(join(home, "knowledge", "doc.md"), "# Note");
    writeFileSync(join(home, "avatars", "a.png"), "png");
    writeFileSync(join(home, "skills", "common", "SKILL.md"), "# Skill");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"1"}\n');
    writeFileSync(join(home, "assistants", "hob", "work", "scratch.txt"), "work-scratch");
    writeFileSync(join(home, "assistants", "hob", "work", "node_modules", "pkg", "index.js"), "ignored");
    writeFileSync(join(home, "assistants", "hob", "work", "nested-app", "server.js"), "nested-app");
    writeFileSync(join(home, "assistants", "hob", "jobs", "j1", "work", "temp.log"), "intermediate");
    const deliverable = join(home, "assistants", "hob", "jobs", "j1", "work", "out", "final.csv");
    writeFileSync(deliverable, "col1,col2\n1,2\n");
    writeFileSync(join(home, "assistants", "hob", "jobs", "j1", "job.json"), JSON.stringify({
      id: "j1",
      assistantId: "hob",
      files: [deliverable],
    }));
    writeFileSync(join(home, "assistants", "hob", "apps.json"), JSON.stringify([
      { id: "ext-app", name: "External App", assistantId: "hob", dir: externalApp },
      { id: "nested-app", name: "Nested App", assistantId: "hob", dir: join(home, "assistants", "hob", "work", "nested-app") },
    ]));
    writeFileSync(join(home, "node_modules", "bad", "x.js"), "bad");
    writeFileSync(join(home, ".venv", "bin", "python"), "bad");
    writeFileSync(join(home, "__pycache__", "a.pyc"), "bad");
    writeFileSync(join(targetInsideHome, "old-backup.tar.gz"), "do-not-recurse");
    writeFileSync(join(externalApp, "index.ts"), "console.log('app')");
    writeFileSync(join(externalApp, "node_modules", "dep", "x.js"), "bad");
    writeFileSync(join(externalApp, "__pycache__", "x.pyc"), "bad");

    return { root, home, externalApp, targetInsideHome };
  }

  it("applies all exclusion rules while keeping deliverables and app dirs", async () => {
    const { root, home, targetInsideHome } = setupSampleHome();

    expect(calculateAssistantWorkBytes(home)).toBe("work-scratch".length + "nested-app".length);

    const created = await writeBackupArchive({
      home,
      outputDir: targetInsideHome,
      encrypt: true,
      password: "test-password",
      includeAssistantWork: false,
      excludeDirs: [targetInsideHome],
      hobVersion: "1.24.1",
    });

    const manifest = await inspectBackupArchive(created.archivePath, "test-password");
    expect(manifest.hobVersion).toBe("1.24.1");
    expect(manifest.categories.sort()).toEqual(["apps", "avatars", "conversations", "knowledge", "settings", "skills"]);
    expect(manifest.apps.map((a) => a.id).sort()).toEqual(["ext-app", "nested-app"]);

    const extracted = join(root, "extracted");
    await extractBackupArchive(created.archivePath, extracted, "test-password");

    // 应包含的内容
    expect(existsSync(join(extracted, "home", "system", "settings.json"))).toBe(true);
    expect(existsSync(join(extracted, "home", "system", "secrets.json"))).toBe(true);
    expect(existsSync(join(extracted, "home", "knowledge", "doc.md"))).toBe(true);
    expect(existsSync(join(extracted, "home", "avatars", "a.png"))).toBe(true);
    expect(existsSync(join(extracted, "home", "skills", "common", "SKILL.md"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "router.jsonl"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "jobs", "j1", "work", "out", "final.csv"))).toBe(true);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "index.ts"))).toBe(true);
    expect(existsSync(join(extracted, "apps", "hob", "nested-app", "server.js"))).toBe(true);

    // 应排除的内容
    expect(existsSync(join(extracted, "home", "cache"))).toBe(false);
    expect(existsSync(join(extracted, "home", "backup-v1-2026"))).toBe(false);
    expect(existsSync(join(extracted, "home", "my-backups"))).toBe(false);
    expect(existsSync(join(extracted, "home", "node_modules"))).toBe(false);
    expect(existsSync(join(extracted, "home", ".venv"))).toBe(false);
    expect(existsSync(join(extracted, "home", "__pycache__"))).toBe(false);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "jobs", "j1", "work", "temp.log"))).toBe(false);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "scratch.txt"))).toBe(false);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "node_modules"))).toBe(false);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "__pycache__"))).toBe(false);
  });

  it("includes assistant work directories when includeAssistantWork is true", async () => {
    const { root, home, targetInsideHome } = setupSampleHome();

    const created = await writeBackupArchive({
      home,
      outputDir: join(root, "out"),
      encrypt: false,
      includeAssistantWork: true,
      excludeDirs: [targetInsideHome],
    });

    const extracted = join(root, "extracted-work");
    await extractBackupArchive(created.archivePath, extracted);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "scratch.txt"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "node_modules"))).toBe(false);
  });

  it("backs up only selected categories plus other, and includes jobWork when enabled", async () => {
    const { root, home, targetInsideHome } = setupSampleHome();
    writeFileSync(join(home, "custom-note.txt"), "keep-other");
    mkdirSync(join(home, "assistants", "hob", "jobs", "j1", "work", "node_modules", "dep"), { recursive: true });
    writeFileSync(join(home, "assistants", "hob", "jobs", "j1", "work", "node_modules", "dep", "x.js"), "skip-me");

    const onlyConv = await writeBackupArchive({
      home,
      outputDir: join(root, "out-conv"),
      encrypt: false,
      categories: ["conversations"],
      includeAssistantWork: false,
      includeJobWork: false,
      excludeDirs: [targetInsideHome],
    });
    const manifestConv = await inspectBackupArchive(onlyConv.archivePath);
    expect(manifestConv.categories).toEqual(["conversations"]);

    const extConv = join(root, "ext-conv");
    await extractBackupArchive(onlyConv.archivePath, extConv);
    expect(existsSync(join(extConv, "home", "assistants", "hob", "router.jsonl"))).toBe(true);
    expect(existsSync(join(extConv, "home", "custom-note.txt"))).toBe(true);
    expect(existsSync(join(extConv, "home", "knowledge"))).toBe(false);
    expect(existsSync(join(extConv, "home", "avatars"))).toBe(false);
    expect(existsSync(join(extConv, "home", "assistants", "hob", "jobs", "j1", "work", "temp.log"))).toBe(false);

    // 勾选任务工作目录后，工作目录进入备份但仍排除 node_modules
    const withJobWork = await writeBackupArchive({
      home,
      outputDir: join(root, "out-jobwork"),
      encrypt: false,
      categories: ["conversations"],
      includeAssistantWork: false,
      includeJobWork: true,
      excludeDirs: [targetInsideHome],
    });
    const extJobWork = join(root, "ext-jobwork");
    await extractBackupArchive(withJobWork.archivePath, extJobWork);
    expect(existsSync(join(extJobWork, "home", "assistants", "hob", "jobs", "j1", "work", "temp.log"))).toBe(true);
    expect(existsSync(join(extJobWork, "home", "assistants", "hob", "jobs", "j1", "work", "node_modules"))).toBe(false);

    // 一类都没选时照常跑，只备「其他」
    const onlyOther = await writeBackupArchive({
      home,
      outputDir: join(root, "out-empty"),
      encrypt: false,
      categories: [],
      includeAssistantWork: false,
      includeJobWork: false,
      excludeDirs: [targetInsideHome],
    });
    const manifestOther = await inspectBackupArchive(onlyOther.archivePath);
    expect(manifestOther.categories).toEqual([]);
    const extOther = join(root, "ext-empty");
    await extractBackupArchive(onlyOther.archivePath, extOther);
    expect(existsSync(join(extOther, "home", "custom-note.txt"))).toBe(true);
    expect(existsSync(join(extOther, "home", "knowledge"))).toBe(false);
    expect(existsSync(join(extOther, "home", "assistants"))).toBe(false);
  });
});
