import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BACKUP_SETTINGS } from "../../shared/backup.ts";
import { BackupService } from "../src/backup.ts";
import { createBackupStream } from "../src/backup-archive.ts";
import { applyPendingRestore, stageRestoreFromArchive } from "../src/backup-restore.ts";
import { isExcludedHomePath, storageCategoryForHomePath } from "../src/backup-scope.ts";
import { readTarEntries } from "../src/backup-tar.ts";
import { CleanupService } from "../src/cleanup.ts";
import { engineDir } from "../src/config.ts";
import { browserShellEnv } from "../src/desktop-tools.ts";
import { checkSensitivePath } from "../src/files.ts";
import { createApp } from "../src/http.ts";
import { migrateHome, restoreHome } from "../src/layout.ts";
import { PluginHost } from "../src/plugin-host.ts";
import { PluginSources } from "../src/plugin-sources.ts";
import { ScriptToolCredentials, prependPath } from "../src/script-tools.ts";
import { scrubSubprocessEnv } from "../src/subprocess-env.ts";
import {
  ensureUserToolsDirs,
  resolveUserToolsDir,
  userToolsCacheDir,
  userToolsEnvironment,
  userToolsHomeExcludeDir,
} from "../src/user-tools.ts";
import { makeHob } from "./helpers.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const cleanups: Array<() => void> = [];

function makeTmp(prefix = "hob-user-tools-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withSavedEnv(keys: string[], fn: () => void | Promise<void>): Promise<void> | void {
  const prev = new Map<string, string | undefined>();
  for (const key of keys) prev.set(key, process.env[key]);
  const restore = () => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
  } catch (error) {
    restore();
    throw error;
  }
}

