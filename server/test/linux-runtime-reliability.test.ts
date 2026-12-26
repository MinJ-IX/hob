import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { checkHobRunning, claimHobLock, hobLockPath } from "../src/backup-restore.ts";
import { applyEngineEnv } from "../src/boot.ts";
import { systemDir } from "../src/config.ts";
import { startHob } from "../src/main.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import { resolvePosixShell } from "../src/shell.ts";
import { makeHob, waitFor } from "./helpers.ts";

const tempDirs: string[] = [];
const savedMemoryDir = process.env.PI_MEMORY_DIR;
const savedPluginOfficialUrl = process.env.HOB_PLUGIN_OFFICIAL_URL;

function makeIsolatedHome(prefix = "hob-linux-rel-"): string {
  // 隔离官方插件源为不可达的 JSON 地址，避免后台 git clone 与临时目录清理竞争
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  const home = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(home);
  mkdirSync(systemDir(home), { recursive: true });
  writeFileSync(
    join(systemDir(home), "config.json"),
    JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      passwordHash: hashPassword("test"),
      cookieSecret: "test-cookie-secret",
      apps: { port: false, sameOrigin: false },
    }),
  );
  // 跳过首次启动时的自带插件复制，聚焦验证 startHob 锁互斥、端口绑定与优雅停服路径
  writeFileSync(
    join(systemDir(home), "seeded.json"),
    JSON.stringify({ vault: true, plugins: { github: "installed" } }),
  );
  return home;
}

function makeFakePi(home: string): PiHost {
  const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
  return new PiHost({ engineDir: join(home, "system", "engine"), nativeProviders: [faux.provider] });
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  if (savedMemoryDir === undefined) delete process.env.PI_MEMORY_DIR;
  else process.env.PI_MEMORY_DIR = savedMemoryDir;
  if (savedPluginOfficialUrl === undefined) delete process.env.HOB_PLUGIN_OFFICIAL_URL;
  else process.env.HOB_PLUGIN_OFFICIAL_URL = savedPluginOfficialUrl;
});

describe("resolvePosixShell 跨发行版解析", () => {
  it("标准 Linux 优先返回 /bin/bash", () => {
    const existing = new Set(["/bin/bash", "/usr/bin/bash", "/bin/sh"]);
    expect(
      resolvePosixShell({
        platform: "linux",
        env: { PATH: "/usr/bin:/bin" },
        isExecutable: (p) => existing.has(p),
      }),
    ).toBe("/bin/bash");
  });

  it("NixOS 缺少 /bin/bash 时从 PATH 查找 bash 并忽略相对路径", () => {
    const existing = new Set(["/run/current-system/sw/bin/bash", "/bin/sh"]);
    expect(
      resolvePosixShell({
        platform: "linux",
        env: { PATH: "relative/bin:/run/current-system/sw/bin:/usr/bin" },
        isExecutable: (p) => existing.has(p),
      }),
    ).toBe("/run/current-system/sw/bin/bash");
  });

  it("PATH 不含 bash 时回退常见 bash 绝对路径", () => {
    const existing = new Set(["/usr/local/bin/bash", "/bin/sh"]);
    expect(
      resolvePosixShell({
        platform: "linux",
        env: { PATH: "/empty/bin" },
        isExecutable: (p) => existing.has(p),
      }),
    ).toBe("/usr/local/bin/bash");
  });

  it("最小化 Alpine 等无 bash 环境回退到 /bin/sh", () => {
    const existing = new Set(["/bin/sh"]);
    expect(
      resolvePosixShell({
        platform: "linux",
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        isExecutable: (p) => existing.has(p),
      }),
    ).toBe("/bin/sh");
  });
});

