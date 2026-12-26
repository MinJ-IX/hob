import { describe, expect, it } from "vitest";
import type { RemoteAccessMode } from "../../shared/types.ts";
import { MAC_TAILSCALE_BIN, Tailscale, type TailscaleExec, type TailscaleHost } from "../src/tailscale.ts";

function enoent(file: string): NodeJS.ErrnoException {
  const err = new Error(`spawn ${file} ENOENT`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

function cmdError(message: string, extra: { stdout?: string; stderr?: string; killed?: boolean } = {}): Error {
  const err = new Error(message) as Error & { stdout?: string; stderr?: string; killed?: boolean };
  err.stdout = extra.stdout ?? "";
  err.stderr = extra.stderr ?? "";
  if (extra.killed) err.killed = true;
  return err;
}

const RUNNING_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: { DNSName: "workstation.tail1234.ts.net." },
});

function createHarness(opts: {
  host?: string;
  hobPort?: number;
  appsPort?: number | false;
  savedMode?: RemoteAccessMode;
  platform?: NodeJS.Platform;
  inContainer?: boolean;
  username?: string;
  startupRetryMs?: number;
  startupMaxWaitMs?: number;
  lateRetryMs?: number;
  exec: TailscaleExec;
}) {
  let savedMode: RemoteAccessMode = opts.savedMode ?? "off";
  const logs: string[] = [];
  const host: TailscaleHost = {
    host: () => opts.host ?? "127.0.0.1",
    hobPort: () => opts.hobPort ?? 30148,
    appsPort: () => opts.appsPort ?? 30149,
    savedMode: () => savedMode,
    saveMode: (mode) => { savedMode = mode; },
  };
  const ts = new Tailscale(host, {
    exec: opts.exec,
    platform: opts.platform ?? "linux",
    inContainer: () => opts.inContainer ?? false,
    username: () => opts.username ?? "alice",
    startupRetryMs: opts.startupRetryMs ?? 20,
    startupMaxWaitMs: opts.startupMaxWaitMs ?? 200,
    lateRetryMs: opts.lateRetryMs ?? 1000,
    onLog: (msg) => logs.push(msg),
  });
  return { ts, getSavedMode: () => savedMode, logs };
}