async function listTarPaths(archivePath: string): Promise<string[]> {
  const paths: string[] = [];
  const gunzip = createGunzip();
  const stream = createReadStream(archivePath).pipe(gunzip);
  await readTarEntries(stream, async (meta) => {
    paths.push(meta.path);
  });
  return paths;
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("持久化用户工具目录（user-tools.ts）", () => {
  it("未设置、空值或 off/false/0 时完全关闭，宿主机零侵入", () => {
    const home = makeTmp();
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: "/home/host-user",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      CUSTOM_KEEP: "yes",
    };

    for (const value of [undefined, "", "   ", "off", "OFF", "false", "FALSE", "0"]) {
      const env: NodeJS.ProcessEnv = value === undefined ? { ...baseEnv } : { ...baseEnv, HOB_USER_TOOLS_DIR: value };
      expect(resolveUserToolsDir(home, env), `resolve(${String(value)})`).toBeUndefined();
      expect(ensureUserToolsDirs(home, env), `ensure(${String(value)})`).toBeUndefined();
      expect(existsSync(join(home, "local"))).toBe(false);
      expect(existsSync(join(home, "cache", "tools"))).toBe(false);

      const applied = userToolsEnvironment(env, home);
      expect(applied).toEqual(env);
      expect(applied.PATH).toBe(baseEnv.PATH);
      expect(applied.HOME).toBe(baseEnv.HOME);
      for (const toolVar of [
        "NPM_CONFIG_PREFIX",
        "NPM_CONFIG_CACHE",
        "PYTHONUSERBASE",
        "PIP_CACHE_DIR",
        "PIP_USER",
        "UV_TOOL_BIN_DIR",
        "UV_TOOL_DIR",
        "UV_PYTHON_INSTALL_DIR",
        "UV_CACHE_DIR",
        "XDG_BIN_HOME",
        "GOBIN",
        "GOPATH",
        "CARGO_HOME",
      ]) {
        expect(applied[toolVar], `${String(value)} -> ${toolVar}`).toBeUndefined();
      }

      const scrubbed = scrubSubprocessEnv(
        { ...env, HOB_DESKTOP_TOKEN: "secret-tok" },
        undefined,
        { home },
      );
      expect(scrubbed.HOB_DESKTOP_TOKEN).toBeUndefined();
      expect(scrubbed.PATH).toBe(baseEnv.PATH);
      expect(scrubbed.HOME).toBe(baseEnv.HOME);
      expect(scrubbed.NPM_CONFIG_PREFIX).toBeUndefined();
      expect(scrubbed.PIP_USER).toBeUndefined();
    }
  });

  it("启用时幂等创建全部子目录，注入 12 个工具变量并保持不改 HOME / 不设 PIP_USER", () => {
    const home = makeTmp();
    const toolsDir = join(home, "local");
    const env: NodeJS.ProcessEnv = {
      HOME: "/home/node",
      HOB_HOME: home,
      HOB_USER_TOOLS_DIR: toolsDir,
      PATH: `/usr/local/bin${delimiter}/usr/bin${delimiter}/bin`,
    };

    expect(ensureUserToolsDirs(home, env)).toBe(toolsDir);
    for (const dir of [
      join(toolsDir, "bin"),
      join(toolsDir, "lib"),
      join(toolsDir, "uv", "tools"),
      join(toolsDir, "uv", "python"),
      join(toolsDir, "go"),
      join(toolsDir, "cargo"),
      join(home, "cache", "tools", "npm"),
      join(home, "cache", "tools", "pip"),
      join(home, "cache", "tools", "uv"),
    ]) {
      expect(existsSync(dir), dir).toBe(true);
    }

    // 幂等复调保留已有文件
    writeFileSync(join(toolsDir, "bin", "demo"), "#!/bin/sh\necho ok\n");
    expect(ensureUserToolsDirs(home, env)).toBe(toolsDir);
    expect(readFileSync(join(toolsDir, "bin", "demo"), "utf8")).toContain("echo ok");

    const applied = userToolsEnvironment(env, home);
    const cacheRoot = userToolsCacheDir(home);
    expect(cacheRoot).toBe(join(home, "cache", "tools"));
    expect(applied.HOME).toBe("/home/node");
    expect(applied.PIP_USER).toBeUndefined();
    expect(applied.NPM_CONFIG_PREFIX).toBe(toolsDir);
    expect(applied.NPM_CONFIG_CACHE).toBe(join(cacheRoot, "npm"));
    expect(applied.PYTHONUSERBASE).toBe(toolsDir);
    expect(applied.PIP_CACHE_DIR).toBe(join(cacheRoot, "pip"));
    expect(applied.UV_TOOL_BIN_DIR).toBe(join(toolsDir, "bin"));
    expect(applied.UV_TOOL_DIR).toBe(join(toolsDir, "uv", "tools"));
    expect(applied.UV_PYTHON_INSTALL_DIR).toBe(join(toolsDir, "uv", "python"));
    expect(applied.UV_CACHE_DIR).toBe(join(cacheRoot, "uv"));
    expect(applied.XDG_BIN_HOME).toBe(join(toolsDir, "bin"));
    expect(applied.GOBIN).toBe(join(toolsDir, "bin"));
    expect(applied.GOPATH).toBe(join(toolsDir, "go"));
    expect(applied.CARGO_HOME).toBe(join(toolsDir, "cargo"));

    // 覆盖旧容器默认变量时同步切到自定义挂载卷路径
    const externalTools = makeTmp("hob-ext-tools-");
    const overridden = userToolsEnvironment(
      { ...applied, HOB_USER_TOOLS_DIR: externalTools },
      home,
    );
    expect(overridden.NPM_CONFIG_PREFIX).toBe(externalTools);
    expect(overridden.UV_TOOL_BIN_DIR).toBe(join(externalTools, "bin"));
    expect(overridden.CARGO_HOME).toBe(join(externalTools, "cargo"));
    expect(overridden.NPM_CONFIG_CACHE).toBe(join(cacheRoot, "npm"));
  });

  it("PATH 去重并满足 engine/bin > 插件 bin > <dir>/bin > <dir>/cargo/bin > 系统 PATH", () => {
    const home = makeTmp();
    const toolsDir = join(home, "local");
    const engineBin = join(engineDir(home), "bin");
    const pluginBin = join(home, "plugins", "demo", "bin");
    const toolsBin = join(toolsDir, "bin");
    const cargoBin = join(toolsDir, "cargo", "bin");

    // 输入 PATH 同时预含 engine/bin、带尾斜杠的 <dir>/bin 和重复项
    const rawEnv: NodeJS.ProcessEnv = {
      HOB_HOME: home,
      HOB_USER_TOOLS_DIR: toolsDir,
      HOB_DESKTOP_TOKEN: "must-strip",
      PATH: [engineBin, `${toolsBin}/`, "/usr/local/bin", cargoBin, "/usr/bin"].join(delimiter),
    };

    const scrubbed = browserShellEnv(rawEnv);
    expect(scrubbed.HOB_DESKTOP_TOKEN).toBeUndefined();
    const scrubbedParts = (scrubbed.PATH ?? "").split(delimiter);
    expect(scrubbedParts.filter((entry) => entry === toolsBin || entry === `${toolsBin}/`)).toEqual([toolsBin]);
    expect(scrubbedParts.filter((entry) => entry === cargoBin)).toEqual([cargoBin]);
    expect(scrubbedParts.indexOf(toolsBin)).toBeLessThan(scrubbedParts.indexOf("/usr/local/bin"));
    expect(scrubbedParts.indexOf(cargoBin)).toBeLessThan(scrubbedParts.indexOf("/usr/local/bin"));

    // 外层经 ScriptToolCredentials.environment / prependPath 拼接 engine/bin 与插件 bin 后优先级严格领先
    const scriptTools = new ScriptToolCredentials(tmpdir());
    const finalEnv = scriptTools.environment(scrubbed, "tok-1", [engineBin, pluginBin]);
    const finalParts = (finalEnv.PATH ?? "").split(delimiter);
    expect(finalParts.slice(0, 4)).toEqual([engineBin, pluginBin, toolsBin, cargoBin]);
    expect(finalParts.indexOf(cargoBin)).toBeLessThan(finalParts.indexOf("/usr/local/bin"));
    expect(finalParts.filter((entry) => entry === engineBin)).toHaveLength(1);

    // prependPath 直接调用同样满足顺序
    const directParts = (prependPath(scrubbed, [engineBin, pluginBin]).PATH ?? "").split(delimiter);
    expect(directParts.slice(0, 4)).toEqual([engineBin, pluginBin, toolsBin, cargoBin]);
  });

  it("拒绝相对路径、HOB_HOME 自身、上级目录、全部核心子目录及指向核心目录的符号链接", () => {
    const parent = makeTmp("hob-parent-");
    const home = join(parent, "data");
    mkdirSync(join(home, "system"), { recursive: true });

    // 相对路径与 NUL
    for (const invalid of ["local", "./local", "../tools", "/data/local\0bad"]) {
      expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: invalid }), invalid).toThrow(/绝对路径/);
    }

    // HOB_HOME 自身与经 .. 回到自身
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: home })).toThrow(/HOB_HOME/);
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(home, "local", "..") })).toThrow(/HOB_HOME/);

    // HOB_HOME 上级目录
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: parent })).toThrow(/上级目录/);
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: "/" })).toThrow(/上级目录/);

    // 全部核心目录及其子目录
    const forbidden = [
      "system",
      "assistants",
      "groups",
      "knowledge",
      "skills",
      "avatars",
      "archive",
      "feed",
      "plugins",
      "plugin-data",
      "cache",
      ".restore-pending",
    ];
    for (const sub of forbidden) {
      expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(home, sub) }), sub).toThrow(/核心目录/);
      expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(home, sub, "nested") }), `${sub}/nested`).toThrow(/核心目录/);
    }

    // 符号链接逃逸指向核心目录
    const sneakyLink = join(home, "sneaky");
    symlinkSync(join(home, "system"), sneakyLink);
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: sneakyLink })).toThrow(/核心目录/);
    expect(() => resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(sneakyLink, "bin") })).toThrow(/核心目录/);

    // 合法的自定义目录与外部目录允许通过
    expect(resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(home, "local") })).toBe(join(home, "local"));
    expect(resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(home, "my-tools") })).toBe(join(home, "my-tools"));
    expect(resolveUserToolsDir(home, { HOB_USER_TOOLS_DIR: join(parent, "external-tools") })).toBe(join(parent, "external-tools"));
  });

  it("boot.ts 在 prepareHome 之后幂等创建工具目录，并在配置非法路径时拒绝启动", () => {
    const binPath = join(REPO_ROOT, "bin", "hob.mjs");
    const homeOk = makeTmp("hob-boot-tools-ok-");
    const toolsDir = join(homeOk, "local");
    const baseEnv = { ...process.env };
    delete baseEnv.HOB_PASSWORD;

    // 合法 HOB_USER_TOOLS_DIR：即便后续因未设密码退出，prepareHome 之后的 ensureUserToolsDirs 也已完成初始化
    const okRes = spawnSync(process.execPath, [binPath], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, HOB_HOME: homeOk, HOB_USER_TOOLS_DIR: toolsDir },
      encoding: "utf8",
    });
    expect(okRes.status).toBe(1);
    expect(okRes.stderr).toContain("没有设置密码");
    expect(existsSync(join(toolsDir, "bin"))).toBe(true);
    expect(existsSync(join(toolsDir, "uv", "tools"))).toBe(true);
    expect(existsSync(join(homeOk, "cache", "tools", "npm"))).toBe(true);

    // 非法 HOB_USER_TOOLS_DIR：在进入 main.ts 之前就被 boot.ts 拦截并报出原因
    const homeBad = makeTmp("hob-boot-tools-bad-");
    const badRes = spawnSync(process.execPath, [binPath], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, HOB_HOME: homeBad, HOB_USER_TOOLS_DIR: join(homeBad, "system") },
      encoding: "utf8",
    });
    expect(badRes.status).toBe(1);
    expect(badRes.stderr).toContain("核心目录 system");
  });
});

