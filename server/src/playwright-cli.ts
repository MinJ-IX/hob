import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sandboxFor } from "./sandbox/index.ts";

/** 用 npx 或装进别的项目时，依赖不在 Hob 自己的目录下面，所以问 Node 它在哪，不写死路径。 */
export const PLAYWRIGHT_DIR = dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
export const PLAYWRIGHT_CLI_DIR = join(PLAYWRIGHT_DIR, "lib/tools/cli-client");
const PLAYWRIGHT_CLI_MODULE = join(PLAYWRIGHT_CLI_DIR, "program.js");

const PLAYWRIGHT_ACTION_TIMEOUT_MS = 3_000;
const PLAYWRIGHT_NAVIGATION_TIMEOUT_MS = 30_000;

export function filterPlaywrightSnapshot(snapshot: string, viewport: { width: number; height: number }, keepBoxes = false): { snapshot: string; outside: number } {
  const lines = snapshot.split("\n");
  const nodes: Array<{ line: number; indent: number; parent?: number; children: number[]; visible: boolean; keep: boolean; box?: [number, number, number, number] }> = [];
  const stack: number[] = [];
  const owners: Array<number | undefined> = [];
  for (let line = 0; line < lines.length; line++) {
    const match = /^(\s*)- .*?\[ref=([^\]]+)\](?: .*?\[box=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\])?/.exec(lines[line]);
    const indent = lines[line].match(/^\s*/)?.[0].length ?? 0;
    if (match) {
      while (stack.length && nodes[stack.at(-1)!].indent >= indent) stack.pop();
      const box = match[3] === undefined ? undefined : [Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])] as [number, number, number, number];
      const visible = !box || (box[0] < viewport.width && box[0] + box[2] > 0 && box[1] < viewport.height && box[1] + box[3] > 0);
      const index = nodes.push({ line, indent, ...(stack.length ? { parent: stack.at(-1) } : {}), children: [], visible, keep: false, ...(box ? { box } : {}) }) - 1;
      if (stack.length) nodes[stack.at(-1)!].children.push(index);
      stack.push(index);
      owners[line] = index;
    } else {
      while (stack.length && nodes[stack.at(-1)!].indent >= indent) stack.pop();
      owners[line] = stack.at(-1);
    }
  }
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index];
    node.keep = node.visible || node.keep;
    if (node.keep && node.parent !== undefined) nodes[node.parent].keep = true;
  }
  const kept = lines.filter((_, line) => {
    const owner = owners[line];
    return owner === undefined || nodes[owner].keep;
  }).map((line) => keepBoxes ? line : line.replace(/ \[box=[^\]]*\]/, ""));
  return { snapshot: kept.join("\n"), outside: nodes.filter((node) => node.box && !node.visible).length };
}

export function wrapPlaywrightCode(code: string): string {
  return "async page => { const previousActionTimeout = page._timeoutSettings.defaultTimeout(); const previousNavigationTimeout = page._timeoutSettings.defaultNavigationTimeout(); page.setDefaultTimeout(3000); page.setDefaultNavigationTimeout(30000); try { return await (" + code + ")(page); } finally { page.setDefaultTimeout(previousActionTimeout); page.setDefaultNavigationTimeout(previousNavigationTimeout); } }";
}

export function formatPlaywrightSnapshotNotice(outside: number): string {
  return `视口外还有 ${outside} 个元素；要看完整页面请运行 \`snapshot --full\`，或滚动后再次 snapshot。`;
}

/**
 * Hob's engine prepends its bin directory to every shell's PATH. Keep one
 * launcher there so commands in the assistant, a job, or a script all use the
 * same Playwright CLI implementation.
 *
 * Hob closes the CLI daemon when the Hob session that opened it is released
 * (turn ended and the conversation session idle, settings or plugins changed,
 * job finished); the browser on the cloud desktop stays. The next Hob session
 * gets a new session name, so its first command finds no daemon. The launcher
 * attaches to the screen's browser first (same tab, nothing navigated) and
 * then runs the command.
 */