describe("Tailscale", () => {
  it("打开 serve 并同时暴露 443 和 8443，再切到 funnel", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let serveStatus: Record<string, unknown> = {};
    const { ts, getSavedMode } = createHarness({
      host: "0.0.0.0",
      hobPort: 30148,
      appsPort: 30149,
      exec: async (file, args) => {
        calls.push({ file, args });
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(serveStatus), stderr: "" };
        if (args[0] === "serve" || args[0] === "funnel") {
          const port = args.find((a) => a.startsWith("--https="))!.split("=")[1]!;
          const target = args.at(-1)!;
          serveStatus = {
            ...serveStatus,
            Web: {
              ...((serveStatus.Web as Record<string, unknown>) ?? {}),
              [`workstation.tail1234.ts.net:${port}`]: { Handlers: { "/": { Proxy: target } } },
            },
          };
          return { stdout: "", stderr: "" };
        }
        throw new Error(`unexpected: ${args.join(" ")}`);
      },
    });

    const view1 = await ts.setMode("serve");
    expect(view1).toEqual({
      state: "ready",
      mode: "serve",
      url: "https://workstation.tail1234.ts.net",
    });
    expect(getSavedMode()).toBe("serve");
    expect(ts.url).toBe("https://workstation.tail1234.ts.net");
    expect(ts.funnelUrl).toBeUndefined();
    expect(ts.appsError).toBeUndefined();
    expect(calls.map((c) => c.args)).toEqual([
      ["status", "--json"],
      ["serve", "status", "--json"],
      ["serve", "--yes", "--bg", "--https=443", "http://127.0.0.1:30148"],
      ["serve", "--yes", "--bg", "--https=8443", "http://127.0.0.1:30149"],
    ]);

    // 从 serve 切到 funnel：自己的端口不算被占，直接重新运行 funnel
    calls.length = 0;
    const view2 = await ts.setMode("funnel");
    expect(view2).toEqual({
      state: "ready",
      mode: "funnel",
      url: "https://workstation.tail1234.ts.net",
    });
    expect(getSavedMode()).toBe("funnel");
    expect(ts.funnelUrl).toBe("https://workstation.tail1234.ts.net");
    expect(calls.map((c) => c.args)).toEqual([
      ["status", "--json"],
      ["serve", "status", "--json"],
      ["funnel", "--yes", "--bg", "--https=443", "http://127.0.0.1:30148"],
      ["funnel", "--yes", "--bg", "--https=8443", "http://127.0.0.1:30149"],
    ]);
  });

  it("监听特定 IP 时转发目标使用该 IP", async () => {
    const calls: string[][] = [];
    const { ts } = createHarness({
      host: "192.168.10.20",
      hobPort: 31000,
      appsPort: false,
      exec: async (_file, args) => {
        calls.push(args);
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });

    await ts.setMode("serve");
    expect(calls).toContainEqual(["serve", "--yes", "--bg", "--https=443", "http://192.168.10.20:31000"]);
    expect(calls.some((args) => args.includes("--https=8443"))).toBe(false);
  });

  it("443 被别的 Web 代理或 TCPForward 占用时不动它，不改设置并报出目标", async () => {
    const calls: string[][] = [];
    const occupiedWeb = {
      Web: {
        "workstation.tail1234.ts.net:443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } },
        },
      },
    };
    const { ts, getSavedMode } = createHarness({
      exec: async (_file, args) => {
        calls.push(args);
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(occupiedWeb), stderr: "" };
        throw new Error("should not execute serve/funnel");
      },
    });

    const view = await ts.setMode("serve");
    expect(view.mode).toBe("off");
    expect(getSavedMode()).toBe("off");
    expect(view.problem).toEqual({
      text: "Tailscale 的 443 端口已用于 http://127.0.0.1:8080。",
      command: "tailscale serve status",
    });
    expect(calls).toEqual([["status", "--json"], ["serve", "status", "--json"]]);

    // TCPForward 占用
    const { ts: tsTcp } = createHarness({
      exec: async (_file, args) => {
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") {
          return { stdout: JSON.stringify({ TCP: { "443": { TCPForward: "127.0.0.1:9443" } } }), stderr: "" };
        }
        throw new Error("should not execute serve/funnel");
      },
    });
    const viewTcp = await tsTcp.setMode("serve");
    expect(viewTcp.problem?.text).toContain("443");
    expect(viewTcp.problem?.text).toContain("127.0.0.1:9443");
  });

  it("8443 被占用不影响 Hob 本体，但记录应用端口错误原因", async () => {
    const calls: string[][] = [];
    const { ts, getSavedMode } = createHarness({
      exec: async (_file, args) => {
        calls.push(args);
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") {
          return {
            stdout: JSON.stringify({
              Web: {
                "workstation.tail1234.ts.net:8443": {
                  Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } },
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const view = await ts.setMode("serve");
    expect(view.mode).toBe("serve");
    expect(view.problem).toBeUndefined();
    expect(getSavedMode()).toBe("serve");
    expect(ts.appsError).toBe("Tailscale 的 8443 端口已用于 http://127.0.0.1:9000。");
    expect(calls.some((args) => args.includes("--https=8443"))).toBe(false);
  });

  it("网络未启用功能时从超时输出中提取启用链接", async () => {
    const { ts, getSavedMode } = createHarness({
      exec: async (_file, args) => {
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
        throw cmdError("Command timed out", {
          stderr: "Funnel is not enabled on your tailnet.\nTo enable, visit:\n  https://login.tailscale.com/f/funnel?node=n12345\n",
          killed: true,
        });
      },
    });

    const view = await ts.setMode("funnel");
    expect(view.mode).toBe("off");
    expect(getSavedMode()).toBe("off");
    expect(view.problem).toEqual({
      text: "当前 Tailscale 网络尚未启用此功能。",
      link: "https://login.tailscale.com/f/funnel?node=n12345",
    });
  });

  it("权限不够时给出 sudo tailscale set --operator 命令", async () => {
    const { ts, getSavedMode } = createHarness({
      username: "devuser",
      exec: async (_file, args) => {
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
        throw cmdError("exit 1", {
          stderr: "Access denied: serve config denied. Run `sudo tailscale set --operator=$USER`.",
        });
      },
    });

    const view = await ts.setMode("serve");
    expect(view.mode).toBe("off");
    expect(getSavedMode()).toBe("off");
    expect(view.problem).toEqual({
      text: "当前系统用户没有权限修改 Tailscale 设置。",
      command: "sudo tailscale set --operator=devuser",
    });
  });

  it("关闭时只关转到自己端口的条目，不碰别人的，本来没有也不报错", async () => {
    const calls: string[][] = [];
    const { ts, getSavedMode } = createHarness({
      savedMode: "serve",
      hobPort: 30148,
      appsPort: 30149,
      exec: async (_file, args) => {
        calls.push(args);
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") {
          return {
            stdout: JSON.stringify({
              Web: {
                "workstation.tail1234.ts.net:443": {
                  Handlers: { "/": { Proxy: "http://127.0.0.1:30148" } },
                },
                "workstation.tail1234.ts.net:8443": {
                  Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } },
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const view = await ts.setMode("off");
    expect(view).toEqual({ state: "ready", mode: "off" });
    expect(getSavedMode()).toBe("off");
    expect(calls).toEqual([
      ["status", "--json"],
      ["serve", "status", "--json"],
      ["serve", "--yes", "--https=443", "--set-path=/", "off"],
    ]);

    // 本来就没有配置也不算失败
    const { ts: tsEmpty } = createHarness({
      savedMode: "serve",
      exec: async (_file, args) => {
        if (args[0] === "status") return { stdout: RUNNING_STATUS, stderr: "" };
        if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
        throw new Error("should not call off when nothing configured");
      },
    });
    expect(await tsEmpty.setMode("off")).toEqual({ state: "ready", mode: "off" });
  });

  it("未安装、macOS App 回退、容器模式、未连接状态", async () => {
    // 未安装
    const { ts: missing } = createHarness({
      platform: "linux",
      exec: async (file) => { throw enoent(file); },
    });
    expect(await missing.view()).toEqual({ state: "missing", mode: "off" });

    // macOS 回退到 /Applications/Tailscale.app/Contents/MacOS/Tailscale
    const tried: string[] = [];
    const { ts: mac } = createHarness({
      platform: "darwin",
      exec: async (file) => {
        tried.push(file);
        if (file === "tailscale") throw enoent(file);
        return { stdout: RUNNING_STATUS, stderr: "" };
      },
    });
    expect(await mac.view()).toEqual({ state: "ready", mode: "off" });
    expect(tried).toEqual(["tailscale", MAC_TAILSCALE_BIN]);

    // 容器里且没装 tailscale
    const { ts: container } = createHarness({
      platform: "linux",
      inContainer: true,
      hobPort: 30148,
      appsPort: 30149,
      exec: async (file) => { throw enoent(file); },
    });
    expect(await container.view()).toEqual({
      state: "container",
      mode: "off",
      hostCommands: [
        "tailscale serve --bg --https=443 http://127.0.0.1:30148",
        "tailscale serve --bg --https=8443 http://127.0.0.1:30149",
      ],
    });

    // 未登录 / 未连接
    const { ts: offline } = createHarness({
      exec: async () => ({ stdout: JSON.stringify({ BackendState: "NeedsLogin", Self: {} }), stderr: "" }),
    });
    expect(await offline.view()).toEqual({ state: "offline", mode: "off" });
  });

  it("启动时如果 Tailscale 还没连上，会重试直到连上并自动开启", async () => {
    let attempts = 0;
    const applied: string[][] = [];
    const { ts } = createHarness({
      savedMode: "serve",
      startupRetryMs: 15,
      startupMaxWaitMs: 500,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          attempts++;
          if (attempts < 3) {
            return { stdout: JSON.stringify({ BackendState: "Stopped" }), stderr: "" };
          }
          return { stdout: RUNNING_STATUS, stderr: "" };
        }
        if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
        applied.push(args);
        return { stdout: "", stderr: "" };
      },
    });

    ts.start();
    const deadline = Date.now() + 1000;
    while (applied.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    ts.stop();

    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(applied).toEqual([
      ["serve", "--yes", "--bg", "--https=443", "http://127.0.0.1:30148"],
      ["serve", "--yes", "--bg", "--https=8443", "http://127.0.0.1:30149"],
    ]);
    expect(ts.url).toBe("https://workstation.tail1234.ts.net");
  });

  it("启动等待超时后记下原因并打日志，之后连上了照样开起来", async () => {
    let connected = false;
    const { ts, logs } = createHarness({
      savedMode: "serve",
      startupRetryMs: 10,
      startupMaxWaitMs: 35,
      lateRetryMs: 20,
      exec: async (_file, args) => ({ stdout: args[0] === "status" ? connected ? RUNNING_STATUS : JSON.stringify({ BackendState: "Stopped" }) : "", stderr: "" }),
    });

    ts.start();
    const deadline = Date.now() + 1000;
    while (logs.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(logs.length).toBe(1);
    expect((await ts.view()).problem?.text).toBe("Tailscale 未连接，远程访问启动失败。");

    connected = true;
    while (!ts.url && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    ts.stop();
    expect(await ts.view()).toEqual({ state: "ready", mode: "serve", url: "https://workstation.tail1234.ts.net" });
    expect(logs.length).toBe(1);
  });

  it("看不懂现有的转发配置就停下，不去改", async () => {
    const calls: string[] = [];
    const { ts, getSavedMode } = createHarness({
      exec: async (_file, args) => { calls.push(args.join(" ")); return { stdout: args[0] === "status" ? RUNNING_STATUS : "Warning: not json", stderr: "" }; },
    });
    expect((await ts.setMode("serve")).problem?.text).toBeTruthy();
    expect(getSavedMode()).toBe("off");
    expect(calls).toEqual(["status --json", "serve status --json"]);
  });
});