describe("hob.lock 原子锁与陈旧锁清理", () => {
  it("阻止同一数据目录重复抢占，且自动清理已退出进程的陈旧锁", () => {
    const home = makeIsolatedHome("hob-lock-");
    const stalePath = hobLockPath(home);
    writeFileSync(stalePath, JSON.stringify({ pid: 999_999_999, port: 30148, startedAt: new Date().toISOString() }));
    expect(checkHobRunning(home).running).toBe(false);

    const lock1 = claimHobLock(home, 0);
    try {
      expect(existsSync(stalePath)).toBe(true);
      lock1.updatePort(34567);
      const running = checkHobRunning(home);
      expect(running).toMatchObject({ running: true, pid: process.pid, port: 34567 });
      expect(() => claimHobLock(home, 34568)).toThrow(/Hob 已在运行/);
      expect(() => claimHobLock(home, 34568)).toThrow(/34567/);
    } finally {
      lock1.release();
    }
    expect(existsSync(stalePath)).toBe(false);
  });

  it("被强杀以后照样能再启动，留下的进程号已经是别的进程、或者正好是自己的也一样", async () => {
    const home = makeIsolatedHome("hob-lock-killed-");
    const source = new URL("../src/backup-restore.ts", import.meta.url).href;
    const holder = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const { claimHobLock } = await import(${JSON.stringify(source)});
      claimHobLock(${JSON.stringify(home)}, 34567); console.log("ok"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
    await once(holder.stdout, "data");
    expect(checkHobRunning(home)).toMatchObject({ running: true, pid: holder.pid, port: 34567 });
    expect(() => claimHobLock(home, 1)).toThrow(/Hob 已在运行.*34567/);
    holder.kill("SIGKILL");
    await once(holder, "exit");

    // 容器重开以后进程号从头编：记着的号可能是 1 号进程，也可能就是新的 Hob 自己
    for (const pid of [1, process.pid]) {
      writeFileSync(hobLockPath(home), JSON.stringify({ pid, port: 34567, held: true }));
      expect(checkHobRunning(home)).toEqual({ running: false });
      claimHobLock(home, 1).release();
    }
    // 老版本留下的，没有 held
    writeFileSync(hobLockPath(home), JSON.stringify({ pid: process.pid, port: 34567 }));
    claimHobLock(home, 1).release();
    writeFileSync(hobLockPath(home), JSON.stringify({ pid: 1, port: 34567 }));
    expect(() => claimHobLock(home, 1)).toThrow(/Hob 已在运行/);
  });
});

describe("startHob 停服回收、双开互斥与端口冲突", () => {
  it("存在活动 SSE 与 Keep-Alive 长连接时，close 及时完成并释放 hob.lock", async () => {
    const home = makeIsolatedHome("hob-graceful-");
    applyEngineEnv(process.env, home);
    const server = await startHob({ home, port: 0, pi: makeFakePi(home), closeGraceMs: 400 });
    const base = `http://127.0.0.1:${server.port}`;

    const keepAliveAgent = new http.Agent({ keepAlive: true });
    let sseEnded = false;
    let sseReq: http.ClientRequest | undefined;

    try {
      const login = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      // 建立一条持续打开的 SSE 长连接
      await new Promise<void>((resolve, reject) => {
        sseReq = http.get(`${base}/api/events?clientId=sse-graceful`, { headers: { cookie } }, (res) => {
          res.setEncoding("utf8");
          res.once("data", (chunk: string) => {
            if (chunk.includes(": ok")) resolve();
          });
          res.on("end", () => { sseEnded = true; });
          res.on("close", () => { sseEnded = true; });
          res.on("error", () => { sseEnded = true; });
        });
        sseReq.on("error", () => { sseEnded = true; });
        setTimeout(() => reject(new Error("SSE 连接未在预期时间内就绪")), 5_000);
      });

      // 再保持一条空闲 HTTP Keep-Alive socket
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${base}/api/me`, { headers: { cookie }, agent: keepAliveAgent }, (res) => {
          res.resume();
          res.once("end", () => resolve());
        });
        req.once("error", reject);
      });

      const started = Date.now();
      await server.close();
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(3_000);
      expect(existsSync(hobLockPath(home))).toBe(false);
      // 二次 close 保持幂等
      await server.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(sseEnded).toBe(true);
    } finally {
      sseReq?.destroy();
      keepAliveAgent.destroy();
      await server.close().catch(() => undefined);
    }
  }, 20_000);

  it("同一 HOB_HOME 拒绝双开且不覆盖已有锁文件；主端口冲突时报错清晰并清理锁", async () => {
    const home = makeIsolatedHome("hob-mutex-");
    applyEngineEnv(process.env, home);
    const server1 = await startHob({ home, port: 0, pi: makeFakePi(home), closeGraceMs: 300 });
    const lockBefore = readFileSync(hobLockPath(home), "utf8");

    try {
      await expect(startHob({ home, port: 0, pi: makeFakePi(home), closeGraceMs: 300 })).rejects.toThrow(/Hob 已在运行/);
      expect(readFileSync(hobLockPath(home), "utf8")).toBe(lockBefore);
    } finally {
      await server1.close();
    }
    expect(existsSync(hobLockPath(home))).toBe(false);

    // 主端口被外部服务占用：返回中文提示并清理锁文件
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const busyPort = (blocker.address() as AddressInfo).port;
    try {
      await expect(startHob({ home, port: busyPort, pi: makeFakePi(home), closeGraceMs: 300 })).rejects.toThrow(`端口 ${busyPort} 已被占用`);
      expect(existsSync(hobLockPath(home))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  }, 20_000);
});

describe("定时检查脚本进程组超时清理", () => {
  it("检查脚本超时时会终止脚本并在 POSIX 上连同子进程组一并清理", async () => {
    const shell = resolvePosixShell();
    // 仅在宿主机具备可用 POSIX shell（如 Linux/macOS 或装有 Git Bash 的 Windows）时执行真实子进程验证
    if (!existsSync(shell)) return;
    const hob = makeHob();
    hob.runtime.routines.checkTimeoutMs = 500;
    try {
      const pidFile = join(hob.home, "child.pid");
      const escapedPidFile = pidFile.replaceAll("\\", "/");
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "超时子进程清理",
        instruction: "测试",
        schedules: ["*/10 * * * *"],
        check: {
          script: `sleep 20 & echo $! > "${escapedPidFile}"; wait`,
          then: "notify",
        },
      });
      const started = Date.now();
      const result = await hob.runtime.routines.runNow(routine.id);
      const elapsed = Date.now() - started;

      expect(result.outcome).toBe("failed");
      expect(result.reason).toBe("检查脚本超时（1 秒）");
      expect(elapsed).toBeLessThan(5_000);

      if (process.platform !== "win32" && existsSync(pidFile)) {
        const childPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(childPid) && childPid > 0) {
          // 壳进程退出后 runNow 立刻返回，孙进程 sleep 20 收到 SIGTERM 后在负载下可能超过 150ms 才被内核回收
          await waitFor(() => {
            try {
              process.kill(childPid, 0);
              return false;
            } catch {
              return true;
            }
          }, 3_000);
        }
      }
    } finally {
      hob.close();
    }
  }, 15_000);
});
