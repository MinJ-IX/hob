import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Assistant, ModelSettings } from "../../shared/types.ts";
import { applyEngineEnv } from "../src/boot.ts";
import { sha512Integrity } from "../src/bun-runtime.ts";
import { groupTodos, loadConfig } from "../src/config.ts";
import { PiHost } from "../src/pi.ts";
import { PROJECT_RECALL_LINE } from "../src/prompt.ts";
import { createRuntime, type HobRuntime } from "../src/runtime.ts";
import { defaultSettings } from "../src/settings.ts";
import { KiokuMemoryAdapter, saveKiokuConnection } from "../src/memory/providers/kioku.ts";
import { writeTodos } from "../src/todos.ts";
import { waitFor } from "./helpers.ts";

interface CapturedRequest {
  headers: Record<string, string | string[] | undefined>;
  body: {
    model?: string;
    system?: string | Array<{ type?: string; text?: string; [key: string]: unknown }>;
    tools?: unknown[];
    messages?: Array<{ role: string; content: unknown }>;
  };
}

/** 还原 Anthropic 请求里的完整系统提示词原文（不做时间裁剪，确保任何变动都能被测出来）。 */
function extractSystemText(system: CapturedRequest["body"]["system"]): string {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block) => (block && typeof block === "object" && typeof block.text === "string" ? block.text : ""))
    .join("");
}

/** 去掉 Anthropic 每轮移动的 cache_control 标记，保留消息与块内容本身，照 agy 插件规则比对首条消息和历史前缀。 */
function normalizeContentBlock(block: unknown): unknown {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    if (key === "cache_control") continue;
    out[key] = Array.isArray(value) ? value.map(normalizeContentBlock) : value;
  }
  return out;
}

function normalizeMessage(message: { role: string; content: unknown }): { role: string; content: unknown[] } {
  const blocks = typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : Array.isArray(message.content)
      ? message.content.map(normalizeContentBlock)
      : [message.content];
  return { role: message.role, content: blocks };
}

function headerValue(headers: CapturedRequest["headers"], name: string): string {
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw.join(",");
  return typeof raw === "string" ? raw : "";
}

/** 照 agy 插件 conversationKey() 规则：整段 system + 第一条消息 + 会话范围请求头。 */
function conversationKey(req: CapturedRequest): string {
  const system = extractSystemText(req.body.system);
  const first = req.body.messages?.[0] ? normalizeMessage(req.body.messages[0]) : null;
  const scope = `${headerValue(req.headers, "x-magpie-session")}|${headerValue(req.headers, "x-magpie-subagent")}`;
  return createHash("sha256")
    .update(JSON.stringify({ system, first, scope }))
    .digest("hex");
}

function compareContinuation(prev: CapturedRequest, next: CapturedRequest) {
  const prevSystem = extractSystemText(prev.body.system);
  const nextSystem = extractSystemText(next.body.system);
  const prevHistory = (prev.body.messages ?? []).map(normalizeMessage);
  const nextHistory = (next.body.messages ?? []).map(normalizeMessage);
  const sameFirstMessage = prevHistory.length > 0 && nextHistory.length > 0
    && JSON.stringify(prevHistory[0]) === JSON.stringify(nextHistory[0]);
  const isHistoryPrefix = nextHistory.length > prevHistory.length
    && prevHistory.every((msg, idx) => JSON.stringify(nextHistory[idx]) === JSON.stringify(msg));
  const sameTools = JSON.stringify(prev.body.tools ?? null) === JSON.stringify(next.body.tools ?? null);
  return {
    sameSystem: prevSystem === nextSystem,
    sameTools,
    sameFirstMessage,
    sameConversationKey: conversationKey(prev) === conversationKey(next),
    isHistoryPrefix,
    prevHistoryLength: prevHistory.length,
    nextHistoryLength: nextHistory.length,
  };
}

type VendorReply =
  | { kind: "text"; text: string }
  | { kind: "tool_use"; id: string; name: string; input: Record<string, unknown> };

