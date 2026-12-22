import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { normalizeSearch, type SearchProviderSetting } from "../../shared/search.ts";
import { buildCustomSearchRequest, createCustomSearchProvider, parseCustomSearchResults } from "../src/custom-search.ts";
import { WebSearch } from "../src/search.ts";
import { readSecrets, writeSecret } from "../src/secrets.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

const custom: SearchProviderSetting = {
  name: "custom:1",
  enabled: true,
  label: "我的搜索",
  baseUrl: "https://search.example.test/api?q={query}&limit={count}",
};

describe("自定义联网搜索", () => {
  it("normalizeSearch 保留自定义服务商及其字段，并拒绝非法名称", () => {
    const saved = normalizeSearch([
      { name: "custom:1", enabled: true, label: "我的搜索", baseUrl: "https://x.test/?q={query}", method: "POST", body: '{"q":"{query}"}', apiKeyHeader: "X-Key", apiKeyPrefix: "", responsePath: "data.items", titlePath: "name", urlPath: "link", snippetPath: "desc" },
      { name: "custom:bad name", enabled: true },
      { name: "unknown", enabled: true },
    ]);
    expect(saved[0]).toEqual({ name: "custom:1", enabled: true, label: "我的搜索", baseUrl: "https://x.test/?q={query}", method: "POST", body: '{"q":"{query}"}', apiKeyHeader: "X-Key", apiKeyPrefix: "", responsePath: "data.items", titlePath: "name", urlPath: "link", snippetPath: "desc" });
    expect(saved.some((p) => p.name === "unknown")).toBe(false);
    expect(saved.filter((p) => p.name.startsWith("custom:"))).toHaveLength(1);
    expect(saved.some((p) => p.name === "exa")).toBe(true);
  });

  it("构造 GET/POST 请求并隐藏参数占位", () => {
    const get = buildCustomSearchRequest(custom, "secret-key", "你好 world", 5);
    expect(get.url).toBe("https://search.example.test/api?q=%E4%BD%A0%E5%A5%BD%20world&limit=5");
    expect(get.init.method).toBe("GET");
    expect((get.init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
    const post = buildCustomSearchRequest({ ...custom, method: "POST", baseUrl: "https://search.example.test/api", body: '{"query":"{query}","count":{count}}', apiKeyHeader: "X-API-Key", apiKeyPrefix: undefined }, "k", 'a"b', 3);
    expect(post.url).toBe("https://search.example.test/api");
    expect((post.init.headers as Record<string, string>)["X-API-Key"]).toBe("k");
    expect((post.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(post.init.body).toBe('{"query":"a\\"b","count":3}');
    expect(() => buildCustomSearchRequest({ ...custom, baseUrl: "https://search.example.test/api" }, "", "q", 3)).toThrow("{query}");
    expect(() => buildCustomSearchRequest({ ...custom, baseUrl: "ftp://x/{query}" }, "", "q", 3)).toThrow("http");
    // 搜索词里带 {count} 时按字面量替换，不会被二次改写
    const tricky = buildCustomSearchRequest(custom, "", "x{count}", 3);
    expect(tricky.url).toBe("https://search.example.test/api?q=x%7Bcount%7D&limit=3");
    const trickyPost = buildCustomSearchRequest({ ...custom, method: "POST", baseUrl: "https://search.example.test/api", body: '{"query":"{query}","count":{count}}' }, "", "x{count}", 3);
    expect(trickyPost.init.body).toBe('{"query":"x{count}","count":3}');
    // API Key 请求头只接受普通头名，协议头和敏感头拒绝
    expect(() => buildCustomSearchRequest({ ...custom, apiKeyHeader: "X Bad" }, "k", "q", 3)).toThrow("请求头名称无效");
    for (const header of ["Host", "Content-Type", "Content-Length", "Cookie", "Accept"]) {
      expect(() => buildCustomSearchRequest({ ...custom, apiKeyHeader: header }, "k", "q", 3)).toThrow(`不能使用 ${header}`);
    }
  });

  it("解析自动识别的响应与显式字段路径", () => {
    const auto = parseCustomSearchResults({ data: { web: { results: [{ title: "T", link: "https://a.test", description: "D" }, { link: "https://b.test" }, { link: "not-a-url" }] } } }, { ...custom, responsePath: undefined }, 8);
    expect(auto).toEqual([
      { title: "T", url: "https://a.test/", snippet: "D" },
      { title: "b.test", url: "https://b.test/", snippet: "" },
    ]);
    const explicit = parseCustomSearchResults({ data: { items: [{ name: "N", link: "https://c.test", desc: "S" }] } }, { ...custom, responsePath: "data.items", titlePath: "name", urlPath: "link", snippetPath: "desc" }, 8);
    expect(explicit).toEqual([{ title: "N", url: "https://c.test/", snippet: "S" }]);
    expect(() => parseCustomSearchResults({ data: {} }, { ...custom, responsePath: "data.items" }, 8)).toThrow("找不到");
    expect(() => parseCustomSearchResults({ data: { items: "no" } }, { ...custom, responsePath: "data.items" }, 8)).toThrow("不是数组");
  });

  it("WebSearch 调用自定义服务商，错误信息隐藏密钥", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-custom-search-"));
    writeSecret(home, "search:custom:1", "secret-key");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ title: "One", url: "https://one.test", snippet: "S" }] }), { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const service = new WebSearch(home, () => [custom]);
      const result = await service.search("hello");
      expect(result.providers).toEqual(["custom:1"]);
      expect(result.results[0]).toMatchObject({ title: "One", url: "https://one.test/", sources: ["custom:1"] });
      expect(fetchMock.mock.calls[0][0]).toBe("https://search.example.test/api?q=hello&limit=8");
      expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "bad secret-key" } }), { status: 401 }));
      const failure = await service.search("hello").catch((error: Error) => error.message);
      expect(failure).toContain("HTTP 401");
      expect(failure).not.toContain("secret-key");
    } finally { fetchMock.mockRestore(); rmSync(home, { recursive: true, force: true }); }
  });

  it("接口保存自定义服务商、密钥与测试搜索", async () => {
    const hob = makeHob();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ results: [{ title: "T", url: "https://t.test", snippet: "S" }] }), { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const headers = { cookie, "content-type": "application/json" };
      const revision = hob.runtime.settings.get().revision;
      const put = await app.request("/api/search", { method: "PUT", headers, body: JSON.stringify({ revision, providers: [custom], keys: { "custom:1": "secret-key" } }) });
      expect(put.status).toBe(200);
      expect(await put.text()).not.toContain("secret-key");
      expect(hob.runtime.settings.settings.search.find((p) => p.name === "custom:1")).toMatchObject({ label: "我的搜索", baseUrl: custom.baseUrl });
      const view = await (await app.request("/api/search", { headers: { cookie } })).json() as { providers: { name: string; keyConfigured: boolean }[] };
      expect(view.providers.find((p) => p.name === "custom:1")?.keyConfigured).toBe(true);
      // 改了地址却没重填 Key：不拿旧 Key 去测新地址
      const blocked = await (await app.request("/api/search/test", { method: "POST", headers, body: JSON.stringify({ name: "custom:1", setting: { baseUrl: "https://other.test/search?q={query}", responsePath: "results" } }) })).json();
      expect(blocked).toEqual({ ok: false, error: "服务地址或 API Key 请求头已修改，请重新填写 API Key 后再测试。" });
      const tested = await (await app.request("/api/search/test", { method: "POST", headers, body: JSON.stringify({ name: "custom:1", apiKey: "new-key", setting: { baseUrl: "https://other.test/search?q={query}", responsePath: "results" } }) })).json();
      expect(tested).toEqual({ ok: true, count: 1 });
      expect(fetchMock.mock.calls[0][0]).toBe("https://other.test/search?q=hob");
      expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer new-key");
      const provider = createCustomSearchProvider(custom, "secret-key");
      const res = await provider.search("q", 3);
      expect(res.results[0].title).toBe("T");
    } finally { fetchMock.mockRestore(); hob.close(); }
  });

  it("测试搜索只覆盖传入的字段，删除自定义服务商时同步清掉密钥", async () => {
    const hob = makeHob();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ results: [{ title: "T", url: "https://t.test", snippet: "S" }] }), { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const headers = { cookie, "content-type": "application/json" };
      const saved: SearchProviderSetting = { name: "custom:2", enabled: true, label: "POST 搜索", baseUrl: "https://a.test/api", method: "POST", body: '{"q":"{query}"}', apiKeyHeader: "X-Key", apiKeyPrefix: "" };
      let revision = hob.runtime.settings.get().revision;
      const put = await app.request("/api/search", { method: "PUT", headers, body: JSON.stringify({ revision, providers: [saved], keys: { "custom:2": "secret-key" } }) });
      expect(put.status).toBe(200);
      expect(readSecrets(hob.home)["search:custom:2"]).toBe("secret-key");
      // 只传 baseUrl 和 responsePath 时，已保存的 method/body/请求头前缀照旧生效
      revision = hob.runtime.settings.get().revision;
      const tested = await (await app.request("/api/search/test", { method: "POST", headers, body: JSON.stringify({ name: "custom:2", apiKey: "k2", setting: { baseUrl: "https://b.test/api", responsePath: "results" } }) })).json();
      expect(tested).toEqual({ ok: true, count: 1 });
      expect(fetchMock.mock.calls[0][0]).toBe("https://b.test/api");
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
      expect(fetchMock.mock.calls[0][1]?.body).toBe('{"q":"hob"}');
      expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>)["X-Key"]).toBe("k2");
      // 保存时拒绝非法或敏感的 API Key 请求头
      const badHeader = await app.request("/api/search", { method: "PUT", headers, body: JSON.stringify({ revision, providers: [{ ...saved, apiKeyHeader: "Host" }] }) });
      expect(badHeader.status).toBe(400);
      // 删掉服务商后密钥一起清掉
      const removed = await app.request("/api/search", { method: "PUT", headers, body: JSON.stringify({ revision, providers: [] }) });
      expect(removed.status).toBe(200);
      expect(readSecrets(hob.home)["search:custom:2"]).toBeUndefined();
    } finally { fetchMock.mockRestore(); hob.close(); }
  });
});
