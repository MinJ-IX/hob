// `hob connect`：在用户自己的电脑上配对、保持连接、设成开机启动。连上以后做什么在 agent.ts。
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { redactSensitiveText } from "../../../shared/redact.ts";
import { isPublicAddress } from "../sandbox/public-address.ts";
import { keepConnected, loginEnv } from "./agent.ts";
import { listenForStop, windowsService } from "./windows.ts";
import { bundled, previous, programIn, REPLACED_ITSELF, replaceProgram, sha256, supervise, type ProgramInfo } from "./program.ts";

const run = promisify(execFile);
const LOG_MAX = 5 * 1024 * 1024;

/** 让用户照着输入的写法 */
const windows = process.platform === "win32";
const call = (program?: string) => !program ? "hob connect" : windows ? `node "${program}"` : `node ${program.replace(homedir(), "~")}`;
const ME = call(bundled?.path);
/** Linux 是开机就连；macOS 和 Windows 要等这个用户登录 */
const AUTO = process.platform === "linux" ? "开机自动连接" : "登录后自动连接";

const HELP = `让 Hob 的助手使用这台电脑：执行命令、读写文件。

用法：
  ${ME} <地址> <配对码>
      配对这台电脑并保持连接
  ${ME} [地址]
      使用已保存的配对信息连接；只保存了一个时可以省略地址

配对命令在 Hob 的「设置 → 电脑」中生成，10 分钟内有效，只能使用一次。

选项：
  --folder <文件夹>   限定可以使用的文件夹，可以写多次；与配对信息一起保存。
                      文件工具和命令的起始位置不能超出这些文件夹。
                      命令本身以你的身份运行，不受这一项限制。写 --folder / 取消限定。
  --install           ${AUTO}，并立即在后台运行
  --uninstall         取消${AUTO}，停止后台运行
  --status            查看已保存的配对信息和运行状态
  --version           显示连接程序的版本
  --help              显示帮助信息

配对信息和运行记录保存在 ~/.hob-connect。
`;

export interface Saved { url: string; id: string; token: string; folders?: string[]; /** 上次连上时 Hob 的版本 */ hob?: string }
class UserError extends Error {}

/** 令牌会发到这个地址，所以只连加密的；不加密的只许本机、内网 IP 和 Tailscale */
export function checkAddress(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UserError(`地址无效：${raw}\n请从 Hob 的「设置 → 电脑」中复制完整的命令。`); }
  if (url.username || url.password || url.search || url.hash) throw new UserError("地址中不能包含用户名、密码或参数。");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const near = host === "localhost" || host.endsWith(".ts.net") || host.endsWith(".local") || (isIP(host) > 0 && !isPublicAddress(host));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && near)) throw new UserError("为避免令牌泄露，只能连接 https 地址；http 仅可用于本机、内网 IP 地址、.local 和 Tailscale 域名。");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

const serviceName = (url: string) => `hob-connect-${nameOf(url)}`;
/** 这个 Hob 的配对信息、程序用的名字 */
export const nameOf = (url: string): string => url.replace(/^https?:\/\//, "").replace(/[^A-Za-z0-9.-]+/g, "_");

export class Store {
  readonly dir: string;
  constructor(dir = join(homedir(), ".hob-connect")) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  all(): Saved[] {
    return readdirSync(this.dir).filter((file) => file.endsWith(".json")).sort().map((file) => JSON.parse(readFileSync(join(this.dir, file), "utf8")) as Saved);
  }

  save(saved: Saved): void {
    const file = join(this.dir, `${nameOf(saved.url)}.json`);
    writeFileSync(`${file}.tmp`, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  /** 忘掉这个 Hob，连同替它下载的程序 */
  remove(url: string): void {
    rmSync(join(this.dir, `${nameOf(url)}.json`), { force: true });
    rmSync(join(this.dir, nameOf(url)), { recursive: true, force: true });
  }

  /** 替这个 Hob 放连接程序的地方 */
  program(url: string): string { return programIn(join(this.dir, nameOf(url))); }

  /** 一行一件事；命令是模型写的，里面的控制字符写成转义，免得查看时弄乱终端 */
  log(...fields: string[]): void {
    const file = join(this.dir, "log");
    if (existsSync(file) && statSync(file).size > LOG_MAX) renameSync(file, `${file}.1`);
    const line = fields.map((field) => redactSensitiveText(String(field).slice(0, 4000), [], true).replace(/\p{Cc}/gu, (char) => JSON.stringify(char).slice(1, -1).replace("\u007f", "\\u007f")));
    appendFileSync(file, `${[new Date().toLocaleString("sv-SE"), ...line].join("\t")}\n`, { mode: 0o600 });
  }
}

async function pair(url: string, code: string, version: string): Promise<{ id: string; token: string }> {
  let response: Response;
  try {
    response = await fetch(`${url}/api/computers/pair`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ code, hostname: hostname(), platform: process.platform, version }) });
  } catch (error) {
    const cause = (error as Error).cause;
    throw new UserError(`无法连接到 ${url}：${cause instanceof Error && cause.message ? cause.message : (error as Error).message}`);
  }
  const reply = await response.json().catch(() => ({})) as { id?: unknown; token?: unknown; error?: unknown };
  if (!response.ok) throw new UserError(`配对失败：${typeof reply.error === "string" ? reply.error : `HTTP ${response.status}`}`);
  if (typeof reply.id !== "string" || typeof reply.token !== "string" || !/^[\x21-\x7e]+$/.test(reply.token)) throw new UserError(`配对失败：${url} 不是 Hob 的地址，或者版本过旧。`);
  return { id: reply.id, token: reply.token };
}

