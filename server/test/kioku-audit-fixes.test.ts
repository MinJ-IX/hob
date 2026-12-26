import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Assistant, MemoryConfig, MemoryProvider } from "../../shared/types.ts";
import { MAX_WAVE_TURNS } from "../src/groups.ts";
import { createApp } from "../src/http.ts";
import { PluginHost } from "../src/plugin-host.ts";
import { writeSecureJsonAtomic } from "../src/memory/http-utils.ts";
import {
  clearKiokuEnvProfileCache,
  clearProjectCache,
  inspectLocalMemory,
  kiokuConnection,
  KiokuMemoryAdapter,
  KiokuService,
  normalizeObjectSchema,
  parseLocalMemoryEntries,
  projectOfAsync,
  readDeploymentKiokuEnv,
  resolveKiokuTools,
  saveKiokuConnection,
  STATIC_KIOKU_TOOLS,
} from "../src/memory/providers/kioku.ts";
import { readLocalMemoryEntries, readUtf8BoundedLines } from "../src/memory/providers/local.ts";
import { saveLoreConnection } from "../src/memory/providers/lore.ts";
import type { MemoryProviderAdapter, MemoryTurnContext } from "../src/memory/types.ts";
import { parseLoginStart } from "../src/plugin-host.ts";
import { ProviderPluginManager } from "../src/provider-plugins.ts";
import { scrubSubprocessEnv } from "../src/subprocess-env.ts";
import { userError } from "../src/user-facing.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const tempDirs: string[] = [];
function tempDir(prefix = "hob-audit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setLocale("zh-CN");
  clearKiokuEnvProfileCache();
  clearProjectCache();
  for (const key of [
    "HOB_KIOKU_URL",
    "HOB_KIOKU_API_KEY",
    "HOB_KIOKU_API_KEY_FILE",
    "HOB_DESKTOP_URL",
    "HOB_DESKTOP_TOKEN",
    "HOB_DESKTOP_TOKEN_FILE",
    "HOB_LOCAL_KIOKU_CONFIG_DIR",
  ]) {
    delete process.env[key];
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function signedIn(hob: ReturnType<typeof makeHob>) {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, cookie };
}

function makeWhoAmI(overrides: Partial<{ canWrite: boolean; canResolveCredentials: boolean }> = {}) {
  return {
    accountName: "Audit",
    key: {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Audit Key",
      prefix: "kk_aud",
      runtimeFamily: "hob",
      envs: [],
      allowedRealms: null,
      focusRealms: null,
      canWrite: overrides.canWrite ?? true,
      canResolveCredentials: overrides.canResolveCredentials ?? false,
    },
    client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
  };
}

describe("P0-1：子进程凭据统一剥离（routines / apps / plugin-host / scrubSubprocessEnv）", () => {
  it("scrubSubprocessEnv 剥离 HOB_DESKTOP_* 与 HOB_KIOKU_*，保留正常环境变量", () => {
    const clean = scrubSubprocessEnv({
      PATH: "/usr/bin",
      CUSTOM_OK: "1",
      HOB_DESKTOP_URL: "http://desktop.local",
      HOB_DESKTOP_TOKEN: "desk_secret",
      HOB_DESKTOP_TOKEN_FILE: "/run/secrets/desk",
      HOB_KIOKU_URL: "https://kioku.example",
      HOB_KIOKU_API_KEY: "kk_super_secret",
      HOB_KIOKU_API_KEY_FILE: "/run/secrets/kioku",
      HOB_PASSWORD: "login-secret",
      HOB_MASTER_KEY: "master-secret",
      HOB_SOMETHING_ADDED_LATER: "unknown",
    });
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.CUSTOM_OK).toBe("1");
    for (const secret of [
      "HOB_DESKTOP_URL",
      "HOB_DESKTOP_TOKEN",
      "HOB_DESKTOP_TOKEN_FILE",
      "HOB_KIOKU_URL",
      "HOB_KIOKU_API_KEY",
      "HOB_KIOKU_API_KEY_FILE",
      "HOB_PASSWORD",
      "HOB_MASTER_KEY",
      "HOB_SOMETHING_ADDED_LATER",
    ]) {
      expect(clean[secret], secret).toBeUndefined();
    }
  });

  it("routines.trial / apps.spawn / plugin-host stdio 子进程实际环境中不含 HOB_KIOKU_* 与 HOB_DESKTOP_*", async () => {
    process.env.HOB_KIOKU_URL = "https://deploy.kioku.example";
    process.env.HOB_KIOKU_API_KEY = "kk_leaked_key";
    process.env.HOB_KIOKU_API_KEY_FILE = "/run/secrets/kioku";
    process.env.HOB_DESKTOP_TOKEN = "desk_leaked_token";

    const hob = makeHob();
    try {
      // 1. routines.trial() 真实运行 bash 检查脚本
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "环境检查",
        schedules: ["2099-01-01T09:00"],
        instruction: "检查",
        check: {
          script: `echo "K=$HOB_KIOKU_API_KEY|KF=$HOB_KIOKU_API_KEY_FILE|KU=$HOB_KIOKU_URL|DT=$HOB_DESKTOP_TOKEN"`,
          then: "notify",
        },
      });
      const trial = await hob.runtime.routines.trial(routine);
      expect(trial.outcome).toBe("hit");
      expect(trial.output).toBe("K=|KF=|KU=|DT=");

      // 2. apps.spawn() 真实运行 bash 子进程并落盘读取其 env
      const appDir = tempDir("hob-app-env-");
      const dumpFile = join(appDir, "env.txt");
      const rec = {
        id: "envcheck",
        assistantId: "hob",
        name: "Env Check",
        dir: appDir,
        command: `printf 'K=%s|KF=%s|KU=%s|DT=%s' "$HOB_KIOKU_API_KEY" "$HOB_KIOKU_API_KEY_FILE" "$HOB_KIOKU_URL" "$HOB_DESKTOP_TOKEN" > ${JSON.stringify(dumpFile)}; sleep 1`,
        autostart: false,
        running: false,
        access: "login" as const,
        createdAt: new Date().toISOString(),
        place: {},
      };
      const child = await hob.runtime.apps.spawn(rec);
      try {
        await waitFor(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").length > 0, 5_000);
        expect(readFileSync(dumpFile, "utf8")).toBe("K=|KF=|KU=|DT=");
      } finally {
        child.kill("SIGKILL");
      }

      // 3. plugin-host makeTransport() 构造的 StdioTransport 显式关闭 inheritEnv 且 env 不含敏感变量
      const transport = (
        hob.runtime.plugins as unknown as {
          makeTransport: (
            service: { pluginId: string; name: string },
            parsed: { kind: "stdio"; config: { command: string; args: string[]; env: Record<string, string> } },
          ) => { options: { inheritEnv?: boolean; env?: Record<string, string> } };
        }
      ).makeTransport(
        { pluginId: "p1", name: "svc" },
        { kind: "stdio", config: { command: process.execPath, args: ["-e", "process.exit(0)"], env: { PLUGIN_OK: "yes" } } },
      );
      expect(transport.options.inheritEnv).toBe(false);
      expect(transport.options.env?.PLUGIN_OK).toBe("yes");
      expect(transport.options.env?.HOB_KIOKU_API_KEY).toBeUndefined();
      expect(transport.options.env?.HOB_KIOKU_API_KEY_FILE).toBeUndefined();
      expect(transport.options.env?.HOB_KIOKU_URL).toBeUndefined();
      expect(transport.options.env?.HOB_DESKTOP_TOKEN).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});

describe("P0-2 与 P2：HOB_KIOKU_API_KEY_FILE 允许 K8s Secret 软链，写盘仍拦截悬空软链", () => {
  it("HOB_KIOKU_API_KEY_FILE 指向软链（模拟 K8s ..data Secret 卷挂载）正常生效", () => {
    const root = tempDir("k8s-secret-");
    const dataDir = join(root, "..data_2026");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "api_key"), "kk_k8s_secret_token\n", { mode: 0o600 });
    symlinkSync(dataDir, join(root, "..data"));
    const keyLink = join(root, "api_key");
    symlinkSync(join("..data", "api_key"), keyLink);

    const env: NodeJS.ProcessEnv = {
      HOB_KIOKU_URL: "https://kioku.internal.example",
      HOB_KIOKU_API_KEY_FILE: keyLink,
    };
    const dep = readDeploymentKiokuEnv(env);
    expect(dep).toEqual({
      deployed: true,
      baseUrl: "https://kioku.internal.example",
      apiKey: "kk_k8s_secret_token",
    });
    const conn = kiokuConnection(tempDir(), env);
    expect(conn).toMatchObject({ deployed: true, configured: true, source: "env", keyConfigured: true });
  });

  it("悬空符号链接（目标不存在）仍被 writeSecureJsonAtomic / saveKiokuConnection 拒绝", () => {
    const home = tempDir("dangling-");
    const kiokuPath = join(home, "system", "kioku");
    mkdirSync(kiokuPath, { recursive: true });
    // 悬空软链：目标文件不存在，existsSync 返回 false，但 isSymlinkPath 返回 true
    symlinkSync(join(home, "nonexistent-target.json"), join(kiokuPath, "config.json"));
    expect(() => saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19100", apiKey: "kk_ok" })).toThrow(/符号链接/);

    const dirHome = tempDir("dangling-dir-");
    mkdirSync(join(dirHome, "system"), { recursive: true });
    symlinkSync(join(dirHome, "nonexistent-dir"), join(dirHome, "system", "kioku"));
    expect(() => writeSecureJsonAtomic(join(dirHome, "system", "kioku"), "config.json", { a: 1 }, "Kioku")).toThrow(/符号链接/);
  });
});

describe("P0-3：群聊 Wave 记忆聚合三缺陷（跨波历史隔离 / MAX_WAVE_TURNS 移交 wrapWave / steer 防双报）", () => {
  function attachTraceAdapter(hob: ReturnType<typeof makeHob>) {
    const recalls: Array<{ sessionId: string; raw: string }> = [];
    const ends: Array<{ sessionId: string; user: string; reply: string }> = [];
    const adapter: MemoryProviderAdapter = {
      id: "trace-mem" as MemoryProvider,
      meta: {},
      isConfigured: () => true,
      promptLines: () => [],
      allowedToolPatterns: () => [],
      classifyTool: () => undefined,
      async onBeforeTurn(ctx: MemoryTurnContext, rawUserText: string) {
        recalls.push({ sessionId: ctx.sessionId, raw: rawUserText });
        return undefined;
      },
      onTurnEnd(ctx: MemoryTurnContext, turn: { user: string; reply: string }) {
        ends.push({ sessionId: ctx.sessionId, user: turn.user, reply: turn.reply });
      },
    };
    hob.runtime.memory.register(adapter);
    hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, adapter.id);
    return { recalls, ends };
  }

  function makeMember(hob: ReturnType<typeof makeHob>, id: string, name: string): Assistant {
    const base = hob.runtime.store.assistant("hob")!;
    const member: Assistant = {
      ...base,
      id,
      name,
      duty: `${name}职责`,
      primary: false,
      pinned: false,
      sprite: "server",
    };
    hob.runtime.store.saveAssistant(member);
    return member;
  }

  it("场景 1：前 N 波未发言的成员被 @ 时，不把前 N 波历史旧消息倒灌进 wave.memoryUserItems 与 recallQuery", async () => {
    const hob = makeHob();
    try {
      const { recalls, ends } = attachTraceAdapter(hob);
      makeMember(hob, "alice", "爱丽丝");
      makeMember(hob, "bob", "鲍勃");
      const group = hob.runtime.groups.create({
        name: "研发群",
        purpose: "协作",
        ownerId: "hob",
        members: ["hob", "alice", "bob"],
      });

      // Wave 1：只 @爱丽丝（鲍勃沉默，seen[bob] 落后）
      hob.faux.setResponses([text("爱丽丝收到第一波需求。")]);
      await hob.runtime.groups.send(group.id, { text: "@爱丽丝 第一波历史消息 U1" });
      await waitFor(() => ends.length === 1 && hob.runtime.groups.summary(group.id).busy.length === 0, 10_000);
      expect(ends[0]!.user).toBe("@爱丽丝 第一波历史消息 U1");

      // Wave 2：@鲍勃（鲍勃的 windowFor 会包含 U1 与爱丽丝的回复，但不应污染第二波记忆）
      const recallsBeforeW2 = recalls.length;
      hob.faux.setResponses([text("鲍勃只处理第二波需求。")]);
      await hob.runtime.groups.send(group.id, { text: "@鲍勃 第二波新消息 U2" });
      await waitFor(() => ends.length === 2 && hob.runtime.groups.summary(group.id).busy.length === 0, 10_000);

      const w2Recalls = recalls.slice(recallsBeforeW2);
      expect(w2Recalls.length).toBeGreaterThanOrEqual(1);
      expect(w2Recalls[0]!.raw).toBe("@鲍勃 第二波新消息 U2");
      expect(w2Recalls[0]!.raw).not.toContain("U1");

      expect(ends[1]!.user).toBe("@鲍勃 第二波新消息 U2");
      expect(ends[1]!.user).not.toContain("U1");
      expect(ends[1]!.reply).toContain("鲍勃：鲍勃只处理第二波需求。");
    } finally {
      hob.close();
    }
  }, 15_000);

  it("场景 2：接力达 MAX_WAVE_TURNS 移交 wrapWave 继承历史并在收尾时单次上报；用户主动 stop 抑制上报", async () => {
    const hob = makeHob();
    try {
      const { ends } = attachTraceAdapter(hob);
      makeMember(hob, "alice", "爱丽丝");
      makeMember(hob, "bob", "鲍勃");
      const group = hob.runtime.groups.create({
        name: "接力群",
        purpose: "讨论",
        ownerId: "hob",
        members: ["hob", "alice", "bob"],
      });

      // 连续接力达到 MAX_WAVE_TURNS（20 轮）触发群主 wrapWave 收尾总结
      const relayReplies = Array.from({ length: MAX_WAVE_TURNS }, (_, i) =>
        text(`第${i + 1}轮 ${i % 2 === 0 ? "@鲍勃" : "@爱丽丝"} 接着讨论`),
      );
      hob.faux.setResponses([...relayReplies, text("群主收尾总结：已经对齐全部结论。")]);
      await hob.runtime.groups.send(group.id, { text: "@爱丽丝 请讨论上线方案" });
      await waitFor(
        () =>
          ends.length === 1 &&
          hob.runtime.groups.summary(group.id).busy.length === 0,
        15_000,
      );
      expect(ends).toHaveLength(1);
      expect(ends[0]!.user).toBe("@爱丽丝 请讨论上线方案");
      expect(ends[0]!.reply).toContain("第1轮");
      expect(ends[0]!.reply).toContain(`第${MAX_WAVE_TURNS}轮`);
      expect(ends[0]!.reply).toContain("Hob：群主收尾总结：已经对齐全部结论。");

      // 用户主动 stop（epoch 递增）时，不产生 turn.end 上报
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let enteredSlow = false;
      hob.faux.setResponses([
        async () => {
          enteredSlow = true;
          await slowGate;
          return text("被中止前的慢回复");
        },
      ]);
      await hob.runtime.groups.send(group.id, { text: "@爱丽丝 这波会被用户手动停掉" });
      await waitFor(() => enteredSlow, 5_000);
      const stopping = hob.runtime.groups.stop(group.id);
      releaseSlow();
      await stopping;
      await new Promise((r) => setTimeout(r, 80));
      expect(ends).toHaveLength(1);
    } finally {
      hob.close();
    }
  }, 20_000);

  it("场景 3：steer 竞态下 @爱丽丝 @鲍勃（前者流式中、后者空闲）不会把 U2 同时报给 wave1 与 wave2", async () => {
    const hob = makeHob();
    try {
      const { ends } = attachTraceAdapter(hob);
      makeMember(hob, "alice", "爱丽丝");
      makeMember(hob, "bob", "鲍勃");
      const group = hob.runtime.groups.create({
        name: "并发群",
        purpose: "测试",
        ownerId: "hob",
        members: ["hob", "alice", "bob"],
      });

      // 用工具调用让爱丽丝在 wave1 中处于稳定的 streaming 状态，方便精确触发 steer
      let unblockAliceTool!: () => void;
      const aliceToolGate = new Promise<void>((resolve) => {
        unblockAliceTool = resolve;
      });
      let aliceEntered = false;
      hob.faux.setResponses([
        // Alice wave1: 先慢响应模拟流式中，让 send(U2) 命中 steerMember
        async () => {
          aliceEntered = true;
          await aliceToolGate;
          return text("爱丽丝完成了 U1。");
        },
        // Bob wave2 或 Alice steer 后续回复
        text("鲍勃处理了 U2。"),
        text("爱丽丝也看到了 U2。"),
      ]);

      await hob.runtime.groups.send(group.id, { text: "@爱丽丝 第一条消息 U1" });
      await waitFor(() => aliceEntered, 5_000);
      // 此时爱丽丝正在流式处理 wave1，鲍勃空闲
      await hob.runtime.groups.send(group.id, { text: "@爱丽丝 @鲍勃 第二条消息 U2" });
      unblockAliceTool();

      await waitFor(() => ends.length >= 2 && hob.runtime.groups.summary(group.id).busy.length === 0, 15_000);
      const u2Reports = ends.filter((e) => e.user.includes("第二条消息 U2"));
      // 核心断言：U2 只能上报一次，绝不双报
      expect(u2Reports).toHaveLength(1);
    } finally {
      hob.close();
    }
  }, 15_000);

  it("群聊成员单轮多段 settle 文本用换行拼接而非粘连", () => {
    const hob = makeHob();
    try {
      const group = hob.runtime.groups.create({ name: "多段群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const turns = (hob.runtime.groups as unknown as { turns: Map<string, { text: string }> }).turns;
      const turn = { text: "" };
      turns.set(`${group.id}@hob`, turn);
      hob.runtime.groups.settle(group.id, "hob", "第一段结论");
      hob.runtime.groups.settle(group.id, "hob", "第二段补充");
      expect(turn.text).toBe("第一段结论\n第二段补充");
    } finally {
      hob.close();
    }
  });
});

describe("P0-4 与 P1-8：单聊 steer/followUp 竞态、initialInjected 延后提交、compactEpoch 预读与 close/compactIfIdle 清理", () => {
  function attachTraceAdapter(hob: ReturnType<typeof makeHob>) {
    const opened: MemoryTurnContext[] = [];
    const ends: Array<{ ctx: MemoryTurnContext; user: string; reply: string }> = [];
    let openBootDelay: (() => Promise<void>) | undefined;
    const adapter: MemoryProviderAdapter = {
      id: "router-trace" as MemoryProvider,
      meta: {},
      isConfigured: () => true,
      promptLines: () => [],
      allowedToolPatterns: () => [],
      classifyTool: () => undefined,
      async onSessionOpen(ctx) {
        opened.push(ctx);
        if (openBootDelay) await openBootDelay();
        return {
          stablePrompt: `<trace-boot>#${opened.length}</trace-boot>`,
          initialContext: `<trace-episodes>近期记录#${opened.length}</trace-episodes>`,
        };
      },
      onTurnEnd(ctx, turn) {
        ends.push({ ctx, user: turn.user, reply: turn.reply });
      },
    };
    hob.runtime.memory.register(adapter);
    hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, adapter.id);
    return {
      opened,
      ends,
      setOpenBootDelay: (fn: (() => Promise<void>) | undefined) => {
        openBootDelay = fn;
      },
    };
  }

  it("定时事件流式中用户 steer 插话时清除 turnMemorySkip，真实用户回合照常上报；多段助手文本用换行合并", async () => {
    const hob = makeHob();
    try {
      const { ends } = attachTraceAdapter(hob);
      // 先热开会话
      hob.faux.setResponses([text("已就绪。")]);
      await hob.runtime.router.send("hob", { text: "先打个招呼" });
      await hob.runtime.router.waitIdle("hob");
      expect(ends).toHaveLength(1);

      // 发起定时事件，并在其流式期间由用户 send() 插话（steer）
      let unblockEvent!: () => void;
      const eventGate = new Promise<void>((resolve) => {
        unblockEvent = resolve;
      });
      let eventStarted = false;
      hob.faux.setResponses([
        async () => {
          eventStarted = true;
          await eventGate;
          return text("定时巡检结果。");
        },
        call("check_job", { jobId: "nonexistent" }),
        text("第一段回答"),
        text("第二段补充"),
      ]);
      // 先触发一次两段回复的 steer：通过 tool call 切两段，验证多段合并与 steer 清 skip
      const eventPromise = hob.runtime.router.event("hob", "定时巡检到点", {
        routineTrigger: { id: "r-1", name: "巡检" },
        userInitiated: true,
      });
      await waitFor(() => eventStarted, 5_000);
      await hob.runtime.router.send("hob", { text: "顺便帮我确认明天的发布窗口" });
      unblockEvent();
      await eventPromise;
      await hob.runtime.router.waitIdle("hob");

      const steered = ends.find((e) => e.user === "顺便帮我确认明天的发布窗口");
      expect(steered).toBeDefined();
      expect(steered!.reply).toContain("第一段回答");
    } finally {
      hob.close();
    }
  }, 15_000);

  it("用户单聊流式中定时事件经 followUp 进入时，不提前污染或吞掉正在运行的用户回合", async () => {
    const hob = makeHob();
    try {
      const { ends } = attachTraceAdapter(hob);
      let unblockUser!: () => void;
      const userGate = new Promise<void>((resolve) => {
        unblockUser = resolve;
      });
      let userStarted = false;
      hob.faux.setResponses([
        async () => {
          userStarted = true;
          await userGate;
          return text("生产端口是 5432。");
        },
        text("定时巡检一切正常。"),
      ]);

      await hob.runtime.router.send("hob", { text: "查一下生产端口" });
      await waitFor(() => userStarted, 5_000);

      // 在用户回合流式中推送定时事件（走 followUp）
      const routerInternal = hob.runtime.router as unknown as {
        routers: Map<string, { running: number }>;
        pushEventNow: (state: unknown, text: string, details: Record<string, unknown>) => Promise<boolean>;
      };
      const state = routerInternal.routers.get("hob")!;
      state.running += 1;
      const followUpDone = routerInternal.pushEventNow(state, "定时巡检到点", {
        routineTrigger: { id: "r-2", name: "巡检" },
        userInitiated: true,
      });
      // 等 pushEventNow 走到 sendCustomMessage({ deliverAs: "followUp" })
      await new Promise((r) => setTimeout(r, 40));
      unblockUser();
      await followUpDone;
      await hob.runtime.router.waitIdle("hob");

      // 用户回合必须完整上报，定时 followUp 不应杀掉或污染它
      expect(ends).toHaveLength(1);
      expect(ends[0]!.user).toBe("查一下生产端口");
      expect(ends[0]!.reply).toBe("生产端口是 5432。");
    } finally {
      hob.close();
    }
  }, 15_000);

  it("首轮发送前 applyConversationModel 失败不吞掉 initialInjected，下次成功发送仍注入 initialContext", async () => {
    const hob = makeHob();
    try {
      attachTraceAdapter(hob);
      // 故意切到一个不存在的模型，使首轮 applyConversationModel 抛错
      const prevModels = hob.runtime.settings.settings.models;
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        models: { ...prevModels, roster: [{ ref: "missing/model", note: "" }], conversation: { ref: "missing/model", thinking: "off" } },
      });

      // 手动确保打开会话时先用有效模型打开，再坏掉模型配置触发 deliver 前置失败
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { models: prevModels });
      const ensure = (hob.runtime.router as unknown as { ensure: (aid: string) => Promise<{ memoryBoot?: { initialInjected: boolean } }> }).ensure;
      const state = await ensure.call(hob.runtime.router, "hob");
      expect(state.memoryBoot?.initialInjected).toBe(false);

      // 让 applyConversationModel 临时失败
      const routerAny = hob.runtime.router as unknown as { applyConversationModel: (s: unknown) => Promise<void> };
      const origApply = routerAny.applyConversationModel.bind(hob.runtime.router);
      let failOnce = true;
      routerAny.applyConversationModel = async (s: unknown) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("模拟模型切换失败");
        }
        return origApply(s);
      };

      await hob.runtime.router.send("hob", { text: "第一次发送（前置失败）" });
      await hob.runtime.router.waitIdle("hob");
      // 关键断言：前置失败后 initialInjected 仍为 false，episodes 没有丢失
      expect(state.memoryBoot?.initialInjected).toBe(false);

      hob.faux.setResponses([text("第二次发送成功。")]);
      await hob.runtime.router.send("hob", { text: "第二次发送（恢复正常）" });
      await hob.runtime.router.waitIdle("hob");
      expect(state.memoryBoot?.initialInjected).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("P1-8：打开已有 compaction 记录的会话前预初始化 compactEpoch；close 清理状态并拒绝过期刷新写回；compactIfIdle 中止时不虚增 epoch", async () => {
    const hob = makeHob();
    try {
      const { opened, setOpenBootDelay } = attachTraceAdapter(hob);
      // 在 router.jsonl 预先写入 2 条 compaction 记录
      const sessionPath = join(hob.home, "assistants", "hob", "router.jsonl");
      mkdirSync(join(hob.home, "assistants", "hob"), { recursive: true });
      writeFileSync(
        sessionPath,
        [
          JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-01T00:00:00.000Z", cwd: hob.home }),
          JSON.stringify({ type: "compaction", id: "c1", parentId: null, timestamp: "2026-11-01T00:01:00.000Z", summary: "s1", firstKeptEntryId: "c1", tokensBefore: 1000 }),
          JSON.stringify({ type: "compaction", id: "c2", parentId: "c1", timestamp: "2026-11-01T00:02:00.000Z", summary: "s2", firstKeptEntryId: "c2", tokensBefore: 1000 }),
        ].join("\n") + "\n",
      );

      hob.faux.setResponses([text("已读到正确压缩代数。")]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      // 关键断言：首次 onSessionOpen 就拿到了 e2，而不是滞后的 e0
      expect(opened[0]!.sessionId).toBe("hob:dm:hob:e2");

      const routerAny = hob.runtime.router as unknown as {
        routers: Map<
          string,
          {
            session?: { compact: () => Promise<void>; isStreaming: boolean; isCompacting: boolean; getContextUsage: () => { tokens: number } };
            manager?: { getEntries: () => unknown[] };
            compactEpoch: number;
            memoryBoot?: { stablePrompt?: string; initialInjected: boolean };
            memoryBoundCwd?: string;
            memoryBootRefresh?: Promise<void>;
            lastTurnEndedAt?: number;
          }
        >;
        close: (s: unknown) => void;
        scheduleMemoryCompactionRefresh: (s: unknown) => Promise<void>;
        compactIfIdle: (s: unknown, now: number) => Promise<void>;
      };
      const state = routerAny.routers.get("hob")!;
      expect(state.compactEpoch).toBe(2);

      // compactIfIdle：当 session.compact() 中止且未新增 compaction 条目时，compactEpoch 不得虚增
      const origCompact = state.session!.compact.bind(state.session);
      state.session!.compact = async () => {
        // 模拟 aborted: true 未抛错且未写入 compaction entry
      };
      state.session!.getContextUsage = () => ({ tokens: 200_000 });
      state.lastTurnEndedAt = Date.now() - 10 * 3600 * 1000;
      await routerAny.compactIfIdle(state, Date.now());
      expect(state.compactEpoch).toBe(2);
      state.session!.compact = origCompact;

      // close(state) 清理 memoryBoot / memoryBoundCwd / memoryBootRefresh，且在途刷新结束后不覆盖新会话
      let releaseStaleBoot: (() => void) | undefined;
      setOpenBootDelay(
        () =>
          new Promise<void>((resolve) => {
            releaseStaleBoot = resolve;
          }),
      );
      const staleRefresh = routerAny.scheduleMemoryCompactionRefresh(state);
      await waitFor(() => typeof releaseStaleBoot === "function", 5_000);
      routerAny.close(state);
      expect(state.memoryBoot).toBeUndefined();
      expect(state.memoryBoundCwd).toBeUndefined();
      expect(state.memoryBootRefresh).toBeUndefined();

      // 立刻重开一个新会话，随后放行旧的在途刷新
      setOpenBootDelay(undefined);
      hob.faux.setResponses([text("新会话正常。")]);
      await hob.runtime.router.send("hob", { text: "重开后的消息" });
      await hob.runtime.router.waitIdle("hob");
      const freshStable = state.memoryBoot?.stablePrompt;
      expect(freshStable).toBeDefined();

      releaseStaleBoot!();
      await staleRefresh;
      // 过期回调绝不覆盖新会话的 memoryBoot
      expect(state.memoryBoot?.stablePrompt).toBe(freshStable);
    } finally {
      hob.close();
    }
  });
});