export function ensurePlaywrightCli(engineDir: string): void {
  const binDir = join(engineDir, "bin");
  const target = join(binDir, "playwright-cli");
  const moduleUrl = pathToFileURL(PLAYWRIGHT_CLI_MODULE).href;
  const parserUrl = pathToFileURL(join(PLAYWRIGHT_CLI_DIR, "minimist.js")).href;
  const registryUrl = pathToFileURL(join(PLAYWRIGHT_CLI_DIR, "registry.js")).href;
  const sessionUrl = pathToFileURL(join(PLAYWRIGHT_CLI_DIR, "session.js")).href;
  const helpPath = join(PLAYWRIGHT_CLI_DIR, "help.json");
  const snapshotFilterSource = filterPlaywrightSnapshot.toString();
  const timeoutWrapperSource = wrapPlaywrightCode.toString();
  const snapshotNoticeSource = formatPlaywrightSnapshotNotice.toString();
  const source = `#!/usr/bin/env node
;(async () => {
const command = process.argv[2];
const metadataOnly = ["--version", "-v", "--help", "-h"].includes(command);
const timingEnabled = process.env.HOB_PW_TIMING === "1";
const timingStartedAt = Date.now();
const timing = (label, startedAt = timingStartedAt) => { if (timingEnabled) console.error("[HOB_PW_TIMING] " + label + " " + (Date.now() - startedAt) + "ms"); };
timing("first-line");
const endpoint = process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT;
const headers = process.env.PLAYWRIGHT_MCP_CDP_HEADERS;
// Playwright ignores XDG_CACHE_HOME on macOS. Keep discovery and cleanup in this session's registry.
const cacheDir = process.env.HOB_PLAYWRIGHT_CACHE_HOME;
if (cacheDir) {
  process.env.XDG_CACHE_HOME = cacheDir;
  process.env.PWTEST_DAEMON_SESSION_DIR = (await import("node:path")).join(cacheDir, "ms-playwright", "daemon");
} else delete process.env.PWTEST_DAEMON_SESSION_DIR;
if (!metadataOnly) {
  process.env.PLAYWRIGHT_MCP_TIMEOUT_ACTION = "${PLAYWRIGHT_ACTION_TIMEOUT_MS}";
  process.env.PLAYWRIGHT_MCP_TIMEOUT_NAVIGATION = "${PLAYWRIGHT_NAVIGATION_TIMEOUT_MS}";
  process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE = "0";
}
if (!metadataOnly && (!endpoint || !headers)) {
  console.error("云桌面没有开启。");
  process.exit(1);
}
const [{ minimist }, { existsSync, readFileSync, readdirSync, statSync, writeFileSync }, { join }, { program }] = await Promise.all([import(${JSON.stringify(parserUrl)}), import("node:fs"), import("node:path"), import(${JSON.stringify(moduleUrl)})]);
timing("imports");
const filterPlaywrightSnapshot = ${snapshotFilterSource};
const wrapPlaywrightCode = ${timeoutWrapperSource};
const formatPlaywrightSnapshotNotice = ${snapshotNoticeSource};
const help = JSON.parse(readFileSync(${JSON.stringify(helpPath)}, "utf8"));
const args = minimist(process.argv.slice(2), { boolean: [...help.booleanOptions, "all", "full", "g", "help", "json", "raw", "version"], string: ["_"] });
if (args._?.[0] === "kill-all" && !args.help && !args.h && !args.version && !args.v) {
  console.error("kill-all 会终止其他浏览器会话；关闭本会话请用 close 或 close-all。");
  process.exit(1);
}
const exit = process.exit.bind(process);
const exitToken = Symbol("hob-exit");
const snapshotCommand = args._?.[0] === "snapshot";
const runCodeCommand = args._?.[0] === "run-code" && typeof args._?.[1] === "string";
const snapshotFull = snapshotCommand && args.full === true;
const userBoxes = process.argv.includes("--boxes");
const commandArgv = snapshotCommand
  ? process.argv.filter((arg) => arg !== "--full").concat(!snapshotFull && !userBoxes ? ["--boxes"] : [])
  : runCodeCommand
    ? process.argv.map((arg, index) => index >= 3 && arg === args._[1] ? wrapPlaywrightCode(arg) : arg)
    : process.argv;
let snapshotViewport;
let snapshotOutside = 0;
let exitCode;
let inProgram = false;
let flush = async () => {};
if (!metadataOnly) {
  let relay;
  const url = new URL(endpoint);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  const colon = headers.indexOf(":");
  relay = { url, headers: { [headers.slice(0, colon).trim()]: headers.slice(colon + 1).trim() } };
  // Hob 填进页面的密码只留在 Hob 进程里：命令的输出和它写进 .playwright-cli 的快照文件先送回 Hob 抹掉密码，再给模型
  const startedAt = Date.now();
  const chunks = [];
  let buffer = chunks;
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { buffer.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; };
  let flushing;
  const snapshotNotice = () => formatPlaywrightSnapshotNotice(snapshotOutside);
  const transformSnapshotText = (value) => {
    if (snapshotFull || !snapshotViewport) return value;
    const result = filterPlaywrightSnapshot(value, snapshotViewport, userBoxes);
    snapshotOutside = Math.max(snapshotOutside, result.outside);
    return result.snapshot + "\\n\\n" + snapshotNotice();
  };
  const transformSnapshotFile = (value) => {
    if (!snapshotViewport || snapshotFull) return value;
    const result = filterPlaywrightSnapshot(value, snapshotViewport, userBoxes);
    snapshotOutside = Math.max(snapshotOutside, result.outside);
    return result.snapshot + "\\n\\n" + snapshotNotice() + "\\n";
  };
  flush = () => (flushing ??= (async () => {
    const flushStartedAt = Date.now();
    timing("flush-start");
    process.stdout.write = write;
    let text = chunks.join("");
    try {
      const dir = join(process.cwd(), ".playwright-cli");
      const files = existsSync(dir)
        ? readdirSync(dir).filter((name) => !name.startsWith("._") && /\\.(ya?ml|md|json)$/.test(name)).map((name) => join(dir, name)).filter((path) => { try { const st = statSync(path); return st.isFile() && st.mtimeMs >= startedAt; } catch { return false; } })
        : [];
      let contents = files.map((path) => readFileSync(path, "utf8"));
      if (!text && !contents.length) return;
      if (snapshotCommand && !snapshotFull) {
        text = transformSnapshotText(text);
        contents = contents.map(transformSnapshotFile);
        if (text && !text.includes("视口外还有")) text += "\\n\\n" + snapshotNotice() + "\\n";
      }
      if (!snapshotCommand && /Timeout(?:Error| \\d+ms)/i.test(text)) text += "\\n目标可能已经变化，请先 snapshot，再使用新快照里的 ref 重试。\\n";
      const response = await fetch(relay.url, { method: "POST", headers: { ...relay.headers, "content-type": "application/json" }, body: JSON.stringify({ texts: [text, ...contents] }), signal: AbortSignal.timeout(10_000) });
      timing("flush-relay", flushStartedAt);
      if (!response.ok) throw new Error(await response.text());
      const result = (await response.json()).texts ?? [];
      if (typeof result[0] === "string") text = result[0];
      files.forEach((path, index) => { if (typeof result[index + 1] === "string" && result[index + 1] !== contents[index]) writeFileSync(path, result[index + 1]); });
    } catch {
      // 转发入口不在了（会话已结束）：照原样输出
    }
    if (text) write(text);
    timing("flush-end", flushStartedAt);
  })());
  process.exit = (code) => {
    exitCode = code ?? process.exitCode ?? 0;
    // playwright 默认 process.exit 不会返回：抛内部标记立刻打断后续执行，等 flush 完成再真正退出
    if (inProgram) throw { [exitToken]: true };
    void flush().finally(() => exit(exitCode));
  };
  process.on("beforeExit", () => { if (!flushing) void flush(); });
  // exit 在 program 的回调里（不在 await 链上）被调用时，抛出的标记到不了下面的 catch：在这里接住，照样 flush 再退出
  const exitFromCallback = (error) => {
    if (error && typeof error === "object" && exitToken in error) { void flush().finally(() => exit(exitCode)); return; }
    throw error;
  };
  process.on("uncaughtException", exitFromCallback);
  process.on("unhandledRejection", exitFromCallback);

  // Hob 在会话结束时关掉这个会话的浏览器命令守护进程，云桌面里的标签页照旧开着；新会话换了会话名，第一条命令找不到守护进程。
  // 这时先 attach 到这块屏幕的浏览器（接上当前的标签页，不新开也不导航），再执行原来的命令。
  // open、attach、close、list 这些自己处理没开的情况；只看帮助、版本的也不要浏览器。
  const name = args._?.[0];
  const noBrowser = ["open", "attach", "close", "close-all", "delete-data", "detach", "kill-all", "install", "install-browser", "list", "show"];
  const needsBrowser = !args.help && !args.h && !args.version && !args.v && Object.hasOwn(help.commands, name) && (!noBrowser.includes(name) || (name === "show" && args.annotate));
  const sessionName = args.session ?? args.s ?? process.env.PLAYWRIGHT_CLI_SESSION ?? "default";
  let attached = false;
  if (needsBrowser) {
    let open = true;
    try {
      const [{ Registry, createClientInfo }, { Session }] = await Promise.all([import(${JSON.stringify(registryUrl)}), import(${JSON.stringify(sessionUrl)})]);
      const registry = await Registry.load();
      const entry = registry.entry(createClientInfo(), sessionName);
      open = entry ? await new Session(entry).canConnect() : false;
    } catch {
      // 查不了会话表就照原样执行，命令自己会说浏览器没开
    }
    if (!open) {
      try {
        const statusUrl = new URL(endpoint);
        statusUrl.protocol = statusUrl.protocol === "wss:" ? "https:" : "http:";
        const status = await fetch(statusUrl, { headers: relay.headers, signal: AbortSignal.timeout(5_000) });
        if (!status.ok) {
          console.error(await status.text());
          exit(1);
        }
      } catch (error) {
        if (error instanceof Error && /当前会话已切换云桌面屏幕/.test(error.message)) throw error;
        // 连接失败留给 attach 报出更具体的浏览器错误。
      }
      const attachOutput = [];
      const argv = process.argv;
      process.argv = [argv[0], argv[1], ...(args.session !== undefined ? [\`--session=\${args.session}\`] : args.s !== undefined ? [\`-s=\${args.s}\`] : []), "attach", \`--cdp=\${endpoint}\`];
      const exitCodeBefore = exitCode;
      buffer = attachOutput;
      inProgram = true;
      let failure;
      try {
        await program();
      } catch (error) {
        if (!error || typeof error !== "object" || !(exitToken in error)) failure = error;
      } finally {
        inProgram = false;
        buffer = chunks;
        process.argv = argv;
      }
      if (failure || exitCode !== exitCodeBefore) {
        // 接不上（云桌面连不上、别的任务在用）就说原因，原来的命令不跑；休眠屏由转发入口自动唤醒
        chunks.push(\`浏览器会话不在了，接上云桌面的浏览器失败：\${failure ? failure.message : attachOutput.join("")}\`.trim() + "\\n");
        await flush();
        exit(1);
      }
      attached = true;
    }
  }
  if (attached) console.error("已接上云桌面里当前的标签页；之前快照里的 ref 可能对不上，对不上就先 snapshot。");
process.argv = commandArgv;
if (snapshotCommand && !snapshotFull) {
  const viewportOutput = [];
  const viewportArgv = process.argv;
  const viewportExitCode = exitCode;
  let viewportFailure;
  buffer = viewportOutput;
  process.argv = [viewportArgv[0], viewportArgv[1], "-s=" + (args.session ?? args.s ?? process.env.PLAYWRIGHT_CLI_SESSION ?? "default"), "--raw", "run-code", "async page => page['evaluate'](() => ({ width: window.innerWidth, height: window.innerHeight }))"];
  inProgram = true;
  try {
    await program();
  } catch (error) {
    if (!error || typeof error !== "object" || !(exitToken in error)) viewportFailure = error;
  } finally {
    inProgram = false;
    buffer = chunks;
    process.argv = viewportArgv;
  }
  if (!viewportFailure && exitCode === viewportExitCode) {
    try { snapshotViewport = JSON.parse(viewportOutput.join("").trim()); } catch { /* 保留完整快照，避免丢结果 */ }
  }
}
}
const timingCommandStartedAt = Date.now();
timing("daemon-command-start", timingCommandStartedAt);
inProgram = true;
try {
  await program();
} catch (error) {
  if (!error || typeof error !== "object" || !(exitToken in error)) {
    inProgram = false;
    await flush();
    throw error;
  }
} finally {
  inProgram = false;
  timing("daemon-command-end", timingCommandStartedAt);
}
await flush();
if (exitCode !== undefined) exit(exitCode);
})();
`;
  mkdirSync(binDir, { recursive: true });
  if (!existsSync(target) || readFileSync(target, "utf8") !== source) writeFileSync(target, source, { mode: 0o755 });
  chmodSync(target, 0o755);
}