async function startCaptureVendor(
  captured: CapturedRequest[],
  scriptedReplies: VendorReply[] = [],
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  let replyIndex = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let raw = "";
    // 交给 StringDecoder 按 UTF-8 跨块续接：直接拼 Buffer 会在中文被拆到两个 TCP 分块时插进 U+FFFD，
    // 让同一份 tools 声明看起来前后不一致，制造 sameTools 假失败。
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (url.pathname === "/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          "fake-neon": {
            id: "fake-neon",
            name: "Fake Neon",
            api: { id: "fake-neon", npm: "@ai-sdk/anthropic" },
            limit: { context: 200_000, output: 8192 },
            capabilities: { reasoning: false, attachment: false },
          },
        }));
        return;
      }
      if (url.pathname === "/v1/messages") {
        const body = raw ? JSON.parse(raw) : {};
        captured.push({ headers: { ...req.headers }, body });
        replyIndex++;
        const next = scriptedReplies.shift();
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = next?.kind === "tool_use"
          ? [
              { type: "message_start", message: { id: `msg_${replyIndex}`, type: "message", role: "assistant", content: [], model: "fake-neon", stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
              { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: next.id, name: next.name, input: {} } },
              { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(next.input) } },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 16 } },
              { type: "message_stop" },
            ]
          : [
              { type: "message_start", message: { id: `msg_${replyIndex}`, type: "message", role: "assistant", content: [], model: "fake-neon", stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: next?.text ?? `第 ${replyIndex} 轮已收到。` } },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
              { type: "message_stop" },
            ];
        for (const ev of events) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404).end("not found");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeFakeAnthropicPlugin(opts: { home: string; pluginId: string; pkgName: string; vendorUrl: string }) {
  const pluginDir = join(opts.home, "plugins", opts.pluginId);
  const pkgDir = join(pluginDir, "providers-runtime", "node_modules", ...opts.pkgName.split("/"));
  mkdirSync(pkgDir, { recursive: true });
  const integrity = sha512Integrity(Buffer.from(opts.pkgName));

  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      name: opts.pluginId,
      displayName: "Fake Cache Plugin",
      version: "1.0.0",
      description: "Fake Anthropic provider plugin for cache stability tests",
      extensions: {
        "com.hob.plugins": {
          categories: ["providers"],
          unofficial: true,
          permissions: ["network"],
          providers: [{ package: opts.pkgName, version: "1.0.0", integrity }],
        },
      },
    }, null, 2),
  );

  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: opts.pkgName, version: "1.0.0", type: "module", main: "./index.mjs" }, null, 2),
  );

  writeFileSync(
    join(pkgDir, "index.mjs"),
    `
const VENDOR = ${JSON.stringify(opts.vendorUrl)};
const PROVIDER_ID = ${JSON.stringify(opts.pluginId)};

export async function FakeCachePlugin() {
  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] = {
        name: "Fake Cache Vendor",
        npm: "@ai-sdk/anthropic",
        api: VENDOR,
        models: {},
      };
    },
    provider: {
      id: PROVIDER_ID,
      async models() {
        const res = await fetch(VENDOR + "/models");
        if (!res.ok) throw new Error("models failed: " + res.status);
        return await res.json();
      },
    },
    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Fake Local Access",
          async authorize() {
            return { type: "success", key: "fake-cache-token" };
          },
        },
      ],
      async loader(getAuth) {
        return {
          baseURL: VENDOR + "/v1",
          async fetch(input, init) {
            const auth = await getAuth();
            const headers = new Headers(init?.headers || {});
            headers.set("authorization", "Bearer " + (auth?.key ?? ""));
            return fetch(input, { ...init, headers });
          },
        };
      },
    },
  };
}
`,
  );

  const sysDir = join(opts.home, "system");
  mkdirSync(sysDir, { recursive: true });
  const pluginsPath = join(sysDir, "plugins.json");
  const existing = existsSync(pluginsPath) ? (JSON.parse(readFileSync(pluginsPath, "utf8")) as { plugins: unknown[] }) : { plugins: [] };
  existing.plugins.push({
    id: opts.pluginId,
    version: "1.0.0",
    source: "official",
    sourceName: "Hob 官方",
    enabled: true,
    tools: {},
    config: {},
    approvedCapabilities: { providers: [opts.pkgName], permissions: ["network"], mcpServers: [] },
  });
  writeFileSync(pluginsPath, JSON.stringify(existing, null, 2));
}

