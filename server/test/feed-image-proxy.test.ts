// 动态卡片外链图代理：目标校验（SSRF 防护）、内存 LRU 缓存行为、代理端点（校验/回源/缓存/透传）。
// 不碰真实网络：拉图用假的 fetch。
import { describe, expect, it, vi } from "vitest";
import {
  IMAGE_CACHE_MAX_BYTES,
  IMAGE_FETCH_MAX_BYTES,
  assertPublicUrl,
  isPrivateIp,
  parseIpv4Literal,
  proxyFeedImage,
  validateProxyTarget,
} from "../src/feed-image-proxy.ts";
import { LRUCache } from "../src/lru-cache.ts";
import { makeHob } from "./helpers.ts";
import { createApp } from "../src/http.ts";

async function appWithCookie(): Promise<{ app: ReturnType<typeof createApp>; cookie: string; close: () => void }> {
  const hob = makeHob();
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, cookie, close: hob.close };
}

function imageResponse(body: string, contentType = "image/png", status = 200) {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

describe("validateProxyTarget", () => {
  it("接受 http/https 外网地址", () => {
    expect(validateProxyTarget("https://example.com/a.png")).toEqual({ url: "https://example.com/a.png" });
    expect(validateProxyTarget("http://example.com/a.png").url).toBe("http://example.com/a.png");
  });

  it("拒绝非 http 协议与乱格式", () => {
    expect(validateProxyTarget("ftp://example.com/a.png").error).toBeTruthy();
    expect(validateProxyTarget("file:///etc/passwd").error).toBeTruthy();
    expect(validateProxyTarget("javascript:alert(1)").error).toBeTruthy();
    expect(validateProxyTarget("not a url").error).toBeTruthy();
    expect(validateProxyTarget("").error).toBeTruthy();
  });

  it("拒绝私网与本机地址（SSRF 防护）", () => {
    for (const bad of [
      "http://localhost/a.png", "http://localhost:3000/a.png", "http://127.0.0.1/a.png", "http://127.0.0.2/a.png",
      "http://10.1.2.3/a.png", "http://192.168.1.1/a.png", "http://172.16.0.1/a.png", "http://172.31.255.255/a.png",
      "http://169.254.169.254/latest/meta-data", "http://0.0.0.0/a.png", "http://[::1]/a.png",
      "http://internal.local/a.png", "http://box.internal/a.png", "http://srv.localhost/a.png",
      "http://[fe80::1]/a.png", "http://[fd00::1]/a.png",
    ]) {
      expect(validateProxyTarget(bad).error, bad).toBeTruthy();
    }
  });

  it("放行 172 以外相临段与公网地址", () => {
    expect(validateProxyTarget("http://172.32.0.1/a.png").url).toBe("http://172.32.0.1/a.png");
    expect(validateProxyTarget("http://8.8.8.8/a.png").url).toBe("http://8.8.8.8/a.png");
    expect(validateProxyTarget("http://11.0.0.1/a.png").url).toBe("http://11.0.0.1/a.png");
  });

  it("拒绝非常规 IP 写法的私网地址（十进制/十六进制/八进制/IPv4-mapped IPv6）", () => {
    for (const bad of [
      "http://2130706433/a.png", // 十进制 = 127.0.0.1
      "http://0x7f000001/a.png", // 十六进制 = 127.0.0.1
      "http://0177.0.0.1/a.png", // 八进制 = 127.0.0.1
      "http://017f.0.0.1/a.png", // 首段八进制
      "http://0x7f.0.0.1/a.png", // 首段十六进制
      "http://127.1/a.png", // 少段写法
      "http://[::ffff:127.0.0.1]/a.png", // IPv4-mapped IPv6
      "http://[::ffff:a01:201]/a.png", // IPv4-mapped = 10.1.2.3
      "http://[::1]/a.png",
    ]) {
      expect(await assertPublicUrl(bad), bad).toEqual({ ok: false, error: "不接受内网地址" });
    }
  });

  it("公网 IP 各种写法放行", async () => {
    expect((await assertPublicUrl("http://134744072/a.png")).ok).toBe(true); // = 8.8.8.8
    expect((await assertPublicUrl("http://0x08080808/a.png")).ok).toBe(true);
    expect((await assertPublicUrl("http://[::ffff:8.8.8.8]/a.png")).ok).toBe(true);
  });

  it("域名解析到私网时拒绝（防 DNS rebinding，mock lookup）", async () => {
    const dns = await import("node:dns/promises");
    const spy = vi.spyOn(dns, "lookup").mockResolvedValue([
      { address: "127.0.0.1", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ] as never);
    try {
      const result = await assertPublicUrl("http://evil.example/a.png");
      expect(result).toEqual({ ok: false, error: "不接受内网地址" });
      expect(spy).toHaveBeenCalledWith("evil.example", expect.anything());
    } finally {
      spy.mockRestore();
    }
  });

  it("域名解析全为公网时放行（mock lookup）", async () => {
    const dns = await import("node:dns/promises");
    const spy = vi.spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ] as never);
    try {
      expect((await assertPublicUrl("http://good.example/a.png")).ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("域名解析失败时拒绝", async () => {
    const dns = await import("node:dns/promises");
    const spy = vi.spyOn(dns, "lookup").mockRejectedValue(new Error("ENOTFOUND"));
    try {
      const result = await assertPublicUrl("http://no-such-host.invalid/a.png");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("解析");
    } finally {
      spy.mockRestore();
    }
  });

  it("IP 规范化函数本身正确", () => {
    expect(parseIpv4Literal("2130706433")).toBe(0x7f000001);
    expect(parseIpv4Literal("0x7f000001")).toBe(0x7f000001);
    expect(parseIpv4Literal("0177.0.0.1")).toBe(0x7f000001);
    expect(parseIpv4Literal("8.8.8.8")).toBe(0x08080808);
    expect(parseIpv4Literal("bogus")).toBeNull();
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });
});

describe("LRUCache", () => {
  it("容量淘汰最久未用的键，get 刷新热度", () => {
    const cache = new LRUCache<string, number>(3);
    cache.set("a", 1); cache.set("b", 2); cache.set("c", 3);
    expect(cache.get("a")).toBe(1);
    cache.set("d", 4); // b 最久没用，被淘汰
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.size).toBe(3);
  });
});

describe("proxyFeedImage", () => {
  it("缓存未命中回源，命中后不再回源；超过上限的图只透传不缓存", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const fetchMock = vi.fn(async () => imageResponse("PNGDATA"));
    const first = await proxyFeedImage("https://example.com/a.png", cache, fetchMock as typeof fetch);
    expect(first.ok).toBe(true);
    if (first.ok) expect(new TextDecoder().decode(first.body)).toBe("PNGDATA");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const second = await proxyFeedImage("https://example.com/a.png", cache, fetchMock as typeof fetch);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const big = "x".repeat(IMAGE_CACHE_MAX_BYTES + 1);
    const bigFetch = vi.fn(async () => imageResponse(big));
    const bigResult = await proxyFeedImage("https://example.com/big.png", cache, bigFetch as typeof fetch);
    expect(bigResult.ok).toBe(true);
    if (bigResult.ok) expect(bigResult.fromCache).toBe(false);
    expect(bigFetch).toHaveBeenCalledTimes(1);
    const again = await proxyFeedImage("https://example.com/big.png", cache, bigFetch as typeof fetch);
    expect(again.ok).toBe(true);
    expect(bigFetch).toHaveBeenCalledTimes(2); // 太大不缓存，再次回源
  });

  it("超大响应（超过硬上限）截断报错，不缓存也不透传", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(IMAGE_FETCH_MAX_BYTES + 1));
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "image/png" } }));
    const result = await proxyFeedImage("https://example.com/huge.png", cache, fetchMock as typeof fetch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
    expect(cache.size).toBe(0);
    // 不透传：再次请求同样失败（不会读到缓存）
    const again = await proxyFeedImage("https://example.com/huge.png", cache, fetchMock as typeof fetch);
    expect(again.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("重定向跳内网被拒绝（逐跳校验）", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const redirect = () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } });
    const fetchMock = vi.fn(async () => redirect());
    const result = await proxyFeedImage("https://example.com/r.png", cache, fetchMock as typeof fetch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("内网");
    expect(cache.size).toBe(0);
  });

  it("重定向跳公网时逐跳继续校验并成功拉图", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("first")) {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/b.png" } });
      }
      return imageResponse("REDIR-OK");
    });
    const result = await proxyFeedImage("https://example.com/first.png", cache, fetchMock as typeof fetch);
    expect(result.ok).toBe(true);
    if (result.ok) expect(new TextDecoder().decode(result.body)).toBe("REDIR-OK");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("同一 URL 并发首次请求合并为一次回源（in-flight 去重）", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return imageResponse("CONCURRENT");
    });
    const [a, b, c] = await Promise.all([
      proxyFeedImage("https://example.com/same.png", cache, fetchMock as typeof fetch),
      proxyFeedImage("https://example.com/same.png", cache, fetchMock as typeof fetch),
      proxyFeedImage("https://example.com/same.png", cache, fetchMock as typeof fetch),
    ]);
    expect(a.ok && b.ok && c.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it("源站失败时返回错误信息", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const fetchMock = vi.fn(async () => imageResponse("", "text/html", 403));
    const result = await proxyFeedImage("https://example.com/bad.png", cache, fetchMock as typeof fetch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(403);
  });

  it("非图片 content-type 拒绝", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    const fetchMock = vi.fn(async () => imageResponse("<html></html>", "text/html", 200));
    const result = await proxyFeedImage("https://example.com/page", cache, fetchMock as typeof fetch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(415);
  });

  it("回源请求带浏览器 UA 和 Referer（防盗链）", async () => {
    const cache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(10);
    let seenHeaders: Record<string, string> = {};
    const fetchMock = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenHeaders = init?.headers ?? {};
      return imageResponse("ok");
    });
    await proxyFeedImage("https://weibo.example/a.png", cache, fetchMock as unknown as typeof fetch);
    expect(seenHeaders["user-agent"]).toContain("Mozilla/5.0");
    expect(seenHeaders.referer).toContain("weibo.example");
    expect(seenHeaders.accept).toContain("image/");
  });
});