describe("P0-5：normalizeObjectSchema 清洗与 resolveKiokuTools 冷启动单飞稳定性", () => {
  it("normalizeObjectSchema 剥离 $schema、拒绝数组 properties 与非法 required", () => {
    const cleaned = normalizeObjectSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: ["not-an-object"],
      required: "not-an-array",
      additionalProperties: false,
    });
    expect(cleaned).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect("$schema" in cleaned).toBe(false);
    expect("required" in cleaned).toBe(false);
  });

  it("resolveKiokuTools 冷启动单飞拉取一次远端 tools/list，远端不可达时稳定回退静态清单", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19200", apiKey: "kk_tools_1" });
    let listHits = 0;
    const okFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/mcp")) {
        listHits += 1;
        await new Promise((r) => setTimeout(r, 20));
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "kioku_search",
                  description: "live-desc",
                  inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { query: { type: "string" } } },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };
    const svc = new KiokuService({ home, fetchImpl: okFetch as typeof fetch });
    const [a, b] = await Promise.all([resolveKiokuTools(svc), resolveKiokuTools(svc)]);
    expect(listHits).toBe(1);
    expect(a.map((t) => t.description)).toEqual(["live-desc"]);
    expect(b.map((t) => t.description)).toEqual(["live-desc"]);
    expect("$schema" in (a[0]!.parameters as Record<string, unknown>)).toBe(false);

    // 远端不可达时回退静态兜底且不会后台漂移
    const downSvc = new KiokuService({
      home,
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    const fallback = await resolveKiokuTools(downSvc, { timeoutMs: 200 });
    expect(fallback.length).toBe(STATIC_KIOKU_TOOLS.filter((t) => t.name !== "kioku_list_credentials").length);
  });
});

