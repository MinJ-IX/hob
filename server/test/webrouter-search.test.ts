import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeSearch } from "../../shared/search.ts";
import {
  WEBROUTER_ERRORS,
  WebRouterSearchProvider,
  parseWebRouterOutput,
  webRouterArgs,
  webRouterEnv,
} from "../src/webrouter-search.ts";
import { WebSearch } from "../src/search.ts";
import { readSecrets } from "../src/secrets.ts";
import { saveSecretField } from "../src/settings-areas.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

type Call = { file: string; args: string[]; options: Record<string, any> };

function fakeExec(result: { error?: Error & { code?: unknown }; stdout?: string }, calls: Call[] = []) {
  return (file: string, args: string[], options: Record<string, any>, callback: (error: any, stdout: string) => void) => {
    calls.push({ file, args, options });
    queueMicrotask(() => callback(result.error ?? null, result.stdout ?? ""));
  };
}

const OUTPUT = JSON.stringify({
  results: [
    { title: "Hob", url: "https://example.com/hob", description: "A personal assistant" },
    { title: "Relative", url: "/relative/link", description: "dropped" },
    { title: "", url: "http://example.org/b", content: "body text" },
    { title: "Script", url: "javascript:alert(1)" },
  ],
});

describe("WebRouter 免 Key 联网搜索", () => {
  it("normalizeSearch 包含 webrouter，默认不启用", () => {
    expect(normalizeSearch([]).find((p) => p.name === "webrouter")).toEqual({ name: "webrouter", enabled: false });
  });

  it("Windows：大小写不同的变量名也能传给子进程，Key 不会传进去", async () => {
    const calls: Call[] = [];
    const winEnv = {
      Path: "C:\\Windows", SystemRoot: "C:\\Windows", LocalAppData: "C:\\Users\\a\\AppData\\Local",
      Https_Proxy: "http://inherited:8080", No_Proxy: "localhost", TEMP: "C:\\Temp",
      Nimble_Api_Key: "secret", TAVILY_API_KEY: "secret",
    };
    await new WebRouterSearchProvider(fakeExec({ stdout: OUTPUT }, calls) as any, winEnv, undefined, "win32").search("q");
    expect(calls[0].options.env).toEqual({
      PATH: "C:\\Windows", SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local",
      HTTPS_PROXY: "http://inherited:8080", NO_PROXY: "localhost", TEMP: "C:\\Temp",
    });
  });

  it("Windows：「通用」里的代理盖过继承来的 Https_Proxy", async () => {
    const calls: Call[] = [];
    const winEnv = { Path: "C:\\Windows", Https_Proxy: "http://inherited:8080", No_Proxy: "old", NIMBLE_API_KEY: "secret" };
    await new WebRouterSearchProvider(
      fakeExec({ stdout: OUTPUT }, calls) as any, winEnv, { proxy: "http://general:3128", noProxy: "example.com" }, "win32",
    ).search("q");
    const env = calls[0].options.env;
    expect(env.HTTPS_PROXY).toBe("http://general:3128");
    expect(env.NO_PROXY).toBe("example.com");
    expect(Object.keys(env).filter((k) => k.toUpperCase() === "HTTPS_PROXY")).toEqual(["HTTPS_PROXY"]);
    expect(Object.values(env)).not.toContain("secret");
  });

  it("只把白名单里的环境变量传给子进程，API Key 不会传进去", () => {
    const env = webRouterEnv({
      PATH: "/usr/bin", HOME: "/home/u", HTTPS_PROXY: "http://proxy:8080", UV_CACHE_DIR: "/data/cache/tools/uv",
      NIMBLE_API_KEY: "secret-nimble", TAVILY_API_KEY: "secret-tavily", OPENAI_API_KEY: "secret-openai",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u", HTTPS_PROXY: "http://proxy:8080", UV_CACHE_DIR: "/data/cache/tools/uv" });
  });

  it("参数固定，搜索词放在 -- 之后", () => {
    expect(webRouterArgs("--help me", 5)).toEqual([
      "--python", ">=3.11", "--from", "webrouter==0.19.0",
      "webrouter", "search", "-n", "5", "--no-data-apis", "--", "--help me",
    ]);
  });

  it("只保留 http(s) 链接，标题为空时用网址", () => {
    expect(parseWebRouterOutput(OUTPUT, 8)).toEqual([
      { title: "Hob", url: "https://example.com/hob", snippet: "A personal assistant" },
      { title: "http://example.org/b", url: "http://example.org/b", snippet: "body text" },
    ]);
  });

  it("通过 uvx 运行，在临时目录、不用 shell，环境里没有 Key", async () => {
    const calls: Call[] = [];
    const provider = new WebRouterSearchProvider(fakeExec({ stdout: OUTPUT }, calls) as any, { PATH: "/bin", NIMBLE_API_KEY: "secret" });
    const response = await provider.search("  hob assistant  ", 50);
    expect(response.results).toHaveLength(2);
    expect(calls[0].file).toBe("uvx");
    expect(calls[0].args).toContain("20");
    expect(calls[0].args.at(-1)).toBe("hob assistant");
    expect(calls[0].options.cwd).toBe(tmpdir());
    expect(calls[0].options.shell).toBeUndefined();
    expect(calls[0].options.env).toEqual({ PATH: "/bin" });
  });

  it("报错是固定文字，不带 stderr、错误详情或搜索词", async () => {
    const query = "private-query-1234";
    const failure = Object.assign(new Error(`Command failed: uvx ... ${query}\nTraceback secret-stderr`), { code: 1 });
    const cases: [Parameters<typeof fakeExec>[0], string][] = [
      [{ error: Object.assign(new Error("spawn uvx ENOENT"), { code: "ENOENT" }) }, WEBROUTER_ERRORS.missingUv],
      [{ error: failure }, WEBROUTER_ERRORS.failed],
      [{ error: Object.assign(new Error(`aborted ${query}`), { name: "AbortError" }) }, WEBROUTER_ERRORS.timeout],
      [{ stdout: `not json ${query}` }, WEBROUTER_ERRORS.invalidOutput],
    ];
    for (const [result, expected] of cases) {
      const error = await new WebRouterSearchProvider(fakeExec(result) as any, {}).search(query).catch((e: Error) => e);
      expect((error as Error).message).toBe(expected);
      expect((error as Error).message).not.toContain(query);
    }
  });

  it("WebSearch 启用 webrouter 时不需要 Key 就能搜索", async () => {
    const search = new WebSearch(mkdtempSync(join(tmpdir(), "hob-test-")), () => [{ name: "webrouter", enabled: true }]);
    (search as any).client = () => new WebRouterSearchProvider(fakeExec({ stdout: OUTPUT }) as any, {});
    const result = await search.search("hob");
    expect(result.providers).toEqual(["webrouter"]);
    expect(result.results.map((r) => r.url)).toEqual(["https://example.com/hob", "http://example.org/b"]);
  });

  it("「设置 → 通用」的代理会传给子进程，API Key 仍然不会", async () => {
    const calls: Call[] = [];
    const provider = new WebRouterSearchProvider(
      fakeExec({ stdout: OUTPUT }, calls) as any,
      { PATH: "/bin", NIMBLE_API_KEY: "secret-nimble", TAVILY_API_KEY: "secret-tavily" },
      { proxy: "http://proxy.example:8080", noProxy: "localhost,127.0.0.1" },
    );
    await provider.search("hob");
    expect(calls[0].options.env).toMatchObject({
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy.example:8080",
      HTTP_PROXY: "http://proxy.example:8080",
      NO_PROXY: "localhost,127.0.0.1",
    });
    expect(JSON.stringify(calls[0].options.env)).not.toContain("secret-");
  });

  it("WebSearch（助手工具和测试搜索都用它）把通用设置里的代理交给 webrouter", () => {
    const search = new WebSearch("/nonexistent-hob-home", () => [{ name: "webrouter", enabled: true }], undefined, {}, () => [],
      () => ({ proxy: "http://proxy.example:8080", noProxy: "localhost" }));
    const client = (search as any).client({ name: "webrouter", enabled: true }, {}) as WebRouterSearchProvider;
    expect(client).toBeInstanceOf(WebRouterSearchProvider);
    expect((client as any).proxy).toEqual({ proxy: "http://proxy.example:8080", noProxy: "localhost" });
  });

  it("request_secret 不接受 key:webrouter，key:tavily 照常保存", async () => {
    const hob = makeHob();
    try {
      const ctx = { runtime: hob.runtime, settings: hob.runtime.settings, home: hob.home, releaseSessions: () => {} };
      await expect(saveSecretField(ctx as any, "search", "key:webrouter", "not-a-real-key")).rejects.toThrow(/key:tavily/);
      expect(readSecrets(hob.home)["search:webrouter"]).toBeUndefined();
      await saveSecretField(ctx as any, "search", "key:tavily", "tvly-test-key");
      expect(readSecrets(hob.home)["search:tavily"]).toBe("tvly-test-key");
    } finally {
      hob.close();
    }
  });

  it("设置接口 /api/search 不保存 webrouter 的 Key", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const put = await app.request("/api/search", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          revision: hob.runtime.settings.get().revision,
          providers: [{ name: "webrouter", enabled: true }],
          keys: { webrouter: "not-a-real-key", tavily: "tvly-test-key" },
        }),
      });
      expect(put.status).toBe(200);
      const secrets = readSecrets(hob.home);
      expect(secrets["search:webrouter"]).toBeUndefined();
      expect(secrets["search:tavily"]).toBe("tvly-test-key");
    } finally {
      hob.close();
    }
  });
});