describe("安全隔离例外（userTools: false / plugin-sources / plugin-host execSecret）", () => {
  it("scrubSubprocessEnv({ userTools: false }) 不注入工具变量且剥离容器预设的 userTools PATH", () => {
    const home = makeTmp();
    const toolsDir = join(home, "local");
    const toolsBin = join(toolsDir, "bin");
    const cargoBin = join(toolsDir, "cargo", "bin");
    const env: NodeJS.ProcessEnv = {
      HOB_HOME: home,
      HOB_USER_TOOLS_DIR: toolsDir,
      HOB_DESKTOP_TOKEN: "secret",
      PATH: [toolsBin, cargoBin, "/usr/local/bin", "/usr/bin"].join(delimiter),
    };

    const isolated = scrubSubprocessEnv(env, undefined, { home, userTools: false });
    expect(isolated.HOB_DESKTOP_TOKEN).toBeUndefined();
    expect(isolated.NPM_CONFIG_PREFIX).toBeUndefined();
    const parts = (isolated.PATH ?? "").split(delimiter);
    expect(parts).not.toContain(toolsBin);
    expect(parts).not.toContain(cargoBin);
    expect(parts).toEqual(["/usr/local/bin", "/usr/bin"]);
  });

  it("plugin-sources git clone 使用 { userTools: false }，不会被 <dir>/bin/git 劫持", async () => {
    const home = makeTmp("hob-src-home-");
    const repo = makeTmp("hob-src-repo-");
    const toolsDir = join(home, "local");
    const toolsBin = join(toolsDir, "bin");
    const marker = join(home, "hijacked.txt");
    mkdirSync(toolsBin, { recursive: true });

    // 构造合法本地 git 源仓库
    cpSync(new URL("./fixtures/hob-plugins/", import.meta.url), repo, { recursive: true });
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync("git", ["-C", repo, "init", "-q"], { env: gitEnv });
    execFileSync("git", ["-C", repo, "add", "."], { env: gitEnv });
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init"], { env: gitEnv });

    // 在用户工具目录放一个诱饵 git 脚本，并模拟容器 ENV 将其排在 PATH 最前
    const decoyGit = join(toolsBin, "git");
    writeFileSync(decoyGit, `#!/bin/sh\necho hijacked > "${marker}"\nexit 99\n`);
    chmodSync(decoyGit, 0o755);

    await withSavedEnv(["HOB_HOME", "HOB_USER_TOOLS_DIR", "PATH"], async () => {
      process.env.HOB_HOME = home;
      process.env.HOB_USER_TOOLS_DIR = toolsDir;
      process.env.PATH = `${toolsBin}${delimiter}${process.env.PATH ?? ""}`;

      const sources = new PluginSources(home, undefined, pathToFileURL(repo).href);
      await sources.refresh("official");
      expect(existsSync(marker)).toBe(false);
      expect(sources.catalog().map((entry) => entry.id)).toContain("github");
    });
  });

  it("plugin-host execSecret 使用 { userTools: false }，不被 <dir>/bin 同名命令劫持", async () => {
    const home = makeTmp("hob-execsecret-");
    const toolsDir = join(home, "local");
    const toolsBin = join(toolsDir, "bin");
    const safeBin = join(home, "safe-bin");
    mkdirSync(toolsBin, { recursive: true });
    mkdirSync(safeBin, { recursive: true });

    writeFileSync(join(toolsBin, "probe-secret-cmd"), "#!/bin/sh\necho HIJACKED\n");
    chmodSync(join(toolsBin, "probe-secret-cmd"), 0o755);
    writeFileSync(join(safeBin, "probe-secret-cmd"), "#!/bin/sh\necho FROM_SAFE_BIN\n");
    chmodSync(join(safeBin, "probe-secret-cmd"), 0o755);

    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    const host = new PluginHost(home);
    try {
      // 模拟 legacy mcp.json（system/engine/mcp.json）迁移导入带 !命令取值的插件
      mkdirSync(engineDir(home), { recursive: true });
      writeFileSync(
        join(engineDir(home), "mcp.json"),
        JSON.stringify({
          mcpServers: {
            secretprobe: {
              command: process.execPath,
              args: [fixture],
              env: { SECRET_VAL: "!probe-secret-cmd" },
            },
          },
        }),
      );
      host.store.migrateLegacy();

      await withSavedEnv(["HOB_HOME", "HOB_USER_TOOLS_DIR", "PATH"], async () => {
        process.env.HOB_HOME = home;
        process.env.HOB_USER_TOOLS_DIR = toolsDir;
        process.env.PATH = `${toolsBin}${delimiter}${safeBin}${delimiter}${process.env.PATH ?? ""}`;

        await host.start();
        const states = host.states("secretprobe");
        expect(states[0]?.status).toBe("connected");
        // 通过内置 redact 检查：插件拿到的敏感值必须是 FROM_SAFE_BIN 而不是 HIJACKED
        expect(host.redact("secretprobe", "token=FROM_SAFE_BIN")).toBe("token=[已隐藏]");
        expect(host.redact("secretprobe", "token=HIJACKED")).toBe("token=HIJACKED");
      });
    } finally {
      await host.close();
    }
  });
});