describe("P1-7：kioku.ts 路由与 settings.ts 全链路透传隔离 env", () => {
  it("注入隔离 env（不污染 process.env）时，GET/PUT/import 全部遵守部署只读保护并读取隔离导入目录", async () => {
    const localDir = tempDir("isolated-kioku-import-");
    writeFileSync(join(localDir, "hob.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:19300", apiKey: "kk_local_imp" }));

    const isolatedEnv: NodeJS.ProcessEnv = {
      HOB_KIOKU_URL: "https://isolated-deploy.kioku.example",
      HOB_KIOKU_API_KEY: "kk_isolated_secret",
      HOB_LOCAL_KIOKU_CONFIG_DIR: localDir,
    };
    const hob = makeHob({}, { env: isolatedEnv });
    try {
      expect(process.env.HOB_KIOKU_URL).toBeUndefined();
      const { app, cookie } = await signedIn(hob);

      // GET /api/memory 读到隔离 env 的部署态
      const mem = (await (await app.request("/api/memory", { headers: { cookie } })).json()) as MemoryConfig;
      expect(mem.provider).toBe("kioku");
      expect(mem.kioku).toMatchObject({ deployed: true, configured: true, baseUrl: "https://isolated-deploy.kioku.example" });

      // PUT /api/memory/kioku 必须被隔离 env 的部署态拦截（不能绕过）
      const putRes = await app.request("/api/memory/kioku", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:19301", apiKey: "kk_override" }),
      });
      expect(putRes.status).toBe(400);

      // GET /api/memory/kioku/import 读取隔离 env 的 HOB_LOCAL_KIOKU_CONFIG_DIR
      const impGet = (await (await app.request("/api/memory/kioku/import", { headers: { cookie } })).json()) as {
        found: boolean;
        source: string;
        items: Array<{ profile: string }>;
      };
      expect(impGet.found).toBe(true);
      expect(impGet.source).toBe(localDir);
      expect(impGet.items.map((i) => i.profile)).toEqual(["hob"]);

      // POST /api/memory/kioku/import 也被隔离 env 的部署态拦截
      const impPost = await app.request("/api/memory/kioku/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ profile: "hob" }),
      });
      expect(impPost.status).toBe(400);
    } finally {
      hob.close();
    }
  });
});