describe("GET /api/feed/image 代理端点", () => {
  it("缺 url / 非法 url / 内网 url 返回 400，成功时透传图片与 content-type，命中缓存不回源", async () => {
    const { app, cookie, close } = await appWithCookie();
    try {
      expect((await app.request("/api/feed/image", { headers: { cookie } })).status).toBe(400);
      expect((await app.request("/api/feed/image?url=not-a-url", { headers: { cookie } })).status).toBe(400);
      expect((await app.request("/api/feed/image?url=http://192.168.1.1/a.png", { headers: { cookie } })).status).toBe(400);
      expect((await app.request("/api/feed/image?url=ftp://example.com/a.png", { headers: { cookie } })).status).toBe(400);

      const fetchMock = vi.fn(async () => imageResponse("IMG", "image/png"));
      vi.stubGlobal("fetch", fetchMock);
      const ok = await app.request("/api/feed/image?url=https%3A%2F%2Fexample.com%2Fa.png", { headers: { cookie } });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect(await ok.text()).toBe("IMG");
      const cached = await app.request("/api/feed/image?url=https%3A%2F%2Fexample.com%2Fa.png", { headers: { cookie } });
      expect(cached.status).toBe(200);
      expect(await cached.text()).toBe("IMG");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      close();
    }
  });
});
