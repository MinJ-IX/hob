import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppRecord } from "../src/apps.ts";
import { collectAppReleaseFiles } from "../src/app-publish.ts";
import { exportAppZip, installLocalApp, relativizeCommand, stageAppUpload } from "../src/app-zip.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { buildZip, readZip } from "../src/zip.ts";

const homes: TestHob[] = [];
const dirs: string[] = [];

function tempDir(prefix = "hob-app-zip-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function appRecord(dir: string): AppRecord {
  const now = new Date().toISOString();
  return {
    id: "demo-app",
    name: "Demo app",
    summary: "A demo app",
    assistantId: "hob",
    dir,
    command: `node ${join(dir, "server.mjs")}`,
    web: true,
    access: "private",
    running: false,
    status: "stopped",
    since: now,
    autostart: false,
    createdAt: now,
  };
}

afterEach(() => {
  for (const hob of homes.splice(0)) hob.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("app zip export and local install", () => {
  it("filters release data, generates a portable manifest, and blocks secrets", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "server.mjs"), "console.log('ok')\n");
    writeFileSync(join(dir, "index.html"), "<h1>Demo</h1>\n");
    writeFileSync(join(dir, ".env"), "TOKEN=secret\n");
    writeFileSync(join(dir, "debug.log"), "log\n");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module\n");
    writeFileSync(join(dir, "data", "state.db"), "db\n");

    const collected = collectAppReleaseFiles(dir, join(dir, "data"));
    expect(collected.files.map((file) => file.relPath)).toEqual(["index.html", "server.mjs"]);
    expect(collected.excluded.map((item) => item.category)).toEqual(expect.arrayContaining([
      "HOB_APP_DATA 目录",
      "环境变量文件（.env*）",
      "日志与数据库文件",
      "依赖与缓存目录",
    ]));

    const hob = makeHob();
    homes.push(hob);
    hob.runtime.apps.save(appRecord(dir));
    const exported = exportAppZip(hob.runtime, hob.runtime.apps.get("demo-app")!);
    const entries = readZip(exported.zip, { maxFileBytes: 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 });
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual(["index.html", "server.mjs", "app.json"]);
    const manifest = JSON.parse(entries.find((entry) => entry.name === "app.json")!.data.toString("utf8")) as Record<string, unknown>;
    expect(manifest.run).toBe("node server.mjs");
    expect(names).not.toContain(".env");

    writeFileSync(join(dir, "config.mjs"), "const token = 'github_pat_12345678901234567890';\n");
    expect(() => exportAppZip(hob.runtime, hob.runtime.apps.get("demo-app")!)).toThrow(/config\.mjs:1.*GitHub token/);
  });

  it("rejects an absolute command path outside the app and keeps the preview config", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "server.mjs"), "console.log('ok')\n");
    expect(relativizeCommand(`node ${join(dir, "server.mjs")}`, dir)).toBe("node server.mjs");
    expect(() => relativizeCommand("node /tmp/missing-outside-app.mjs", dir)).toThrow(/应用目录之外/);

    const hob = makeHob();
    homes.push(hob);
    const sourceManifest = {
      id: "local-demo",
      version: "1.2.3",
      name: "Local demo",
      description: "Imported app",
      run: "node server.mjs",
      web: true,
      autostart: false,
      license: "MIT",
      config: {
        PORT_NAME: { type: "string", title: "Port name", required: true },
        SECRET: { type: "string", sensitive: true, default: "must-not-be-shown" },
      },
    };
    const zip = buildZip([
      { name: "local-demo/app.json", data: Buffer.from(JSON.stringify(sourceManifest)) },
      { name: "local-demo/index.html", data: Buffer.from("<h1>demo</h1>") },
      { name: "local-demo/server.mjs", data: Buffer.from("console.log('ok')") },
    ]);
    const preview = stageAppUpload(hob.runtime, readZip(zip, { maxFileBytes: 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 }), "local-demo.zip");
    expect(preview.manifest.config?.PORT_NAME?.required).toBe(true);
    expect(preview.manifest.config?.SECRET?.default).toBeUndefined();
    expect(hob.runtime.apps.list()).toHaveLength(0);

    const installed = await installLocalApp(hob.runtime, {
      id: preview.id,
      assistantId: "hob",
      values: { PORT_NAME: "8080", SECRET: "local-secret" },
      start: false,
      expectedSnapshot: preview.snapshot,
    });
    expect(installed.app.source?.sourceId).toBe("local");
    expect(hob.runtime.apps.list()).toHaveLength(1);
    const installedDir = hob.runtime.apps.get(installed.app.id)?.dir;
    expect(installedDir && existsSync(installedDir)).toBe(true);
  });
});
