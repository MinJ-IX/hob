// 沙箱服务是真的，只把「起一个容器」换成在本机起 agent：没有 Docker 也测得到两头怎么说话。隔离本身要在真容器里验。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "../../src/apps.ts";
import { SandboxService, type SandboxLimits } from "../../src/sandbox/service.ts";

const AGENT = fileURLToPath(new URL("../../src/sandbox/agent.ts", import.meta.url));
/** 两头共用一个网络，agent 这头换个回环地址，免得和 Hob 抢同一个端口 */
export const INSIDE = "127.0.0.2";

export interface LocalSandbox { service: SandboxService; root: string; data: string; egressPort: number; started: number; /** 容器收完才知道的原因；给一个 Promise 就是收得慢 */ reason?: string | Promise<string>; agent?: ChildProcess; limits?: SandboxLimits; /** 装作这个用户的容器一共写了多少字节 */ written: (home: string) => number; close(): Promise<void> }

export async function startLocalSandbox(max = 2, diskFloor = 0): Promise<LocalSandbox> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hob-sandbox-")));
  const data = join(root, "data");
  mkdirSync(data);
  const egressPort = await freePort();
  const local: LocalSandbox = {
    root, data, egressPort, started: 0, written: () => 0,
    service: new SandboxService({
      runDir: join(root, "run"), dataRoot: data, max, diskFloor, limits: { memoryMb: 512, cpus: 1, pids: 100 },
      runtime: {
        start: async (home, runDir, limits) => {
          local.started += 1;
          local.limits = limits;
          const child = local.agent = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", AGENT], {
            env: { PATH: process.env.PATH, HOME: home, HOB_HOME: home, INSIDE: "yes", HOB_SANDBOX_RUN_DIR: runDir, HOB_SANDBOX_EGRESS_PORT: String(egressPort), HOB_SANDBOX_LOOPBACK: INSIDE },
            stdio: ["ignore", "ignore", "inherit"],
          });
          const exited = new Promise((done) => child.once("exit", done));
          return { id: String(child.pid), memoryMb: async () => 42, written: async () => local.written(home), remove: async () => { child.kill("SIGKILL"); await exited; return local.reason; } };
        },
      },
    }),
    close: async () => { await local.service.close(); rmSync(root, { recursive: true, force: true }); },
  };
  await local.service.listen();
  return local;
}