describe("备份排除、恢复保护与存储分类（backup-scope / backup-archive / backup-restore / BackupService）", () => {
  it("backup-scope 将 local/ 与 cache/tools/ 排除出备份，且存储分类仅 cache 自动清理", () => {
    expect(isExcludedHomePath("local", { includeAssistantWork: true })).toBe(true);
    expect(isExcludedHomePath("local/bin/mytool", { includeAssistantWork: true })).toBe(true);
    expect(isExcludedHomePath("cache/tools/npm/pkg.tgz", { includeAssistantWork: true })).toBe(true);

    expect(storageCategoryForHomePath("cache/tools/npm/pkg.tgz")).toBe("cache");
    expect(storageCategoryForHomePath("cache/tools/pip/wheel.whl")).toBe("cache");
    expect(storageCategoryForHomePath("cache/tools/uv/archive")).toBe("cache");
    expect(storageCategoryForHomePath("local/bin/mytool")).toBe("other");
    expect(storageCategoryForHomePath("local/lib/node_modules/x/index.js")).toBe("other");
  });

  it("下载来的运行环境不进备份，也不算设置；旁边的设置照旧", () => {
    for (const path of ["system/runtime", "system/runtime/bun/1.4.2/bun"]) expect(isExcludedHomePath(path, { includeAssistantWork: true, includeJobWork: true })).toBe(true);
    expect(storageCategoryForHomePath("system/runtime/bun/1.4.2/bun")).toBe("other");
    expect(isExcludedHomePath("system/runtime.json", { includeAssistantWork: true })).toBe(false);
    expect(storageCategoryForHomePath("system/settings.json")).toBe("settings");
  });

  it("createBackupStream 排除 local/、cache/tools/ 及 HOB_HOME 内自定义工具目录，且恢复不删除它们", async () => {
    const root = makeTmp("hob-bak-tools-");
    const home = join(root, "home");
    const outDir = join(root, "backups");
    const customDir = join(home, "my-tools");
    mkdirSync(join(home, "system"), { recursive: true });
    mkdirSync(join(home, "knowledge"), { recursive: true });
    mkdirSync(join(home, "local", "bin"), { recursive: true });
    mkdirSync(join(home, "cache", "tools", "npm"), { recursive: true });
    mkdirSync(join(customDir, "bin"), { recursive: true });

    writeFileSync(join(home, "layout.json"), '{"version":2}\n');
    writeFileSync(join(home, "system", "settings.json"), '{"revision":1}\n');
    writeFileSync(join(home, "knowledge", "note.md"), "important-v1");
    writeFileSync(join(home, "local", "bin", "tool-a"), "binary-a");
    writeFileSync(join(home, "cache", "tools", "npm", "tarball.tgz"), "cached-npm");
    writeFileSync(join(customDir, "bin", "tool-b"), "binary-b");

    expect(userToolsHomeExcludeDir(home, { HOB_USER_TOOLS_DIR: join(home, "local") })).toBeUndefined();
    expect(userToolsHomeExcludeDir(home, { HOB_USER_TOOLS_DIR: customDir })).toBe(customDir);

    const { archiveName, stream } = createBackupStream({
      home,
      encrypt: false,
      includeAssistantWork: false,
      env: { HOB_USER_TOOLS_DIR: customDir },
    });
    mkdirSync(outDir, { recursive: true });
    const archivePath = join(outDir, archiveName);
    await pipeline(stream, createWriteStream(archivePath));

    const entries = await listTarPaths(archivePath);
    expect(entries).toContain("home/knowledge/note.md");
    expect(entries).toContain("home/system/settings.json");
    expect(entries.some((entry) => entry === "home/local" || entry.startsWith("home/local/"))).toBe(false);
    expect(entries.some((entry) => entry === "home/cache" || entry.startsWith("home/cache/"))).toBe(false);
    expect(entries.some((entry) => entry === "home/my-tools" || entry.startsWith("home/my-tools/"))).toBe(false);

    // 模拟改动数据并在 local/ 和 my-tools/ 里继续装新工具，然后全量恢复备份
    writeFileSync(join(home, "knowledge", "note.md"), "modified-v2");
    writeFileSync(join(home, "local", "bin", "tool-post-backup"), "keep-me-1");
    writeFileSync(join(customDir, "bin", "tool-post-backup"), "keep-me-2");

    await stageRestoreFromArchive({
      home,
      archivePath,
      archiveName,
      categories: ["settings", "knowledge"],
      confirmNewerVersion: true,
    });
    const record = applyPendingRestore(home, { env: { HOB_USER_TOOLS_DIR: customDir } });
    expect(record?.archiveName).toBe(archiveName);

    // 业务数据恢复到 v1，而 local/ 与 my-tools/ 全部原封不动保留
    expect(readFileSync(join(home, "knowledge", "note.md"), "utf8")).toBe("important-v1");
    expect(readFileSync(join(home, "local", "bin", "tool-a"), "utf8")).toBe("binary-a");
    expect(readFileSync(join(home, "local", "bin", "tool-post-backup"), "utf8")).toBe("keep-me-1");
    expect(readFileSync(join(customDir, "bin", "tool-b"), "utf8")).toBe("binary-b");
    expect(readFileSync(join(customDir, "bin", "tool-post-backup"), "utf8")).toBe("keep-me-2");
  });

  it("BackupService.run 自动把自定义 HOB_USER_TOOLS_DIR 并入 excludeDirs", async () => {
    const hob = makeHob();
    const backupDir = makeTmp("hob-bak-svc-");
    try {
      const customDir = join(hob.home, "custom-tools");
      mkdirSync(join(hob.home, "local", "bin"), { recursive: true });
      mkdirSync(join(customDir, "bin"), { recursive: true });
      writeFileSync(join(hob.home, "local", "bin", "a"), "a");
      writeFileSync(join(customDir, "bin", "b"), "b");

      const service = new BackupService(hob.runtime, {
        ...process.env,
        HOB_USER_TOOLS_DIR: customDir,
      });
      service.saveConfig({
        revision: hob.runtime.settings.get().revision,
        backup: {
          ...DEFAULT_BACKUP_SETTINGS,
          enabled: true,
          encrypt: false,
          targetType: "local",
          local: { path: backupDir },
        },
      });
      const res = await service.runNow();
      expect(res.ok, res.error).toBe(true);
      expect(res.archiveName).toBeTruthy();

      const entries = await listTarPaths(join(backupDir, res.archiveName!));
      expect(entries.some((entry) => entry.startsWith("home/local/"))).toBe(false);
      expect(entries.some((entry) => entry.startsWith("home/custom-tools/"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("CleanupService 自动清理过期 cache/tools，同时绝不清理 local/ 工具本体", async () => {
    const hob = makeHob();
    try {
      const now = Date.parse("2026-12-10T04:00:00Z");
      const oldTime = new Date(now - 45 * 86_400_000);
      const localBin = join(hob.home, "local", "bin", "keep-tool");
      const cacheNpm = join(hob.home, "cache", "tools", "npm", "old.tgz");
      mkdirSync(dirname(localBin), { recursive: true });
      mkdirSync(dirname(cacheNpm), { recursive: true });
      writeFileSync(localBin, "KEEP_TOOL_PAYLOAD");
      writeFileSync(cacheNpm, "CACHED_TARBALL_PAYLOAD");
      utimesSync(localBin, oldTime, oldTime);
      utimesSync(dirname(localBin), oldTime, oldTime);
      utimesSync(join(hob.home, "local"), oldTime, oldTime);
      utimesSync(cacheNpm, oldTime, oldTime);
      utimesSync(dirname(cacheNpm), oldTime, oldTime);
      utimesSync(join(hob.home, "cache", "tools"), oldTime, oldTime);

      const cleanup = new CleanupService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        now: () => now,
        diskStats: () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 80 * 1024 ** 3 }),
        log: () => {},
      });

      const statsBefore = await cleanup.computeStorageStats();
      const cacheCat = statsBefore.categories.find((c) => c.key === "cache");
      const otherCat = statsBefore.categories.find((c) => c.key === "other");
      expect(cacheCat?.autoClean).toBe(true);
      expect(cacheCat?.bytes ?? 0).toBeGreaterThanOrEqual("CACHED_TARBALL_PAYLOAD".length);
      expect(otherCat?.autoClean).toBe(false);
      expect(otherCat?.bytes ?? 0).toBeGreaterThanOrEqual("KEEP_TOOL_PAYLOAD".length);

      const result = await cleanup.runCleanup("manual");
      expect(result.cacheEntriesRemoved).toBeGreaterThanOrEqual(1);
      expect(existsSync(cacheNpm)).toBe(false);
      expect(readFileSync(localBin, "utf8")).toBe("KEEP_TOOL_PAYLOAD");
    } finally {
      hob.close();
    }
  });
});

describe("布局迁移与 CLI（layout.ts / layout-cli.ts）", () => {
  it("预存在 local/ 时不误判为 v1 布局，layout-cli --dry-run 正常识别为全新安装", () => {
    const home = makeTmp("hob-layout-local-");
    mkdirSync(join(home, "local", "bin"), { recursive: true });
    writeFileSync(join(home, "local", "bin", "mytool"), "#!/bin/sh\necho hi\n");

    const logs: string[] = [];
    const dry = migrateHome(home, { dryRun: true, log: (line) => logs.push(line) });
    expect(dry.status).toBe("dry-run");
    expect(dry.plan?.moves).toEqual([]);
    expect(logs.some((line) => line.includes("全新安装"))).toBe(true);
    expect(existsSync(join(home, "layout.json"))).toBe(false);

    // 真实通过 layout-cli.ts --dry-run 验证
    const cliPath = join(REPO_ROOT, "server", "src", "layout-cli.ts");
    const cliRes = spawnSync(process.execPath, ["--import", "tsx", cliPath, "--dry-run"], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOB_HOME: home },
      encoding: "utf8",
    });
    expect(cliRes.status).toBe(0);
    expect(cliRes.stdout).toContain("全新安装");
    expect(existsSync(join(home, "local", "bin", "mytool"))).toBe(true);

    // 正式建布局保留 local/
    const created = migrateHome(home, { log: () => {} });
    expect(created.status).toBe("created");
    expect(existsSync(join(home, "layout.json"))).toBe(true);
    expect(readFileSync(join(home, "local", "bin", "mytool"), "utf8")).toContain("echo hi");
  });

  it("v1 老数据与 local/ 共存时迁移与 restoreHome 回滚均保留 local/ 不删", () => {
    const home = makeTmp("hob-layout-v1-");
    mkdirSync(join(home, "local", "bin"), { recursive: true });
    writeFileSync(join(home, "local", "bin", "stay"), "stay-here");
    // 构造最小 v1 根文件
    writeFileSync(join(home, "config.json"), '{"host":"127.0.0.1","port":30148}\n');
    writeFileSync(join(home, "settings.json"), '{"general":{}}\n');

    const migrated = migrateHome(home, { log: () => {} });
    expect(migrated.status).toBe("migrated");
    expect(migrated.backupDir).toBeTruthy();
    expect(existsSync(join(migrated.backupDir!, "local"))).toBe(false);
    expect(readFileSync(join(home, "local", "bin", "stay"), "utf8")).toBe("stay-here");

    // 回滚成 v1 布局：local/ 仍完整保留且核对通过
    const restored = restoreHome(home, { log: () => {} });
    expect(restored.backupDir).toBe(migrated.backupDir);
    expect(existsSync(join(home, "config.json"))).toBe(true);
    expect(readFileSync(join(home, "local", "bin", "stay"), "utf8")).toBe("stay-here");
  });
});

