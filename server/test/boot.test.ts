import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyEngineEnv } from "../src/boot.ts";
import { formatStartupMessage, startHob, type HobServer } from "../src/main.ts";
import { hashPassword } from "../src/password.ts";
import { call, makeHob, text } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "hob-boot-"));
}

describe("启动时把环境指向 HOB_HOME", () => {
  it("引擎、本地记忆、Lore 都指到 HOB_HOME 下面", () => {
    const home = tempHome();
    const env: NodeJS.ProcessEnv = {};
    applyEngineEnv(env, home);
    expect(env.PI_CODING_AGENT_DIR).toBe(join(home, "system", "engine"));
    expect(env.PI_MEMORY_DIR).toBe(join(home, "system", "memory"));
    expect(env.LORE_HOME).toBe(join(home, "system", "lore"));
  });

  it("从 shell 继承的 Lore 凭据全部删掉", () => {
    const env: NodeJS.ProcessEnv = {
      LORE_BASE_URL: "https://api.loremem.com",
      LORE_API_TOKEN: "lm_inherited",
      API_TOKEN: "lm_inherited",
      LORE_CLIENT_TYPE: "claude-code",
      LORE_SKILLS_ENABLED: "1",
      PATH: "/usr/bin",
    };
    applyEngineEnv(env, tempHome());
    for (const key of ["LORE_BASE_URL", "LORE_API_TOKEN", "API_TOKEN", "LORE_CLIENT_TYPE", "LORE_SKILLS_ENABLED"]) {
      expect(env[key], key).toBeUndefined();
    }
    // 别的变量不动
    expect(env.PATH).toBe("/usr/bin");
  });

  it("从 shell 继承的模型密钥和 Claude Code 变量全部删掉", () => {
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: "sk-openai",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      ANTHROPIC_API_KEY: "sk-anthropic",
      ANTHROPIC_AUTH_TOKEN: "token",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      GEMINI_API_KEY: "gemini",
      GOOGLE_API_KEY: "google",
      DEEPSEEK_API_KEY: "deepseek",
      OPENROUTER_API_KEY: "openrouter",
      XAI_API_KEY: "xai",
      GROQ_API_KEY: "groq",
      MISTRAL_API_KEY: "mistral",
      ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-leaked",
      ANTHROPIC_FEDERATION_RULE_ID: "rule-1",
      ANTHROPIC_ORGANIZATION_ID: "org-1",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "sa-1",
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/id-token",
      ANTHROPIC_WORKSPACE_ID: "ws-1",
      COPILOT_GITHUB_TOKEN: "ghu_copilot",
      KIMI_API_KEY: "sk-kimi",
      META_API_KEY: "sk-meta",
      RADIUS_API_KEY: "sk-radius",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
      GOOGLE_CLOUD_PROJECT: "my-gcp-project",
      GCLOUD_PROJECT: "my-gcloud-project",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      AZURE_OPENAI_BASE_URL: "https://ambient.openai.azure.com",
      AZURE_OPENAI_RESOURCE_NAME: "ambient-res",
      AZURE_OPENAI_API_VERSION: "2024-10-21",
      AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-4o=dep1",
      AWS_BEARER_TOKEN_BEDROCK: "bedrock-bearer-tok",
      AWS_BEDROCK_SKIP_AUTH: "1",
      AWS_BEDROCK_FORCE_HTTP1: "1",
      CLAUDECODE: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      CLAUDE_CODE_ANYTHING_ELSE: "1",
      CLAUDE_CONFIG_DIR: "/other/claude",
      PATH: "/usr/bin",
    };
    applyEngineEnv(env, tempHome());
    for (const key of [
      "ANTHROPIC_OAUTH_TOKEN",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_SERVICE_ACCOUNT_ID",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_WORKSPACE_ID",
      "COPILOT_GITHUB_TOKEN",
      "KIMI_API_KEY",
      "META_API_KEY",
      "RADIUS_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "GCLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "AZURE_OPENAI_BASE_URL",
      "AZURE_OPENAI_RESOURCE_NAME",
      "AZURE_OPENAI_API_VERSION",
      "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_BEDROCK_SKIP_AUTH",
      "AWS_BEDROCK_FORCE_HTTP1",
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    for (const key of Object.keys(env)) {
      expect(key === "PATH" || !/API_KEY$|BASE_URL$|AUTH_TOKEN$|^CLAUDE/.test(key), key).toBe(true);
    }
    // 和 Hob 自己无关的变量继续传下去
    expect(env.PATH).toBe("/usr/bin");
  });

  it("启动方式带来的 NODE_ENV 不传给任务的 shell", () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: "/usr/bin" };
    applyEngineEnv(env, tempHome());
    expect(env.NODE_ENV).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  it("不碰 Hob 自己的设置和其他变量", () => {
    const env: NodeJS.ProcessEnv = { HOB_PASSWORD: "secret", HOB_HOME: "/tmp/hob", TZ: "Asia/Shanghai", OPENAI_API_KEY: "sk" };
    applyEngineEnv(env, "/tmp/hob-data");
    expect(env.HOB_PASSWORD).toBe("secret");
    expect(env.HOB_HOME).toBe("/tmp/hob");
    expect(env.TZ).toBe("Asia/Shanghai");
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("记下本机配置目录：用户设过 PI_CODING_AGENT_DIR / LORE_HOME / KIOKU_CONFIG_DIR 就尊重", () => {
    const env: NodeJS.ProcessEnv = {
      PI_CODING_AGENT_DIR: "/opt/pi-agent",
      LORE_HOME: "/opt/lore",
      KIOKU_CONFIG_DIR: "/opt/kioku",
    };
    const dirs = applyEngineEnv(env, tempHome());
    expect(dirs).toEqual({ piDir: "/opt/pi-agent", loreHome: "/opt/lore", kiokuConfigDir: "/opt/kioku" });
    expect(env.HOB_LOCAL_PI_DIR).toBe("/opt/pi-agent");
    expect(env.HOB_LOCAL_LORE_HOME).toBe("/opt/lore");
    expect(env.HOB_LOCAL_KIOKU_CONFIG_DIR).toBe("/opt/kioku");
    expect(env.KIOKU_CONFIG_DIR).toBeUndefined();
  });

  it("从 shell 继承的 Kioku 凭据全部删掉，保留 HOB_KIOKU_* 部署变量", () => {
    const env: NodeJS.ProcessEnv = {
      KIOKU_SERVER_URL: "https://old.kioku.example",
      KIOKU_API_KEY: "kk_inherited",
      KIOKU_API_KEY_FILE: "/tmp/old-key",
      KIOKU_CONFIG_DIR: "/tmp/local-kioku",
      HOB_KIOKU_URL: "https://deploy.kioku.example",
      HOB_KIOKU_API_KEY: "kk_deploy",
      HOB_KIOKU_API_KEY_FILE: "/run/secrets/kioku",
      PATH: "/usr/bin",
    };
    const dirs = applyEngineEnv(env, tempHome());
    for (const key of ["KIOKU_SERVER_URL", "KIOKU_API_KEY", "KIOKU_API_KEY_FILE", "KIOKU_CONFIG_DIR"]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(dirs.kiokuConfigDir).toBe("/tmp/local-kioku");
    expect(env.HOB_LOCAL_KIOKU_CONFIG_DIR).toBe("/tmp/local-kioku");
    expect(env.HOB_KIOKU_URL).toBe("https://deploy.kioku.example");
    expect(env.HOB_KIOKU_API_KEY).toBe("kk_deploy");
    expect(env.HOB_KIOKU_API_KEY_FILE).toBe("/run/secrets/kioku");
  });

  it("没设过就用用户目录下的默认位置", () => {
    const env: NodeJS.ProcessEnv = {};
    const dirs = applyEngineEnv(env, tempHome());
    expect(dirs.piDir).toBe(join(homedir(), ".pi", "agent"));
    expect(dirs.loreHome).toBe(join(homedir(), ".lore"));
    expect(dirs.kiokuConfigDir).toBe(join(homedir(), ".config", "kioku"));
  });

  it("用户直接设了 HOB_LOCAL_* 就照着用，重复调用不会记错", () => {
    const env: NodeJS.ProcessEnv = { HOB_LOCAL_PI_DIR: "/data/pi", PI_CODING_AGENT_DIR: "/opt/pi-agent" };
    expect(applyEngineEnv(env, tempHome()).piDir).toBe("/data/pi");
    // 再调一次：原值已经指到 HOB_HOME 了，不能再把它当成用户的目录
    expect(applyEngineEnv(env, "/tmp/another").piDir).toBe("/data/pi");
  });

  it("删掉继承的密钥后，模型列表和任务照常", async () => {
    Object.assign(process.env, {
      OPENAI_API_KEY: "sk-openai",
      ANTHROPIC_API_KEY: "sk-anthropic",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    });
    const hob = makeHob();
    try {
      expect(process.env.OPENAI_API_KEY).toBeUndefined();
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

      // 模型只来自 Hob 自己的服务商配置
      const models = await hob.runtime.models.get();
      expect(models.map((model) => model.ref)).toEqual(["hob-faux/faux-1"]);

      hob.faux.setResponses([call("report", { outcome: "done", result: "跑通了" }), text("好了")]);
      const job = await hob.runtime.jobs.start("hob", { title: "试一下", instruction: "跑一下" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(job.id)!.status).toBe("done");
    } finally {
      hob.close();
    }
  });
});

describe("命令行参数与启动日志", () => {
  it("hob --help / -h / --version 退出 0 且不创建 HOB_HOME", () => {
    const base = mkdtempSync(join(tmpdir(), "hob-cli-"));
    const nonexistentHome = join(base, "never-created-hob");
    const binPath = fileURLToPath(new URL("../../bin/hob.mjs", import.meta.url));
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { version: string };
    try {
      for (const flag of ["--help", "-h"]) {
        const res = spawnSync(process.execPath, [binPath, flag], {
          env: { ...process.env, HOB_HOME: nonexistentHome },
          encoding: "utf8",
        });
        expect(res.status, flag).toBe(0);
        expect(res.stdout).toContain("layout");
        expect(res.stdout).toContain("restore");
        expect(res.stdout).toContain("HOB_APPS_PORT");
        expect(res.stdout).toContain("HOB_APPS_URL");
        expect(res.stdout).toContain("HOB_APPS_SAME_ORIGIN");
        expect(existsSync(nonexistentHome)).toBe(false);
      }

      const ver = spawnSync(process.execPath, [binPath, "--version"], {
        env: { ...process.env, HOB_HOME: nonexistentHome },
        encoding: "utf8",
      });
      expect(ver.status).toBe(0);
      expect(ver.stdout.trim()).toContain(pkg.version);
      expect(existsSync(nonexistentHome)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("启动日志在开启应用端口时打出应用端口", () => {
    const fakeServer = (appsPort: number | false) => ({
      port: 31100,
      runtime: {
        home: "/tmp/hob-home",
        config: { host: "127.0.0.1" },
        apps: { appsPort },
      },
    }) as unknown as HobServer;

    expect(formatStartupMessage(fakeServer(31101))).toBe("Hob 在 http://127.0.0.1:31100，应用端口 31101（数据目录 /tmp/hob-home）");
    expect(formatStartupMessage(fakeServer(false))).toBe("Hob 在 http://127.0.0.1:31100（数据目录 /tmp/hob-home）");
  });

  it("HOB_HOME/system 下残留旧 IM 渠道数据时正常启动，内容原样留着", async () => {
    const home = tempHome();
    const savedEnv = {
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PI_MEMORY_DIR: process.env.PI_MEMORY_DIR,
      LORE_HOME: process.env.LORE_HOME,
    };
    applyEngineEnv(process.env, home);
    const sysDir = join(home, "system");
    mkdirSync(sysDir, { recursive: true });
    writeFileSync(join(sysDir, "config.json"), JSON.stringify({
      passwordHash: hashPassword("test"),
      cookieSecret: "s",
    }));
    const channelsPath = join(sysDir, "channels.json");
    const channelMapPath = join(sysDir, "channel-map.json");
    const secretsPath = join(sysDir, "secrets.json");
    const channelsRaw = JSON.stringify({
      version: 1,
      publicUrl: "https://hob.example.test",
      lines: [
        {
          id: "ln-legacy-1",
          platform: "telegram",
          config: {},
          botName: "@legacy_bot",
          node: { kind: "assistant", assistantId: "hob" },
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const channelMapRaw = JSON.stringify({
      version: 1,
      lines: { "ln-legacy-1": { threads: {}, messages: [], buttons: [] } },
    });
    const secretsRaw = JSON.stringify({
      "channel:ln-legacy-1:token": "123456:legacy-secret-token",
    });
    writeFileSync(channelsPath, channelsRaw);
    writeFileSync(channelMapPath, channelMapRaw);
    writeFileSync(secretsPath, secretsRaw);

    let server: HobServer | undefined;
    try {
      server = await startHob({ home, port: 0, appsPort: false });
      const res = await fetch(`http://127.0.0.1:${server.port}/api/me`);
      expect(res.status).toBe(401);
      expect(JSON.parse(readFileSync(channelsPath, "utf8"))).toEqual(JSON.parse(channelsRaw));
      expect(JSON.parse(readFileSync(channelMapPath, "utf8"))).toEqual(JSON.parse(channelMapRaw));
      expect(JSON.parse(readFileSync(secretsPath, "utf8"))).toMatchObject({
        "channel:ln-legacy-1:token": "123456:legacy-secret-token",
      });
    } finally {
      if (server) await server.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
