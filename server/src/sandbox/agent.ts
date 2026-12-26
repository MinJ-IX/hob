// 在沙箱容器里跑的那一头：替 Hob 起进程、连端口、开端口、执行模型的文件工具（怎么做在 serve.ts）。
// 容器没有网卡，唯一的出路是只读挂进来的一个目录里的两个 unix socket：agent.sock 接 Hob，egress.sock 上网。
// 总是由这里往外连；外面的服务从不去连容器里的东西，用户的程序骗不到它。
// 直接用 node 跑 TypeScript（去类型），所以只用能直接去掉的写法。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { http2Server, serve } from "./serve.ts";
import { EGRESS_PORT, SANDBOX_RUN_DIR } from "./wire.ts";

const runDir = process.env.HOB_SANDBOX_RUN_DIR ?? SANDBOX_RUN_DIR;
/** 测试里没有单独的网络，换个回环地址免得和 Hob 抢同一个端口 */
const LOOPBACK = process.env.HOB_SANDBOX_LOOPBACK ?? "127.0.0.1";
const PROXY = `http://127.0.0.1:${process.env.HOB_SANDBOX_EGRESS_PORT ?? EGRESS_PORT}`;
/** 沙箱里固定的上网设置：命令自己带的代理设置在这里没有意义，一律盖掉。 */
const FORCED_ENV = {
  HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, ALL_PROXY: PROXY, http_proxy: PROXY, https_proxy: PROXY, all_proxy: PROXY,
  NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1",
};
/** Node 每次用代理都会打一行「实验功能」，会混进命令的报错里 */
const QUIET = "--disable-warning=UNDICI-EHPA";
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HOB_SANDBOX_")));

const oomKills = () => {
  try { return Number(/^oom_kill (\d+)/m.exec(readFileSync("/sys/fs/cgroup/memory.events", "utf8"))?.[1] ?? 0); } catch { return 0; }
};

/** 内存不够时先结束这个进程，不要结束 agent */
function sacrifice(pid: number | undefined): void {
  if (pid) try { writeFileSync(`/proc/${pid}/oom_score_adj`, "500"); } catch { /* 已经退出 */ }
}

process.on("uncaughtException", (error) => console.error(error));

// 上网：每条连接原样接到 egress.sock，规矩都在外面那头
createServer((socket) => {
  const out = connect(join(runDir, "egress.sock"));
  socket.pipe(out).pipe(socket);
  socket.on("error", () => out.destroy());
  out.on("error", () => socket.destroy());
  socket.on("close", () => out.destroy());
  out.on("close", () => socket.destroySoon()); // 对面先关时，手上的还没送完
}).listen(Number(new URL(PROXY).port), "127.0.0.1");

const { route } = serve({
  loopback: LOOPBACK,
  prepare: (spec) => {
    const before = oomKills();
    if (spec.mkdir) mkdirSync(spec.cwd, { recursive: true });
    return {
      cwd: spec.cwd,
      env: { ...baseEnv, ...spec.env, ...FORCED_ENV, NODE_OPTIONS: `${spec.env.NODE_OPTIONS ?? ""} ${QUIET}`.trim() },
      oom: (signal) => signal === "SIGKILL" && oomKills() > before,
    };
  },
  started: sacrifice,
  tools: { env: { ...baseEnv, ...FORCED_ENV, NODE_OPTIONS: QUIET } },
});
const http2 = http2Server((stream, headers) => { if (!route(stream, headers)) { stream.respond({ ":status": 404 }); stream.end(); } });
const link = connect(join(runDir, "agent.sock"), () => http2.emit("connection", link));
link.on("error", (error) => console.error(error));
// 和 Hob 的连接就是这个沙箱的一生：断了就全部结束（容器里它一退，别的进程跟着没）
link.on("close", () => process.exit(0));