/** Close only this Hob session's CLI daemons, including named sessions from other working directories. */
export async function closePlaywrightSessions(home: string, cacheDir: string): Promise<void> {
  const sandbox = sandboxFor(home);
  const daemonDir = join(cacheDir, "ms-playwright", "daemon");
  if (existsSync(daemonDir)) {
    const registry = join(PLAYWRIGHT_CLI_DIR, "registry.js");
    const session = join(PLAYWRIGHT_CLI_DIR, "session.js");
    const source = `const { Registry } = require(${JSON.stringify(registry)}); const { Session } = require(${JSON.stringify(session)}); (async () => { for (const entries of (await Registry.load()).entryMap().values()) for (const entry of entries) await new Session(entry).stop(); })().catch(error => { console.error(error); process.exitCode = 1; });`;
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: cacheDir, PWTEST_DAEMON_SESSION_DIR: daemonDir };
    for (const key of ["HOB_DESKTOP_TOKEN", "HOB_DESKTOP_TOKEN_FILE", "HOB_DESKTOP_URL"]) delete env[key];
    await new Promise<void>((resolve, reject) => {
      const child = sandbox.spawn(process.execPath, ["-e", source], { cwd: home, env });
      let error = "";
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => { error += String(chunk); });
      const timer = setTimeout(() => child.kill("SIGTERM"), 10_000);
      child.once("error", (cause) => { clearTimeout(timer); reject(cause); });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(error.trim() || `浏览器命令会话退出：${signal ?? code}`));
      });
    });
  }
  if (sandbox.kind === "container") await sandbox.remove(cacheDir);
  else rmSync(cacheDir, { recursive: true, force: true });
}