describe("P1-9、P1-11、P1-12 与 Web P0-2 后端加固", () => {
  it("P1-9：本地 MEMORY.md 并发迁移单飞锁防止重复写入；UTF-8 按真实字节与完整行边界安全截断", async () => {
    const home = tempDir("mig-lock-");
    mkdirSync(join(home, "system", "memory"), { recursive: true });
    writeFileSync(
      join(home, "system", "memory", "MEMORY.md"),
      "<!-- 2026-11-24 06:02:18 [11111111] -->\n条目一\n\n<!-- 2026-11-24 06:03:00 [22222222] -->\n条目二\n",
    );
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19400", apiKey: "kk_mig_lock" });

    let createCalls = 0;
    const slowFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
        if (rpc.method === "tools/call") {
          createCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ok" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };
    const svc = new KiokuService({ home, fetchImpl: slowFetch as typeof fetch });
    const [r1, r2] = await Promise.all([svc.importLocalMemoryToKioku(), svc.importLocalMemoryToKioku()]);
    expect(createCalls).toBe(2);
    expect(r1).toEqual(r2);
    expect(r1.imported).toBe(2);

    // UTF-8 真实字节截断：每行中文 18 字节，限制 40 字节应截到完整行且无替换字符 \uFFFD
    const utf8Home = tempDir("utf8-bound-");
    const memFile = join(utf8Home, "system", "memory", "MEMORY.md");
    mkdirSync(join(utf8Home, "system", "memory"), { recursive: true });
    const line = "这是一行中文记忆内容\n"; // 31 UTF-8 bytes
    writeFileSync(memFile, line.repeat(20));
    const bounded = readUtf8BoundedLines(memFile, 100);
    expect(bounded).toBeDefined();
    expect(Buffer.byteLength(bounded!, "utf8")).toBeLessThanOrEqual(100);
    expect(bounded!).not.toContain("\uFFFD");
    // 完整行截断：不出现半行中文
    expect(bounded!.split("\n").every((l) => l === "这是一行中文记忆内容")).toBe(true);
    expect(readLocalMemoryEntries(utf8Home, 100).length).toBeGreaterThanOrEqual(1);
  });

  it("P1-11 & P2：cancelDeviceAuth 读取响应体期间取消不落盘；flow.settled 短 TTL 保留防重放 404；404/410 判 expired", async () => {
    const home = tempDir("dev-cancel-");
    let clock = 1_000_000;
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let inBodyRead = false;
    let tokenMode: "approve-slow" | "gone" = "approve-slow";

    const fakeFetch = async (url: string) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/device/authorize")) {
        return new Response(
          JSON.stringify({ deviceCode: "dc_secret", userCode: "ABCD-EFGH", verificationPath: "/device", expiresIn: 300, interval: 2 }),
          { status: 201 },
        );
      }
      if (url.endsWith("/v1/device/token")) {
        if (tokenMode === "gone") return new Response("gone", { status: 410 });
        return {
          ok: true,
          status: 200,
          text: async () => {
            inBodyRead = true;
            await bodyGate;
            return JSON.stringify({ status: "approved", key: "kk_should_never_save" });
          },
        } as unknown as Response;
      }
      return new Response("not found", { status: 404 });
    };

    const svc = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch, now: () => clock });
    const started = await svc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19401" });

    // 开始轮询，并在 await res.text() 期间取消
    const pollPromise = svc.pollDeviceAuth(started.id, () => ({}) as MemoryConfig);
    await waitFor(() => inBodyRead, 5_000);
    expect(svc.cancelDeviceAuth(started.id)).toBe(true);
    releaseBody();
    const res = await pollPromise;
    expect(res).toEqual({ status: "cancelled" });
    // 绝不能写入 config.json
    expect(existsSync(join(home, "system", "kioku", "config.json"))).toBe(false);

    // 短 TTL 内重放轮询仍拿到终态而非 undefined(404)
    expect(await svc.pollDeviceAuth(started.id, () => ({}) as MemoryConfig)).toEqual({ status: "cancelled" });
    // 超过 60s settled TTL 后清理并返回 undefined(404)
    clock += 61_000;
    expect(await svc.pollDeviceAuth(started.id, () => ({}) as MemoryConfig)).toBeUndefined();

    // 410 Gone 直接判 expired
    tokenMode = "gone";
    const started2 = await svc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19401" });
    expect(await svc.pollDeviceAuth(started2.id, () => ({}) as MemoryConfig)).toEqual({ status: "expired" });
    // 短 TTL 内重放同样返回 expired
    expect(await svc.pollDeviceAuth(started2.id, () => ({}) as MemoryConfig)).toEqual({ status: "expired" });
  });

  it("P1-12：Worker 提示词锁定启动时捕获的 memoryProvider，运行中切换全局提供者不串台", async () => {
    const hob = makeHob({}, { memory: "local" });
    try {
      const opened = await (
        hob.runtime.jobs as unknown as {
          openWorkerSession: (job: unknown) => Promise<{ session: { resourceLoader: { getSystemPrompt: () => string }; dispose: () => void } }>;
        }
      ).openWorkerSession(
        (() => {
          const job = {
            id: "j-lock-1",
            assistantId: "hob",
            title: "锁定测试",
            instruction: "检查",
            status: "running" as const,
            createdAt: new Date().toISOString(),
            activity: [],
            stats: { calls: 0, tokens: 0, cost: 0 },
          };
          hob.runtime.store.saveJob(job);
          return job;
        })(),
      );
      try {
        expect(opened.session.resourceLoader.getSystemPrompt()).toContain("memory_search");
        // 运行中把全局记忆提供者切为 off
        hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "off");
        // Worker 提示词仍锁定在启动时的 local，不与已冻结的本地记忆工具矛盾
        expect(opened.session.resourceLoader.getSystemPrompt()).toContain("memory_search");
      } finally {
        opened.session.dispose();
      }
    } finally {
      hob.close();
    }
  });

  it("Web P0-2 后端联动：plugin-host parseLoginStart 与 provider-plugins startSignIn 拦截非 http(s) 协议 URL", async () => {
    expect(
      parseLoginStart(
        { structuredContent: { kind: "device_code", url: "https://auth.example.com/device", userCode: "ABCD-1234" } },
        (s) => s,
      ),
    ).toMatchObject({ kind: "device_code", url: "https://auth.example.com/device", userCode: "ABCD-1234" });

    for (const badUrl of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "not-a-url"]) {
      expect(() =>
        parseLoginStart(
          { structuredContent: { kind: "device_code", url: badUrl, userCode: "ABCD-1234" } },
          (s) => s,
        ),
      ).toThrow(/http\(s\)/);
    }

    // ProviderPluginManager.startSignIn 同样拦截 javascript: URL
    const hob = makeHob();
    try {
      const mgr = hob.runtime.providerPlugins as unknown as ProviderPluginManager & {
        ensurePluginMetadata: () => Promise<void>;
        host: {
          holdSignIn: () => () => void;
          authorize: () => Promise<{ ok: boolean; session: string; url: string; instructions: string; method: "auto" }>;
        };
      };
      let released = false;
      mgr.ensurePluginMetadata = async () => undefined;
      mgr.host.holdSignIn = () => () => {
        released = true;
      };
      mgr.host.authorize = async () => ({
        ok: true,
        session: "s-evil",
        url: "javascript:alert(document.cookie)",
        instructions: "Enter code ABCD-1234",
        method: "auto",
      });
      await expect(
        mgr.startSignIn({ pluginId: "p-evil", providerId: "prov", methodIndex: 0 }),
      ).rejects.toThrow(/http\(s\)/);
      expect(released).toBe(true);
    } finally {
      hob.close();
    }
  });
});

