// Hob 和一块屏幕之间的长连接：Hob 把自己那份连接程序推进来，WS /link/<屏幕> 在那块屏幕的环境里起
// `node <程序> --serve`，两头只搬字节，上面跑什么由 Hob 那份程序定，版本永远和 Hob 一致。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createWebSocketStream } from "ws";

export const LINK_PROGRAM_MAX = 64 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const PING_MS = 30_000;
const KILL_MS = 3_000;

/** 推进来的程序放在哪；没有就是 null */
export function linkProgram(runtimeDir, sha256) {
  if (!SHA256.test(sha256 || "")) return null;
  const file = path.join(runtimeDir, `connect-${sha256}.mjs`);
  return fs.existsSync(file) ? file : null;
}

/** PUT /api/link-program：核对过才换上，旧的删掉 */
export async function saveLinkProgram(req, runtimeDir) {
  const sha256 = String(req.headers["x-hob-sha256"] || "");
  const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
  if (!SHA256.test(sha256)) throw fail(400, "bad_request", "缺少 x-hob-sha256 请求头");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const draft = path.join(runtimeDir, `connect-${crypto.randomUUID()}.tmp`);
  const hash = crypto.createHash("sha256");
  let size = 0;
  const out = await fs.promises.open(draft, "wx", 0o600);
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > LINK_PROGRAM_MAX) throw fail(413, "too_large", "程序超过 64 MB");
      hash.update(chunk);
      await out.write(chunk);
    }
    if (hash.digest("hex") !== sha256) throw fail(400, "bad_hash", "收到的内容和 sha256 不一致");
    fs.renameSync(draft, path.join(runtimeDir, `connect-${sha256}.mjs`));
  } finally {
    await out.close();
    fs.rmSync(draft, { force: true });
  }
  for (const name of fs.readdirSync(runtimeDir)) {
    if (/^connect-[a-f0-9]{64}\.mjs$/.test(name) && name !== `connect-${sha256}.mjs`) fs.rmSync(path.join(runtimeDir, name), { force: true });
  }
}

/**
 * 把一条 WebSocket 接到新起的连接程序上。返回 stop：关掉两头，进程和它起的命令一起结束，结束了才 resolve。
 */
export function runLink(ws, program, env, { onClose } = {}) {
  const child = spawn(process.execPath, [program, "--serve"], { cwd: env.HOME && fs.existsSync(env.HOME) ? env.HOME : "/", env, detached: true, stdio: ["pipe", "pipe", "inherit"] });
  const stream = createWebSocketStream(ws);
  let late;
  const exited = new Promise((resolve) => {
    child.on("error", resolve);
    child.on("exit", resolve);
  }).then(() => clearTimeout(late));
  let stopping = false;
  const stop = () => {
    if (!stopping) {
      stopping = true;
      ws.terminate();
      // 标准输入一关，它自己停掉起过的命令再退出（那些各在自己的进程组里，从外面杀不到）
      child.stdin.end();
      late = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, KILL_MS);
    }
    return exited;
  };
  stream.on("error", () => {});
  child.stdin.on("error", () => {});
  stream.pipe(child.stdin, { end: false });
  child.stdout.pipe(stream);
  // Hob 那头断网时收不到关闭，靠 ping 发现
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, PING_MS);
  ws.on("pong", () => { alive = true; });
  ws.on("close", () => { clearInterval(ping); void stop(); onClose?.(); });
  void exited.then(() => ws.close());
  stop.exited = exited;
  return stop;
}