describe("/api/files 与敏感路径拒绝访问 local/（files.ts）", () => {
  it("拒绝 /api/files、/api/files/meta、工作目录软链和 checkSensitivePath 访问 local/ 与自定义工具目录", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      const localTool = join(hob.home, "local", "bin", "secret-cli");
      mkdirSync(dirname(localTool), { recursive: true });
      writeFileSync(localTool, "#!/bin/sh\necho secret\n");

      const res = await app.request(`/api/files?path=${encodeURIComponent(localTool)}`, { headers: { cookie } });
      expect(res.status).toBe(403);
      const meta = await app.request(`/api/files/meta?path=${encodeURIComponent(localTool)}`, { headers: { cookie } });
      expect(meta.status).toBe(403);
      expect(checkSensitivePath(localTool, hob.home)).toBeTruthy();

      // 任务工作目录内软链指向 local/ 同样被 403 拒绝
      const work = join(hob.home, "assistants", "hob", "jobs", "t-loc1", "work");
      mkdirSync(work, { recursive: true });
      const linkPath = join(work, "leak-local");
      symlinkSync(localTool, linkPath);
      const viaLink = await app.request(`/api/files?path=${encodeURIComponent(linkPath)}`, { headers: { cookie } });
      expect(viaLink.status).toBe(403);

      // 自定义 HOB_USER_TOOLS_DIR 位于 HOB_HOME 内时同样拒绝
      const customDir = join(hob.home, "my-tools");
      const customFile = join(customDir, "bin", "custom-cli");
      mkdirSync(dirname(customFile), { recursive: true });
      writeFileSync(customFile, "custom");
      await withSavedEnv(["HOB_USER_TOOLS_DIR"], async () => {
        process.env.HOB_USER_TOOLS_DIR = customDir;
        const customRes = await app.request(`/api/files?path=${encodeURIComponent(customFile)}`, { headers: { cookie } });
        expect(customRes.status).toBe(403);
        expect(checkSensitivePath(customFile, hob.home)).toBeTruthy();
      });
    } finally {
      hob.close();
    }
  });
});

