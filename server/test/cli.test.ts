import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HobEvent } from "../../shared/types.ts";
import { runCli } from "../src/cli.ts";
import { createCliClient, normalizeConnectHost, readLocalConfigSnapshot, type CliClient } from "../src/cli-client.ts";
import { displayWidth, stripAnsi } from "../src/cli-sprite.ts";
import { buildWaybarPayload, createNotifySendNotifier, formatStatusText, NotificationTracker, type DesktopNotification, type StatusSummary } from "../src/cli-status.ts";
import { LAYOUT_VERSION, layoutFile, writeConfig } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";
import { rmSync, writeFileSync } from "./stored-files.ts";

const hobs: ReturnType<typeof makeHob>[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const hob of hobs.splice(0)) hob.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAppFetch(app: ReturnType<typeof createApp>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return await app.request(`${url.pathname}${url.search}`, init);
  }) as typeof fetch;
}

describe("hob CLI 入口、status、doctor 与 Linux 桌面联动", () => {
  it("支持 --help、--version、子命令帮助并对非法命令返回退出码 1", async () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(await runCli(["--help"], { stdout: (s) => out.push(s), stderr: (s) => err.push(s) })).toBe(0);
    expect(out.join("")).toContain("hob status");
    expect(out.join("")).toContain("hob doctor");

    out.length = 0;
    expect(await runCli(["--version"], { stdout: (s) => out.push(s), stderr: (s) => err.push(s) })).toBe(0);
    expect(out.join("").trim()).toMatch(/^hob \d+\.\d+\.\d+/);

    out.length = 0;
    expect(await runCli(["status", "--help"], { stdout: (s) => out.push(s), stderr: (s) => err.push(s) })).toBe(0);
    expect(out.join("")).toContain("--format");
    expect(out.join("")).toContain("--notify");

    err.length = 0;
    expect(await runCli(["unknown-cmd"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("未知命令");

    err.length = 0;
    expect(await runCli(["status", "--format", "xml"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("不支持的输出格式");
  });

  it("规范化通配监听地址为本机可连接地址", () => {
    expect(normalizeConnectHost("0.0.0.0")).toBe("127.0.0.1");
    expect(normalizeConnectHost("*")).toBe("127.0.0.1");
    expect(normalizeConnectHost("::")).toBe("[::1]");
    expect(normalizeConnectHost("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeConnectHost("hob.local")).toBe("hob.local");
  });

  it("用 HOB_HOME/system/config.json 的 cookieSecret 签发内存 Cookie 免密读取 status", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    writeFileSync(layoutFile(hob.home), JSON.stringify({ version: LAYOUT_VERSION }));
    hob.runtime.store.saveApproval({
      id: "apr-1",
      assistantId: "hob",
      title: "允许部署到测试环境吗？",
      options: [{ key: "A", label: "允许" }, { key: "B", label: "拒绝" }],
      status: "pending",
      source: "router",
      createdAt: new Date().toISOString(),
    });
    hob.runtime.store.saveJob({
      id: "t-cli1",
      assistantId: "hob",
      assistantName: "Hob",
      title: "检查构建日志",
      instruction: "检查最新构建",
      status: "running",
      createdAt: new Date().toISOString(),
      stats: { reads: 1, commands: 1, edits: 0 },
      activity: [{ at: new Date().toISOString(), verb: "跑", text: "npm test" }],
    });

    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    // 验证 JSON 模式
    const jsonOut: string[] = [];
    const codeJson = await runCli(["status", "--home", hob.home, "--json"], {
      stdout: (s) => jsonOut.push(s),
      stderr: () => undefined,
      fetchImpl,
      isTTY: false,
    });
    expect(codeJson).toBe(0);
    const summary = JSON.parse(jsonOut.join("")) as StatusSummary;
    expect(summary.running).toBe(true);
    expect(summary.approvals.pending).toBe(1);
    expect(summary.jobs.running).toBe(1);
    expect(summary.jobs.active[0]?.step).toBe("npm test");

    // 验证 Waybar 格式（有待确认审批时 class 为 waiting）
    const waybarOut: string[] = [];
    const codeWaybar = await runCli(["status", "--home", hob.home, "--format", "waybar"], {
      stdout: (s) => waybarOut.push(s),
      stderr: () => undefined,
      fetchImpl,
      isTTY: false,
    });
    expect(codeWaybar).toBe(0);
    const waybar = JSON.parse(waybarOut.join("")) as { text: string; tooltip: string; class: string };
    expect(waybar.class).toBe("waiting");
    expect(waybar.text).toContain("1?");
    expect(waybar.tooltip).toContain("允许部署到测试环境吗？");

    // 验证文本看板模式（含像素火苗、任务和审批）
    const textOut: string[] = [];
    const codeText = await runCli(["status", "--home", hob.home, "--no-color"], {
      stdout: (s) => textOut.push(s),
      stderr: () => undefined,
      fetchImpl,
      isTTY: false,
    });
    expect(codeText).toBe(0);
    const rendered = textOut.join("");
    expect(rendered).toContain("╭─");
    expect(rendered).toContain("运行中");
    expect(rendered).toContain("进行中的任务 (1)");
    expect(rendered).toContain("检查构建日志");
    expect(rendered).toContain("待确认 (1)");
    expect(rendered).toContain("允许部署到测试环境吗？");
    expect(rendered).toContain("█");
    const renderedLines = rendered.trimEnd().split("\n");
    expect(renderedLines.every((line) => /^[╭│├╰]/.test(line))).toBe(true);
    expect(renderedLines.every((line) => displayWidth(line) <= 74)).toBe(true);
  });

  it("在服务离线时优雅降级并读取本地 HOB_HOME 概况", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-cli-offline-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "assistants", "hob"), { recursive: true });
    writeFileSync(layoutFile(dir), JSON.stringify({ version: LAYOUT_VERSION }));
    writeFileSync(join(dir, "assistants", "hob", "profile.json"), JSON.stringify({ id: "hob", name: "Hob", sprite: "hob" }));

    const failFetch = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    const out: string[] = [];
    const code = await runCli(["status", "--home", dir, "--json"], {
      stdout: (s) => out.push(s),
      stderr: () => undefined,
      fetchImpl: failFetch,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("")) as StatusSummary;
    expect(parsed.running).toBe(false);
    expect(parsed.assistants.total).toBe(1);
    expect(parsed.layoutVersion).toBe(LAYOUT_VERSION);
    expect(buildWaybarPayload(parsed).class).toBe("offline");
  });

  it("hob doctor 正确检查环境并在 Node 版本过低时返回退出码 1", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    writeFileSync(layoutFile(hob.home), JSON.stringify({ version: LAYOUT_VERSION }));
    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    const okOut: string[] = [];
    const okCode = await runCli(["doctor", "--home", hob.home, "--json"], {
      stdout: (s) => okOut.push(s),
      stderr: () => undefined,
      fetchImpl,
      platform: "linux",
      nodeVersion: "v22.12.0",
      hasCommand: () => true,
    });
    expect(okCode).toBe(0);
    const okReport = JSON.parse(okOut.join("")) as { ok: boolean; checks: Array<{ id: string; level: string }> };
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.find((c) => c.id === "service")?.level).toBe("ok");

    const failOut: string[] = [];
    const failCode = await runCli(["doctor", "--home", hob.home, "--no-color"], {
      stdout: (s) => failOut.push(s),
      stderr: () => undefined,
      fetchImpl,
      platform: "linux",
      nodeVersion: "v20.11.0",
      hasCommand: () => false,
    });
    expect(failCode).toBe(1);
    expect(failOut.join("")).toContain("[错误] Node.js 版本");
    expect(failOut.join("")).toContain("notify-send");
  });

  it("只读读取配置文件时不会在不存在的目录写入文件", () => {
    const missing = join(tmpdir(), `hob-cli-missing-${Date.now()}`);
    const snap = readLocalConfigSnapshot(missing, { HOB_HOST: "0.0.0.0", HOB_PORT: "31000" });
    expect(snap.exists).toBe(false);
    expect(snap.connectHost).toBe("127.0.0.1");
    expect(snap.url).toBe("http://127.0.0.1:31000");
  });

  it("NotificationTracker 去重并按事件生成通知，且 notify-send 使用 execFile 安全传参", async () => {
    const tracker = new NotificationTracker();
    const names = new Map([["hob", "Hob"], ["dev", "开发"]]);
    const approvalEvent: HobEvent = {
      type: "approval",
      approval: {
        id: "a1",
        assistantId: "hob",
        title: "允许重启服务？",
        options: [{ key: "A", label: "允许" }],
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      },
    };
    const first = tracker.fromEvent(approvalEvent, names);
    expect(first).toEqual({ title: "Hob · Hob等待确认", body: "允许重启服务？", urgency: "normal" });
    // 重复事件不重复弹窗
    expect(tracker.fromEvent(approvalEvent, names)).toBeUndefined();

    const failedJob: HobEvent = {
      type: "job",
      job: {
        id: "t-1",
        assistantId: "dev",
        assistantName: "开发",
        title: "执行集成测试",
        instruction: "run",
        status: "failed",
        statusReason: "端口被占用",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 1, edits: 0 },
        activity: [],
      },
    };
    expect(tracker.fromEvent(failedJob, names)).toEqual({
      title: "Hob · 开发的任务失败",
      body: "执行集成测试：端口被占用",
      urgency: "critical",
    });
    expect(tracker.fromEvent(failedJob, names)).toBeUndefined();

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const fakeExecFile = ((file: string, args: readonly string[], _opts: unknown, cb: (err: Error | null) => void) => {
      calls.push({ file, args });
      cb(null);
    }) as unknown as typeof import("node:child_process").execFile;

    const notifier = createNotifySendNotifier(fakeExecFile);
    const res = await notifier({ title: "Hob · 待确认", body: "$(rm -rf /); `id`", urgency: "normal" });
    expect(res).toEqual({ ok: true });
    expect(calls[0]?.file).toBe("notify-send");
    expect(calls[0]?.args).toEqual(["--app-name=Hob", "--urgency=normal", "--", "Hob · 待确认", "$(rm -rf /); `id`"]);
  });

  it("status --watch --notify 订阅实时事件、流式刷新并触发桌面通知", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    let emitEvent: ((event: HobEvent) => void) | undefined;
    const unsub = vi.fn();
    const clientFactory = (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }): CliClient => {
      const real = createCliClient(opts);
      return {
        ...real,
        subscribeEvents: (handlers) => {
          emitEvent = handlers.onEvent;
          return unsub;
        },
      };
    };

    const notices: DesktopNotification[] = [];
    const out: string[] = [];
    const ac = new AbortController();

    const running = runCli(["status", "--home", hob.home, "--format", "waybar", "--watch", "--notify"], {
      stdout: (s) => out.push(s),
      stderr: () => undefined,
      fetchImpl,
      clientFactory,
      notifier: async (n) => { notices.push(n); return { ok: true }; },
      signal: ac.signal,
    });

    await vi.waitFor(() => expect(emitEvent).toBeDefined());
    expect(JSON.parse(out[0]!).class).toBe("idle");

    emitEvent!({
      type: "approval",
      approval: {
        id: "apr-live",
        assistantId: "hob",
        title: "确认发布新版本？",
        options: [{ key: "A", label: "确认" }],
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      },
    });

    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]?.body).toBe("确认发布新版本？");
    await vi.waitFor(() => expect(out.length).toBeGreaterThanOrEqual(2));
    expect(JSON.parse(out.at(-1)!).class).toBe("waiting");

    ac.abort();
    expect(await running).toBe(0);
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it("指向远端或非同端口 --url 时不发送本地签发的 hob Cookie，仅同源地址附带，并拒绝非法 --url", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);

    const seenHeaders: Array<{ url: string; cookie?: string }> = [];
    const spyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenHeaders.push({ url, cookie: headers.get("cookie") ?? undefined });
      return new Response(JSON.stringify({ error: "未登录" }), { status: 401, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await runCli(["status", "--home", hob.home, "--url", "https://remote.example.com", "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
      env: {},
    });
    await runCli(["doctor", "--home", hob.home, "--url", "https://remote.example.com", "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
      env: {},
    });
    // 本机不同端口也不附带本地签发 Cookie
    await runCli(["doctor", "--home", hob.home, "--url", `http://127.0.0.1:${hob.runtime.config.port + 1}`, "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
      env: {},
    });
    // 本机通配地址但异端口或异协议时不附带 Cookie
    await runCli(["doctor", "--home", hob.home, "--url", `http://0.0.0.0:${hob.runtime.config.port + 1}`, "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
      env: {},
    });
    await runCli(["doctor", "--home", hob.home, "--url", `https://0.0.0.0:${hob.runtime.config.port}`, "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
      env: {},
    });
    expect(seenHeaders.length).toBeGreaterThanOrEqual(5);
    expect(seenHeaders.every((entry) => entry.cookie === undefined)).toBe(true);

    // 同协议、同端口下的 localhost 与本机通配地址（0.0.0.0 / [::]）附带本地签发 Cookie
    for (const allowedUrl of [
      `http://localhost:${hob.runtime.config.port}`,
      `http://0.0.0.0:${hob.runtime.config.port}`,
      `http://[::]:${hob.runtime.config.port}`,
    ]) {
      seenHeaders.length = 0;
      await runCli(["doctor", "--home", hob.home, "--url", allowedUrl, "--json"], {
        stdout: () => undefined,
        stderr: () => undefined,
        fetchImpl: spyFetch,
        env: {},
      });
      expect(seenHeaders[0]?.cookie).toMatch(/^hob=[0-9a-f]+\.[0-9a-f]+$/);
    }

    const err: string[] = [];
    expect(await runCli(["status", "--url", "ftp://example.com"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("参数无效");
  });

  it("hob doctor 按真实的 SettingsFile 结构（settings.providers / models.*.ref）检查模型配置", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    writeFileSync(layoutFile(hob.home), JSON.stringify({ version: LAYOUT_VERSION }));
    writeFileSync(
      join(hob.home, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          providers: [{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }],
          models: {
            roster: [{ ref: "openai/gpt-5", note: "" }],
            conversation: { ref: "openai/gpt-5", thinking: "low" },
            work: { ref: "openai/gpt-5", thinking: "high" },
          },
        },
      }),
    );

    const app = createApp(hob.runtime, { home: hob.home });
    const out: string[] = [];
    const code = await runCli(["doctor", "--home", hob.home, "--json"], {
      stdout: (s) => out.push(s),
      stderr: () => undefined,
      fetchImpl: makeAppFetch(app),
      platform: "linux",
      nodeVersion: "v22.12.0",
      hasCommand: () => true,
    });
    expect(code).toBe(0);
    const report = JSON.parse(out.join("")) as { checks: Array<{ id: string; level: string; message: string }> };
    const modelCheck = report.checks.find((c) => c.id === "models");
    expect(modelCheck?.level).toBe("ok");
    expect(modelCheck?.message).toContain("已配置 1 个服务商");
  });

  it("NotificationTracker.seed 重连时清理已不存在的 approval 去重键并保留仍待处理的键", () => {
    const tracker = new NotificationTracker();
    const names = new Map([["hob", "Hob"]]);
    const mkApproval = (id: string, title: string) => ({
      id,
      assistantId: "hob",
      title,
      options: [{ key: "A", label: "允许" }],
      status: "pending" as const,
      source: "router" as const,
      createdAt: new Date().toISOString(),
    });
    const mkLive = (approvals: ReturnType<typeof mkApproval>[]) => ({
      bootstrap: { assistants: [], groups: [], jobs: [], approvals, routines: [], faces: [] },
      apps: [],
    }) as unknown as Parameters<NotificationTracker["seed"]>[0];

    tracker.seed(mkLive([mkApproval("apr-old", "旧审批"), mkApproval("apr-keep", "保留审批")]));
    // 重连后的快照里 apr-old 已处理消失，apr-keep 仍为 pending
    tracker.seed(mkLive([mkApproval("apr-keep", "保留审批")]));

    // 仍待处理的 apr-keep 不会重复触发通知
    expect(tracker.fromEvent({ type: "approval", approval: mkApproval("apr-keep", "保留审批") }, names)).toBeUndefined();
    // 已从快照消失的 apr-old 不再残留在去重集合里
    expect(tracker.fromEvent({ type: "approval", approval: mkApproval("apr-old", "旧审批") }, names)).toEqual({
      title: "Hob · Hob等待确认",
      body: "旧审批",
      urgency: "normal",
    });
  });

  it("formatStatusText 在彩色、窄屏、离线与监听模式下保持等宽卡片对齐与分区结构", () => {
    const base: StatusSummary = {
      running: true,
      version: "1.24.1",
      url: "http://127.0.0.1:30148",
      home: "/tmp/hob-card-layout-test",
      layoutVersion: 2,
      assistant: { id: "dev", name: "开发", sprite: "server:green", busy: true },
      assistants: { total: 4, busy: 1, unread: 2 },
      approvals: {
        pending: 1,
        items: [{ id: "apr-1", assistantId: "hob", assistantName: "Hob", title: "允许部署到生产环境并重启服务吗？" }],
      },
      jobs: {
        running: 1,
        queued: 1,
        waiting: 0,
        done: 5,
        problem: 0,
        active: [
          { id: "t-1", assistantId: "dev", assistantName: "开发", title: "执行完整的回归测试套件并汇总结果", status: "running", step: "vitest run" },
        ],
      },
      apps: { running: 2, failed: 0, total: 2 },
    };

    const coloredWatch = formatStatusText(base, { color: true, watching: true, columns: 64 });
    const lines = coloredWatch.trimEnd().split("\n");
    expect(lines.every((line) => /^[╭│├╰]/.test(stripAnsi(line)))).toBe(true);
    expect(lines.every((line) => displayWidth(line) <= 64)).toBe(true);
    const plain = stripAnsi(coloredWatch);
    expect(plain).toContain("Hob v1.24.1 · 开发");
    expect(plain).toContain("进行中的任务 (1)");
    expect(plain).toContain("待确认 (1)");
    expect(plain).toContain("实时监听中 · 按 Ctrl+C 退出");

    const offline = formatStatusText(
      {
        ...base,
        running: false,
        approvals: { pending: 0, items: [] },
        jobs: { running: 0, queued: 0, waiting: 0, done: 0, problem: 0, active: [] },
        apps: { running: 0, failed: 0, total: 0 },
        error: "端口未监听（服务未启动）",
      },
      { color: false },
    );
    const offlineLines = offline.trimEnd().split("\n");
    expect(offlineLines.every((line) => /^[╭│├╰]/.test(line))).toBe(true);
    expect(offlineLines.every((line) => displayWidth(line) <= 74)).toBe(true);
    expect(offline).toContain("未运行");
    expect(offline).toContain("端口未监听（服务未启动）");
  });
});
