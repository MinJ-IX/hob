import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { AddressInfo } from "node:net";
import type { AvatarSeries } from "../../shared/avatar-series.ts";
import type { MemoryProvider, ModelSettings, ProviderSettings, SettingsPatch } from "../../shared/types.ts";
import { applyEngineEnv } from "../src/boot.ts";
import type { HobConfig } from "../src/config.ts";
import { userDb } from "../src/db.ts";
import type { PushDefer, PushSender } from "../src/push.ts";
import { PiHost } from "../src/pi.ts";
import type { CompactionGuardOptions } from "../src/compaction/index.ts";
import { hashPassword } from "../src/password.ts";
import { createRuntime, type CreateRuntimeOptions, type HobRuntime } from "../src/runtime.ts";
import { stopLoginCaptures } from "../src/login-capture.ts";
import { stopPasskeySessions } from "../src/passkey.ts";
import { defaultSettings } from "../src/settings.ts";

const TEST_PASSWORD_HASH = hashPassword("test");

const STATIC_MODELS_DEV = {
  anthropic: {
    id: "anthropic",
    models: {
      "claude-sonnet-4-5": {
        id: "claude-sonnet-4-5",
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        limit: { context: 200_000, output: 64_000 },
      },
    },
  },
  openai: {
    id: "openai",
    models: {
      "gpt-4o": {
        id: "gpt-4o",
        cost: { input: 2.5, output: 10, cache_read: 1.25, cache_write: 0 },
        limit: { context: 128_000, output: 16_384 },
      },
    },
  },
};

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

