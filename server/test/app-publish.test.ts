import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { answerApproval } from "../src/actions.ts";
import { existsSync, fileOf, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";
import { installMarketApp } from "../src/app-market.ts";
import { collectAppReleaseFiles, startAppPublishJob } from "../src/app-publish.ts";
import { deliverApprovalAnswer } from "../src/approval-answer.ts";
import { assistantAppDataDir, assistantAppReleasesDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { createRuntime } from "../src/runtime.ts";
import type { Approval } from "../../shared/types.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";

const dirs: string[] = [];
const hobs: TestHob[] = [];
const cleanups: (() => void)[] = [];

function tempDir(prefix = "hob-publish-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

const BUILD_INDEX_SCRIPT = `#!/usr/bin/env node
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
function filesIn(base, dir = base) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...filesIn(base, p));
    else if (st.isFile()) out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}
const apps = [];
try {
  for (const entry of readdirSync(join(root, "apps"), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(root, "apps", entry.name);
    JSON.parse(readFileSync(join(dir, "app.json"), "utf8"));
    apps.push({ id: entry.name, path: "apps/" + entry.name, files: filesIn(dir) });
  }
} catch {}
writeFileSync(join(root, "index.json"), JSON.stringify({ name: "Hob 官方", plugins: [], apps }, null, 2) + "\\n");
`;

const FAKE_GITHUB_SERVER = `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const TOOLS = [
  {
    name: "hob_login_status",
    description: "Check GitHub login status",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] }, "hob/login": "status" },
  },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-github", version: "1.0.0" } });
  } else if (msg.method === "tools/list") {
    reply({ tools: TOOLS });
  } else if (msg.method === "tools/call") {
    const signedIn = Boolean(process.env.GITHUB_PERSONAL_ACCESS_TOKEN);
    reply({ content: [], structuredContent: { signedIn, account: signedIn ? "tester" : undefined } });
  }
});
`;

function makeBareSourceRepo(options: {
  apps?: Record<string, { manifest: Record<string, unknown>; files: Record<string, string> }>;
} = {}): { bareDir: string; workDir: string } {
  const bareDir = tempDir("hob-bare-");
  const workDir = tempDir("hob-work-");
  git(bareDir, "init", "--bare", "-q", "-b", "main");
  git(workDir, "init", "-q", "-b", "main");

  mkdirSync(join(workDir, "scripts"), { recursive: true });
  writeFileSync(join(workDir, "scripts/build-index.mjs"), BUILD_INDEX_SCRIPT);

  for (const [id, spec] of Object.entries(options.apps ?? {})) {
    const dir = join(workDir, "apps", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "app.json"), JSON.stringify(spec.manifest, null, 2));
    for (const [rel, content] of Object.entries(spec.files)) {
      const target = join(dir, rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);
    }
  }

  execFileSync(process.execPath, [join(workDir, "scripts/build-index.mjs")], { cwd: workDir, encoding: "utf8" });
  git(workDir, "add", ".");
  git(workDir, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  git(workDir, "remote", "add", "origin", pathToFileURL(bareDir).href);
  git(workDir, "push", "-q", "-u", "origin", "main");
  return { bareDir, workDir };
}

async function setupConnectedGitHubPlugin(hob: TestHob): Promise<void> {
  const pluginDest = join(hob.home, "plugins", "github");
  mkdirSync(pluginDest, { recursive: true });
  writeFileSync(join(pluginDest, "plugin.json"), JSON.stringify({
    name: "github",
    displayName: "GitHub",
    version: "2.1.0",
    userConfig: { GITHUB_PERSONAL_ACCESS_TOKEN: { type: "string", required: true, sensitive: true } },
  }));
  writeFileSync(join(pluginDest, "mcp.json"), JSON.stringify({
    mcpServers: {
      github: {
        command: process.execPath,
        args: ["${hob.plugin_root}/server.mjs"],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${user_config.GITHUB_PERSONAL_ACCESS_TOKEN}" },
      },
    },
  }));
  writeFileSync(join(pluginDest, "server.mjs"), FAKE_GITHUB_SERVER);
  // Install github plugin entry directly and save PAT config so PluginHost connects cleanly
  const sysDir = join(hob.home, "system");
  mkdirSync(sysDir, { recursive: true });
  const existingPlugins = existsSync(join(sysDir, "plugins.json"))
    ? (JSON.parse(readFileSync(join(sysDir, "plugins.json"), "utf8")) as { plugins: unknown[] }).plugins
    : [];
  writeFileSync(
    join(sysDir, "plugins.json"),
    JSON.stringify({
      plugins: [
        ...existingPlugins,
        {
          id: "github",
          version: "2.1.0",
          source: "official",
          sourceName: "Hob 官方",
          enabled: true,
          tools: {},
          config: {},
        },
      ],
    }),
  );
  hob.runtime.plugins.store.saveConfig("github", {
    GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_valid_test_token_123456789012",
  });
  await hob.runtime.plugins.reload("github");
}

function registerAssistantApp(
  hob: TestHob,
  options: { id: string; name: string; dir: string; command?: string; web?: boolean },
): void {
  const now = new Date().toISOString();
  hob.runtime.apps.save({
    id: options.id,
    name: options.name,
    summary: "测试应用",
    assistantId: "hob",
    dir: options.dir,
    ...(options.command ? { command: options.command } : {}),
    web: options.web ?? true,
    access: "private",
    running: false,
    status: "stopped",
    since: now,
    autostart: true,
    createdAt: now,
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

/** 会话文件里 [hob-event] 那几段的正文（去掉【现在】前缀）。 */
function events(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const entry = JSON.parse(line) as { type?: string; customType?: string; content?: unknown };
      if (entry.type !== "custom_message" || entry.customType !== "hob.event" || typeof entry.content !== "string") return [];
      const at = entry.content.indexOf("[hob-event] ");
      return at < 0 ? [] : [entry.content.slice(at + "[hob-event] ".length)];
    });
}

afterEach(async () => {
  for (const h of hobs.splice(0)) h.close();
  for (const fn of cleanups.splice(0)) fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("app publishing (issue 366)", () => {
  it("excludes HOB_APP_DATA, .env*, VCS/deps dirs, logs/db files, >5MB files, and outside symlinks", () => {
    const root = tempDir();
    const appDir = join(root, "my-app");
    const dataDir = join(appDir, "embedded-data");
    const outsideDir = tempDir("hob-outside-");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "outside");
    writeFileSync(join(dataDir, "user.json"), "{\"u\":1}");

    // Valid files
    writeFileSync(join(appDir, "app.json"), "{}");
    mkdirSync(join(appDir, "src"), { recursive: true });
    writeFileSync(join(appDir, "src/index.js"), "console.log('ok');");

    // Excluded files & dirs
    writeFileSync(join(appDir, ".env"), "KEY=1");
    writeFileSync(join(appDir, ".env.local"), "KEY=2");
    mkdirSync(join(appDir, ".git"), { recursive: true });
    writeFileSync(join(appDir, ".git/HEAD"), "ref: refs/heads/main");
    mkdirSync(join(appDir, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(appDir, "node_modules/pkg/index.js"), "");
    mkdirSync(join(appDir, ".venv/bin"), { recursive: true });
    writeFileSync(join(appDir, ".venv/bin/python"), "");
    mkdirSync(join(appDir, "__pycache__"), { recursive: true });
    writeFileSync(join(appDir, "__pycache__/a.pyc"), "");
    writeFileSync(join(appDir, "debug.log"), "log");
    writeFileSync(join(appDir, "app.sqlite"), "sqlite");
    writeFileSync(join(appDir, "app.db"), "db");
    writeFileSync(join(appDir, "big.bin"), Buffer.alloc(5 * 1024 * 1024 + 1));
    symlinkSync(join(outsideDir, "secret.txt"), join(appDir, "escape.txt"));
    symlinkSync(dataDir, join(appDir, "data-link"));

    const result = collectAppReleaseFiles(appDir, dataDir);
    expect(result.files.map((f) => f.relPath)).toEqual(["app.json", "src/index.js"]);
    const categories = Object.fromEntries(result.excluded.map((e) => [e.category, e.count]));
    expect(categories["HOB_APP_DATA 目录"]).toBe(2);
    expect(categories["环境变量文件（.env*）"]).toBe(2);
    expect(categories["依赖与缓存目录"]).toBe(4);
    expect(categories["日志与数据库文件"]).toBe(3);
    expect(categories["超过 5 MB 的文件"]).toBe(1);
    expect(categories["指向目录外的符号链接"]).toBe(1);
  });

  it("blocks release at step 1 when GitHub plugin is missing or not logged in", async () => {
    const { bareDir } = makeBareSourceRepo();
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    await hob.runtime.plugins.store.sources.add(pathToFileURL(bareDir).href);
    const source = hob.runtime.plugins.store.sources.list().find((s) => s.id !== "official")!;

    const appDir = join(hob.home, "assistants/hob/work/no-gh-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({ id: "no-gh-app", version: "1.0.0", name: "NoGH", description: "test", run: "node s.mjs", web: true, autostart: true, license: "MIT" }),
    );
    writeFileSync(join(appDir, "s.mjs"), "console.log('hi');");
    registerAssistantApp(hob, { id: "no-gh-app", name: "NoGH", dir: appDir, command: "node s.mjs" });

    let toolResultText = "";
    hob.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_app_release", {})]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          toolResultText = last.content.map((p) => (p.type === "text" ? p.text : "")).join("");
        }
        return fauxAssistantMessage([fauxToolCall("report", { outcome: "stuck", result: toolResultText })]);
      },
    ]);

    const job = await startAppPublishJob(hob.runtime, "no-gh-app", { sourceId: source.id });
    await hob.runtime.jobs.waitIdle();

    expect(toolResultText).toContain("GitHub 插件");
    expect(hob.runtime.store.approvals().filter((a) => a.jobId === job.id)).toHaveLength(0);
  });

  it("rejects version <= existing version in target source and blocks secrets while warning on personal info", async () => {
    const { bareDir } = makeBareSourceRepo({
      apps: {
        "ver-app": {
          manifest: {
            id: "ver-app",
            version: "1.2.0",
            name: "版本应用",
            description: "已有版本",
            run: "node s.mjs",
            web: true,
            autostart: true,
            license: "MIT",
          },
          files: { "s.mjs": "console.log(1);" },
        },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    await setupConnectedGitHubPlugin(hob);
    const source = await hob.runtime.plugins.store.sources.add(pathToFileURL(bareDir).href);

    const appDir = join(hob.home, "assistants/hob/work/ver-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({ id: "ver-app", version: "1.2.0", name: "版本应用", description: "测试", run: "node s.mjs", web: true, autostart: true, license: "MIT" }),
    );
    writeFileSync(join(appDir, "s.mjs"), `const key = "ghp_1234567890abcdefghij12345";\n`);
    registerAssistantApp(hob, { id: "ver-app", name: "版本应用", dir: appDir, command: "node s.mjs" });

    const outputs: string[] = [];
    hob.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_app_release", {})]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") outputs.push(last.content.map((p) => (p.type === "text" ? p.text : "")).join(""));
        // Bump version in app.json, keep secret to test secret scanner block
        writeFileSync(
          join(appDir, "app.json"),
          JSON.stringify({ id: "ver-app", version: "1.3.0", name: "版本应用", description: "测试", run: "node s.mjs", web: true, autostart: true, license: "MIT" }),
        );
        return fauxAssistantMessage([fauxToolCall("submit_app_release", {})]);
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") outputs.push(last.content.map((p) => (p.type === "text" ? p.text : "")).join(""));
        // Remove secret, leave PII to test warning-only confirmation card
        writeFileSync(
          join(appDir, "s.mjs"),
          `const author = "dev@company.example";\nconst host = "http://192.168.10.5:3000";\nconst p = "${hob.home}/x";\n`,
        );
        return fauxAssistantMessage([fauxToolCall("submit_app_release", {})]);
      },
      fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: "done" })]),
    ]);

    const job = await startAppPublishJob(hob.runtime, "ver-app", { sourceId: source.id });
    const approval = await waitFor<Approval>(() =>
      hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending"),
    );

    expect(outputs[0]).toContain("1.2.0");
    expect(outputs[0]).toContain("必须高于");
    expect(outputs[1]).toContain("s.mjs:1");
    expect(outputs[1]).toContain("GitHub token");

    // PII warnings appear on confirmation card without blocking
    expect(approval.appRelease?.warnings.map((w) => w.kind)).toEqual(
      expect.arrayContaining(["email", "private_ip", "hob_home"]),
    );

    // Cancel release
    await answerApproval(hob.runtime, approval.id, { key: "B" });
    await hob.runtime.jobs.waitIdle();

    expect(hob.runtime.apps.get("ver-app")?.published).toBeUndefined();
    expect(existsSync(join(assistantAppReleasesDir(hob.home, "hob", "ver-app"), "1.3.0"))).toBe(false);
  });

  it("invalidates confirmation card when files change after card is sent, and exports exact files once re-confirmed", async () => {
    const { bareDir } = makeBareSourceRepo();
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    await setupConnectedGitHubPlugin(hob);
    const source = await hob.runtime.plugins.store.sources.add(pathToFileURL(bareDir).href);

    const appDir = join(hob.home, "assistants/hob/work/hash-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({ id: "hash-app", version: "1.0.0", name: "哈希校验", description: "测试", run: "node s.mjs", web: true, autostart: true, license: "MIT" }),
    );
    writeFileSync(join(appDir, "s.mjs"), "console.log('v1');");
    writeFileSync(join(appDir, ".env"), "SECRET=abc");
    registerAssistantApp(hob, { id: "hash-app", name: "哈希校验", dir: appDir, command: "node s.mjs" });

    const toolReplies: string[] = [];
    hob.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_app_release", { notes: "initial release" })]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") toolReplies.push(last.content.map((p) => (p.type === "text" ? p.text : "")).join(""));
        return fauxAssistantMessage([fauxToolCall("submit_app_release", { notes: "resubmitted" })]);
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") toolReplies.push(last.content.map((p) => (p.type === "text" ? p.text : "")).join(""));
        return fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: "exported" })]);
      },
    ]);

    const job = await startAppPublishJob(hob.runtime, "hash-app", { sourceId: source.id });
    const firstApproval = await waitFor<Approval>(() =>
      hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending"),
    );
    expect(firstApproval.appRelease?.files.map((f) => f.path)).toEqual(["app.json", "s.mjs"]);

    // Tamper with s.mjs after card was sent!
    writeFileSync(join(appDir, "s.mjs"), "console.log('tampered');");
    const invalidRes = await answerApproval(hob.runtime, firstApproval.id, { key: "A" });
    expect(invalidRes.status).toBe(200);
    expect(hob.runtime.store.approval(firstApproval.id)?.status).toBe("expired");
    expect(existsSync(join(assistantAppReleasesDir(hob.home, "hob", "hash-app"), "1.0.0"))).toBe(false);

    // Second submission succeeds
    const secondApproval = await waitFor<Approval>(() =>
      hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.id !== firstApproval.id && a.status === "pending"),
    );
    await answerApproval(hob.runtime, secondApproval.id, { key: "A" });
    await hob.runtime.jobs.waitIdle();

    expect(toolReplies[0]).toContain("已作废");
    expect(toolReplies[1]).toContain("app-releases/hash-app/1.0.0");

    const exportDir = join(assistantAppReleasesDir(hob.home, "hob", "hash-app"), "1.0.0");
    expect(existsSync(join(exportDir, "app.json"))).toBe(true);
    expect(readFileSync(join(exportDir, "s.mjs"), "utf8")).toBe("console.log('tampered');");
    expect(existsSync(join(exportDir, ".env"))).toBe(false);
  });

  it("publishes end-to-end to a local bare repo as custom source, refreshes source, and installs onto another assistant", async () => {
    const { bareDir } = makeBareSourceRepo();
    const sourceUrl = pathToFileURL(bareDir).href;
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    await setupConnectedGitHubPlugin(hob);
    const source = await hob.runtime.plugins.store.sources.add(sourceUrl);

    const base = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({ ...base, id: "helper", name: "副助手", primary: false });

    const appDir = join(hob.home, "assistants/hob/work/counter-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "counter-app",
        version: "1.0.0",
        name: "计数器",
        description: "极简计数",
        run: "node server.mjs",
        web: true,
        autostart: true,
        license: "MIT",
      }),
    );
    writeFileSync(
      join(appDir, "server.mjs"),
      `import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
mkdirSync(process.env.HOB_APP_DATA, { recursive: true });
writeFileSync(join(process.env.HOB_APP_DATA, "started.txt"), "ok");
createServer((_req, res) => res.end("counter-v1")).listen(Number(process.env.PORT), "127.0.0.1");
`,
    );
    writeFileSync(join(appDir, ".env"), "LOCAL_DEV_SECRET=1234567890abcdef1234");
    registerAssistantApp(hob, { id: "counter-app", name: "计数器", dir: appDir, command: "node server.mjs" });

    let exportDirFromTool = "";
    hob.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_app_release", { notes: "First public version" })]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        const text = last?.role === "toolResult" ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
        const match = /导出目录：([^\n]+)/.exec(text);
        exportDirFromTool = match?.[1]?.trim() ?? "";
        const cloneDir = join(tempDir("hob-clone-"), "repo");
        const cmd = [
          `git -c protocol.file.allow=always clone "${sourceUrl}" "${cloneDir}"`,
          `mkdir -p "${cloneDir}/apps/counter-app"`,
          `cp -R "${exportDirFromTool}/." "${cloneDir}/apps/counter-app/"`,
          `cd "${cloneDir}"`,
          `node scripts/build-index.mjs`,
          `git add -A`,
          `git -c user.name=Hob -c user.email=hob@example.test commit -m "feat(apps): publish counter-app 1.0.0"`,
          `git push origin HEAD:main`,
        ].join(" && ");
        return fauxAssistantMessage([fauxToolCall("bash", { command: cmd })]);
      },
      fauxAssistantMessage([
        fauxToolCall("report", {
          outcome: "done",
          result: "已推送 counter-app 1.0.0 到来源仓库",
          url: "https://example.test/commits/counter-1.0.0",
        }),
      ]),
    ]);

    const httpApp = createApp(hob.runtime, { home: hob.home });
    const loginRes = await httpApp.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";

    const publishRes = await httpApp.request("/api/apps/counter-app/publish", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ sourceId: source.id, note: "First public version" }),
    });
    expect(publishRes.status).toBe(200);
    const { job } = (await publishRes.json()) as { job: { id: string } };

    const approval = await waitFor<Approval>(() =>
      hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending"),
    );
    await answerApproval(hob.runtime, approval.id, { key: "A" });
    await hob.runtime.jobs.waitIdle();

    // Published metadata recorded on app
    const published = hob.runtime.apps.get("counter-app")?.published;
    expect(published).toMatchObject({
      sourceId: source.id,
      version: "1.0.0",
      url: "https://example.test/commits/counter-1.0.0",
    });

    // Refresh source -> app appears in catalog -> install onto another assistant
    await hob.runtime.plugins.store.sources.refresh(source.id);
    const catalogEntry = hob.runtime.plugins.store.sources.appCatalog().find((e) => e.id === "counter-app" && e.source === source.id);
    expect(catalogEntry).toBeDefined();
    expect(catalogEntry?.error).toBeUndefined();
    expect(catalogEntry?.version).toBe("1.0.0");

    const installed = await installMarketApp(hob.runtime, {
      appId: "counter-app",
      source: source.id,
      assistantId: "helper",
    });
    expect(installed.error).toBeUndefined();
    expect(installed.app.status).toBe("running");
    expect(installed.app.assistantId).toBe("helper");
    expect(existsSync(join(assistantAppDataDir(hob.home, "helper", installed.app.id), "started.txt"))).toBe(true);
  });

  it("发布确认卡答完叫醒助手：重启后任务不再跑了，就把选了什么、导出到哪、推送还没做交回助手会话，且只投递一次", async () => {
    const { bareDir } = makeBareSourceRepo();
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    await setupConnectedGitHubPlugin(hob);
    const source = await hob.runtime.plugins.store.sources.add(pathToFileURL(bareDir).href);

    const appDir = join(hob.home, "assistants/hob/work/wake-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({ id: "wake-app", version: "1.0.0", name: "叫醒测试", description: "测试", run: "node s.mjs", web: true, autostart: true, license: "MIT" }),
    );
    writeFileSync(join(appDir, "s.mjs"), "console.log('ok');");
    registerAssistantApp(hob, { id: "wake-app", name: "叫醒测试", dir: appDir, command: "node s.mjs" });

    hob.faux.setResponses([fauxAssistantMessage([fauxToolCall("submit_app_release", {})])]);
    const job = await startAppPublishJob(hob.runtime, "wake-app", { sourceId: source.id });
    const approval = await waitFor<Approval>(() =>
      hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending"),
    );
    expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");

    // 模拟 Hob 重启：新进程里没有这个任务的 Worker 在等它，任务自己也不会接着跑
    const restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
    cleanups.push(() => {
      restarted.jobs.disposeAll();
      restarted.router.disposeAll();
      restarted.cleanup.stop();
      restarted.desktopControl.dispose();
      restarted.desktopEvents.stop();
    });
    const file = fileOf(restarted.store.routerLog("hob"));

    // 先看选 B（取消）：没导出、没推送
    restarted.store.saveApproval({ ...approval, id: "q-wake-cancel" });
    hob.faux.setResponses([text("知道了，不发布。")]);
    expect((await answerApproval(restarted, "q-wake-cancel", { key: "B" })).status).toBe(200);
    await waitFor(() => (events(file).length === 1 ? true : undefined));
    expect(events(file)[0]).toContain("用户选择了 B：取消（确认卡「确认发布「叫醒测试」v1.0.0？」）");
    expect(events(file)[0]).toContain("Hob 没有导出、也没有推送，应用「叫醒测试」（wake-app）的发布记录没有变。");
    expect(existsSync(join(assistantAppReleasesDir(hob.home, "hob", "wake-app"), "1.0.0"))).toBe(false);
    await restarted.router.waitIdle("hob");

    // 再选 A（发布）：导出到 app-releases，说清推送还没做
    hob.faux.setResponses([text("知道了，这次发布还没推送。")]);
    const res = await answerApproval(restarted, approval.id, { key: "A" });
    expect(res.status).toBe(200);
    await waitFor(() => (events(file).length === 2 ? true : undefined));

    const exportDir = join(assistantAppReleasesDir(hob.home, "hob", "wake-app"), "1.0.0");
    expect(existsSync(join(exportDir, "app.json"))).toBe(true);
    expect(events(file)[1]).toContain(`导出到 ${exportDir}`);
    expect(events(file)[1]).toContain("用户选择了 A：发布（确认卡「确认发布「叫醒测试」v1.0.0？」）");
    expect(events(file)[1]).toContain("Hob 已核对文件，把「叫醒测试」（wake-app）v1.0.0");
    expect(events(file)[1]).toContain("这一步由发布任务做");
    expect(events(file)[1]).toContain("接不了这个答复，交给你");
    await restarted.router.waitIdle("hob");

    // 重复点击：409，不再叫醒也不再多投
    const calls = hob.faux.state.callCount;
    expect((await answerApproval(restarted, approval.id, { key: "A" })).status).toBe(409);
    expect(hob.faux.state.callCount).toBe(calls);
    // 重启后再投一次同一个 deliveryId：会话里仍只有那两条，也不多一轮
    await deliverApprovalAnswer(restarted, approval, restarted.store.approval(approval.id)!, "用户选择了 A：发布（重复投递）");
    await restarted.router.waitIdle("hob");
    expect(events(file)).toHaveLength(2);
    expect(hob.faux.state.callCount).toBe(calls);
  });
});
