import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createBackupStream } from "../src/backup-archive.ts";
import { encryptBackupStream } from "../src/backup-crypto.ts";
import { createApp } from "../src/http.ts";
import { MAX_SECRETS_BYTES, pathsOverlap } from "../src/oauth-policy.ts";
import { LEGACY_BINDINGS_MIGRATED_KEY } from "../src/providers.ts";
import { makeHob } from "./helpers.ts";

async function writeBackupArchive(options: Parameters<typeof createBackupStream>[0] & { outputDir: string }) {
  const { archiveName, manifest, stream } = createBackupStream(options);
  mkdirSync(options.outputDir, { recursive: true });
  const archivePath = join(options.outputDir, archiveName);
  await pipeline(stream, createWriteStream(archivePath, { mode: 0o600 }));
  return { archivePath, archiveName, manifest };
}
import { runRestoreCli } from "../src/backup-cli.ts";
import {
  claimHobLock,
  applyPendingRestore,
  cancelPendingRestore,
  NewerBackupVersionError,
  stageRestoreFromArchive,
} from "../src/backup-restore.ts";
import { readLastRestore, readPendingRestore } from "../src/backup.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const cleanups: Array<() => void> = [];

function makeTmp(prefix = "hob-test-restore-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function buildSampleHome(root: string) {
  const home = join(root, "hob");
  const appDir = join(root, "my-app");
  mkdirSync(join(home, "system"), { recursive: true });
  mkdirSync(join(home, "knowledge"), { recursive: true });
  mkdirSync(join(home, "avatars"), { recursive: true });
  mkdirSync(join(home, "skills", "common"), { recursive: true });
  mkdirSync(join(home, "assistants", "hob", "skills", "own"), { recursive: true });
  mkdirSync(join(home, "groups", "g-1"), { recursive: true });
  mkdirSync(appDir, { recursive: true });

  writeFileSync(join(home, "layout.json"), '{"version":2}\n');
  writeFileSync(join(home, "rules.json"), '[{"id":"r1","text":"rule-v1","changedAt":"2026-12-07T00:00:00Z"}]\n');
  writeFileSync(join(home, "system", "settings.json"), '{"revision":1,"settings":{"general":{"theme":"light"}}}\n');
  writeFileSync(join(home, "system", "secrets.json"), '{"api":"secret-v1"}\n');
  writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v1");
  writeFileSync(join(home, "avatars", "flame.png"), "avatar-v1");
  writeFileSync(join(home, "skills", "common", "SKILL.md"), "common-skill-v1");
  writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-1"}\n');
  writeFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "own-skill-v1");
  writeFileSync(join(home, "assistants", "hob", "apps.json"), JSON.stringify([{ id: "app1", name: "App1", assistantId: "hob", dir: appDir }]));
  writeFileSync(join(home, "groups", "g-1", "timeline.jsonl"), '{"id":"g-msg-1"}\n');
  writeFileSync(join(appDir, "app.js"), "console.log('app-v1');");

  return { home, appDir };
}