const defaultTestFetch: typeof fetch = async (input, init) => {
  const url = requestUrl(input);
  if (url === "https://models.dev/api.json") {
    return new Response(JSON.stringify(STATIC_MODELS_DEV), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Unexpected external fetch in test (invalid URL): ${url}`);
  }
  const host = parsed.hostname;
  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
    return globalThis.fetch(input, init);
  }
  throw new Error(`Unexpected external fetch in test: ${url}`);
};

export function seedPluginSource(home: string): void {
  const destination = join(home, "cache/plugin-sources/official");
  mkdirSync(destination, { recursive: true });
  const source = new URL("./fixtures/hob-plugins/", import.meta.url);
  for (const path of ["index.json", "github", "gmail", "email"]) cpSync(new URL(path, source), join(destination, path), { recursive: true });
  const entry = [{ id: "official", url: "https://github.com/FFatTiger/hob-plugins", name: "Hob 官方", updatedAt: new Date().toISOString() }];
  if (existsSync(join(home, "system/hob.db"))) {
    userDb(home).write("system/plugin-sources.json", entry);
  } else {
    mkdirSync(join(home, "system"), { recursive: true });
    writeFileSync(join(home, "system/plugin-sources.json"), JSON.stringify(entry));
  }
}

export interface TestHob {
  runtime: HobRuntime;
  home: string;
  faux: ReturnType<typeof fauxProvider>;
  close: () => void;
}

export interface MakeHobOptions {
  /** 测试要改的设置（按节合并进 settings.json） */
  settings?: SettingsPatch;
  tokensPerSecond?: number;
  /** 假模型注册表里的模型（第一个是默认）；thinkingLevelMap 模拟引擎注册表里自带的映射（Hob 不读它） */
  models?: { id: string; input?: ("text" | "image")[]; reasoning?: boolean; contextWindow?: number; maxTokens?: number; thinkingLevelMap?: ThinkingLevelMap }[];
  /** 测试是否显式开启推荐提问；默认关闭以隔离旧测试的模型响应队列 */
  followUpSuggestions?: boolean;
  /** 测试要不要开「新建助手后在后台写形象定义」；默认关（那一次会抢假模型排好的回答） */
  assistantLook?: boolean;
  /** 不去写 settings.json（测迁移用） */
  keepSettings?: boolean;
  /** 记忆提供者：写进 settings.json 的 memory 键（不写就按有没有配好 Lore 推） */
  memory?: MemoryProvider;
  /** 一开始就配好的服务商（写进 settings.json，Key 由测试自己写 secrets.json） */
  providers?: ProviderSettings[];
  /** 测试注入的推送发送器（不碰网络） */
  pushSender?: PushSender;
  /** 测试注入的延迟推送计时（不碰真时间） */
  pushDefer?: PushDefer;
  /** 测试注入假的服务商接口（拉模型列表用） */
  fetchImpl?: typeof fetch;
  /** 测试注入隔离环境变量（不污染 process.env） */
  env?: NodeJS.ProcessEnv;
  /** 引擎的重试预算：失败用例把间隔调小，不干等十几秒 */
  retry?: { maxRetries?: number; baseDelayMs?: number };
  /** 测试注入允许的订阅 OAuth 白名单（默认空集） */
  allowedSubscriptionOAuth?: ReadonlySet<string>;
  /** 压缩策略与超时覆盖（供单测控制超时等边界条件） */
  compaction?: CompactionGuardOptions;
  /** 假的聊天平台和时钟 */
  channels?: CreateRuntimeOptions["channels"];
  /** 假的 tailscale 命令执行器（默认 ENOENT，不碰宿主机 Tailscale） */
  tailscale?: CreateRuntimeOptions["tailscale"];
}

/**
 * 本地记忆插件在模块加载时就把记忆目录定下来，Lore 的目录也一样：
 * 测试里每个实例都指到自己的临时目录（见 applyEngineEnv），不碰真的数据目录。
 */
export function memoryDir(): string {
  return process.env.PI_MEMORY_DIR!;
}

/** Lore 连接目录：HOB_HOME/lore（由 applyEngineEnv 指过来，测试不读机器上的 ~/.lore）。 */
export function loreHome(): string {
  return process.env.LORE_HOME!;
}

/** 假模型 + 临时 HOB_HOME 的一整套服务，测试不碰真实模型。 */
export function makeHob(overrides: Partial<HobConfig> = {}, options: MakeHobOptions = {}): TestHob {
  const home = mkdtempSync(join(tmpdir(), "hob-test-"));
  // 和启动入口一样：引擎、本地记忆、Lore 的目录都指到这个临时目录，
  // 进程里继承的 LORE_* 也删掉（那台机器上可能已经配好了 Lore）
  applyEngineEnv(process.env, home);
  const definitions = options.models ?? [{ id: "faux-1" }];
  const faux = fauxProvider({
    provider: "hob-faux",
    models: definitions.map((model) => ({ contextWindow: 200_000, ...model })),
    tokensPerSecond: options.tokensPerSecond ?? 200_000,
  });
  // 假模型本身没有思考档映射，按测试给的定义补上（引擎注册表里是同一批对象）
  definitions.forEach((definition, index) => {
    if (definition.thinkingLevelMap) faux.models[index].thinkingLevelMap = definition.thinkingLevelMap;
  });
  const config: HobConfig = {
    passwordHash: TEST_PASSWORD_HASH,
    cookieSecret: "cookie-secret",
    host: "127.0.0.1",
    port: 30148,
    apps: { sameOrigin: false },
    ...overrides,
  };
  // 测试固定用一个非系统时区（Asia/Shanghai），这样时区相关的断言不依赖机器；
  // 模型默认给假模型，思考档 off（假模型不会推理，这样也不会被 clamp）
  const settings = defaultSettings("Asia/Shanghai");
  const defaultModel = `hob-faux/${definitions[0].id}`;
  const seedModels: ModelSettings = {
    roster: [{ ref: defaultModel, note: "" }],
    conversation: { ref: defaultModel, thinking: "off" },
    work: { ref: defaultModel, thinking: "off" },
    ...(options.followUpSuggestions ? {} : { suggest: null }),
  };
  const merged = {
    general: { ...settings.general, locale: "zh-CN", ...(options.settings?.general ?? {}) },
    providers: options.providers ?? [],
    models: options.settings?.models ? { ...seedModels, ...options.settings.models } : seedModels,
    work: { ...settings.work, ...(options.settings?.work ?? {}) },
    ...(options.settings?.cleanup ? { cleanup: { ...settings.cleanup, ...options.settings.cleanup } } : {}),
  };
  mkdirSync(join(home, "system"), { recursive: true });
  writeFileSync(join(home, "system", "config.json"), JSON.stringify(config));
  if (!options.keepSettings) {
    writeFileSync(
      join(home, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: merged,
        ...(options.memory ? { memory: { provider: options.memory } } : {}),
      }),
    );
  }
  const pi = new PiHost({
    home,
    engineDir: join(home, "system", "engine"),
    nativeProviders: [faux.provider],
    retry: options.retry ?? { maxRetries: 1, baseDelayMs: 5 },
    ...(options.allowedSubscriptionOAuth ? { allowedSubscriptionOAuth: options.allowedSubscriptionOAuth } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
  });
  const runtime = createRuntime({
    home,
    userHome: join(home, "user-home"),
    config,
    pi,
    ...(options.pushSender ? { pushSender: options.pushSender } : {}),
    ...(options.pushDefer ? { pushDefer: options.pushDefer } : {}),
    fetchImpl: options.fetchImpl ?? defaultTestFetch,
    pluginFetchImpl: options.fetchImpl ?? defaultTestFetch,
    officialFallbackUrl: "file:///missing-fallback",
    ...(options.env ? { env: options.env } : {}),
    ...(options.channels ? { channels: options.channels } : {}),
    tailscale: options.tailscale ?? {
      inContainer: () => false,
      exec: async (file) => {
        const err = new Error(`spawn ${file} ENOENT`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    },
  });
  runtime.assistantLook.autoWrite = options.assistantLook === true;
  return {
    runtime,
    home,
    faux,
    close: () => {
      runtime.desktopEvents.stop();
      runtime.desktopControl.dispose();
      runtime.tailscale.stop();
      stopLoginCaptures(runtime);
      stopPasskeySessions(runtime);
      runtime.cleanup.stop();
      runtime.jobs.disposeAll();
      runtime.router.disposeAll();
      void runtime.memory.close(100);
      void runtime.apps.close();
      // 上面几样还在收尾，可能正往里写最后几个文件
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function text(value: string) {
  return fauxAssistantMessage(value);
}

/**
 * 造一套老系列（297 / 298 做的、老插件包那种：没有 design 选角表，也没有 castDesign）：
 * 这套系列不能再生成（没有世界描述、画风、基准），已经画好的图照常显示。
 */
export function useLegacySeries(hob: TestHob, base: AvatarSeries, id = "user-legacy1"): string {
  const { characters, ...rest } = base;
  const dir = join(hob.home, "avatars", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "series.json"), JSON.stringify({ ...rest, castDesign: undefined, id, name: "老系列", nameEn: "Legacy", origin: { source: "user" }, characters }));
  hob.runtime.avatars.load();
  hob.runtime.avatarSeries.refresh();
  return id;
}

export function call(name: string, args: Record<string, unknown>) {
  // 老用例写的 instruction 就是现在的交接说明 note（工具现在拒绝没声明的参数）
  const { instruction, ...rest } = args;
  const handoff = ["start_job", "message_assistant", "message_group", "open_topic"].includes(name) && !("note" in args) ? { ...rest, note: instruction ?? "测试交接说明" } : args;
  return fauxAssistantMessage([fauxToolCall(name, handoff)], { stopReason: "toolUse" });
}

export async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等到超时");
}

/**
 * 假的 OpenAI 兼容图像接口：按请求顺序返回 server/test/fixtures/avatar-gen/ 里的图（files 用完回 500），
 * 记下每次的提示词和参考图数量，数最大并发。files 也可以给一个函数：按提示词和第几次请求决定返回哪张（并发的几次顺序不定，按内容挑才稳）。
 */
export function fakeImageServer(files: string[] | ((prompt: string, index: number) => string | undefined)) {
  const fixtures = join(import.meta.dirname, "fixtures", "avatar-gen");
  const requests: { prompt: string; refs: number; at: number }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const body = Buffer.concat(chunks).toString("utf8");
      const prompt = /name="prompt"\r\n\r\n([\s\S]*?)\r\n--/.exec(body)?.[1] ?? (JSON.parse(body).prompt as string);
      const refs = (body.match(/name="image(?:\[\])?"/g) ?? []).length;
      requests.push({ prompt, refs, at: Date.now() });
      const file = typeof files === "function" ? files(prompt, requests.length - 1) : files[requests.length - 1];
      setTimeout(() => {
        inFlight--;
        if (!file) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "no more fixtures" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: readFileSync(join(fixtures, file)).toString("base64") }] }));
      }, 30);
    });
  });
  return new Promise<{ base: string; requests: typeof requests; maxInFlight: () => number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ base: `http://127.0.0.1:${port}`, requests, maxInFlight: () => maxInFlight, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}
