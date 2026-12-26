// 服务器版里用户的程序都在他自己的沙箱里跑；Hob 自己这边起的程序看得到所有人的数据，所以每一处都要说得出理由。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** 新加的先想能不能走 sandboxFor / runInSandbox；确实要在 Hob 这边起的，写清为什么用户影响不到它。 */
const ALLOWED: Record<string, string> = {
  "sandbox/index.ts": "单机的那份执行接口",
  "sandbox/container.ts": "只跑 tar 和 sh，打包、解开的是 Hob 自己的目录",
  "sandbox/serve.ts": "只在沙箱里和用户自己的电脑上跑，Hob 服务不用它",
  "computers/agent.ts": "只在用户自己的电脑上跑",
  "computers/cli-connect.ts": "命令行，只在用户自己的电脑上跑",
  "computers/program.ts": "连接程序换新、看着工作进程，只在用户自己的电脑上起；Hob 只用它算文件的版本",
  "computers/windows.ts": "只在用户自己的电脑上跑",
  "backup-targets.ts": "ssh：备份到哪里只有机器的主人能设",
  "bun-runtime.ts": "只有单机走这里，服务器版在沙箱里装",
  "plugin-sources.ts": "git 只有单机走这里；服务器版只跑 tar，解开的是沙箱送来的包",
  "claude-status.ts": "Claude 订阅只有单机能用",
  "tailscale.ts": "远程访问只有单机能用，只调用 tailscale 命令且参数写死",
  "memory/providers/kioku-client.ts": "只有单机走这里",
  "cli-doctor.ts": "命令行，不在服务里",
  "cli-status.ts": "命令行，不在服务里",
};

it("在 Hob 这边直接起程序的地方，每一处都登记过理由", () => {
  const found = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:ts|mjs|js)$/.test(file))
    // 只引类型的不算
    .filter((file) => /^(?!import type).*["'](?:node:)?child_process["']/m.test(readFileSync(join(SRC, file), "utf8")))
    .map((file) => file.replaceAll("\\", "/"));
  expect(found.sort()).toEqual(Object.keys(ALLOWED).sort());
});