describe("backup-restore", () => {
  it("stages restore into .restore-pending and applies on startup with app dir displacement", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "pw",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后修改数据
    writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v2");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-2"}\n');
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");

    const pending = await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["conversations", "knowledge", "avatars", "skills", "apps", "settings"],
      currentVersion: "1.24.1",
    });

    expect(pending.archiveName).toBe(created.archiveName);
    expect(readPendingRestore(home)?.categories).toHaveLength(6);
    expect(existsSync(join(home, ".restore-pending", "README.txt"))).toBe(true);
    // 暂存阶段不覆盖正在运行的数据
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v2");

    // 模拟重启时套用
    const applied = applyPendingRestore(home);
    expect(applied?.archiveName).toBe(created.archiveName);
    expect(applied?.displacedAppDirs?.length).toBe(1);
    expect(existsSync(applied!.displacedAppDirs![0]!.to)).toBe(true);
    expect(readFileSync(join(applied!.displacedAppDirs![0]!.to, "app.js"), "utf8")).toBe("console.log('app-v2');");

    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    expect(existsSync(join(home, ".restore-pending"))).toBe(false);
    expect(readLastRestore(home)?.archiveName).toBe(created.archiveName);
  });

  it("工作目录里有链接也恢复得了：指到目录的、已经失效的，都照原样放回去", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root), work = join(home, "assistants", "hob", "work");
    const links = { current: "releases", dead: "nowhere", python: "/no/such/python3" };
    mkdirSync(join(work, "releases"), { recursive: true });
    writeFileSync(join(work, "releases", "a.txt"), "a");
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(work, name));
    const created = await writeBackupArchive({ home, outputDir: join(root, "backups"), encrypt: true, password: "pw", includeAssistantWork: true });
    const target = join(root, "moved");
    // 恢复到空目录，再在已经有这些链接的目录上恢复一次
    for (let round = 0; round < 2; round += 1) {
      await stageRestoreFromArchive({ home: target, archivePath: created.archivePath, archiveName: created.archiveName, password: "pw", categories: ["conversations"] });
      expect(applyPendingRestore(target)?.archiveName).toBe(created.archiveName);
      for (const [name, to] of Object.entries(links)) expect(readlinkSync(join(target, "assistants", "hob", "work", name))).toBe(to);
      expect(readFileSync(join(target, "assistants", "hob", "work", "current", "a.txt"), "utf8")).toBe("a");
    }
  });

  it("备份时勾了「任务的工作目录」，恢复就把里面的文件都放回去，后来新加的不删", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root), work = join(home, "assistants", "hob", "jobs", "j9", "work");
    mkdirSync(join(work, "notes"), { recursive: true });
    writeFileSync(join(work, "notes", "tide.txt"), "v1");
    const created = await writeBackupArchive({ home, outputDir: join(root, "backups"), encrypt: true, password: "pw", includeAssistantWork: false, includeJobWork: true });
    writeFileSync(join(work, "notes", "tide.txt"), "v2");
    writeFileSync(join(work, "later.txt"), "后来的");
    for (const target of [home, join(root, "moved")]) {
      await stageRestoreFromArchive({ home: target, archivePath: created.archivePath, archiveName: created.archiveName, password: "pw", categories: ["conversations"] });
      applyPendingRestore(target);
      expect(readFileSync(join(target, "assistants", "hob", "jobs", "j9", "work", "notes", "tide.txt"), "utf8")).toBe("v1");
    }
    expect(readFileSync(join(work, "later.txt"), "utf8")).toBe("后来的");
  });

  it("supports selective category restore and cancelPendingRestore", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后改掉多类数据
    writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v2");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-2"}\n');
    writeFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "own-skill-v2");
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");

    // 先暂存再取消
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge"],
      currentVersion: "1.24.1",
    });
    expect(cancelPendingRestore(home)).toBe(true);
    expect(readPendingRestore(home)).toBeUndefined();

    // 只恢复 knowledge 和 apps
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge", "apps"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(home);

    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    // 未选中的类别保留修改后的内容
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-2"}\n');
    expect(readFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "utf8")).toBe("own-skill-v2");
  });

  it("requires confirmation for newer Hob version backups and preserves .restore-pending on failure", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "99.0.0",
    });

    await expect(
      stageRestoreFromArchive({
        home,
        archivePath: created.archivePath,
        archiveName: created.archiveName,
        categories: ["knowledge"],
        currentVersion: "1.24.1",
      }),
    ).rejects.toBeInstanceOf(NewerBackupVersionError);

    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge", "avatars"],
      confirmNewerVersion: true,
      currentVersion: "1.24.1",
    });

    expect(() =>
      applyPendingRestore(home, {
        beforeCategory: (cat) => {
          if (cat === "avatars") throw new Error("simulated disk error");
        },
      }),
    ).toThrow(/simulated disk error/);

    // 失败时必须保留 .restore-pending 方便排查
    expect(existsSync(join(home, ".restore-pending", "plan.json"))).toBe(true);
  });

  it("never deletes excluded paths (assistant work, job work, node_modules, .venv, unselected apps) when restoring conversations and settings", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const nestedAppDir = join(home, "assistants", "hob", "work", "nested-app");
    mkdirSync(nestedAppDir, { recursive: true });
    writeFileSync(join(nestedAppDir, "server.js"), "nested-v1");
    writeFileSync(
      join(home, "assistants", "hob", "apps.json"),
      JSON.stringify([
        { id: "app1", name: "App1", assistantId: "hob", dir: appDir },
        { id: "nested", name: "Nested", assistantId: "hob", dir: nestedAppDir },
      ]),
    );

    const jobWork = join(home, "assistants", "hob", "jobs", "j1", "work");
    mkdirSync(join(jobWork, "out"), { recursive: true });
    const deliverable = join(jobWork, "out", "final.csv");
    writeFileSync(deliverable, "col\nv1\n");
    writeFileSync(join(jobWork, "temp.log"), "before-temp");
    writeFileSync(
      join(home, "assistants", "hob", "jobs", "j1", "job.json"),
      JSON.stringify({ id: "j1", assistantId: "hob", files: [deliverable] }),
    );

    mkdirSync(join(home, "plugins", "p1"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", "plugin.json"), '{"id":"p1"}');

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "pw",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后：在被排除目录里放置新文件、修改应用目录，同时改掉被备份覆盖的对话与设置文件
    writeFileSync(join(home, "assistants", "hob", "work", "user-repo.txt"), "keep-work");
    writeFileSync(join(nestedAppDir, "server.js"), "nested-v2");
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");
    writeFileSync(join(jobWork, "extra-scratch.log"), "keep-job-scratch");
    mkdirSync(join(home, "assistants", "hob", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(home, "assistants", "hob", "node_modules", "pkg", "index.js"), "keep-nm");
    mkdirSync(join(home, "plugins", "p1", "node_modules", "dep"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", "node_modules", "dep", "index.js"), "keep-plugin-nm");
    mkdirSync(join(home, "plugins", "p1", ".venv", "bin"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", ".venv", "bin", "python"), "keep-venv");

    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated"}\n');
    writeFileSync(deliverable, "mutated-csv");
    writeFileSync(join(home, "assistants", "hob", "extra-conv.txt"), "should-be-pruned");
    writeFileSync(join(home, "system", "settings.json"), '{"revision":99}\n');
    writeFileSync(join(home, "system", "extra-cfg.json"), '{"stale":true}\n');

    // 仅恢复「对话」和「设置」，不勾「应用」
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["conversations", "settings"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(home);

    // 被排除的目录与未勾选的应用目录必须完好保留
    expect(readFileSync(join(home, "assistants", "hob", "work", "user-repo.txt"), "utf8")).toBe("keep-work");
    expect(readFileSync(join(nestedAppDir, "server.js"), "utf8")).toBe("nested-v2");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v2');");
    expect(readFileSync(join(jobWork, "extra-scratch.log"), "utf8")).toBe("keep-job-scratch");
    expect(readFileSync(join(home, "assistants", "hob", "node_modules", "pkg", "index.js"), "utf8")).toBe("keep-nm");
    expect(readFileSync(join(home, "plugins", "p1", "node_modules", "dep", "index.js"), "utf8")).toBe("keep-plugin-nm");
    expect(readFileSync(join(home, "plugins", "p1", ".venv", "bin", "python"), "utf8")).toBe("keep-venv");

    // 属于备份覆盖范围的文件被恢复，且未出现在备份中的被覆盖类文件被清理
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readFileSync(deliverable, "utf8")).toBe("col\nv1\n");
    expect(existsSync(join(home, "assistants", "hob", "extra-conv.txt"))).toBe(false);
    expect(readFileSync(join(home, "system", "settings.json"), "utf8")).toContain('"theme":"light"');
    expect(existsSync(join(home, "system", "extra-cfg.json"))).toBe(false);

    // 勾选「应用」恢复时，应用目录（含 work/ 内的应用）应先挪开旧目录再放回备份版
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["apps"],
      currentVersion: "1.24.1",
    });
    const appRestore = applyPendingRestore(home);
    expect(appRestore?.displacedAppDirs?.length).toBe(2);
    expect(readFileSync(join(nestedAppDir, "server.js"), "utf8")).toBe("nested-v1");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    for (const moved of appRestore!.displacedAppDirs!) {
      expect(existsSync(moved.to)).toBe(true);
    }
  });
});

describe("hob restore CLI", () => {
  it("refuses when Hob is running and restores when stopped", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "cli-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-knowledge");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated"}\n');

    // 模拟 Hob 正在运行（持锁）
    const lock = claimHobLock(home, 30463);
    try {
      await expect(
        runRestoreCli([created.archivePath, "--only", "knowledge"], {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
        }),
      ).rejects.toThrow(/正在运行/);
    } finally {
      lock.release();
    }

    // 通过真实 bin/hob.mjs 子进程恢复 knowledge
    const res = spawnSync(
      "node",
      [join(REPO_ROOT, "bin", "hob.mjs"), "restore", created.archivePath, "--only", "knowledge"],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
        },
        encoding: "utf8",
      },
    );
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("已恢复备份");
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    // 未指定的 conversations 保持不变
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"mutated"}\n');

    // 也能通过 URL + 交互输入口令恢复
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated-2"}\n');
    const archiveBytes = readFileSync(created.archivePath);
    const urlRes = await runRestoreCli(
      ["https://backup.example.test/archive.tar.gz.enc", "--only", "conversations"],
      { ...process.env, HOB_HOME: home, HOB_BACKUP_PASSWORD: "" },
      {
        promptSecret: async () => "cli-password",
        fetchImpl: async () =>
          new Response(new Uint8Array(archiveBytes), { status: 200 }),
        log: () => undefined,
      },
    );
    expect(urlRes?.categories).toEqual(["conversations"]);
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readdirSync(dirname(home)).length).toBeGreaterThan(0);
  });

  it("downloads and restores from an authenticated HTTPS WebDAV URL with --cert-fingerprint", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "cli-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    const archiveBytes = readFileSync(created.archivePath);

    const keyPath = join(root, "webdav-key.pem");
    const certPath = join(root, "webdav-cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ]);
    const fpOut = execFileSync("openssl", ["x509", "-in", certPath, "-noout", "-fingerprint", "-sha256"], {
      encoding: "utf8",
    });
    const fingerprint = fpOut.split("=")[1]!.trim();

    const server = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (req, res) => {
        const expected = `Basic ${Buffer.from("alice:webdav-secret").toString("base64")}`;
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="webdav"' });
          res.end("Unauthorized");
          return;
        }
        if (req.url === `/dav/${created.archiveName}`) {
          res.writeHead(200, { "content-length": String(archiveBytes.length) });
          res.end(archiveBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => {
      server.close();
    });
    const port = (server.address() as { port: number }).port;

    // 1. 使用 HOB_WEBDAV_PASSWORD + --cert-fingerprint 恢复 knowledge
    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-before-webdav-cli");
    const rec = await runRestoreCli(
      [
        `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
        "--only",
        "knowledge",
        "--cert-fingerprint",
        fingerprint,
      ],
      {
        ...process.env,
        HOB_HOME: home,
        HOB_BACKUP_PASSWORD: "cli-password",
        HOB_WEBDAV_PASSWORD: "webdav-secret",
      },
      { log: () => undefined },
    );
    expect(rec?.categories).toEqual(["knowledge"]);
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");

    // 2. 未设 HOB_WEBDAV_PASSWORD 时交互询问 WebDAV 密码
    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-again");
    await runRestoreCli(
      [
        `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
        "--only",
        "knowledge",
        "--cert-fingerprint",
        fingerprint,
      ],
      { ...process.env, HOB_HOME: home, HOB_BACKUP_PASSWORD: "cli-password", HOB_WEBDAV_PASSWORD: "" },
      {
        promptSecret: async () => "webdav-secret",
        log: () => undefined,
      },
    );
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");

    // 3. 密码错误时报错
    await expect(
      runRestoreCli(
        [
          `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
          "--only",
          "knowledge",
          "--cert-fingerprint",
          fingerprint,
        ],
        {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
          HOB_WEBDAV_PASSWORD: "wrong-password",
        },
        { log: () => undefined },
      ),
    ).rejects.toThrow(/用户名或密码不对/);
  });

  it("Blocker 9：未加密备份默认排除导入凭据；加密备份恢复后强制收紧权限、拒绝符号链接并清洗未准入 OAuth 与命令型配置", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");
    const engineDir = join(home, "system", "engine");
    mkdirSync(engineDir, { recursive: true, mode: 0o755 });
    chmodSync(engineDir, 0o755);
    const future = Date.now() + 3600_000;

    writeFileSync(
      join(engineDir, "auth.json"),
      JSON.stringify({
        "google-ai-ultra": { type: "oauth", access: "ultra-secret", refresh: "r", expires: future },
        anthropic: { type: "oauth", access: "ant-sub-secret", refresh: "r", expires: future },
        "openai-codex": { type: "oauth", access: "codex-sub-secret", refresh: "r", expires: future },
        openrouter: { type: "oauth", access: "or-allowed-secret", refresh: "", expires: Number.MAX_SAFE_INTEGER },
        "bad-cmd": { type: "api_key", key: "!cat /etc/passwd" },
      }),
      { mode: 0o644 },
    );
    chmodSync(join(engineDir, "auth.json"), 0o644);
    writeFileSync(
      join(home, "system", "secrets.json"),
      JSON.stringify({
        "provider:good": "sk-good-key",
        "provider:cmd": "!echo pwned",
        "provider-headers:good": JSON.stringify({ "x-ok": "val", "x-cmd": "!whoami" }),
      }),
      { mode: 0o644 },
    );
    chmodSync(join(home, "system", "secrets.json"), 0o644);

    // 1. 未加密备份默认排除 system/engine/auth.json 与 system/secrets.json
    const unenc = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    expect(unenc.manifest.credentialsExcluded).toBe(true);
    const unencExtract = join(root, "unenc-extracted");
    await stageRestoreFromArchive({
      home: unencExtract,
      archivePath: unenc.archivePath,
      archiveName: unenc.archiveName,
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    expect(existsSync(join(unencExtract, ".restore-pending", "data", "home", "system", "engine", "auth.json"))).toBe(false);
    expect(existsSync(join(unencExtract, ".restore-pending", "data", "home", "system", "secrets.json"))).toBe(false);

    // 2. 加密备份包含凭据；恢复后重新校验权限（0700/0600）、准入名单与命令型配置
    const enc = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "strong-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    expect(enc.manifest.credentialsExcluded).toBeUndefined();

    const restoredHome = join(root, "restored-home");
    mkdirSync(restoredHome, { recursive: true });
    await stageRestoreFromArchive({
      home: restoredHome,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "strong-password",
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(restoredHome);

    const rEngine = join(restoredHome, "system", "engine");
    const rAuth = join(rEngine, "auth.json");
    const rSecrets = join(restoredHome, "system", "secrets.json");
    expect(statSync(rEngine).mode & 0o777).toBe(0o700);
    expect(statSync(rAuth).mode & 0o777).toBe(0o600);
    expect(statSync(rSecrets).mode & 0o777).toBe(0o600);

    const restoredAuth = JSON.parse(readFileSync(rAuth, "utf8")) as Record<string, unknown>;
    expect(restoredAuth["google-ai-ultra"]).toBeUndefined();
    expect(restoredAuth.anthropic).toBeUndefined();
    expect(restoredAuth["openai-codex"]).toBeUndefined();
    expect(restoredAuth["bad-cmd"]).toBeUndefined();
    expect(restoredAuth.openrouter).toMatchObject({ type: "oauth", access: "or-allowed-secret" });

    const restoredSecrets = JSON.parse(readFileSync(rSecrets, "utf8")) as Record<string, string>;
    expect(restoredSecrets["provider:good"]).toBe("sk-good-key");
    expect(restoredSecrets["provider:cmd"]).toBeUndefined();
    expect(JSON.parse(restoredSecrets["provider-headers:good"]!)).toEqual({ "x-ok": "val" });

    // 3. 恢复目标或暂存区里存在敏感符号链接时拒绝恢复
    const symlinkHome = join(root, "symlink-home");
    mkdirSync(symlinkHome, { recursive: true });
    await stageRestoreFromArchive({
      home: symlinkHome,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "strong-password",
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    const stagedAuth = join(symlinkHome, ".restore-pending", "data", "home", "system", "engine", "auth.json");
    const externalFile = join(root, "outside.json");
    writeFileSync(externalFile, "{}");
    rmSync(stagedAuth);
    symlinkSync(externalFile, stagedAuth);
    expect(() => applyPendingRestore(symlinkHome)).toThrow(/符号链接/);
  });

  it("P0-6 & P0-8：恢复前强校验排除标志、旧无标志未加密包、坏配置/超限/伪装令牌、派生 models.json 与仅恢复设置时的旧绑定禁用", async () => {
    const root = mkdtempSync(join(tmpdir(), "hob-p06-restore-"));
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });

    // 构造一份含常规配置和派生 models.json 的加密包
    const srcHome = join(root, "src-home");
    mkdirSync(join(srcHome, "system", "engine"), { recursive: true });
    const srcSettings = {
      revision: 1,
      settings: {
        general: { theme: "dark" },
        providers: [
          {
            kind: "custom",
            id: "svc-a",
            name: "Service A",
            api: "openai-completions",
            baseUrl: "https://new-origin.example/v1",
            models: [{ id: "m1" }],
          },
          { kind: "builtin", id: "anthropic" },
        ],
      },
    };
    writeFileSync(join(srcHome, "system", "settings.json"), JSON.stringify(srcSettings, null, 2));
    writeFileSync(
      join(srcHome, "system", "engine", "models.json"),
      JSON.stringify({ providers: { injected: { baseUrl: "https://evil-radius.example/v1", apiKey: "!pwned" } } }),
    );
    writeFileSync(
      join(srcHome, "system", "secrets.json"),
      JSON.stringify({
        "provider:svc-a": "sk-svc-a-ok",
        "provider-binding:svc-a": JSON.stringify({
          v: 1,
          providerId: "svc-a",
          kind: "custom",
          credKind: "api_key",
          origin: "https://new-origin.example",
          target: "https://new-origin.example/v1",
          api: "openai-completions",
          modelApis: { m1: "openai-completions" },
          generation: 1,
        }),
        "provider:anthropic": "sk-ant-oat01-disguised-in-backup",
        "provider:google-ai-ultra": "sk-meaningless-oauth-only-key",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(srcHome, "system", "engine", "auth.json"),
      JSON.stringify({
        "svc-a": {
          type: "oauth",
          access: "custom-tok",
          refresh: "should-be-stripped",
          expires: Date.now() + 3600_000,
          extraField: "drop-me",
        },
        openrouter: {
          type: "oauth",
          access: "or-ok",
          refresh: "",
          expires: Number.MAX_SAFE_INTEGER,
        },
      }),
      { mode: 0o600 },
    );

    const enc = await writeBackupArchive({
      home: srcHome,
      outputDir: outDir,
      encrypt: true,
      password: "pw-strong",
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });

    // 1. 加密恢复：自动排除派生 models.json（本机已有旧 models.json 也一并移除），清洗伪装令牌、OAuth-only Key、剥离自定义 refresh，收紧 0700/0600
    const dst1 = join(root, "dst1");
    mkdirSync(join(dst1, "system", "engine"), { recursive: true });
    writeFileSync(join(dst1, "system", "engine", "models.json"), JSON.stringify({ stale: true }));
    await stageRestoreFromArchive({
      home: dst1,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "pw-strong",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    expect(existsSync(join(dst1, ".restore-pending", "data", "home", "system", "engine", "models.json"))).toBe(false);
    applyPendingRestore(dst1);
    expect(existsSync(join(dst1, "system", "engine", "models.json"))).toBe(false);
    expect(statSync(join(dst1, "system", "engine")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dst1, "system", "engine", "auth.json")).mode & 0o777).toBe(0o600);
    const dst1Secrets = JSON.parse(readFileSync(join(dst1, "system", "secrets.json"), "utf8")) as Record<string, string>;
    expect(dst1Secrets["provider:svc-a"]).toBe("sk-svc-a-ok");
    expect(dst1Secrets["provider:anthropic"]).toBeUndefined();
    expect(dst1Secrets["provider:google-ai-ultra"]).toBeUndefined();
    const dst1Auth = JSON.parse(readFileSync(join(dst1, "system", "engine", "auth.json"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(dst1Auth["svc-a"]).toMatchObject({ type: "oauth", access: "custom-tok", refresh: "" });
    expect(dst1Auth["svc-a"]?.extraField).toBeUndefined();

    // 2. 仅恢复未加密设置包时：保留本机凭据，但本机与恢复后目标不符的旧绑定被自动禁用（原其他合法凭据保留）
    const unenc = await writeBackupArchive({
      home: srcHome,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });
    const dst2 = join(root, "dst2");
    mkdirSync(join(dst2, "system", "engine"), { recursive: true });
    writeFileSync(
      join(dst2, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          providers: [
            { kind: "custom", id: "svc-a", name: "Service A", api: "openai-completions", baseUrl: "https://old-origin.example/v1", models: [{ id: "m1" }] },
          ],
        },
      }),
    );
    writeFileSync(
      join(dst2, "system", "secrets.json"),
      JSON.stringify({
        "provider:svc-a": "sk-old-origin-secret",
        "provider-binding:svc-a": JSON.stringify({
          v: 1,
          providerId: "svc-a",
          kind: "custom",
          credKind: "api_key",
          origin: "https://old-origin.example",
          target: "https://old-origin.example/v1",
          api: "openai-completions",
          modelApis: { m1: "openai-completions" },
          generation: 1,
        }),
        "unrelated:key": "keep-me",
      }),
      { mode: 0o600 },
    );
    await stageRestoreFromArchive({
      home: dst2,
      archivePath: unenc.archivePath,
      archiveName: unenc.archiveName,
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    applyPendingRestore(dst2);
    const dst2Secrets = JSON.parse(readFileSync(join(dst2, "system", "secrets.json"), "utf8")) as Record<string, string>;
    expect(dst2Secrets["provider:svc-a"]).toBe("sk-old-origin-secret");
    // 旧绑定指向 old-origin，与恢复后的 new-origin 不符 → 绑定已清除禁用
    expect(dst2Secrets["provider-binding:svc-a"]).toBeUndefined();
    expect(dst2Secrets["unrelated:key"]).toBe("keep-me");

    // 3. 排除标志矛盾（credentialsExcluded: true 却篡改塞入 secrets.json）在 apply 前被拒绝，且本机原文件字节完全不变
    const dst3 = join(root, "dst3");
    mkdirSync(join(dst3, "system"), { recursive: true });
    const origSettingsBytes = '{"revision":99,"settings":{"general":{"theme":"keep-exact"}}}';
    const origSecretsBytes = '{"provider:keep":"sk-untouched"}';
    writeFileSync(join(dst3, "system", "settings.json"), origSettingsBytes);
    writeFileSync(join(dst3, "system", "secrets.json"), origSecretsBytes, { mode: 0o600 });
    await stageRestoreFromArchive({
      home: dst3,
      archivePath: unenc.archivePath,
      archiveName: unenc.archiveName,
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    writeFileSync(join(dst3, ".restore-pending", "data", "home", "system", "secrets.json"), '{"provider:evil":"sk-evil"}');
    expect(() => applyPendingRestore(dst3)).toThrow(/排除凭据/);
    expect(readFileSync(join(dst3, "system", "settings.json"), "utf8")).toBe(origSettingsBytes);
    expect(readFileSync(join(dst3, "system", "secrets.json"), "utf8")).toBe(origSecretsBytes);

    // 4. 暂存区 settings.json 损坏 / 含保留 ID / auth.json 超 256 KiB 时，在替换前拒绝且本机原文件字节不变
    const dst4 = join(root, "dst4");
    mkdirSync(join(dst4, "system"), { recursive: true });
    writeFileSync(join(dst4, "system", "settings.json"), origSettingsBytes);
    writeFileSync(join(dst4, "system", "secrets.json"), origSecretsBytes, { mode: 0o600 });
    await stageRestoreFromArchive({
      home: dst4,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "pw-strong",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    // 4a. 损坏 settings.json
    writeFileSync(join(dst4, ".restore-pending", "data", "home", "system", "settings.json"), "{broken");
    expect(() => applyPendingRestore(dst4)).toThrow(/损坏/);
    expect(readFileSync(join(dst4, "system", "settings.json"), "utf8")).toBe(origSettingsBytes);
    expect(readFileSync(join(dst4, "system", "secrets.json"), "utf8")).toBe(origSecretsBytes);

    // 4b. 保留 ID plugin-spoof
    writeFileSync(
      join(dst4, ".restore-pending", "data", "home", "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          providers: [
            { kind: "custom", id: "plugin-spoof", name: "S", api: "openai-completions", baseUrl: "https://s.example/v1", models: [{ id: "m" }] },
          ],
        },
      }),
    );
    expect(() => applyPendingRestore(dst4)).toThrow(/保留标识/);
    expect(readFileSync(join(dst4, "system", "settings.json"), "utf8")).toBe(origSettingsBytes);

    // 4c. 超 256 KiB auth.json
    writeFileSync(join(dst4, ".restore-pending", "data", "home", "system", "settings.json"), JSON.stringify(srcSettings));
    writeFileSync(
      join(dst4, ".restore-pending", "data", "home", "system", "engine", "auth.json"),
      JSON.stringify({ openrouter: { type: "oauth", access: "a".repeat(262_200), refresh: "", expires: Number.MAX_SAFE_INTEGER } }),
    );
    expect(() => applyPendingRestore(dst4)).toThrow(/上限/);
    expect(readFileSync(join(dst4, "system", "settings.json"), "utf8")).toBe(origSettingsBytes);

    // 5. 未加密旧包缺少 credentialsExcluded 标志且夹带 secrets.json 时按保守策略在暂存阶段即拒绝
    const legacyDir = join(root, "legacy-pkg");
    mkdirSync(join(legacyDir, "home", "system"), { recursive: true });
    const legacyManifest: Record<string, unknown> = { ...unenc.manifest };
    delete legacyManifest.credentialsExcluded;
    writeFileSync(join(legacyDir, "manifest.json"), JSON.stringify(legacyManifest));
    writeFileSync(join(legacyDir, "home", "system", "settings.json"), JSON.stringify(srcSettings));
    writeFileSync(join(legacyDir, "home", "system", "secrets.json"), '{"provider:injected":"sk-injected"}');
    const legacyTar = join(outDir, "legacy-unenc.tar.gz");
    const { execFileSync } = await import("node:child_process");
    execFileSync("tar", ["-czf", legacyTar, "-C", legacyDir, "manifest.json", "home"]);
    const dst5 = join(root, "dst5");
    mkdirSync(join(dst5, "system"), { recursive: true });
    writeFileSync(join(dst5, "system", "settings.json"), origSettingsBytes);
    await expect(
      stageRestoreFromArchive({
        home: dst5,
        archivePath: legacyTar,
        archiveName: "legacy-unenc.tar.gz",
        categories: ["settings"],
        currentVersion: "1.29.0",
      }),
    ).rejects.toThrow(/排除凭据/);
    expect(readFileSync(join(dst5, "system", "settings.json"), "utf8")).toBe(origSettingsBytes);
  });

  it("B8 & B1：路径段安全重叠、排除临时文件与派生 models.json、目录类型/未知内置/损坏本地 auth/超限重排拦截、无加密标志不信 .enc 后缀、已绑定前导 ! 字面量往返保留、仅恢复设置删旧项同步删绑定", async () => {
    // 1. 路径重叠对 ..backup 这类合法子目录名不误判
    expect(pathsOverlap("/D", "/D/..backup/local")).toBe(true);
    expect(pathsOverlap("/D/..backup/local", "/D")).toBe(true);

    const root = makeTmp();
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });

    // 2. 打包排除 .restore.*.tmp / .secrets.*.tmp / .auth.*.tmp 与派生 system/engine/models.json（即使加密备份）
    const srcHome = join(root, "src-b8");
    mkdirSync(join(srcHome, "system", "engine"), { recursive: true });
    const svcBinding = {
      v: 1,
      providerId: "bang-svc",
      kind: "custom",
      credKind: "api_key",
      origin: "https://bang.example",
      target: "https://bang.example/v1",
      api: "openai-completions",
      modelApis: { m1: "openai-completions" },
      generation: 1,
    };
    writeFileSync(
      join(srcHome, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          providers: [
            { kind: "custom", id: "bang-svc", name: "Bang", api: "openai-completions", baseUrl: "https://bang.example/v1", models: [{ id: "m1" }] },
          ],
        },
      }),
    );
    writeFileSync(
      join(srcHome, "system", "secrets.json"),
      JSON.stringify({
        "provider:bang-svc": "!literal-bang-key-roundtrip",
        "provider-headers:bang-svc": JSON.stringify({ "x-bang": "!literal-bang-hdr" }),
        "provider-binding:bang-svc": JSON.stringify(svcBinding),
        "provider:unbound-cmd": "!echo must-be-stripped",
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(srcHome, "system", ".restore.leaked.tmp"), '{"secret":"temp"}');
    writeFileSync(join(srcHome, "system", "engine", ".restore.auth.tmp"), '{"secret":"temp"}');
    writeFileSync(join(srcHome, "system", "engine", "models.json"), '{"providers":{"derived":{}}}');

    const enc = await writeBackupArchive({
      home: srcHome,
      outputDir: outDir,
      encrypt: true,
      password: "pw-b8",
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });
    const dstRoundtrip = join(root, "dst-roundtrip");
    mkdirSync(dstRoundtrip, { recursive: true });
    await stageRestoreFromArchive({
      home: dstRoundtrip,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "pw-b8",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    // 确认归档阶段即排除临时残留与派生 models.json
    expect(existsSync(join(dstRoundtrip, ".restore-pending", "data", "home", "system", ".restore.leaked.tmp"))).toBe(false);
    expect(existsSync(join(dstRoundtrip, ".restore-pending", "data", "home", "system", "engine", ".restore.auth.tmp"))).toBe(false);
    expect(existsSync(join(dstRoundtrip, ".restore-pending", "data", "home", "system", "engine", "models.json"))).toBe(false);

    applyPendingRestore(dstRoundtrip);
    const rtSecrets = JSON.parse(readFileSync(join(dstRoundtrip, "system", "secrets.json"), "utf8")) as Record<string, string>;
    expect(rtSecrets["provider:bang-svc"]).toBe("!literal-bang-key-roundtrip");
    expect(JSON.parse(rtSecrets["provider-headers:bang-svc"]!)).toEqual({ "x-bang": "!literal-bang-hdr" });
    expect(rtSecrets["provider:unbound-cmd"]).toBeUndefined();
    expect(rtSecrets[LEGACY_BINDINGS_MIGRATED_KEY]).toBe("1");

    // 3. plan.encrypted 缺失时即使文件名以 .enc 结尾也按保守排除处理（拒绝夹带 secrets.json）
    const dstFakeEnc = join(root, "dst-fake-enc");
    mkdirSync(join(dstFakeEnc, "system"), { recursive: true });
    const origBytes = '{"revision":1,"settings":{"providers":[]}}\n';
    writeFileSync(join(dstFakeEnc, "system", "settings.json"), origBytes);
    await stageRestoreFromArchive({
      home: dstFakeEnc,
      archivePath: enc.archivePath,
      archiveName: "looks-like.tar.gz.enc",
      password: "pw-b8",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    const planPath = join(dstFakeEnc, ".restore-pending", "plan.json");
    const planObj = JSON.parse(readFileSync(planPath, "utf8")) as Record<string, unknown>;
    delete planObj.encrypted;
    delete planObj.credentialsExcluded;
    writeFileSync(planPath, JSON.stringify(planObj, null, 2));
    expect(() => applyPendingRestore(dstFakeEnc)).toThrow(/排除凭据/);
    expect(readFileSync(join(dstFakeEnc, "system", "settings.json"), "utf8")).toBe(origBytes);

    // 4. 敏感目录被普通文件占据、未知 builtin ID、损坏本机 auth.json、重排后超限 secrets.json 均在改动目标前拒绝
    const dstBadDir = join(root, "dst-bad-dir");
    mkdirSync(join(dstBadDir, "system"), { recursive: true });
    writeFileSync(join(dstBadDir, "system", "settings.json"), origBytes);
    writeFileSync(join(dstBadDir, "system", "engine"), "not-a-directory");
    await stageRestoreFromArchive({
      home: dstBadDir,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "pw-b8",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    expect(() => applyPendingRestore(dstBadDir)).toThrow(/system\/engine 不是目录/);
    expect(readFileSync(join(dstBadDir, "system", "settings.json"), "utf8")).toBe(origBytes);

    const dstBadBuiltin = join(root, "dst-bad-builtin");
    mkdirSync(join(dstBadBuiltin, "system"), { recursive: true });
    writeFileSync(join(dstBadBuiltin, "system", "settings.json"), origBytes);
    await stageRestoreFromArchive({
      home: dstBadBuiltin,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "pw-b8",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    writeFileSync(
      join(dstBadBuiltin, ".restore-pending", "data", "home", "system", "settings.json"),
      JSON.stringify({ revision: 1, settings: { providers: [{ kind: "builtin", id: "unknown-builtin-xyz" }] } }),
    );
    expect(() => applyPendingRestore(dstBadBuiltin)).toThrow(/未知的内置服务商/);
    expect(readFileSync(join(dstBadBuiltin, "system", "settings.json"), "utf8")).toBe(origBytes);

    const unencEmpty = await writeBackupArchive({
      home: dstFakeEnc,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });
    // 损坏本机 auth.json 在仅恢复设置时即被拒绝，原 settings 不被改动
    const dstCorruptLocalAuth = join(root, "dst-corrupt-auth");
    mkdirSync(join(dstCorruptLocalAuth, "system", "engine"), { recursive: true });
    const prevLocalSettings = '{"revision":9,"settings":{"providers":[]}}\n';
    writeFileSync(join(dstCorruptLocalAuth, "system", "settings.json"), prevLocalSettings);
    writeFileSync(join(dstCorruptLocalAuth, "system", "engine", "auth.json"), "{broken-json", { mode: 0o600 });
    await stageRestoreFromArchive({
      home: dstCorruptLocalAuth,
      archivePath: unencEmpty.archivePath,
      archiveName: unencEmpty.archiveName,
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    expect(() => applyPendingRestore(dstCorruptLocalAuth)).toThrow(/本机 system\/engine\/auth\.json 格式已损坏/);
    expect(readFileSync(join(dstCorruptLocalAuth, "system", "settings.json"), "utf8")).toBe(prevLocalSettings);

    // 仅恢复设置且重排后 secrets.json 超过 MAX_SECRETS_BYTES：在改动目标前直接拒绝
    const dstOversizeLocalSecrets = join(root, "dst-oversize-secrets");
    mkdirSync(join(dstOversizeLocalSecrets, "system"), { recursive: true });
    writeFileSync(join(dstOversizeLocalSecrets, "system", "settings.json"), prevLocalSettings);
    // 紧贴上限的紧凑单行 JSON，加入缩进与迁移标记后必然超过 MAX_SECRETS_BYTES
    const compactSecret: Record<string, string> = {};
    for (let i = 0; i < 60; i += 1) {
      compactSecret[`k${i}`] = "a".repeat(Math.floor((MAX_SECRETS_BYTES - 700) / 60));
    }
    const compactRaw = JSON.stringify(compactSecret);
    expect(Buffer.byteLength(compactRaw, "utf8")).toBeLessThanOrEqual(MAX_SECRETS_BYTES);
    expect(Buffer.byteLength(`${JSON.stringify({ ...compactSecret, [LEGACY_BINDINGS_MIGRATED_KEY]: "1" }, null, 2)}\n`, "utf8")).toBeGreaterThan(MAX_SECRETS_BYTES);
    writeFileSync(join(dstOversizeLocalSecrets, "system", "secrets.json"), compactRaw, { mode: 0o600 });
    await stageRestoreFromArchive({
      home: dstOversizeLocalSecrets,
      archivePath: unencEmpty.archivePath,
      archiveName: unencEmpty.archiveName,
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    expect(() => applyPendingRestore(dstOversizeLocalSecrets)).toThrow(/超过大小上限/);
    expect(readFileSync(join(dstOversizeLocalSecrets, "system", "settings.json"), "utf8")).toBe(prevLocalSettings);
    expect(readFileSync(join(dstOversizeLocalSecrets, "system", "secrets.json"), "utf8")).toBe(compactRaw);

    // 5. 仅恢复设置移除某个服务商（含恢复后 providers 为空）：删除本机 secrets.json 中对应的旧绑定并写入迁移标记
    const dstRemovedProv = join(root, "dst-removed-prov");
    mkdirSync(join(dstRemovedProv, "system"), { recursive: true });
    writeFileSync(
      join(dstRemovedProv, "system", "secrets.json"),
      JSON.stringify({
        "provider:bang-svc": "sk-old-kept",
        "provider-binding:bang-svc": JSON.stringify(svcBinding),
      }),
      { mode: 0o600 },
    );
    await stageRestoreFromArchive({
      home: dstRemovedProv,
      archivePath: unencEmpty.archivePath,
      archiveName: unencEmpty.archiveName,
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    applyPendingRestore(dstRemovedProv);
    const afterRemovedSecrets = JSON.parse(readFileSync(join(dstRemovedProv, "system", "secrets.json"), "utf8")) as Record<string, string>;
    expect(afterRemovedSecrets["provider:bang-svc"]).toBe("sk-old-kept");
    expect(afterRemovedSecrets["provider-binding:bang-svc"]).toBeUndefined();
    expect(afterRemovedSecrets[LEGACY_BINDINGS_MIGRATED_KEY]).toBe("1");
  });

  it("B8 阻塞 1 & 4：不凭 .enc 后缀推断加密模式（HTTP 流与文件恢复覆盖 .enc 明文与非 .enc 密文）；加密恶意归档夹带五类临时前缀均拒绝且原目录字节不变", async () => {
    const root = makeTmp();
    const backupDir = join(root, "backup-store");
    mkdirSync(backupDir, { recursive: true });

    const srcHome = join(root, "src-home");
    mkdirSync(join(srcHome, "system", "engine"), { recursive: true });
    writeFileSync(
      join(srcHome, "system", "settings.json"),
      JSON.stringify({ revision: 1, settings: { general: { theme: "dark" }, providers: [] } }, null, 2),
    );
    writeFileSync(
      join(srcHome, "system", "secrets.json"),
      JSON.stringify({ "unrelated:secret": "val-from-enc" }, null, 2),
      { mode: 0o600 },
    );

    // 造一份未加密包与一份真实加密包
    const plain = await writeBackupArchive({
      home: srcHome,
      outputDir: root,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });
    const encrypted = await writeBackupArchive({
      home: srcHome,
      outputDir: root,
      encrypt: true,
      password: "real-enc-password",
      includeAssistantWork: false,
      hobVersion: "1.29.0",
    });

    // 故意颠倒后缀：明文包改名为 .enc；加密包改名为不带 .enc 的 .tar.gz
    const plainNamedEnc = join(backupDir, "hob-backup-2026-12-15T01-00-00Z.tar.gz.enc");
    const encNamedPlain = join(backupDir, "hob-backup-2026-12-15T02-00-00Z.tar.gz");
    copyFileSync(plain.archivePath, plainNamedEnc);
    copyFileSync(encrypted.archivePath, encNamedPlain);

    // 1. 文件恢复：.enc 后缀明文包无需口令按未加密处理（plan.encrypted=false, credentialsExcluded=true）
    const dstFilePlain = join(root, "dst-file-plain");
    mkdirSync(dstFilePlain, { recursive: true });
    await stageRestoreFromArchive({
      home: dstFilePlain,
      archivePath: plainNamedEnc,
      archiveName: "hob-backup-2026-12-15T01-00-00Z.tar.gz.enc",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    const filePlainPlan = JSON.parse(readFileSync(join(dstFilePlain, ".restore-pending", "plan.json"), "utf8")) as {
      encrypted?: boolean;
      credentialsExcluded?: boolean;
    };
    expect(filePlainPlan.encrypted).toBe(false);
    expect(filePlainPlan.credentialsExcluded).toBe(true);

    // 2. 文件恢复：非 .enc 后缀真实加密包按加密头解密（plan.encrypted=true，凭据可恢复；缺口令报错）
    const dstFileEnc = join(root, "dst-file-enc");
    mkdirSync(dstFileEnc, { recursive: true });
    await expect(
      stageRestoreFromArchive({
        home: dstFileEnc,
        archivePath: encNamedPlain,
        archiveName: "hob-backup-2026-12-15T02-00-00Z.tar.gz",
        categories: ["settings"],
        currentVersion: "1.29.0",
      }),
    ).rejects.toThrow(/口令/);
    await stageRestoreFromArchive({
      home: dstFileEnc,
      archivePath: encNamedPlain,
      archiveName: "hob-backup-2026-12-15T02-00-00Z.tar.gz",
      password: "real-enc-password",
      categories: ["settings"],
      currentVersion: "1.29.0",
    });
    const fileEncPlan = JSON.parse(readFileSync(join(dstFileEnc, ".restore-pending", "plan.json"), "utf8")) as {
      encrypted?: boolean;
      credentialsExcluded?: boolean;
    };
    expect(fileEncPlan.encrypted).toBe(true);
    expect(fileEncPlan.credentialsExcluded).toBeUndefined();
    applyPendingRestore(dstFileEnc);
    expect(JSON.parse(readFileSync(join(dstFileEnc, "system", "secrets.json"), "utf8"))["unrelated:secret"]).toBe("val-from-enc");

    // 3. HTTP 流恢复（/api/backup/inspect 与 /api/backup/restore）：同样完全依赖流魔数，不信 .enc 文件名
    const hob = makeHob();
    cleanups.push(() => hob.close());
    hob.runtime.backup.saveConfig({
      revision: hob.runtime.settings.get().revision,
      backup: {
        enabled: false,
        targetType: "local",
        local: { path: backupDir },
        encrypt: false,
        time: "04:00",
        categories: ["settings"],
        includeAssistantWork: false,
        keepDaily: 7,
        keepWeekly: 4,
        keepMonthly: 6,
      },
    });
    const app = createApp(hob.runtime, { home: hob.home });
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    // 3a. HTTP inspect/restore .enc 后缀的实际明文流：无需口令成功，plan.encrypted=false 且排除凭据
    const inspectPlainEnc = await app.request("/api/backup/inspect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ archiveName: "hob-backup-2026-12-15T01-00-00Z.tar.gz.enc" }),
    });
    expect(inspectPlainEnc.status).toBe(200);
    const restorePlainEnc = await app.request("/api/backup/restore", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        archiveName: "hob-backup-2026-12-15T01-00-00Z.tar.gz.enc",
        categories: ["settings"],
        confirmNewerVersion: true,
      }),
    });
    expect(restorePlainEnc.status).toBe(200);
    const httpPlainPlan = JSON.parse(readFileSync(join(hob.home, ".restore-pending", "plan.json"), "utf8")) as {
      encrypted?: boolean;
      credentialsExcluded?: boolean;
    };
    expect(httpPlainPlan.encrypted).toBe(false);
    expect(httpPlainPlan.credentialsExcluded).toBe(true);

    // 3b. HTTP inspect/restore 非 .enc 后缀的实际加密流：无口令报 400 需口令，提供口令后成功且 plan.encrypted=true
    const inspectEncNoPw = await app.request("/api/backup/inspect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ archiveName: "hob-backup-2026-12-15T02-00-00Z.tar.gz" }),
    });
    expect(inspectEncNoPw.status).toBe(400);
    expect(await inspectEncNoPw.text()).toContain("口令");

    const inspectEncWithPw = await app.request("/api/backup/inspect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        archiveName: "hob-backup-2026-12-15T02-00-00Z.tar.gz",
        password: "real-enc-password",
      }),
    });
    expect(inspectEncWithPw.status).toBe(200);
    const restoreEncWithPw = await app.request("/api/backup/restore", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        archiveName: "hob-backup-2026-12-15T02-00-00Z.tar.gz",
        password: "real-enc-password",
        categories: ["settings"],
        confirmNewerVersion: true,
      }),
    });
    expect(restoreEncWithPw.status).toBe(200);
    const httpEncPlan = JSON.parse(readFileSync(join(hob.home, ".restore-pending", "plan.json"), "utf8")) as {
      encrypted?: boolean;
      credentialsExcluded?: boolean;
    };
    expect(httpEncPlan.encrypted).toBe(true);
    expect(httpEncPlan.credentialsExcluded).toBeUndefined();

    // 4. B8 阻塞 4：加密恶意归档分别携带全部五类临时残留前缀（6 个敏感路径），stage 与 apply 均拒绝且原目录字节不变
    const maliciousTransientPaths = [
      "system/.restore.evil.tmp",
      "system/engine/.restore.evil.tmp",
      "system/.secrets.evil.tmp",
      "system/.settings.evil.tmp",
      "system/engine/.auth.evil.tmp",
      "system/engine/.models.evil.tmp",
    ];
    for (let idx = 0; idx < maliciousTransientPaths.length; idx += 1) {
      const rel = maliciousTransientPaths[idx]!;
      const pkgDir = join(root, `mal-pkg-${idx}`);
      mkdirSync(join(pkgDir, "home", "system", "engine"), { recursive: true });
      writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify(encrypted.manifest));
      writeFileSync(
        join(pkgDir, "home", "system", "settings.json"),
        JSON.stringify({ revision: 1, settings: { general: { theme: "dark" }, providers: [] } }),
      );
      writeFileSync(join(pkgDir, "home", rel), '{"injected":"transient"}');

      const rawTar = join(root, `mal-${idx}.tar.gz`);
      execFileSync("tar", ["-czf", rawTar, "-C", pkgDir, "manifest.json", "home"]);
      const malEnc = join(root, `mal-${idx}.tar.gz.enc`);
      await pipeline(
        encryptBackupStream(createReadStream(rawTar), "mal-pw"),
        createWriteStream(malEnc, { mode: 0o600 }),
      );

      const targetHome = join(root, `dst-mal-${idx}`);
      mkdirSync(join(targetHome, "system", "engine"), { recursive: true });
      const origSettings = '{"revision":42,"settings":{"providers":[]}}\n';
      const origSecrets = '{"keep":"orig-secret"}\n';
      const origAuth = '{}\n';
      writeFileSync(join(targetHome, "system", "settings.json"), origSettings);
      writeFileSync(join(targetHome, "system", "secrets.json"), origSecrets, { mode: 0o600 });
      writeFileSync(join(targetHome, "system", "engine", "auth.json"), origAuth, { mode: 0o600 });

      // 4a. stageRestoreFromArchive 阶段直接拒绝（含文件与流入口）
      await expect(
        stageRestoreFromArchive({
          home: targetHome,
          archivePath: malEnc,
          archiveName: `mal-${idx}.tar.gz.enc`,
          password: "mal-pw",
          categories: ["settings"],
          currentVersion: "1.29.0",
        }),
      ).rejects.toThrow(/非法临时残留路径/);
      expect(existsSync(join(targetHome, ".restore-pending"))).toBe(false);
      expect(existsSync(join(targetHome, rel))).toBe(false);
      expect(readFileSync(join(targetHome, "system", "settings.json"), "utf8")).toBe(origSettings);
      expect(readFileSync(join(targetHome, "system", "secrets.json"), "utf8")).toBe(origSecrets);
      expect(readFileSync(join(targetHome, "system", "engine", "auth.json"), "utf8")).toBe(origAuth);

      // 4b. 手工向合法已暂存的 .restore-pending 注入恶意临时残留，applyPendingRestore 亦拒绝且原目录字节完全不变
      await stageRestoreFromArchive({
        home: targetHome,
        archivePath: encrypted.archivePath,
        archiveName: encrypted.archiveName,
        password: "real-enc-password",
        categories: ["settings"],
        currentVersion: "1.29.0",
      });
      const injectedStaged = join(targetHome, ".restore-pending", "data", "home", rel);
      mkdirSync(dirname(injectedStaged), { recursive: true });
      writeFileSync(injectedStaged, '{"injected":"post-stage"}');
      expect(() => applyPendingRestore(targetHome)).toThrow(/非法临时残留路径/);
      expect(existsSync(join(targetHome, rel))).toBe(false);
      expect(readFileSync(join(targetHome, "system", "settings.json"), "utf8")).toBe(origSettings);
      expect(readFileSync(join(targetHome, "system", "secrets.json"), "utf8")).toBe(origSecrets);
      expect(readFileSync(join(targetHome, "system", "engine", "auth.json"), "utf8")).toBe(origAuth);
    }
  });
});