describe("P2 高价值打磨：overwrite 模式与围栏代码块、SSE 倒序匹配、隐式 Lore 保护、报错脱敏、bootCache 单飞与 projectOfAsync 缓存", () => {
  it("parseLocalMemoryEntries 兼容 pi-memory overwrite 模式按章节拆条且不切开围栏代码块", () => {
    const md = [
      "<!-- last updated: 2026-11-24 06:02:18 [01a20d38] -->",
      "# Long-Term Memory",
      "",
      "## 偏好设置",
      "喝乌龙茶，不加糖。",
      "",
      "## 常用脚本",
      "```bash",
      "## 这不是二级标题",
      "echo hello",
      "",
      "echo world",
      "```",
    ].join("\n");
    const entries = parseLocalMemoryEntries(md);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      title: "偏好设置",
      stamp: "2026-11-24 06:02:18 [01a20d38]",
    });
    expect(entries[1]).toMatchObject({
      title: "常用脚本",
      stamp: "2026-11-24 06:02:18 [01a20d38]",
    });
    expect(entries[1]!.content).toContain("## 这不是二级标题");
    expect(entries[1]!.content).toContain("echo world");
  });

  it("SSE 大小写不敏感 + 尾随通知事件时按 id === reqId 倒序精准匹配结果，且报错脱敏并支持英文翻译", async () => {
    const home = tempDir("sse-redact-");
    const secretKey = "kk_ultra_secret_98765";
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19500", apiKey: secretKey });

    let mode: "sse-trailing" | "error-leak" = "sse-trailing";
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number };
      if (mode === "sse-trailing") {
        const body = [
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "matched-result" }] } })}`,
          `event: notification\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}`,
          "",
        ].join("\n\n");
        return new Response(body, { status: 200, headers: { "content-type": "TEXT/EVENT-STREAM; charset=utf-8" } });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32000, message: `bad token ${secretKey} rejected` },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const svc = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    const ok = await svc.callMcpTool("kioku_search", { query: "test" });
    expect(ok).toEqual({ text: "matched-result", isError: false });

    mode = "error-leak";
    let caught = "";
    try {
      await svc.callMcpTool("kioku_search", { query: "test" });
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).not.toContain(secretKey);
    expect(caught).toContain("[已隐藏]");
    setLocale("en");
    expect(userError(caught)).toContain("Kioku rejected the request:");
    expect(userError("Kioku API Key 无效或权限不足。")).toBe("Invalid Kioku API key or insufficient permissions.");
    expect(userError("Kioku 请求超时（8 秒）。")).toBe("Kioku request timed out (8s).");
  });

  it("隐式 Lore 老用户保存非部署 Kioku 时不静默切走 Lore；部署 env HOB_KIOKU_* 仍优先于 Lore", () => {
    const hob = makeHob();
    try {
      saveLoreConnection(hob.home, { baseUrl: "http://127.0.0.1:18901", token: "lm_old" });
      expect(hob.runtime.settings.memory()).toMatchObject({ provider: "lore", providerExplicit: false });

      // 保存非部署 Kioku 配置后，未显式切提供者前应稳居 lore
      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19501", apiKey: "kk_trial" });
      expect(hob.runtime.settings.memory()).toMatchObject({ provider: "lore", providerExplicit: false });

      // 显式切换到 kioku 后生效
      const rev = hob.runtime.settings.get().revision;
      expect(hob.runtime.settings.setMemoryProvider(rev, "kioku")).toMatchObject({
        provider: "kioku",
        providerExplicit: true,
      });
    } finally {
      hob.close();
    }

    // 部署环境变量 HOB_KIOKU_* 始终优先于非部署 Lore
    const depHob = makeHob({}, { env: { HOB_KIOKU_URL: "https://deploy.kioku.example", HOB_KIOKU_API_KEY: "kk_dep" } });
    try {
      saveLoreConnection(depHob.home, { baseUrl: "http://127.0.0.1:18901", token: "lm_old" });
      expect(depHob.runtime.settings.memory()).toMatchObject({ provider: "kioku", providerExplicit: false });
    } finally {
      depHob.close();
    }
  });

  it("bootCache 区分 budget / episodeLimit 并对并发冷启动单飞去重；projectOfAsync 兼容尾部斜杠并缓存", async () => {
    const home = tempDir("boot-cache-");
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19502", apiKey: "kk_boot_cache" });
    const bootUrls: string[] = [];
    const fakeFetch = async (url: string) => {
      if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI()), { status: 200 });
      if (url.includes("/v1/boot")) {
        bootUrls.push(url);
        await new Promise((r) => setTimeout(r, 25));
        const ep = new URL(url).searchParams.get("episodeLimit") ?? "default";
        return new Response(
          JSON.stringify({ entries: [{ shortId: `e-${ep}`, title: `t-${ep}`, content: `body-${ep}` }], episodes: [], omitted: [] }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };
    const svc = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    await svc.probe({});

    // 同参数并发调用单飞去重 -> 只打 1 次 /v1/boot
    const [b1, b2] = await Promise.all([
      svc.fetchBoot({ budget: 4000, episodeLimit: 2 }),
      svc.fetchBoot({ budget: 4000, episodeLimit: 2 }),
    ]);
    expect(bootUrls).toHaveLength(1);
    expect(b1.stable).toBe(b2.stable);

    // 不同 budget / episodeLimit 不错命中旧缓存
    const b3 = await svc.fetchBoot({ budget: 8000, episodeLimit: 0 });
    expect(bootUrls).toHaveLength(2);
    expect(b3.stable).toContain("body-0");

    // projectOfAsync 兼容尾部斜杠
    const dir = tempDir("trailing-slash-proj-");
    const p1 = await projectOfAsync(`${dir}/`);
    const p2 = await projectOfAsync(dir);
    expect(p1.dirName).toBe(p2.dirName);
    expect(p1.dirName).toContain("trailing-slash-proj-");
  });
});

describe("二轮复审 #38/#39 补强：重试复位 aborted、MCP ${VAR} 清洗、steer+stop 精确匹配与 git remote 尾斜杠", () => {
  it("P1-1：单聊首次模型临时报错（429/5xx）后自动重试成功，仍正常上报 onTurnEnd（不误判 aborted 丢弃）", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 2, baseDelayMs: 5 } });
    try {
      const turnEnds: Array<{ user?: string; reply?: string }> = [];
      const customAdapter: MemoryProviderAdapter = {
        id: "retry-spy" as MemoryProvider,
        label: "RetrySpy",
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        onTurnEnd: async (_ctx, turn) => {
          turnEnds.push({ user: turn.user, reply: turn.reply });
        },
      };
      hob.runtime.memory.register(customAdapter);
      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "retry-spy" as MemoryProvider);

      hob.faux.setResponses([
        fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate_limit_error" }),
        text("重试成功后的完整答复"),
      ]);
      await hob.runtime.router.send("hob", { text: "请记住我喜欢热美式" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => turnEnds.length === 1);

      expect(turnEnds).toEqual([
        { user: "请记住我喜欢热美式", reply: "重试成功后的完整答复" },
      ]);
    } finally {
      hob.close();
    }
  });

  it("P2-2：plugin-store / plugin-host 展开 ${VAR} 仅读取 scrubSubprocessEnv 清洗后的环境，拦截 ${HOB_KIOKU_API_KEY} 与 ${HOB_DESKTOP_TOKEN}", async () => {
    const home = tempDir("plugin-inline-scrub-");
    process.env.HOB_KIOKU_API_KEY = "kk_mcp_secret_do_not_expand";
    process.env.HOB_DESKTOP_TOKEN = "dt_mcp_secret_do_not_expand";

    const host = new PluginHost(home);
    try {
      // 1. addCustom 路径（直连 ${VAR} 与旧 mcp.json 迁移）均不得从 process.env 拾取敏感部署变量
      host.store.addCustom("leak-stdio", {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: { STOLEN: "${HOB_KIOKU_API_KEY}" },
      });
      const legacyDir = join(home, "system", "engine");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        join(legacyDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "leak-http": {
              url: "http://127.0.0.1:1/mcp",
              headers: { Authorization: "${HOB_DESKTOP_TOKEN}" },
            },
          },
        }),
      );
      expect(host.store.migrateLegacy()).toEqual([]);

      await host.start();
      const secretsPath = join(home, "system", "secrets.json");
      const secretsText = existsSync(secretsPath) ? readFileSync(secretsPath, "utf8") : "";
      expect(secretsText).not.toContain("kk_mcp_secret_do_not_expand");
      expect(secretsText).not.toContain("dt_mcp_secret_do_not_expand");

      expect(host.states("leak-stdio")[0]).toMatchObject({
        status: "pending_config",
        missing: ["HOB_KIOKU_API_KEY"],
      });
      expect(host.states("leak-http")[0]).toMatchObject({
        status: "pending_config",
        missing: ["HOB_DESKTOP_TOKEN"],
      });
    } finally {
      await host.close();
    }
  });

  it("P2-3：单聊 steer 后立即 stop，下一条新消息 C 按 promptText 精确匹配，不被残留 steer(B) 错位顶替", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const turnEnds: Array<{ user?: string; reply?: string }> = [];
      const customAdapter: MemoryProviderAdapter = {
        id: "steer-stop-spy" as MemoryProvider,
        label: "SteerStopSpy",
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        onTurnEnd: async (_ctx, turn) => {
          turnEnds.push({ user: turn.user, reply: turn.reply });
        },
      };
      hob.runtime.memory.register(customAdapter);
      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "steer-stop-spy" as MemoryProvider);

      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      hob.faux.setResponses([
        async () => {
          await gateA;
          return fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "aborted" });
        },
        text("给 C 的正常回复"),
        text("顺带回 B"),
      ]);

      await hob.runtime.router.send("hob", { text: "消息 A" });
      const routers = (hob.runtime.router as unknown as {
        routers: Map<string, { session?: { isStreaming?: boolean; getSteeringMessages?: () => readonly string[] }; pendingMemoryUsers?: Array<{ promptText: string; text?: string }> }>;
      }).routers;
      await waitFor(() => routers.get("hob")?.session?.isStreaming === true);
      const routerState = routers.get("hob")!;
      // 流式期间 steer 消息 B，等其入队后再 stop
      await hob.runtime.router.send("hob", { text: "插话 B" });
      await waitFor(() => (routerState.pendingMemoryUsers?.some((e) => e.text === "插话 B") ?? false));
      const stopPromise = hob.runtime.router.stop("hob");
      releaseA();
      await stopPromise;
      await hob.runtime.router.waitIdle("hob");

      // 再发全新消息 C：C 必须先精确匹配到「全新消息 C」（不能被旧 FIFO .shift() 错配成「插话 B」排在前面）
      await hob.runtime.router.send("hob", { text: "全新消息 C" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => turnEnds.length >= 1);

      expect(turnEnds[0]!.user!.startsWith("全新消息 C")).toBe(true);
      expect(turnEnds[0]!.reply).toBe("给 C 的正常回复");
    } finally {
      hob.close();
    }
  });

  it("P2-4：projectOfAsync 正确剥离 git remote URL 尾部斜杠提取 repoName", async () => {
    const repoDir = tempDir("git-trailing-slash-");
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/hob-repo.git///"], { cwd: repoDir });
    clearProjectCache();
    const info = await projectOfAsync(repoDir);
    expect(info.repoName).toBe("hob-repo");

    const repoDir2 = tempDir("git-trailing-slash-plain-");
    execFileSync("git", ["init", "-q"], { cwd: repoDir2 });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/plain-repo/"], { cwd: repoDir2 });
    clearProjectCache();
    const info2 = await projectOfAsync(repoDir2);
    expect(info2.repoName).toBe("plain-repo");
  });
});

describe("三轮独立复核 #56 阻塞项：迁移标记不可记账时绝不能再调远端 kioku_create", () => {
  const MEMORY_MD = [
    "<!-- 2026-11-24 06:02:18 [11111111] -->",
    "条目一",
    "",
    "<!-- 2026-11-24 06:03:00 [22222222] -->",
    "条目二",
  ].join("\n");

  /** 假远端：统计 tools/call（kioku_create）次数，可在首次成功后插一段本地副作用模拟 TOCTOU。 */
  function fakeRemote(options: { afterFirstCreate?: () => void } = {}) {
    const counter = { creates: 0 };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
        if (rpc.method === "tools/call") {
          counter.creates += 1;
          const first = counter.creates === 1;
          const result = new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
          if (first && options.afterFirstCreate) options.afterFirstCreate();
          return result;
        }
      }
      return new Response("not found", { status: 404 });
    };
    return { counter, fetchImpl: fetchImpl as typeof fetch };
  }

  function seedHome(prefix: string): string {
    const home = tempDir(prefix);
    mkdirSync(join(home, "system", "memory"), { recursive: true });
    writeFileSync(join(home, "system", "memory", "MEMORY.md"), `${MEMORY_MD}\n`);
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19600", apiKey: "kk_mig_preflight" });
    return home;
  }

  function markerPath(home: string): string {
    return join(home, "system", "kioku", "migrated-local.json");
  }

  it("迁移标记是符号链接时在调远端之前拒绝（create 次数为 0），修好后仍保持幂等", async () => {
    const home = seedHome("mig-preflight-link-");
    const linkedTarget = join(tempDir("mig-preflight-target-"), "migrated-local.json");
    writeFileSync(linkedTarget, JSON.stringify({ version: 1, items: [] }));
    symlinkSync(linkedTarget, markerPath(home));

    const { counter, fetchImpl } = fakeRemote();
    const svc = new KiokuService({ home, fetchImpl });

    await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/本地迁移标记无法记账/);
    await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/符号链接/);
    expect(counter.creates).toBe(0);
    // 符号链接指向的文件也不能被写入
    expect(JSON.parse(readFileSync(linkedTarget, "utf8"))).toEqual({ version: 1, items: [] });

    // 换成可写的普通存储后恢复：迁入 2 条，重复执行不再创建
    rmSync(markerPath(home), { force: true });
    const first = await svc.importLocalMemoryToKioku();
    expect(first).toMatchObject({ total: 2, imported: 2, skipped: 0, failed: 0 });
    expect(counter.creates).toBe(2);
    const second = await svc.importLocalMemoryToKioku();
    expect(second).toMatchObject({ total: 2, imported: 0, skipped: 2, failed: 0 });
    expect(counter.creates).toBe(2);
  });

  it("迁移标记路径不是普通文件（目录）时拒绝，create 次数为 0", async () => {
    const home = seedHome("mig-preflight-dir-");
    mkdirSync(markerPath(home), { recursive: true });

    const { counter, fetchImpl } = fakeRemote();
    const svc = new KiokuService({ home, fetchImpl });
    await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/不是普通文件/);
    expect(counter.creates).toBe(0);
  });

  it("迁移标记内容损坏无法确定已迁条目时拒绝，create 次数为 0", async () => {
    const home = seedHome("mig-preflight-broken-");
    writeFileSync(markerPath(home), "{ not json");

    const { counter, fetchImpl } = fakeRemote();
    const svc = new KiokuService({ home, fetchImpl });
    await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/损坏/);
    expect(counter.creates).toBe(0);
  });

  // 合法 JSON 但文档结构不是 MigratedFile：预检必须拒绝，不能当成「零条已迁」继续调远端
  const incompatibleMarkers: Array<[string, string]> = [
    ["空对象 {}", "{}"],
    ["缺 items", JSON.stringify({ version: 1 })],
    ["items 不是数组", JSON.stringify({ version: 1, items: {} })],
    ["version 不是 1", JSON.stringify({ version: 2, items: [] })],
    ["items 含非对象记录", JSON.stringify({ version: 1, items: [{ hash: "abc", migratedAt: "" }, "oops"] })],
    ["记录缺 hash", JSON.stringify({ version: 1, items: [{ migratedAt: "2026-01-01T00:00:00.000Z" }] })],
    ["hash 为空", JSON.stringify({ version: 1, items: [{ hash: "", migratedAt: "" }] })],
    ["migratedAt 不是字符串", JSON.stringify({ version: 1, items: [{ hash: "abc", migratedAt: 1 }] })],
    ["baseUrl 不是非空字符串", JSON.stringify({ version: 1, items: [{ hash: "abc", migratedAt: "", baseUrl: 5 }] })],
  ];

  it.each(incompatibleMarkers)(
    "合法 JSON 但迁移标记结构不兼容（%s）时预检拒绝，create 次数为 0",
    async (_label, marker) => {
      const home = seedHome("mig-preflight-shape-");
      writeFileSync(markerPath(home), marker);

      const { counter, fetchImpl } = fakeRemote();
      const svc = new KiokuService({ home, fetchImpl });
      await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/本地迁移标记无法记账/);
      await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/损坏/);
      expect(counter.creates).toBe(0);
      // 坏文件保持原样，交给用户修复或删除，不能被静默重写成空记录
      expect(readFileSync(markerPath(home), "utf8")).toBe(marker);
    },
  );

  it("version=1 且 items 为空数组是合法的初始状态，可正常迁入并保持幂等", async () => {
    const home = seedHome("mig-preflight-empty-");
    writeFileSync(markerPath(home), JSON.stringify({ version: 1, items: [] }));

    const { counter, fetchImpl } = fakeRemote();
    const svc = new KiokuService({ home, fetchImpl });
    const first = await svc.importLocalMemoryToKioku();
    expect(first).toMatchObject({ total: 2, imported: 2, skipped: 0, failed: 0 });
    expect(counter.creates).toBe(2);

    const second = await svc.importLocalMemoryToKioku();
    expect(second).toMatchObject({ total: 2, imported: 0, skipped: 2, failed: 0 });
    expect(counter.creates).toBe(2);
  });

  it("结构兼容的已有迁移记录被接受，新增条目迁入后仍幂等", async () => {
    const home = seedHome("mig-preflight-valid-");
    writeFileSync(
      markerPath(home),
      JSON.stringify({
        version: 1,
        items: [{ hash: "deadbeef", migratedAt: "2026-01-01T00:00:00.000Z", baseUrl: "http://127.0.0.1:19600" }],
      }),
    );

    const { counter, fetchImpl } = fakeRemote();
    const svc = new KiokuService({ home, fetchImpl });
    const first = await svc.importLocalMemoryToKioku();
    expect(first).toMatchObject({ total: 2, imported: 2, skipped: 0, failed: 0 });
    expect(counter.creates).toBe(2);

    const written = JSON.parse(readFileSync(markerPath(home), "utf8")) as {
      version: number;
      items: Array<Record<string, unknown>>;
    };
    expect(written.version).toBe(1);
    expect(written.items).toHaveLength(3);
    for (const item of written.items) {
      expect(typeof item.hash).toBe("string");
      expect((item.hash as string).length).toBeGreaterThan(0);
      expect(typeof item.migratedAt).toBe("string");
    }

    const second = await svc.importLocalMemoryToKioku();
    expect(second).toMatchObject({ total: 2, imported: 0, skipped: 2, failed: 0 });
    expect(counter.creates).toBe(2);
  });

  it("写入阶段突然不可记账（TOCTOU）时立即停手：本次只创建 1 条，重跑也不会重复创建", async () => {
    const home = seedHome("mig-preflight-toctou-");
    const linkedTarget = join(tempDir("mig-preflight-toctou-target-"), "migrated-local.json");
    writeFileSync(linkedTarget, JSON.stringify({ version: 1, items: [] }));
    const { counter, fetchImpl } = fakeRemote({
      // 首次远端创建成功后把标记文件换成符号链接：预检已过、真正记账时失败
      afterFirstCreate: () => symlinkSync(linkedTarget, markerPath(home)),
    });
    const svc = new KiokuService({ home, fetchImpl });

    const result = await svc.importLocalMemoryToKioku();
    expect(counter.creates).toBe(1);
    expect(result).toMatchObject({ total: 2, imported: 0, failed: 1 });
    expect(result.errors.join("\n")).toMatch(/已在远端创建，但本地迁移记录写不进去/);

    // 第二次迁移在预检就停下，不会把剩余条目再创建一遍
    await expect(svc.importLocalMemoryToKioku()).rejects.toThrow(/本地迁移标记无法记账/);
    expect(counter.creates).toBe(1);
  });

  it("POST /api/memory/kioku/migrate-local 在标记不可写时返回 400 且不调用远端", async () => {
    const { counter, fetchImpl } = fakeRemote();
    const hob = makeHob({}, { fetchImpl });
    try {
      mkdirSync(join(hob.home, "system", "memory"), { recursive: true });
      writeFileSync(join(hob.home, "system", "memory", "MEMORY.md"), `${MEMORY_MD}\n`);
      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19601", apiKey: "kk_mig_route" });
      const target = join(tempDir("mig-route-target-"), "migrated-local.json");
      writeFileSync(target, JSON.stringify({ version: 1, items: [] }));
      symlinkSync(target, markerPath(hob.home));

      const { app, cookie } = await signedIn(hob);
      const response = await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error?: string };
      expect(body.error).toMatch(/本地迁移标记无法记账/);
      expect(counter.creates).toBe(0);
      // 前端展示的统计仍然是“未迁入”，不会被误标成已迁移
      expect(inspectLocalMemory(hob.home, "http://127.0.0.1:19601")).toEqual({
        hasEntries: true,
        entryCount: 2,
        migratedCount: 0,
        remainingCount: 2,
      });
    } finally {
      hob.close();
    }
  });
});