describe("供应商插件缓存键稳定性（票 262）", () => {
  const savedEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_MEMORY_DIR: process.env.PI_MEMORY_DIR,
    PI_MEMORY_BACKEND: process.env.PI_MEMORY_BACKEND,
    PI_MEMORY_RECALL_INJECT: process.env.PI_MEMORY_RECALL_INJECT,
    PI_MEMORY_WATCH: process.env.PI_MEMORY_WATCH,
    PI_MEMORY_IMPORT_LEGACY: process.env.PI_MEMORY_IMPORT_LEGACY,
    PI_MEMORY_AUTO_CAPTURE: process.env.PI_MEMORY_AUTO_CAPTURE,
    PI_MEMORY_AUTO_DREAM: process.env.PI_MEMORY_AUTO_DREAM,
    PI_MEMORY_EPISODE_TTL_DAYS: process.env.PI_MEMORY_EPISODE_TTL_DAYS,
    PI_MEMORY_EPISODE_AUTO_CLEANUP: process.env.PI_MEMORY_EPISODE_AUTO_CLEANUP,
    PI_MEMORY_LONG_TERM_EXPIRY: process.env.PI_MEMORY_LONG_TERM_EXPIRY,
    PI_MEMORY_EMBEDDING_BASE_URL: process.env.PI_MEMORY_EMBEDDING_BASE_URL,
    PI_MEMORY_EMBEDDING_MODEL: process.env.PI_MEMORY_EMBEDDING_MODEL,
    PI_MEMORY_EMBEDDING_API_KEY: process.env.PI_MEMORY_EMBEDDING_API_KEY,
    PI_MEMORY_EMBEDDING_TIMEOUT_MS: process.env.PI_MEMORY_EMBEDDING_TIMEOUT_MS,
    PI_MEMORY_CAPTURE_EXTRACTOR_BASE_URL: process.env.PI_MEMORY_CAPTURE_EXTRACTOR_BASE_URL,
    PI_MEMORY_CAPTURE_EXTRACTOR_MODEL: process.env.PI_MEMORY_CAPTURE_EXTRACTOR_MODEL,
    PI_MEMORY_CAPTURE_EXTRACTOR_API_KEY_ENV: process.env.PI_MEMORY_CAPTURE_EXTRACTOR_API_KEY_ENV,
    PI_MEMORY_CAPTURE_EXTRACTOR_TIMEOUT_MS: process.env.PI_MEMORY_CAPTURE_EXTRACTOR_TIMEOUT_MS,
    MEM0_API_KEY: process.env.MEM0_API_KEY,
    MEM0_ORG_ID: process.env.MEM0_ORG_ID,
    MEM0_PROJECT_ID: process.env.MEM0_PROJECT_ID,
    MEM0_OSS_BASE_URL: process.env.MEM0_OSS_BASE_URL,
    MEM0_OSS_API_KEY: process.env.MEM0_OSS_API_KEY,
    LORE_HOME: process.env.LORE_HOME,
  };

  let home = "";
  let vendor!: Awaited<ReturnType<typeof startCaptureVendor>>;
  let runtime!: HobRuntime;
  const captured: CapturedRequest[] = [];
  const scriptedReplies: VendorReply[] = [];
  const memoryFact = "User prefers concise summary tables.";

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "hob-plugin-cache-"));
    applyEngineEnv(process.env, home);

    // 写入长期记忆，确保本地记忆插件 @tea-agent/pi-agent-memory 在每轮真实注入长期记忆段落
    const memDir = join(home, "system", "memory");
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, "MEMORY.md"), `# Memory\n\n## Preferences\n- ${memoryFact}\n`);

    vendor = await startCaptureVendor(captured, scriptedReplies);
    writeFakeAnthropicPlugin({
      home,
      pluginId: "fake-cache",
      pkgName: "fake-cache-pkg",
      vendorUrl: vendor.url,
    });

    const config = loadConfig(home, { HOB_PASSWORD: "test-password" });
    const base = defaultSettings("Asia/Shanghai");
    const modelRef = "plugin-fake-cache/fake-neon";
    const models: ModelSettings = {
      roster: [{ ref: modelRef, note: "" }],
      conversation: { ref: modelRef, thinking: "off" },
      work: { ref: modelRef, thinking: "off" },
      suggest: null,
    };
    writeFileSync(
      join(home, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          ...base,
          general: { ...base.general, locale: "zh-CN" },
          models,
        },
        memory: { provider: "local" },
      }),
    );

    const pi = new PiHost({ engineDir: join(home, "system", "engine") });
    runtime = createRuntime({
      home,
      config,
      pi,
      providerPlugins: {
        bunOptions: { bunPath: process.execPath },
        hostIdleMs: 10_000,
      },
    });

    await runtime.providerPlugins.signInApiKey({
      pluginId: "fake-cache",
      providerId: "fake-cache",
      methodIndex: 0,
    });
  }, 30_000);

  afterAll(async () => {
    runtime?.desktopEvents.stop();
    runtime?.desktopControl.dispose();
    runtime?.jobs.disposeAll();
    runtime?.router.disposeAll();
    await runtime?.providerPlugins.close();
    await runtime?.plugins.close();
    await vendor?.close();
    if (home) rmSync(home, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("单聊连续三轮与 releaseSessions() 重开后记忆未变时 body.system 无时间戳抖动；记忆变更后下一轮自动更新", async () => {
    const start = captured.length;
    await runtime.router.send("hob", { text: "第一轮：看下本周计划" });
    await runtime.router.waitIdle("hob", 20_000);

    await runtime.router.send("hob", { text: "第二轮：把周五那项提前" });
    await runtime.router.waitIdle("hob", 20_000);

    await runtime.router.send("hob", { text: "第三轮：顺便记一下截止时间" });
    await runtime.router.waitIdle("hob", 20_000);

    // 跨过秒级边界再释放重开，验证 @tea-agent/pi-agent-memory 在记忆未变化时不会产生时间戳抖动
    await new Promise((resolve) => setTimeout(resolve, 1100));
    runtime.router.releaseSessions();

    await runtime.router.send("hob", { text: "第四轮：重开会话后继续刚才的话题" });
    await runtime.router.waitIdle("hob", 20_000);

    // 在同一会话内通过 memory_write 写入新记忆，验证新插件无会话内快照冻结，下一轮自动注入最新记忆
    const updatedFact = "User prefers dark mode for dashboards.";
    scriptedReplies.push(
      {
        kind: "tool_use",
        id: "toolu_mem_write_1",
        name: "memory_write",
        input: { section: "Preferences", content: updatedFact, mode: "append" },
      },
      { kind: "text", text: "已经记下你的深色模式偏好。" },
    );
    await runtime.router.send("hob", { text: "第五轮：记住我偏好深色模式看板" });
    await runtime.router.waitIdle("hob", 20_000);

    // 第六轮不改记忆，应看到第五轮写入的新记忆；第七轮继续不改记忆，应与第六轮字节稳定
    await runtime.router.send("hob", { text: "第六轮：继续确认一下界面偏好" });
    await runtime.router.waitIdle("hob", 20_000);

    await runtime.router.send("hob", { text: "第七轮：再聊一句不改记忆的话" });
    await runtime.router.waitIdle("hob", 20_000);

    // turns[0..3] 为前四轮，turns[4..5] 为第五轮（tool_use + 最终回复），turns[6] 为第六轮，turns[7] 为第七轮
    const turns = captured.slice(start);
    expect(turns).toHaveLength(8);

    // 确认 @tea-agent/pi-agent-memory 注入了长期记忆且无动态快照时间戳头
    const sys1 = extractSystemText(turns[0].body.system);
    expect(sys1).toContain("## Long-term Memory");
    expect(sys1).toContain(memoryFact);
    expect(sys1).not.toMatch(/Snapshot [^\n.]* at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    // 记忆未变化时，连续 1->2、2->3 以及 releaseSessions() 重开后的 3->4 均满足同一对话延续（无时间戳抖动）
    for (let i = 0; i < 3; i++) {
      const cmp = compareContinuation(turns[i], turns[i + 1]);
      expect(cmp, `turn ${i + 1} -> ${i + 2}`).toMatchObject({
        sameSystem: true,
        sameFirstMessage: true,
        sameConversationKey: true,
        isHistoryPrefix: true,
      });
    }

    // 记忆变化后的第六轮：每轮注入随记忆变化更新
    const sys6 = extractSystemText(turns[6].body.system);
    expect(sys6).toContain(memoryFact);
    expect(sys6).toContain(updatedFact);
    expect(compareContinuation(turns[3], turns[6])).toMatchObject({
      sameSystem: false,
      sameFirstMessage: true,
      isHistoryPrefix: true,
    });

    // 记忆更新后再次保持不变：第六轮 -> 第七轮恢复字节稳定（无时间戳抖动）
    expect(compareContinuation(turns[6], turns[7])).toMatchObject({
      sameSystem: true,
      sameFirstMessage: true,
      sameConversationKey: true,
      isHistoryPrefix: true,
    });
  }, 30_000);

  it("群主综合会话在别的话题有新发言与待办变化后保持稳定；开新话题后 system 变化（对照）", async () => {
    const baseAssistant = runtime.store.assistant("hob")!;
    const ops: Assistant = { ...baseAssistant, id: "ops", name: "运维", duty: "服务器维护", primary: false, pinned: false, sprite: "page" };
    runtime.store.saveAssistant(ops);

    const group = runtime.groups.create({
      name: "运维小组",
      purpose: "处理服务器和部署事项",
      ownerId: "hob",
      members: ["hob", "ops"],
    });
    const topic = runtime.groups.createTopic(group.id, "排查磁盘告警", "user");

    // 综合会话第 1 轮
    const idx1 = captured.length;
    await runtime.groups.send(group.id, { text: "综合里先同步一下今天要盯的事" });
    await waitFor(() => captured.length > idx1 && runtime.groups.summary(group.id).busy.length === 0, 20_000);
    const overview1 = captured[idx1];
    expect(overview1).toBeDefined();

    // 在别的话题里产生新发言（再附一条未来 2 分钟的记录确保分钟级时间变化）并更新待办
    const topicIdx = captured.length;
    await runtime.groups.send(topic.id, { text: "@运维 看下磁盘使用率" });
    await waitFor(() => captured.length > topicIdx && runtime.groups.summary(topic.id).busy.length === 0, 20_000);
    runtime.store.appendGroupItem(topic.id, {
      kind: "note",
      icon: "info",
      speaker: "ops",
      id: "n-later",
      at: new Date(Date.now() + 120_000).toISOString(),
      text: "补充记录一条新进展",
    });
    writeTodos(groupTodos(home, topic.id), [
      { text: "查看挂载点", status: "done" },
      { text: "清理旧日志", status: "doing" },
    ]);

    // 综合会话第 2 轮：别的话题发言和待办都变了，群主综合会话的 system 与对话键必须不变
    const idx2 = captured.length;
    await runtime.groups.send(group.id, { text: "综合里继续确认下午的安排" });
    await waitFor(() => captured.length > idx2 && runtime.groups.summary(group.id).busy.length === 0, 20_000);
    const overview2 = captured[idx2];
    expect(overview2).toBeDefined();

    const overviewSys = extractSystemText(overview2.body.system);
    expect(overviewSys).toContain("## 这个群的话题");
    expect(overviewSys).toContain(`- 「排查磁盘告警」（${topic.id}）· 进行中\n`);
    expect(overviewSys).toContain(PROJECT_RECALL_LINE);
    expect(overviewSys).not.toContain("待办 1/2");

    expect(compareContinuation(overview1, overview2)).toMatchObject({
      sameSystem: true,
      sameFirstMessage: true,
      sameConversationKey: true,
      isHistoryPrefix: true,
    });

    // 对照：开一个新话题后，综合会话的 system 和对话键应当变化（说明测试不是恒真）
    const topic2 = runtime.groups.createTopic(group.id, "升级数据库版本", "user");
    const idx3 = captured.length;
    await runtime.groups.send(group.id, { text: "再看一眼当前的话题安排" });
    await waitFor(() => captured.length > idx3 && runtime.groups.summary(group.id).busy.length === 0, 20_000);
    const overview3 = captured[idx3];
    expect(overview3).toBeDefined();

    expect(extractSystemText(overview3.body.system)).toContain(`- 「升级数据库版本」（${topic2.id}）· 进行中\n`);
    expect(compareContinuation(overview2, overview3)).toMatchObject({
      sameSystem: false,
      sameConversationKey: false,
      sameFirstMessage: true,
      isHistoryPrefix: true,
    });
  }, 30_000);

  it("本地记忆存在每日日志与 >2KB MEMORY.md 时，多轮不同查询下动态召回仅注入用户上下文，body.system 保持字节稳定", async () => {
    // 记忆插件按 UTC 存每日日志、按本地日期找「昨天」，两个日子不同时对不上；这里只管缓存，不测日期
    process.env.TZ = "UTC";
    const memDir = join(home, "system", "memory");
    const formatDate = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const today = new Date();
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const todayStr = formatDate(today);
    const yesterdayStr = formatDate(yesterday);

    const largeMemoryLines = [
      "# Memory",
      "",
      "## Preferences",
      `- ${memoryFact} <!-- m:id=mem_core00000001;c=${todayStr};status=active -->`,
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `- Preference item ${i + 1}: keep technical design documents concise with explicit rollback steps and benchmark tables for review round ${i + 1}. <!-- m:id=mem_pref000000${String(i).padStart(2, "0")};c=${todayStr};status=active -->`,
      ),
      "",
      "## Architecture Decisions",
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `- Decision record ${i + 1}: isolate background job workers with bounded memory limits, structured JSON audit logs, and deterministic retry policy #${i + 1}. <!-- m:id=mem_arch000000${String(i).padStart(2, "0")};c=${todayStr};status=active -->`,
      ),
      "",
      "## Deployment Runbooks",
      `- Canary rollout checksum health endpoint verification runbook requires double-checking release artifact signatures and verifying CANARY-ANSWER-TOKEN-ALPHA before promoting traffic. <!-- m:id=mem_dep000000001;c=${yesterdayStr};status=active -->`,
      `- PostgreSQL WAL archive retention backup recovery runbook requires validating continuous basebackup checkpoints under PG-ARCHIVE-TOKEN-BETA policy with 14-day point-in-time recovery windows. <!-- m:id=mem_dep000000002;c=${yesterdayStr};status=active -->`,
      `- Redis sentinel failover quorum cluster topology runbook requires verifying automatic leader election stability under REDIS-QUORUM-TOKEN-GAMMA set to 2 out of 3 sentinel nodes across separate racks. <!-- m:id=mem_dep000000003;c=${yesterdayStr};status=active -->`,
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `- Routine deployment checklist item ${i + 1}: confirm staging smoke metrics, TLS certificate expiry margins, and alert routing silence windows for batch ${i + 1}. <!-- m:id=mem_dep0000001${String(i).padStart(2, "0")};c=${todayStr};status=active -->`,
      ),
      "",
    ];
    const largeMemory = largeMemoryLines.join("\n");
    expect(Buffer.byteLength(largeMemory, "utf8")).toBeGreaterThan(2048);

    const answerMarkers = [
      "CANARY-ANSWER-TOKEN-ALPHA",
      "PG-ARCHIVE-TOKEN-BETA",
      "REDIS-QUORUM-TOKEN-GAMMA",
      "DAILY-YESTERDAY-MARKER-OOM",
      "DAILY-TODAY-MARKER-GQL",
    ] as const;

    writeFileSync(join(memDir, "MEMORY.md"), largeMemory);
    writeFileSync(
      join(memDir, `${yesterdayStr}.md`),
      `# ${yesterdayStr}\n\n- Investigated Kubernetes worker OOM incident caused by unbounded cache buffer (marker DAILY-YESTERDAY-MARKER-OOM).\n`,
    );
    writeFileSync(
      join(memDir, `${todayStr}.md`),
      `# ${todayStr}\n\n- Reviewed GraphQL upstream gateway timeout mitigation plan (marker DAILY-TODAY-MARKER-GQL).\n`,
    );

    const heavyAssistant: Assistant = {
      ...runtime.store.assistant("hob")!,
      id: "local-large-cache",
      name: "架构顾问",
      duty: "系统设计与发布评审",
      primary: false,
      pinned: false,
      sprite: "page",
    };
    runtime.store.saveAssistant(heavyAssistant);
    runtime.router.releaseSessions();

    const start = captured.length;
    // 用户提问只含查询主题词，绝不包含答案标记，确保下面断言命中真正注入的 recall 消息而非原提问
    const prompts = [
      "第一轮：帮我核对 canary rollout checksum health endpoint 的发布检查步骤",
      "第二轮：回顾一下昨天 Kubernetes worker OOM cache buffer 的根因",
      "第三轮：确认 PostgreSQL WAL archive retention 和 Redis sentinel failover quorum 约定",
      "第四轮：结合今天 GraphQL upstream gateway timeout 给个下一步建议",
    ];
    for (const promptText of prompts) {
      for (const marker of answerMarkers) {
        expect(promptText).not.toContain(marker);
      }
      await runtime.router.send("local-large-cache", { text: promptText });
      await runtime.router.waitIdle("local-large-cache", 20_000);
    }

    const turns = captured.slice(start);
    expect(turns).toHaveLength(prompts.length);

    // systemPrompt 含静态核心，绝不含动态 recall 或每日日志段落
    const sys0 = extractSystemText(turns[0]!.body.system);
    expect(sys0).toContain("## Long-term Memory");
    expect(sys0).not.toContain("<!-- pi-memory-recall -->");
    expect(sys0).not.toContain("## Recent Context");
    for (const marker of answerMarkers) {
      expect(sys0).not.toContain(marker);
    }

    // 仅检查每轮新注入的 recall/recent-context 消息（剥离用户提问块），确认 PI_MEMORY_RECALL_INJECT=user 真实注入答案标记
    const extractTextBlocks = (content: unknown): string[] => {
      if (typeof content === "string") return [content];
      if (!Array.isArray(content)) return [];
      return content
        .filter((b): b is { text?: unknown } => Boolean(b) && typeof b === "object")
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .filter(Boolean);
    };
    const isRecallBlock = (block: string) =>
      block.includes("<!-- pi-memory-recall -->") || block.includes("## Recent Context");

    const newlyInjectedRecallByTurn: string[] = [];
    for (let i = 0; i < turns.length; i++) {
      const prevLen = i === 0 ? 0 : (turns[i - 1]!.body.messages?.length ?? 0);
      const addedMessages = (turns[i]!.body.messages ?? []).slice(prevLen);
      const recallBlocks: string[] = [];
      for (const msg of addedMessages) {
        if (msg.role !== "user") continue;
        for (const block of extractTextBlocks(msg.content)) {
          if (isRecallBlock(block)) {
            recallBlocks.push(block);
          } else {
            // 非 recall 的用户提问块绝不能包含任何答案标记
            for (const marker of answerMarkers) {
              expect(block).not.toContain(marker);
            }
          }
        }
      }
      newlyInjectedRecallByTurn.push(recallBlocks.join("\n"));
    }

    // 第 1 轮注入的 recall 消息应命中 canary rollout 答案标记以及首轮 Recent Context（今日/昨日日志标记）
    expect(newlyInjectedRecallByTurn[0]).toContain("<!-- pi-memory-recall -->");
    expect(newlyInjectedRecallByTurn[0]).toContain("CANARY-ANSWER-TOKEN-ALPHA");
    expect(newlyInjectedRecallByTurn[0]).toContain("## Recent Context");
    expect(newlyInjectedRecallByTurn[0]).toContain("DAILY-YESTERDAY-MARKER-OOM");
    expect(newlyInjectedRecallByTurn[0]).toContain("DAILY-TODAY-MARKER-GQL");
    // 第 2/3/4 轮注入的 recall 消息分别命中对应查询的答案标记（答案标记不在用户提问、也不在 systemPrompt 中）
    expect(newlyInjectedRecallByTurn[1]).toContain("DAILY-YESTERDAY-MARKER-OOM");
    expect(newlyInjectedRecallByTurn[2]).toContain("PG-ARCHIVE-TOKEN-BETA");
    expect(newlyInjectedRecallByTurn[2]).toContain("REDIS-QUORUM-TOKEN-GAMMA");
    expect(newlyInjectedRecallByTurn[3]).toContain("DAILY-TODAY-MARKER-GQL");
    // 0.1.4 recent context 去重：未变化的每日日志段落不应在后续轮次重复追加
    for (let i = 1; i < turns.length; i++) {
      expect(newlyInjectedRecallByTurn[i]).not.toContain("## Recent Context");
    }

    // 4 轮不同查询之间 body.system 严格字节一致，缓存键与历史前缀完全稳定
    for (let i = 0; i < turns.length - 1; i++) {
      const cmp = compareContinuation(turns[i]!, turns[i + 1]!);
      expect(cmp, `large local memory turn ${i + 1} -> ${i + 2}`).toMatchObject({
        sameSystem: true,
        sameTools: true,
        sameFirstMessage: true,
        sameConversationKey: true,
        isHistoryPrefix: true,
      });
    }
  }, 30_000);

  it("Kioku 模式下多轮与 releaseSessions() 重开后 body.system 字节一致，episodes 仅首轮注入用户消息不进 system", async () => {
    let bootHits = 0;
    const kiokuServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        if (url.pathname === "/v1/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }));
          return;
        }
        if (url.pathname === "/v1/whoami") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            accountName: "Tester",
            key: {
              id: "11111111-1111-4111-8111-111111111111",
              name: "Hob",
              prefix: "kk_test",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
            pendingDreamCount: 2,
          }));
          return;
        }
        if (url.pathname === "/v1/boot") {
          bootHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            entries: [
              {
                shortId: "pref-1",
                title: "回复风格偏好",
                kind: "entry",
                content: "保持简洁直接，重要结论放开头。",
                updatedAt: `2026-11-24T06:02:${String(10 + bootHits).padStart(2, "0")}.000Z`,
                version: 2,
                lastChangeSummary: "补充结论前置要求",
              },
            ],
            episodes: [
              {
                shortId: "ep-1",
                title: "上次发布复盘",
                content: "完成了数据库备份并确认回滚脚本可用。",
                createdAt: "2026-11-23T18:45:12.000Z",
              },
            ],
            omitted: ["cat-1"],
            omittedItems: [
              {
                shortId: "cat-1",
                title: "部署清单",
                summary: "生产发布前检查项",
                updatedAt: "2026-11-20T09:00:00.000Z",
                charCount: 1500,
              },
            ],
          }));
          return;
        }
        if (url.pathname === "/v1/lifecycle/event") {
          const body = raw ? (JSON.parse(raw) as { event?: string }) : {};
          res.writeHead(200, { "content-type": "application/json" });
          if (body.event === "prompt.submit") {
            res.end(JSON.stringify({
              hostOutput: { mode: "return_value", value: { context: "<kioku-recall>\n- pref-1 回复风格偏好\n</kioku-recall>" } },
              shortIds: ["pref-1"],
            }));
            return;
          }
          res.end(JSON.stringify({ hostOutput: { mode: "none", value: null }, shortIds: [] }));
          return;
        }
        if (url.pathname === "/v1/mcp") {
          const rpc = raw ? (JSON.parse(raw) as { id?: number; method?: string }) : {};
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id ?? 1,
              result: {
                tools: [
                  {
                    name: "kioku_search",
                    description: "Remote MCP search description for cache stability verification.",
                    inputSchema: {
                      $schema: "https://json-schema.org/draft/2020-12/schema",
                      type: "object",
                      properties: {
                        query: { type: "string", description: "Search query text" },
                        limit: { type: "integer", minimum: 1, maximum: 30 },
                      },
                      required: ["query"],
                    },
                  },
                  {
                    name: "kioku_get",
                    description: "Remote MCP get entry description.",
                    inputSchema: {
                      $schema: "https://json-schema.org/draft/2020-12/schema",
                      type: "object",
                      properties: {
                        id: { type: "string" },
                      },
                      required: ["id"],
                    },
                  },
                  {
                    name: "kioku_create",
                    description: "Remote MCP create entry description.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        title: { type: "string" },
                        content: { type: "string" },
                      },
                      required: ["content"],
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        res.writeHead(404).end("not found");
      });
    });
    await new Promise<void>((resolve) => kiokuServer.listen(0, "127.0.0.1", () => resolve()));
    const kiokuPort = (kiokuServer.address() as AddressInfo).port;
    const kiokuUrl = `http://127.0.0.1:${kiokuPort}`;

    try {
      saveKiokuConnection(home, { baseUrl: kiokuUrl, apiKey: "kk_cache_stability_test" });
      runtime.memory.onConfigChanged("kioku");
      await (runtime.memory.get("kioku") as KiokuMemoryAdapter).service!.probe({});
      const rev = runtime.settings.get().revision;
      runtime.settings.setMemoryProvider(rev, "kioku");
      runtime.router.releaseSessions();

      const writer: Assistant = {
        ...runtime.store.assistant("hob")!,
        id: "kioku-writer",
        name: "写作助手",
        duty: "文档整理",
        primary: false,
        pinned: false,
        sprite: "page",
      };
      runtime.store.saveAssistant(writer);

      const start = captured.length;
      await runtime.router.send("kioku-writer", { text: "第一轮：请整理本周技术发布说明" });
      await runtime.router.waitIdle("kioku-writer", 20_000);

      await runtime.router.send("kioku-writer", { text: "第二轮：补充回滚验证步骤" });
      await runtime.router.waitIdle("kioku-writer", 20_000);

      await runtime.router.send("kioku-writer", { text: "第三轮：压缩一下标题字数" });
      await runtime.router.waitIdle("kioku-writer", 20_000);

      // 模拟 30m 闲置回收重开：稳态 boot 快照缓存保证 body.system 字节一致
      runtime.router.releaseSessions();

      await runtime.router.send("kioku-writer", { text: "第四轮：重开后输出最终版本" });
      await runtime.router.waitIdle("kioku-writer", 20_000);

      const turns = captured.slice(start);
      expect(turns).toHaveLength(4);
      expect(bootHits).toBe(1);

      const sys1 = extractSystemText(turns[0].body.system);
      expect(sys1).toContain("<kioku-boot>");
      expect(sys1).toContain("回复风格偏好 (pref-1)");
      expect(sys1).toContain("2026-11-24");
      expect(sys1).toContain("cat-1");
      // episodes 与动态时间、kioku run 严禁进入 systemPrompt
      expect(sys1).not.toContain("<kioku-episodes>");
      expect(sys1).not.toContain("上次发布复盘");
      expect(sys1).not.toContain("06:02:11");
      expect(sys1).not.toContain("kioku run");

      // 首轮用户消息携带一次 episodes；后续轮次与重开后的第 4 轮不再重复注入 episodes
      const msg1Text = JSON.stringify(turns[0].body.messages?.[0]);
      const msg2LastText = JSON.stringify(turns[1].body.messages?.at(-1));
      const msg4LastText = JSON.stringify(turns[3].body.messages?.at(-1));
      expect(msg1Text).toContain("<kioku-episodes>");
      expect(msg1Text).toContain("上次发布复盘");
      expect(msg2LastText).not.toContain("<kioku-episodes>");
      expect(msg4LastText).not.toContain("<kioku-episodes>");

      // 校验首轮即使用远端 MCP tools/list（无漂移），且顶层 $schema 已被剥离
      const firstToolsJson = JSON.stringify(turns[0].body.tools ?? []);
      expect(firstToolsJson).toContain("Remote MCP search description for cache stability verification.");
      expect(firstToolsJson).not.toContain("$schema");

      for (let i = 0; i < turns.length - 1; i++) {
        const cmp = compareContinuation(turns[i], turns[i + 1]);
        expect(cmp, `kioku turn ${i + 1} -> ${i + 2}`).toMatchObject({
          sameSystem: true,
          sameTools: true,
          sameFirstMessage: true,
          sameConversationKey: true,
          isHistoryPrefix: true,
        });
      }
    } finally {
      await runtime.memory.flush();
      await new Promise<void>((resolve) => kiokuServer.close(() => resolve()));
    }
  }, 30_000);
});