function checkFolders(folders: string[]): string[] | undefined {
  if (folders.includes("/")) return undefined;
  const real = folders.map((folder) => {
    const path = resolve(folder);
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new UserError(`文件夹不存在：${path}`);
    return realpathSync.native(path);
  });
  return [...new Set(real)];
}

export interface Service {
  /** 记在哪里 */
  where: string;
  text: string;
  installed(): Promise<boolean>;
  save(): Promise<void>;
  erase(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  running(): Promise<boolean>;
}
const inFile = (file: string, text: string) => ({
  where: file, text,
  installed: async () => existsSync(file),
  save: async () => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); },
  erase: async () => { rmSync(file, { force: true }); },
});

/** 开机启动：Linux 用 systemd 的用户服务，macOS 用 launchd，Windows 用注册表的启动项。program 是打成一个文件的那种放在哪 */
export function service(url: string, program?: string, home = homedir()): Service {
  const name = serviceName(url);
  const command = [process.execPath, ...(program ? [program] : [fileURLToPath(new URL("../../../bin/hob.mjs", import.meta.url)), "connect"]), url, "--background"];
  if (windows) return windowsService(name, command);
  if (process.platform === "darwin") {
    const label = `com.hob.${name}`, file = join(home, "Library/LaunchAgents", `${label}.plist`), domain = `gui/${userInfo().uid}`;
    const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return {
      // 正常退出（已移除、被另一个顶掉）不再起来，意外退出才重来；命令留在后台的程序不跟着它结束
      ...inFile(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${command.map((part) => `<string>${xml(part)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>
`),
      start: async () => { await run("launchctl", ["bootout", `${domain}/${label}`]).catch(() => {}); await run("launchctl", ["bootstrap", domain, file]); },
      stop: async () => { await run("launchctl", ["bootout", `${domain}/${label}`]); },
      running: async () => /\bstate = running\b/.test((await run("launchctl", ["print", `${domain}/${label}`]).catch(() => ({ stdout: "" }))).stdout),
    };
  }
  const unit = `${name}.service`, file = join(home, ".config/systemd/user", unit);
  const quoted = (part: string) => `"${part.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
  const systemctl = (...args: string[]) => run("systemctl", ["--user", ...args]);
  return {
    ...inFile(file, `[Unit]
Description=Hob connect
After=network-online.target

[Service]
ExecStart=${command.map(quoted).join(" ")}
Restart=on-failure
RestartSec=5
KillMode=process

[Install]
WantedBy=default.target
`),
    start: async () => { await systemctl("daemon-reload"); await systemctl("enable", unit); await systemctl("restart", unit); await run("loginctl", ["enable-linger"]).catch(() => {}); },
    stop: async () => { await systemctl("disable", "--now", unit); },
    running: async () => (await systemctl("is-active", unit).catch(() => ({ stdout: "" }))).stdout.trim() === "active",
  };
}

const detail = (error: unknown) => ((error as { stderr?: string }).stderr?.trim() || (error instanceof Error ? error.message : String(error)));

export async function runConnect(args: string[], io: { out: (text: string) => void; err: (text: string) => void; store?: Store; signal: AbortSignal }): Promise<number> {
  try { return await connect(args, io); }
  catch (error) {
    if (!(error instanceof UserError)) throw error;
    io.err(`${error.message}\n`);
    // 开机启动的那一份：再起一次也是一样的结果
    return args.includes("--background") ? 0 : 1;
  }
}

async function connect(args: string[], { out, err, store = new Store(), signal }: Parameters<typeof runConnect>[1]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { folder: { type: "string", multiple: true }, install: { type: "boolean" }, uninstall: { type: "boolean" }, status: { type: "boolean" }, version: { type: "boolean" }, /** 下面三个是程序自己带上的，帮助里不写：开机启动的那一份；实际工作的那个进程；换过、起不来的那一份 */ background: { type: "boolean" }, worker: { type: "boolean" }, skip: { type: "string" }, help: { type: "boolean", short: "h" } } });
  } catch (error) { throw new UserError(`参数无效：${detail(error)}\n运行 ${ME} --help 查看用法。`); }
  const { values, positionals: [address, code, ...extra] } = parsed;
  if (values.help) { out(HELP); return 0; }
  const version = bundled?.version ?? (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  if (values.version) { out(`${version}\n`); return 0; }
  if (extra.length) throw new UserError(`参数过多。运行 ${ME} --help 查看用法。`);
  if (!["linux", "darwin", "win32"].includes(process.platform)) throw new UserError("连接程序可以在 Linux、macOS 和 Windows 上运行。");

  if (values.status) {
    const all = store.all();
    if (!all.length) out("尚未配对。请在 Hob 的「设置 → 电脑」中生成配对命令。\n");
    for (const { url, id, folders, hob } of all) {
      const background = service(url, bundled && store.program(url));
      out(`${url}（${id}）\n  可用文件夹：${folders?.join("、") ?? "不限"}\n  ${AUTO}：${!await background.installed() ? "未开启" : `${await background.running() ? "已开启，正在运行" : "已开启，当前未运行"}（${background.where}）`}\n`);
      if (!bundled && hob && hob !== version) out(`  版本：这里是 ${version}，Hob 是 ${hob}。更新：npm install -g hob-bot@${hob}\n`);
    }
    if (all.length) out(`运行记录：${join(store.dir, "log")}\n`);
    return 0;
  }

  const url = address === undefined ? undefined : checkAddress(address);
  const folders = values.folder && checkFolders(values.folder);
  let saved: Saved | undefined;
  if (url && code) {
    saved = { url, ...await pair(url, code, version), ...(folders ? { folders } : {}) };
    store.save(saved);
    out(`已配对，这台电脑在 Hob 中的名称是 ${saved.id}。\n`);
  } else {
    const all = store.all();
    // 放在某个 Hob 的目录里的那一份，不写地址就是连它
    const mine = bundled && all.find((item) => store.program(item.url) === bundled!.path);
    saved = url ? all.find((item) => item.url === url) : mine ?? all[0];
    if (!saved) throw new UserError(url ? `尚未与 ${url} 配对。请在 Hob 的「设置 → 电脑」中生成配对命令。` : "尚未配对。请在 Hob 的「设置 → 电脑」中生成配对命令。");
    if (!url && !mine && all.length > 1) throw new UserError(`已与多个 Hob 配对，请指定地址：\n${all.map((item) => `  ${ME} ${item.url}`).join("\n")}`);
    if (values.folder) { const { folders: _, ...rest } = saved; saved = { ...rest, ...(folders ? { folders } : {}) }; store.save(saved); }
  }

  const program = bundled && store.program(saved.url), background = service(saved.url, program);
  if (values.uninstall) {
    if (!await background.installed()) { out(`未开启${AUTO}。\n`); return 0; }
    await background.stop().catch((error: unknown) => err(`停止后台运行失败：${detail(error)}\n`));
    await background.erase();
    out(`已取消${AUTO}。配对信息仍然保留；不再使用这台电脑时，请在 Hob 的「设置 → 电脑」中移除。\n`);
    return 0;
  }
  // 换成这个 Hob 自己的那一份：以后更新的是它，开机启动的也是它。没有重新配对就不盖，它可能已经更新过
  const placed = Boolean(program && program !== bundled!.path && (code || !existsSync(program)));
  if (program && placed) {
    mkdirSync(dirname(program), { recursive: true, mode: 0o700 });
    copyFileSync(bundled!.path, `${program}.tmp`);
    renameSync(`${program}.tmp`, program);
    rmSync(previous(program), { force: true });
  }
  if (values.install) {
    // npx 下载的在它自己的缓存里，随时会被清掉
    if (/[\\/]_npx[\\/]/.test(import.meta.url)) throw new UserError(`${AUTO}需要先安装 Hob：\n  npm install -g hob-bot\n  hob connect ${saved.url} --install`);
    try { await background.save(); await background.start(); }
    catch (error) {
      await background.erase();
      throw new UserError(`无法开启${AUTO}：${detail(error)}${process.platform === "linux" ? "\n这项功能需要 systemd。在 WSL 中，请在 /etc/wsl.conf 的 [boot] 下设置 systemd=true，再重新启动 WSL。" : ""}`);
    }
    out(`已开启${AUTO}，正在后台运行。\n运行记录：${join(store.dir, "log")}\n`);
    return 0;
  }

  // 再连一份会把后台那份顶掉，关掉这个窗口以后电脑就离线了
  if (!values.background && !values.worker && await background.installed() && await background.running()) {
    const changed = Boolean(code || values.folder || placed);
    if (changed) { await background.save(); await background.start(); }
    out(`${changed ? "新的设置已生效，" : ""}这台电脑正在后台连接 ${saved.url}，无需重复运行。停止后台运行：${call(program)} ${saved.url} --uninstall\n`);
    return 0;
  }
  if (windows && values.background && !values.worker) {
    const halt = new AbortController();
    listenForStop(serviceName(saved.url), () => halt.abort("SIGTERM"));
    signal = AbortSignal.any([signal, halt.signal]);
  }
  if (program && !values.worker) return supervise(program, [saved.url], Boolean(values.background), signal);

  out(`正在连接 ${saved.url}，按 Ctrl+C 退出。助手执行的命令以你的身份运行${saved.folders ? `，文件工具仅可使用：${saved.folders.join("、")}` : ""}。\n`);
  const { url: target, token } = saved;
  let last = "";
  const say = (message: string) => {
    // 一直连不上时，同样的话只说一次
    if (message === last) return;
    last = message;
    out(`${new Date().toLocaleTimeString("sv-SE")}  ${message}\n`);
    store.log("连接", target, message);
  };

  const mine = program && sha256(readFileSync(program)), tried = new Set([mine, values.skip]);
  let replaced = false;
  const swap = new AbortController(), over = AbortSignal.any([signal, swap.signal]);
  const onHob = ({ version: at, sha256: hash }: ProgramInfo, busy: () => boolean) => {
    const known = store.all().find((item) => item.url === target);
    // 令牌不一样就是刚重新配对过，不能拿旧的盖上去
    if (known?.token === token && known.hob !== at) store.save({ ...known, hob: at });
    if (!program) { if (at !== version) store.log("更新", target, `连接程序是 ${version}，Hob 是 ${at}。更新：npm install -g hob-bot@${at}`); return; }
    rmSync(previous(program), { force: true });
    if (!hash || tried.has(hash)) return;
    tried.add(hash);
    // 换的时候要断开重连，等手上的命令做完
    const idle = async () => { while (busy()) await sleep(1000, undefined, { signal: over }); };
    void idle().then(() => replaceProgram(program, target, { version: at, sha256: hash }, over)).then(idle).then(
      () => { replaced = true; say(`连接程序已更新到 ${at}，正在重新连接`); swap.abort(); },
      (error: unknown) => { if (!over.aborted) store.log("更新", target, `没有更新到 ${at}，继续使用 ${version}：${detail(error)}`); },
    );
  };

  const ended = await keepConnected({
    url: target, token, version, folders: saved.folders, env: await loginEnv(), engineDir: join(store.dir, "engine"),
    // 不放在这个 Hob 自己的目录里：那里在移除电脑时会整个删掉，应用的数据要留着
    dataDir: join(store.dir, "data", nameOf(target)),
    log: (assistant, cwd, what) => store.log(assistant || "-", cwd || "-", what),
    ...(program ? { program } : {}), onHob, say,
  }, over);
  if (replaced) return REPLACED_ITSELF;
  out(`${ended.why}\n`);
  store.log("连接", target, ended.why);
  // 令牌已经作废：配对信息和开机启动项都没用了，留着每次开机还会再试
  if (ended.removed) { store.remove(target); await background.erase(); }
  // 已移除、被顶掉也按正常结束算，不然开机启动那边会反复重来
  return 0;
}

/** 命令行入口，bin/hob.mjs 和打成一个文件的那种（connect-file.ts）共用：一直运行，不碰数据目录 */
export async function connectMain(args: string[]): Promise<never> {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => { if (stop.signal.aborted) process.exit(1); stop.abort(name); });
  // 实际工作的那个进程：看着它的说停，或者自己没了
  process.on("disconnect", () => { if (!stop.signal.aborted) stop.abort("SIGTERM"); });
  process.on("uncaughtException", (error) => console.error(error));
  process.exit(await runConnect(args, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text), signal: stop.signal }).catch((error: unknown) => { console.error(error); return 1; }));
}