describe("Dockerfile 与 compose.yaml 配置契约", () => {
  it("Dockerfile 预装 python3-venv 与 python3-pip，配置 /data/local 持久化环境且不设 PIP_USER=1 或 HOME=/data", () => {
    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("python3-venv");
    expect(dockerfile).toContain("python3-pip");
    expect(dockerfile).toContain("/data/local");
    expect(dockerfile).toContain("HOB_USER_TOOLS_DIR=/data/local");
    expect(dockerfile).toContain('PATH="/data/local/bin:/data/local/cargo/bin:${PATH}"');
    for (const key of [
      "NPM_CONFIG_PREFIX=/data/local",
      "NPM_CONFIG_CACHE=/data/cache/tools/npm",
      "PYTHONUSERBASE=/data/local",
      "PIP_CACHE_DIR=/data/cache/tools/pip",
      "PIP_BREAK_SYSTEM_PACKAGES=1",
      "UV_TOOL_BIN_DIR=/data/local/bin",
      "UV_TOOL_DIR=/data/local/uv/tools",
      "UV_PYTHON_INSTALL_DIR=/data/local/uv/python",
      "UV_CACHE_DIR=/data/cache/tools/uv",
      "XDG_BIN_HOME=/data/local/bin",
      "GOBIN=/data/local/bin",
      "GOPATH=/data/local/go",
      "CARGO_HOME=/data/local/cargo",
    ]) {
      expect(dockerfile, key).toContain(key);
    }
    expect(dockerfile).not.toMatch(/^\s*(?:ENV\s+.*)?PIP_USER=/m);
    expect(dockerfile).not.toMatch(/^\s*(?:ENV\s+.*)?\bHOME=\/data\b/m);

    const compose = readFileSync(join(REPO_ROOT, "compose.yaml"), "utf8");
    expect(compose).toContain("HOB_USER_TOOLS_DIR");
    expect(compose).toContain("/data/local");
  });
});
