import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Approval, DesktopScreen, Job } from "../../shared/types.ts";
import { dbFile } from "../src/db.ts";
import { answerApproval, answerCard } from "../src/actions.ts";
import { collectDoctorReport } from "../src/cli-doctor.ts";
import { systemDir } from "../src/config.ts";
import { DesktopService } from "../src/desktop.ts";
import {
  buildRuntimeProxyUrl,
  DESKTOP_LOCALE_CAPABILITY,
  DESKTOP_PROXY_CAPABILITY,
  INLINE_PROXY_CREDENTIALS_ERROR,
  normalizeDesktopLang,
  normalizeDesktopProxyHost,
  normalizeDesktopTimezone,
  parseDesktopProxyUrl,
  proxyPresetSecretKey,
  redactDesktopProxySecrets,
  screenProxySecretKey,
  UPGRADE_DESKTOP_LOCALE_ERROR,
  UPGRADE_DESKTOP_PROXY_ERROR,
} from "../src/desktop-proxy.ts";
import {
  MULTI_SCREEN_CAPABILITIES,
  DESKTOP_DEFAULT_PROXY_CAPABILITY,
  PROXY_REQUIRES_ISOLATION_ERROR,
  UPGRADE_DESKTOP_IMAGE_ERROR,
} from "../src/desktop-screens.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { readSecrets, writeSecret } from "../src/secrets.ts";
import { DesktopToolSession, redactDesktopOutput } from "../src/desktop-tools.ts";
import { buildWorkerDesktopScreenTool } from "../src/desktop-screen-tools.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";
import { readFileSync } from "./stored-files.ts";

const FULL_CAPABILITIES = [
  ...MULTI_SCREEN_CAPABILITIES,
  DESKTOP_PROXY_CAPABILITY,
  DESKTOP_DEFAULT_PROXY_CAPABILITY,
  DESKTOP_LOCALE_CAPABILITY,
  "desktop-apps",
  "exec",
];

interface FakeScreenState {
  id: string;
  isolated: boolean;
  ephemeral: boolean;
  title: string | null;
  timezone: string | null;
  lang: string | null;
  proxy: { protocol: "http" | "https" | "socks5"; host: string; port: number; hasAuth: boolean } | null;
  proxySource?: "default" | "screen" | "direct";
  proxyUrl: string | null;
  running: boolean;
  browserRunning: boolean;
  viewers: number;
  managedAppsRunning: number;
  managedAppNames: string[];
  busyReason?: string;
}

interface FakeRequestLog {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | null;
}

interface FakeDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  maxScreens?: number;
  rejectLangs?: string[];
  onStartError?: (id: string, body: Record<string, unknown>) => { status: number; code: string; message: string } | undefined;
  onMetaError?: (id: string, body: Record<string, unknown>) => { status: number; code: string; message: string } | undefined;
}

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendErr(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

function proxyMetaEqual(
  a: FakeScreenState["proxy"],
  b: FakeScreenState["proxy"],
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.protocol === b.protocol && a.host === b.host && a.port === b.port && a.hasAuth === b.hasAuth;
}

/**
 * 按 P2A-3 desktopd 契约（parseStartOptions、PATCH /meta、省略保留/显式 null 清除、
 * 仅 4 字段脱敏 proxy、409 screen_busy/screen_config_conflict/proxy_credentials_required、
 * 400 proxy_mismatch/invalid_proxy/invalid_lang）实现的本机模拟 desktopd。
 */
async function startSimDesktopd(options: FakeDesktopdOptions = {}) {
  const token = options.token ?? "sim-desktop-token-999";
  let capabilities: string[] | null = options.capabilities === undefined ? [...FULL_CAPABILITIES] : options.capabilities;
  const maxScreens = options.maxScreens ?? 6;
  const rejectLangs = new Set(options.rejectLangs ?? []);
  const screens = new Map<string, FakeScreenState>();
  const requests: FakeRequestLog[] = [];
  let onStartError = options.onStartError;
  let onMetaError = options.onMetaError;

  const allowedProxyKeys = new Set(["protocol", "host", "port", "hasAuth"]);
  const forbiddenProxyKeys = new Set(["username", "password", "proxyurl", "url", "auth", "credentials"]);

  const validateRemoteProxy = (raw: unknown): FakeScreenState["proxy"] => {
    if (raw === null) return null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw { status: 400, code: "invalid_proxy", message: "proxy 须为包含 protocol、host、port、hasAuth 的对象或 null" };
    }
    const obj = raw as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (forbiddenProxyKeys.has(key.toLowerCase())) {
        throw { status: 400, code: "invalid_proxy", message: "proxy 元信息不能包含凭据字段，仅允许 protocol、host、port、hasAuth" };
      }
      if (!allowedProxyKeys.has(key)) {
        throw { status: 400, code: "invalid_proxy", message: `proxy 元信息包含不支持的字段：${key}` };
      }
    }
    if (obj.protocol !== "http" && obj.protocol !== "https" && obj.protocol !== "socks5") {
      throw { status: 400, code: "invalid_proxy", message: "proxy.protocol 仅支持 http、https、socks5" };
    }
    if (typeof obj.host !== "string" || !obj.host.trim()) {
      throw { status: 400, code: "invalid_proxy", message: "proxy.host 不合法" };
    }
    if (!Number.isInteger(obj.port) || (obj.port as number) < 1 || (obj.port as number) > 65535) {
      throw { status: 400, code: "invalid_proxy", message: "proxy.port 须为 1..65535 的整数" };
    }
    return {
      protocol: obj.protocol,
      host: obj.host.trim().toLowerCase().replace(/^\[|\]$/g, ""),
      port: obj.port as number,
      hasAuth: Boolean(obj.hasAuth),
    };
  };

  const healthScreens = (): DesktopScreen[] =>
    [...screens.values()].map((s) => ({
      id: s.id,
      running: s.running,
      browserRunning: s.browserRunning,
      viewers: s.viewers,
      lastActiveAt: s.running ? new Date().toISOString() : null,
      isolated: s.isolated,
      ephemeral: s.ephemeral,
      ...(s.timezone ? { timezone: s.timezone } : {}),
      ...(s.lang ? { lang: s.lang } : {}),
      ...(s.proxy ? { proxy: { ...s.proxy } } : {}),
      managedAppsRunning: s.managedAppsRunning,
      managedAppsTotal: s.managedAppsRunning,
      managedAppNames: [...s.managedAppNames],
    }));

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      return sendErr(res, 401, "unauthorized", "unauthorized");
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/api/health") {
      requests.push({ method, path: pathname, headers: { ...req.headers }, body: null });
      return sendJson(res, 200, {
        version: "0.9.0-sim",
        display: { width: 1280, height: 800 },
        screens: healthScreens(),
        ...(capabilities !== null ? { capabilities, maxScreens } : {}),
      });
    }

    const body = method === "GET" || method === "DELETE" ? {} : await readJsonBody(req);
    requests.push({ method, path: pathname, headers: { ...req.headers }, body: method === "GET" || method === "DELETE" ? null : body });

    const metaMatch = /^\/api\/screens\/([^/]+)\/meta$/.exec(pathname);
    if (method === "PATCH" && metaMatch) {
      const id = decodeURIComponent(metaMatch[1]!);
      try {
        const injected = onMetaError?.(id, body);
        if (injected) return sendErr(res, injected.status, injected.code, injected.message);
        if ("isolated" in body || "ephemeral" in body) {
          return sendErr(res, 400, "immutable_field", "isolated 和 ephemeral 创建后不可修改");
        }
        if ("proxyUrl" in body) {
          return sendErr(res, 400, "invalid_proxy", "PATCH /meta 仅保存脱敏元信息，不接受 proxyUrl");
        }
        const existing = screens.get(id);
        if (!existing) {
          return sendErr(res, 404, "not_found", `屏幕 ${id} 不存在`);
        }
        const hasTimezone = Object.hasOwn(body, "timezone") && body.timezone !== undefined;
        const hasLang = Object.hasOwn(body, "lang") && body.lang !== undefined;
        const hasProxy = Object.hasOwn(body, "proxy") && body.proxy !== undefined;
        const touchesEnv = hasTimezone || hasLang || hasProxy;
        if (existing.ephemeral && touchesEnv) {
          return sendErr(res, 409, "screen_ephemeral_immutable", `临时屏幕 ${id} 创建后不能修改代理、时区或语言`);
        }
        const nextTimezone = hasTimezone ? (body.timezone === null ? null : String(body.timezone)) : existing.timezone;
        const nextLang = hasLang ? (body.lang === null ? null : String(body.lang)) : existing.lang;
        if (nextLang && rejectLangs.has(nextLang)) {
          return sendErr(res, 400, "invalid_lang", `DESKTOP_LANG 没有对应的 locale：${nextLang}`);
        }
        const nextProxy = hasProxy ? validateRemoteProxy(body.proxy) : existing.proxy;
        if (nextProxy && !existing.isolated) {
          return sendErr(res, 400, "proxy_requires_isolation", "只有独立登录屏幕（isolated: true）才能配置出口代理");
        }
        const envChanged = nextTimezone !== existing.timezone || nextLang !== existing.lang || !proxyMetaEqual(nextProxy, existing.proxy);
        if (envChanged) {
          if (existing.viewers > 0 || existing.managedAppsRunning > 0 || existing.busyReason) {
            return sendErr(res, 409, "screen_busy", existing.busyReason ?? `屏幕 ${id} 正在使用中，请等待空闲后再修改`);
          }
          if (existing.running) {
            existing.running = false;
            existing.browserRunning = false;
            existing.proxyUrl = null;
          }
        }
        if (Object.hasOwn(body, "title")) {
          existing.title = body.title === null ? null : String(body.title);
        }
        existing.timezone = nextTimezone;
        existing.lang = nextLang;
        existing.proxy = nextProxy;
        return sendJson(res, 200, {
          isolated: existing.isolated,
          ephemeral: existing.ephemeral,
          title: existing.title,
          ...(existing.timezone ? { timezone: existing.timezone } : {}),
          ...(existing.lang ? { lang: existing.lang } : {}),
          ...(existing.proxy ? { proxy: existing.proxy } : {}),
          ...(existing.proxySource ? { proxySource: existing.proxySource } : {}),
        });
      } catch (err: any) {
        if (err && typeof err.status === "number") return sendErr(res, err.status, err.code, err.message);
        return sendErr(res, 500, "internal", String(err));
      }
    }

    const startMatch = /^\/api\/screens\/([^/]+)\/(start|browser\/start|stop)$/.exec(pathname);
    if (method === "POST" && startMatch) {
      const id = decodeURIComponent(startMatch[1]!);
      const action = startMatch[2]!;
      if (action === "stop") {
        const existing = screens.get(id);
        if (existing) {
          existing.running = false;
          existing.browserRunning = false;
          existing.proxyUrl = null;
        }
        return sendJson(res, 200, {});
      }
      try {
        const injected = onStartError?.(id, body);
        if (injected) return sendErr(res, injected.status, injected.code, injected.message);

        const existing = screens.get(id);
        const isolated = existing ? existing.isolated : Boolean(body.isolated);
        const ephemeral = existing ? existing.ephemeral : Boolean(body.ephemeral);
        const title = Object.hasOwn(body, "title")
          ? (body.title === null ? null : String(body.title))
          : (existing?.title ?? null);

        const hasTimezone = Object.hasOwn(body, "timezone") && body.timezone !== undefined;
        const hasLang = Object.hasOwn(body, "lang") && body.lang !== undefined;
        const hasProxy = Object.hasOwn(body, "proxy") && body.proxy !== undefined;
        const hasProxyUrl = Object.hasOwn(body, "proxyUrl") && body.proxyUrl !== undefined && body.proxyUrl !== null;

        const parsedProxy = hasProxy ? validateRemoteProxy(body.proxy) : undefined;
        let parsedProxyUrlInfo: FakeScreenState["proxy"] = null;
        if (hasProxyUrl) {
          const parsedUrl = parseDesktopProxyUrl(body.proxyUrl, { allowCredentials: true });
          parsedProxyUrlInfo = {
            protocol: parsedUrl.protocol,
            host: parsedUrl.host,
            port: parsedUrl.port,
            hasAuth: parsedUrl.hasAuth,
          };
        }
        if (hasProxy && parsedProxy === null && hasProxyUrl) {
          return sendErr(res, 400, "proxy_mismatch", "请求同时指定了 proxy: null 与 proxyUrl，配置矛盾");
        }
        if (hasProxy && parsedProxy !== null && hasProxyUrl && !proxyMetaEqual(parsedProxy, parsedProxyUrlInfo)) {
          return sendErr(res, 400, "proxy_mismatch", "proxy 元信息与运行时 proxyUrl 不一致");
        }

        const nextTimezone = hasTimezone ? (body.timezone === null ? null : String(body.timezone)) : (existing?.timezone ?? null);
        const nextLang = hasLang ? (body.lang === null ? null : String(body.lang)) : (existing?.lang ?? null);
        if (nextLang && rejectLangs.has(nextLang)) {
          return sendErr(res, 400, "invalid_lang", `DESKTOP_LANG 没有对应的 locale：${nextLang}`);
        }
        const nextProxy = hasProxy ? parsedProxy! : (hasProxyUrl ? parsedProxyUrlInfo : (existing?.proxy ?? null));
        if ((nextProxy || hasProxyUrl) && !isolated) {
          if (body.proxySource !== "default") return sendErr(res, 400, "proxy_requires_isolation", "只有独立登录屏幕或默认出口代理才能配置出口代理");
        }

        if (existing?.running) {
          const envChanged = nextTimezone !== existing.timezone || nextLang !== existing.lang || !proxyMetaEqual(nextProxy, existing.proxy);
          if (envChanged) {
            return sendErr(res, 409, "screen_config_conflict", `屏幕 ${id} 正在运行，不能覆盖其代理、时区或语言配置；请先停止屏幕后再变更`);
          }
          if (hasProxyUrl && body.proxyUrl !== existing.proxyUrl) {
            return sendErr(res, 409, "screen_config_conflict", `屏幕 ${id} 正在运行，代理凭据与当前本地代理桥不一致；请先停止屏幕后重新启动`);
          }
          if (action === "browser/start") existing.browserRunning = true;
          return sendJson(res, 200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
        }

        if (nextProxy?.hasAuth && !hasProxyUrl) {
          return sendErr(res, 409, "proxy_credentials_required", `屏幕 ${id} 配置了需要认证的出口代理，请通过 Hob 重新唤醒以注入凭据`);
        }

        const nextState: FakeScreenState = {
          id,
          isolated,
          ephemeral,
          title,
          timezone: nextTimezone,
          lang: nextLang,
          proxy: nextProxy,
          proxySource: typeof body.proxySource === "string" ? body.proxySource as FakeScreenState["proxySource"] : (nextProxy ? "screen" : undefined),
          proxyUrl: hasProxyUrl ? String(body.proxyUrl) : (nextProxy ? buildRuntimeProxyUrl(nextProxy) : null),
          running: true,
          browserRunning: action === "browser/start" ? true : (existing?.browserRunning ?? false),
          viewers: existing?.viewers ?? 0,
          managedAppsRunning: existing?.managedAppsRunning ?? 0,
          managedAppNames: existing?.managedAppNames ?? [],
          busyReason: existing?.busyReason,
        };
        screens.set(id, nextState);
        return sendJson(res, 200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
      } catch (err: any) {
        if (err && typeof err.status === "number") return sendErr(res, err.status, err.code, err.message);
        return sendErr(res, 400, "invalid_proxy_url", err instanceof Error ? err.message : String(err));
      }
    }

    const delMatch = /^\/api\/screens\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && delMatch) {
      const id = decodeURIComponent(delMatch[1]!);
      screens.delete(id);
      return sendJson(res, 200, { deleted: true });
    }

    return sendErr(res, 404, "not_found", `unknown route: ${method} ${pathname}`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  activeCleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

  return {
    url,
    token,
    screens,
    requests,
    setCapabilities(next: string[] | null) {
      capabilities = next === null ? null : [...next];
    },
    setOnStartError(fn: FakeDesktopdOptions["onStartError"]) {
      onStartError = fn;
    },
    setOnMetaError(fn: FakeDesktopdOptions["onMetaError"]) {
      onMetaError = fn;
    },
  };
}

function configureDesktop(hob: ReturnType<typeof makeHob>, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

async function loginCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? "").join("\n");
}

function makeTempHob() {
  const hob = makeHob();
  activeCleanups.push(() => hob.close());
  return hob;
}

describe("P2A-5 desktop-proxy 校验与脱敏原语", () => {
  it("严格拒绝任何含密明文 URL 且绝不回显用户名或密码", () => {
    const badUrls = [
      "http://alice:TopSecret99@proxy.example.net:8080",
      "https://bob:P@ssw0rd@proxy.example.net:8443",
      "socks5://carol:MySocksPass@10.0.0.5:1080",
      "socks5h://dave:Secret123@10.0.0.5:1080",
      "http://onlyuser:@10.0.0.5:8080",
      "http://:onlypass@10.0.0.5:8080",
      "http://:@10.0.0.5:8080",
      "socks5://eve:BadHostPass@bad host:1080",
    ];
    for (const raw of badUrls) {
      let caught: Error | undefined;
      try {
        parseDesktopProxyUrl(raw);
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, `expected rejection for ${raw}`).toBeDefined();
      expect(caught!.message).toBe(INLINE_PROXY_CREDENTIALS_ERROR);
      for (const secret of ["alice", "TopSecret99", "bob", "P@ssw0rd", "carol", "MySocksPass", "dave", "Secret123", "onlyuser", "onlypass", "eve", "BadHostPass"]) {
        expect(caught!.message).not.toContain(secret);
      }
    }

    // 合法无认证地址归一化
    expect(parseDesktopProxyUrl("SOCKS5H://JP-Exit.Example.NET:1080").info).toEqual({
      protocol: "socks5",
      host: "jp-exit.example.net",
      port: 1080,
      hasAuth: false,
    });
    expect(parseDesktopProxyUrl("http://[::1]:18080").info).toEqual({
      protocol: "http",
      host: "::1",
      port: 18080,
      hasAuth: false,
    });
    expect(parseDesktopProxyUrl("https://proxy.example.net").info).toEqual({
      protocol: "https",
      host: "proxy.example.net",
      port: 443,
      hasAuth: false,
    });
  });

  it("严格校验主机、语言标签、时区与多形态凭据擦除", () => {
    expect(() => normalizeDesktopProxyHost("alice:secret@proxy.example.net")).toThrow();
    expect(() => normalizeDesktopProxyHost("http://proxy.example.net")).toThrow();
    expect(() => normalizeDesktopProxyHost("proxy.example.net:8080")).toThrow();
    expect(normalizeDesktopProxyHost("JP-Exit.Example.Net")).toBe("jp-exit.example.net");
    expect(normalizeDesktopProxyHost("[::1]")).toBe("::1");

    expect(normalizeDesktopLang("ja-jp")).toBe("ja-JP");
    expect(normalizeDesktopLang("zh-hant-tw")).toBe("zh-Hant-TW");
    expect(normalizeDesktopLang("en")).toBe("en");
    expect(() => normalizeDesktopLang("zh_CN")).toThrow();
    expect(() => normalizeDesktopLang("../etc/passwd")).toThrow();

    expect(normalizeDesktopTimezone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(() => normalizeDesktopTimezone("Mars/Olympus")).toThrow();

    // 擦除原文、percent-encoding、Basic base64、完整 proxyUrl 与前缀重叠密码
    const creds = { username: "user", password: "user12345!@#" };
    const proxyUrl = buildRuntimeProxyUrl({ protocol: "socks5", host: "jp.example.net", port: 1080 }, creds);
    const b64 = Buffer.from(`${creds.username}:${creds.password}`).toString("base64");
    const sample = `connect ${proxyUrl} auth Basic ${b64} raw=${creds.password} enc=${encodeURIComponent(creds.password)} inline=http://u9:p9@other.host:8080`;
    const scrubbed = redactDesktopProxySecrets(sample, [proxyUrl, creds]);
    expect(scrubbed).not.toContain(creds.password);
    expect(scrubbed).not.toContain(encodeURIComponent(creds.password));
    expect(scrubbed).not.toContain(b64);
    expect(scrubbed).not.toContain("user12345");
    expect(scrubbed).not.toContain("u9:p9");
    expect(scrubbed).toContain("[已隐藏]");
  });
});

describe("P2A-5 出口代理预设、凭据隔离存储、受保护配置与零泄露", () => {
  it("HTTP 代理预设 CRUD 遵守鉴权与 CSRF 守卫，部署锁定桌面连接时仍可管理预设，且所有持久化/响应/诊断/导出零明文凭据", async () => {
    const sim = await startSimDesktopd();
    const hob = makeTempHob();
    (hob.runtime as { desktop: DesktopService }).desktop = new DesktopService(hob.home, hob.runtime.settings, {
      HOB_DESKTOP_URL: sim.url,
      HOB_DESKTOP_TOKEN: sim.token,
    });
    const app = createApp(hob.runtime, { home: hob.home });

    // 未登录拒绝
    expect((await app.request("/api/desktop/proxies")).status).toBe(401);
    expect((await app.request("/api/desktop/proxies/jp-exit", { method: "PUT", body: "{}" })).status).toBe(401);
    expect((await app.request("/api/desktop/proxies/jp-exit", { method: "DELETE" })).status).toBe(401);
    expect((await app.request("/api/desktop/screens/hob", { method: "PATCH", body: "{}" })).status).toBe(401);

    const cookie = await loginCookie(app);

    // 跨源写请求被 CSRF 拦截
    const csrfPut = await app.request("/api/desktop/proxies/jp-exit", {
      method: "PUT",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ name: "日本", protocol: "socks5", host: "jp.example.net", port: 1080 }),
    });
    expect(csrfPut.status).toBe(403);

    // 部署锁定桌面连接（deployed=true）时：PUT /api/desktop 仍被 403，但 PUT /api/desktop/proxies/:id 照常可用
    expect(hob.runtime.desktop.deployed).toBe(true);
    const lockedDesktop = await app.request("/api/desktop", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ revision: hob.runtime.settings.get().revision, url: "http://127.0.0.1:9999", enabled: true }),
    });
    expect(lockedDesktop.status).toBe(403);

    const secretUser = "jp-proxy-user-secret";
    const secretPass = "JpProxyPass#2026!";

    const putRes = await app.request("/api/desktop/proxies/jp-exit", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "日本出口",
        protocol: "socks5",
        host: "JP-Exit.Example.Net",
        port: 1080,
        hasAuth: true,
        username: secretUser,
        password: secretPass,
        defaultTimezone: "Asia/Tokyo",
        defaultLang: "ja-jp",
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(secretUser);
    expect(putText).not.toContain(secretPass);
    const putJson = JSON.parse(putText) as {
      preset: { id: string; host: string; hasAuth: boolean; credentialsConfigured: boolean; defaultTimezone?: string; defaultLang?: string };
    };
    expect(putJson.preset).toMatchObject({
      id: "jp-exit",
      host: "jp-exit.example.net",
      hasAuth: true,
      credentialsConfigured: true,
      defaultTimezone: "Asia/Tokyo",
      defaultLang: "ja-JP",
    });

    // 验证数据库 0600、设置里零明文
    expect(statSync(dbFile(hob.home)).mode & 0o777).toBe(0o600);
    expect(readSecrets(hob.home)[proxyPresetSecretKey("jp-exit")]).toBe(
      JSON.stringify({ username: secretUser, password: secretPass }),
    );
    const settingsRaw = readFileSync(join(systemDir(hob.home), "settings.json"), "utf8");
    expect(settingsRaw).not.toContain(secretUser);
    expect(settingsRaw).not.toContain(secretPass);
    expect(settingsRaw).toContain("jp-exit");

    // 全部设置/视图接口与诊断报告零明文泄露
    for (const ep of ["/api/desktop", "/api/desktop/proxies", "/api/settings", "/api/desktop/screens", "/api/bootstrap"]) {
      const textBody = await (await app.request(ep, { headers: { cookie } })).text();
      expect(textBody, `endpoint ${ep} leaked username`).not.toContain(secretUser);
      expect(textBody, `endpoint ${ep} leaked password`).not.toContain(secretPass);
    }

    const doctorReport = await collectDoctorReport({ home: hob.home, url: "http://127.0.0.1:1" });
    const doctorJson = JSON.stringify(doctorReport);
    expect(doctorJson).not.toContain(secretUser);
    expect(doctorJson).not.toContain(secretPass);

    // 取消认证或清除凭据立即清理 secrets.json 对应键
    const clearRes = await app.request("/api/desktop/proxies/jp-exit", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "日本出口",
        protocol: "socks5",
        host: "jp-exit.example.net",
        port: 1080,
        clearCredentials: true,
      }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = await clearRes.json() as { preset: { hasAuth: boolean; credentialsConfigured: boolean } };
    expect(clearJson.preset.hasAuth).toBe(false);
    expect(clearJson.preset.credentialsConfigured).toBe(false);
    expect(readSecrets(hob.home)[proxyPresetSecretKey("jp-exit")]).toBeUndefined();

    // 删除未引用预设成功并清理记录
    const delRes = await app.request("/api/desktop/proxies/jp-exit", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);
    expect(hob.runtime.desktop.proxyPresets()).toEqual([]);
  });

  it("主助手通过 show_settings / update_settings / request_secret 安全录入代理预设凭据，卡片记录、对话导出与权限边界零泄露", async () => {
    const sim = await startSimDesktopd();
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    const tools = buildRouterTools(hob.runtime, "hob");
    const showSettings = tools.find((item) => item.name === "show_settings")!;
    const updateSettings = tools.find((item) => item.name === "update_settings")!;
    const requestSecret = tools.find((item) => item.name === "request_secret")!;

    // update_settings 拒绝带 username / password / 含密 host
    const rejectPass = await updateSettings.execute("u1", {
      area: "desktop",
      changes: {
        proxyPresets: [{ id: "us-exit", name: "美国", protocol: "http", host: "us.example.net", port: 8080, hasAuth: true, password: "leak-password" }],
      },
    });
    expect(rejectPass.isError).toBe(true);
    expect(toolText(rejectPass)).not.toContain("leak-password");

    const rejectUser = await updateSettings.execute("u2", {
      area: "desktop",
      changes: {
        proxyPresets: [{ id: "us-exit", name: "美国", protocol: "http", host: "us.example.net", port: 8080, hasAuth: true, username: "leak-user" }],
      },
    });
    expect(rejectUser.isError).toBe(true);
    expect(toolText(rejectUser)).not.toContain("leak-user");

    const rejectInlineHost = await updateSettings.execute("u3", {
      area: "desktop",
      changes: {
        proxyPresets: [{ id: "us-exit", name: "美国", protocol: "http", host: "leak-user:leak-pass@us.example.net", port: 8080 }],
      },
    });
    expect(rejectInlineHost.isError).toBe(true);
    expect(toolText(rejectInlineHost)).not.toContain("leak-user");
    expect(toolText(rejectInlineHost)).not.toContain("leak-pass");

    // 正确通过 update_settings 保存非敏感预设
    const okPreset = await updateSettings.execute("u4", {
      area: "desktop",
      changes: {
        proxyPresets: [
          {
            id: "us-exit",
            name: "美国出口",
            protocol: "https",
            host: "us-exit.example.net",
            port: 8443,
            hasAuth: true,
            defaultTimezone: "America/New_York",
            defaultLang: "en-US",
          },
        ],
      },
    });
    expect(okPreset.isError).toBeUndefined();
    expect(toolText(okPreset)).toContain("proxy:us-exit");

    // show_settings 展示预设和未配置凭据提示
    const shown = await showSettings.execute("s1", { area: "desktop" });
    expect(toolText(shown)).toContain("us-exit");
    expect(toolText(shown)).toContain("proxy:us-exit");
    expect(toolText(shown)).toContain("未配置");

    // 调 request_secret 发出双字段凭据卡片
    const cardRes = await requestSecret.execute("r1", {
      area: "desktop",
      field: "proxy:us-exit",
      reason: "请填写美国出口代理的用户名和密码",
    });
    expect(cardRes.isError).toBeUndefined();
    const card = hob.runtime.store.cards().find((c) => c.secret?.area === "desktop" && c.secret.field === "proxy:us-exit")!;
    expect(card).toBeDefined();

    // 密钥卡禁止通过 PATCH /api/cards/:id/values 持久化草稿
    const draftRes = await app.request(`/api/cards/${card.id}/values`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ values: { username: "card-user-99", password: "card-pass-99" } }),
    });
    expect(draftRes.status).toBe(400);

    // 用户在卡片上填写用户名和密码提交
    const cardUser = "card-proxy-user-77";
    const cardPass = "CardProxyPass!77";
    const submitted = await answerCard(hob.runtime, card.id, {
      action: { kind: "save" },
      button_text: "保存",
      form_value: { username: cardUser, password: cardPass },
    });
    expect(submitted.status).toBe(200);
    expect(JSON.stringify(submitted.body)).not.toContain(cardUser);
    expect(JSON.stringify(submitted.body)).not.toContain(cardPass);

    // secrets.json 已写入，卡片记录与对话导出均仅含脱敏星号
    expect(readSecrets(hob.home)[proxyPresetSecretKey("us-exit")]).toBe(
      JSON.stringify({ username: cardUser, password: cardPass }),
    );
    const savedCard = hob.runtime.store.card(card.id)!;
    expect(savedCard.status).toBe("done");
    expect(savedCard.result?.fields).toEqual({ username: "••••••", password: "••••••" });
    expect(JSON.stringify(savedCard)).not.toContain(cardUser);
    expect(JSON.stringify(savedCard)).not.toContain(cardPass);

    const exportRes = await app.request("/api/assistants/hob/export", { headers: { cookie } });
    expect(exportRes.status).toBe(200);
    const exportedMd = await exportRes.text();
    expect(exportedMd).not.toContain(cardUser);
    expect(exportedMd).not.toContain(cardPass);

    // 再次 show_settings 显示已配置且不回显明文
    const shownAfter = await showSettings.execute("s2", { area: "desktop" });
    expect(toolText(shownAfter)).toContain("已配置");
    expect(toolText(shownAfter)).not.toContain(cardUser);
    expect(toolText(shownAfter)).not.toContain(cardPass);
  });
});

describe("默认出口代理与屏幕重启", () => {
  it("共享屏启动跟随默认预设，明确直连不带默认代理，缺失默认预设拒绝启动", async () => {
    const hob = makeTempHob();
    const sim = await startSimDesktopd({ capabilities: [...FULL_CAPABILITIES, DESKTOP_DEFAULT_PROXY_CAPABILITY] });
    const preset = { id: "eu-default", name: "欧洲默认", protocol: "http" as const, host: "eu.example.net", port: 8080, hasAuth: false };
    hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, {
      url: sim.url,
      enabled: true,
      proxyPresets: [preset],
      defaultProxyPresetId: preset.id,
    });
    writeSecret(hob.home, "desktop:token", sim.token);

    const screen = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "共享默认出口",
      loginIsolation: "shared",
    });
    expect(screen.proxySource).toBe("default");
    await hob.runtime.desktopScreens.ensureScreenReady(screen.id, "browser");
    const start = sim.requests.find((request) => request.method === "POST" && request.path.endsWith(`/screens/${screen.id}/browser/start`));
    expect(start?.body.proxySource).toBe("default");
    expect(start?.body.isolated).toBe(false);
    expect(start?.body.proxy).toEqual({ protocol: "http", host: "eu.example.net", port: 8080, hasAuth: false });

    await hob.runtime.desktopScreens.updateScreen(screen.id, { proxySource: "direct" });
    expect(hob.runtime.desktopScreens.resolve(screen.id)?.proxySource).toBe("direct");
    const directStart = sim.requests.at(-1);
    expect(directStart?.body.proxySource).toBe("direct");
    expect(directStart?.body.proxy).toBeNull();

    hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, {
      url: sim.url,
      enabled: true,
      proxyPresets: [preset],
      defaultProxyPresetId: "missing-default",
    });
    const followDefault = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "缺失默认出口",
      loginIsolation: "shared",
    });
    await expect(hob.runtime.desktopScreens.ensureScreenReady(followDefault.id, "screen")).rejects.toMatchObject({ code: "default_proxy_missing" });
  });
  it("默认预设切换和直连切换每次都发送完整代理状态，跟随默认的独立屏也能清除旧代理", async () => {
    const hob = makeTempHob();
    const sim = await startSimDesktopd({ capabilities: [...FULL_CAPABILITIES, DESKTOP_DEFAULT_PROXY_CAPABILITY] });
    const presetA = { id: "default-a", name: "默认 A", protocol: "http" as const, host: "a.example.net", port: 8080, hasAuth: false };
    const presetB = { id: "default-b", name: "默认 B", protocol: "http" as const, host: "b.example.net", port: 8080, hasAuth: false };
    const setDefault = (defaultProxyPresetId: string | null) => {
      hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, {
        url: sim.url,
        enabled: true,
        proxyPresets: [presetA, presetB],
        defaultProxyPresetId,
      });
    };
    writeSecret(hob.home, "desktop:token", sim.token);

    setDefault(presetA.id);
    const shared = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "默认跟随共享屏", loginIsolation: "shared" });
    await hob.runtime.desktopScreens.ensureScreenReady(shared.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "default", proxy: { host: "a.example.net" } });
    sim.screens.get(shared.id)!.running = false;
    sim.screens.get(shared.id)!.browserRunning = false;

    setDefault(presetB.id);
    await hob.runtime.desktopScreens.ensureScreenReady(shared.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "default", proxy: { host: "b.example.net" } });
    sim.screens.get(shared.id)!.running = false;
    sim.screens.get(shared.id)!.browserRunning = false;

    setDefault(null);
    await hob.runtime.desktopScreens.ensureScreenReady(shared.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "direct", proxy: null });
    sim.screens.get(shared.id)!.running = false;
    sim.screens.get(shared.id)!.browserRunning = false;

    setDefault(presetA.id);
    await hob.runtime.desktopScreens.ensureScreenReady(shared.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "default", proxy: { host: "a.example.net" } });

    const isolated = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "跟随默认独立屏", loginIsolation: "isolated" });
    await hob.runtime.desktopScreens.ensureScreenReady(isolated.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "default", proxy: { host: "a.example.net" } });
    sim.screens.get(isolated.id)!.running = false;
    sim.screens.get(isolated.id)!.browserRunning = false;
    setDefault(null);
    await hob.runtime.desktopScreens.ensureScreenReady(isolated.id, "screen");
    expect(sim.requests.at(-1)?.body).toMatchObject({ proxySource: "direct", proxy: null });
  });

  it("没有默认代理的独立屏只改名字不重启", async () => {
    const hob = makeTempHob();
    const sim = await startSimDesktopd({ capabilities: [...FULL_CAPABILITIES, DESKTOP_DEFAULT_PROXY_CAPABILITY] });
    hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url: sim.url, enabled: true, proxyPresets: [], defaultProxyPresetId: null });
    writeSecret(hob.home, "desktop:token", sim.token);
    const screen = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "原名称", loginIsolation: "isolated" });
    await hob.runtime.desktopScreens.ensureScreenReady(screen.id, "screen");
    sim.requests.length = 0;
    const result = await hob.runtime.desktopScreens.updateScreen(screen.id, { name: "新名称" });
    expect(result.restarted).toBe(false);
    expect(sim.requests.map((request) => request.path)).toEqual([`/api/screens/${screen.id}/meta`]);
  });
});

describe("P2A-5 desktop_screen 与 start_job 代理预设、时区语言、隔离与能力校验", () => {
  it("拒绝工具参数明文凭据与错误组合，配置代理自动启用独立登录并带出预设默认时区语言，精确对齐 desktopd 协议", async () => {
    const sim = await startSimDesktopd();
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    const pUser = "tokyo-u";
    const pPass = "TokyoSecret#88";
    expect((await app.request("/api/desktop/proxies/jp-exit", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "日本出口",
        protocol: "socks5",
        host: "jp-exit.example.net",
        port: 1080,
        username: pUser,
        password: pPass,
        defaultTimezone: "Asia/Tokyo",
        defaultLang: "ja-JP",
      }),
    })).status).toBe(200);

    const routerTools = buildRouterTools(hob.runtime, "hob");
    const screenTool = routerTools.find((t) => t.name === "desktop_screen")!;
    const startJobTool = routerTools.find((t) => t.name === "start_job")!;

    // 1. 工具参数传含密 URL / 凭据键一律硬拒绝且零回显
    const inlineBad = await screenTool.execute("c1", {
      action: "create",
      kind: "named",
      name: "非法屏",
      proxy: "socks5://alice:NoEchoPass99@10.0.0.1:1080",
    });
    expect(inlineBad.isError).toBe(true);
    expect(toolText(inlineBad)).toBe(INLINE_PROXY_CREDENTIALS_ERROR);
    expect(toolText(inlineBad)).not.toContain("NoEchoPass99");
    expect(toolText(inlineBad)).not.toContain("alice");

    const credKeyBad = await screenTool.execute("c2", {
      action: "create",
      kind: "named",
      name: "非法屏2",
      proxy: "http://10.0.0.1:8080",
      password: "NoEchoFieldPass",
    });
    expect(credKeyBad.isError).toBe(true);
    expect(toolText(credKeyBad)).not.toContain("NoEchoFieldPass");

    const presetUrlBad = await screenTool.execute("c3", {
      action: "create",
      kind: "named",
      name: "非法屏3",
      proxy_preset: "http://u:NoEchoPresetPass@10.0.0.1:8080",
    });
    expect(presetUrlBad.isError).toBe(true);
    expect(toolText(presetUrlBad)).not.toContain("NoEchoPresetPass");

    // 2. 代理 + isolated: false 硬拒绝
    const sharedProxyBad = await screenTool.execute("c4", {
      action: "create",
      kind: "named",
      name: "共享代理屏",
      proxy_preset: "jp-exit",
      isolated: false,
    });
    expect(sharedProxyBad.isError).toBe(true);
    expect(toolText(sharedProxyBad)).toContain(PROXY_REQUIRES_ISOLATION_ERROR);

    // 3. 省略 isolated 创建带预设长期屏：自动启用独立登录并带出默认时区与语言
    const createdRes = await screenTool.execute("c5", {
      action: "create",
      kind: "named",
      name: "东京业务屏",
      proxy_preset: "jp-exit",
      switch: false,
    });
    expect(createdRes.isError).toBeUndefined();
    expect(toolText(createdRes)).toContain("自动启用独立登录");
    expect(toolText(createdRes)).toContain("Asia/Tokyo");
    expect(toolText(createdRes)).toContain("ja-JP");
    expect(toolText(createdRes)).not.toContain(pUser);
    expect(toolText(createdRes)).not.toContain(pPass);

    const namedMeta = hob.runtime.desktopScreens.listForAssistant("hob").find((m) => m.name === "东京业务屏")!;
    expect(namedMeta.loginIsolation).toBe("isolated");
    expect(namedMeta.timezone).toBe("Asia/Tokyo");
    expect(namedMeta.lang).toBe("ja-JP");
    expect(namedMeta.proxy).toEqual({
      protocol: "socks5",
      host: "jp-exit.example.net",
      port: 1080,
      hasAuth: true,
      presetId: "jp-exit",
      presetName: "日本出口",
    });

    // desktop-screens.json 落盘无明文凭据
    const screensDisk = readFileSync(join(hob.home, "system", "desktop-screens.json"), "utf8");
    expect(screensDisk).not.toContain(pUser);
    expect(screensDisk).not.toContain(pPass);

    // 唤醒该长期屏：验证发给 desktopd 的 proxy 仅含 4 个脱敏字段（无 presetId/presetName），proxyUrl 内存组装
    await hob.runtime.desktopScreens.ensureScreenReady(namedMeta.id, "browser");
    const startReq = sim.requests.find((r) => r.method === "POST" && r.path === `/api/screens/${namedMeta.id}/browser/start`)!;
    expect(startReq).toBeDefined();
    expect(startReq.body).toEqual({
      isolated: true,
      ephemeral: false,
      title: "东京业务屏",
      timezone: "Asia/Tokyo",
      lang: "ja-JP",
      proxy: {
        protocol: "socks5",
        host: "jp-exit.example.net",
        port: 1080,
        hasAuth: true,
      },
      proxySource: "screen",
      proxyUrl: `socks5://${encodeURIComponent(pUser)}:${encodeURIComponent(pPass)}@jp-exit.example.net:1080`,
    });

    // 4. 仅时区/语言（无代理）允许配在共享登录屏上；主屏拒绝任何代理/时区/语言
    const sharedLocaleRes = await screenTool.execute("c6", {
      action: "create",
      kind: "named",
      name: "英语共享屏",
      isolated: false,
      timezone: "Europe/London",
      lang: "en-gb",
      switch: false,
    });
    expect(sharedLocaleRes.isError).toBeUndefined();
    const sharedLocaleMeta = hob.runtime.desktopScreens.listForAssistant("hob").find((m) => m.name === "英语共享屏")!;
    expect(sharedLocaleMeta.loginIsolation).toBe("shared");
    expect(sharedLocaleMeta.timezone).toBe("Europe/London");
    expect(sharedLocaleMeta.lang).toBe("en-GB");

    // 5. start_job 校验：拒绝主屏配环境、拒绝含密 URL、拒绝代理+shared、允许 proxy_preset 自动建独立临时屏且 reply 续做沿用
    const primaryBad = await startJobTool.execute("j1", {
      title: "主屏越权",
      note: "检查",
      desktop: { mode: "primary", timezone: "Asia/Tokyo" },
    });
    expect(primaryBad.isError).toBe(true);

    const jobCredBad = await startJobTool.execute("j2", {
      title: "明密越权",
      note: "检查",
      desktop: { proxy: "http://u:JobSecret123@10.0.0.9:8080" },
    });
    expect(jobCredBad.isError).toBe(true);
    expect(toolText(jobCredBad)).not.toContain("JobSecret123");

    const jobSharedProxyBad = await startJobTool.execute("j3", {
      title: "共享代理越权",
      note: "检查",
      desktop: { mode: "ephemeral", proxy_preset: "jp-exit", isolated: false },
    });
    expect(jobSharedProxyBad.isError).toBe(true);

    hob.faux.setResponses([
      call("report", { outcome: "done", result: "日本站点核查完毕" }),
      text("收到结果"),
    ]);
    const okJobRes = await startJobTool.execute("j4", {
      title: "东京价格验收",
      note: "检查价格",
      desktop: { proxy_preset: "jp-exit", lang: "en-US" },
    });
    expect(okJobRes.isError).toBeUndefined();
    expect(toolText(okJobRes)).toContain("独立登录");
    expect(toolText(okJobRes)).toContain("日本出口");
    expect(toolText(okJobRes)).toContain("Asia/Tokyo");
    expect(toolText(okJobRes)).toContain("en-US");

    const job = hob.runtime.store.jobs().find((j) => j.title === "东京价格验收")!;
    expect(job.desktop?.mode).toBe("ephemeral");
    expect(job.desktop?.loginIsolation).toBe("isolated");
    expect(job.desktop?.timezone).toBe("Asia/Tokyo");
    expect(job.desktop?.lang).toBe("en-US");
    expect(job.desktop?.proxy?.presetId).toBe("jp-exit");
    expect(JSON.stringify(job)).not.toContain(pUser);
    expect(JSON.stringify(job)).not.toContain(pPass);

    await waitFor(() => hob.runtime.store.job(job.id)?.status === "done");
    await hob.runtime.router.waitIdle("hob");
    const endedJob = hob.runtime.store.job(job.id)!;
    expect(endedJob.status).toBe("done");
    expect(endedJob.desktop?.destroyedAt).toBeTruthy();

    // 续做（reply）自动重建临时屏并沿用相同代理预设、时区与语言
    hob.faux.setResponses([
      call("report", { outcome: "done", result: "续做复查完毕" }),
      text("收到续做"),
    ]);
    await hob.runtime.jobs.reply(job.id, "再查一次", "user");
    const resumedJob = hob.runtime.store.job(job.id)!;
    expect(resumedJob.desktop?.screenId).toBeTruthy();
    expect(resumedJob.desktop?.screenId).not.toBe(job.desktop?.screenId);
    const resumedMeta = hob.runtime.desktopScreens.resolve(resumedJob.desktop!.screenId!)!;
    expect(resumedMeta.loginIsolation).toBe("isolated");
    expect(resumedMeta.proxy?.presetId).toBe("jp-exit");
    expect(resumedMeta.timezone).toBe("Asia/Tokyo");
    expect(resumedMeta.lang).toBe("en-US");
    await waitFor(() => hob.runtime.store.job(job.id)?.status === "done" && (hob.runtime.store.job(job.id)?.rounds?.length ?? 0) === 1);
    await hob.runtime.router.waitIdle("hob");

    // 强删预设后再续做（reply）：严格 fail-closed 拒绝，绝不静默改直连重建临时屏
    expect((await app.request("/api/desktop/proxies/jp-exit?force=1", {
      method: "DELETE",
      headers: { cookie },
    })).status).toBe(200);
    await expect(hob.runtime.jobs.reply(job.id, "第三次检查", "user")).rejects.toThrow(/未找到出口代理预设/);

    // 保持独立登录语义：因配置代理而自动独立登录的长期屏，审批卡仍禁止「这个网站以后都允许」
    const isoApproval: Approval = {
      id: "q-proxy-iso-always",
      assistantId: "hob",
      title: "允许登录吗？",
      detail: "自动独立登录的代理屏",
      options: [
        { key: "A", label: "不允许" },
        { key: "B", label: "这次允许" },
        { key: "C", label: "这个网站以后都允许" },
      ],
      status: "pending",
      source: "router",
      login: {
        site: "shop.example.jp",
        reason: "登录",
        screenId: namedMeta.id,
        isolation: namedMeta.loginIsolation,
        fillLogin: {
          host: "shop.example.jp",
          state: "pending",
          candidates: [
            {
              id: "cred-1",
              name: "Shop JP",
              username: "acct@example.jp",
              pluginId: "vault",
              providerName: "密码库",
              service: "vault",
              secretTool: "credentials_secret",
            },
          ],
        },
      },
      createdAt: new Date().toISOString(),
    };
    hob.runtime.store.saveApproval(isoApproval);
    const alwaysRes = await answerApproval(hob.runtime, isoApproval.id, { key: "C" });
    expect(alwaysRes.status).toBe(400);
    expect(JSON.stringify(alwaysRes.body)).toContain("独立登录屏幕不支持");
  });

  it("Worker 可用 desktop_screen 建带代理预设/无认证代理的临时屏，但禁止 update 与长期屏操作", async () => {
    const sim = await startSimDesktopd();
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    await app.request("/api/desktop/proxies/sg-exit", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "新加坡", protocol: "http", host: "sg.example.net", port: 8080, hasAuth: false }),
    });

    const job: Job = {
      id: "j-worker-1",
      assistantId: "hob",
      title: "调研任务",
      instruction: "检查",
      status: "running",
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    };
    hob.runtime.store.saveJob(job);
    const session = new DesktopToolSession(hob.runtime, "hob", false, job.title, false, undefined, { jobId: job.id }, { ownerJobId: job.id });
    activeCleanups.push(() => session.dispose());

    const workerTool = buildWorkerDesktopScreenTool(hob.runtime, job.id, session);

    // 禁止 Worker 调用 update
    const updRes = await workerTool.execute("w1", { action: "update", screen_id: "hob", timezone: "Asia/Tokyo" });
    expect(updRes.isError).toBe(true);
    expect(toolText(updRes)).toContain("后台任务不能修改");

    // 禁止 Worker 传含密代理 URL
    const credRes = await workerTool.execute("w2", {
      action: "create",
      kind: "ephemeral",
      proxy: "http://wu:WorkerSecret!@10.0.0.8:8080",
    });
    expect(credRes.isError).toBe(true);
    expect(toolText(credRes)).not.toContain("WorkerSecret!");

    // 允许 Worker 创建带预设与时区的临时屏并自动切屏
    const okCreate = await workerTool.execute("w3", {
      action: "create",
      kind: "ephemeral",
      proxy_preset: "sg-exit",
      timezone: "Asia/Singapore",
      lang: "en-SG",
    });
    expect(okCreate.isError).toBeUndefined();
    expect(toolText(okCreate)).toContain("自动启用独立登录");
    const createdMeta = hob.runtime.desktopScreens.resolve(session.screenId)!;
    expect(createdMeta.kind).toBe("ephemeral");
    expect(createdMeta.loginIsolation).toBe("isolated");
    expect(createdMeta.proxy?.presetId).toBe("sg-exit");
    expect(createdMeta.timezone).toBe("Asia/Singapore");
    expect(createdMeta.lang).toBe("en-SG");
  });

  it("按能力精确校验：旧镜像缺 screen-proxy / screen-locale 显式提示升级，普通主屏始终不受影响", async () => {
    // 1. 完全旧版镜像（无 capabilities）：主屏照常可用，多屏/代理/时区明确报升级
    const sim = await startSimDesktopd({ capabilities: null });
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    await expect(hob.runtime.desktopScreens.ensureScreenReady("hob", "screen")).resolves.toEqual({});
    await expect(
      hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", timezone: "Asia/Tokyo" }),
    ).rejects.toThrow(UPGRADE_DESKTOP_IMAGE_ERROR);

    // 2. 仅支持多屏 + locale，但缺 screen-proxy：时区屏可建可醒，代理屏显式提示缺 screen-proxy
    sim.setCapabilities([...MULTI_SCREEN_CAPABILITIES, DESKTOP_LOCALE_CAPABILITY]);
    hob.runtime.desktopScreens.resetHealth();
    const localeOnly = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "仅时区屏",
      timezone: "Asia/Tokyo",
      lang: "ja-JP",
    });
    await expect(hob.runtime.desktopScreens.ensureScreenReady(localeOnly.id, "screen")).resolves.toEqual({});
    await expect(
      hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: false },
      }),
    ).rejects.toThrow(UPGRADE_DESKTOP_PROXY_ERROR);

    // 3. 降级镜像（移除 screen-locale 后唤醒原有时区屏）：显式提示升级，不静默忽略时区
    sim.setCapabilities([...MULTI_SCREEN_CAPABILITIES, DESKTOP_PROXY_CAPABILITY]);
    hob.runtime.desktopScreens.resetHealth();
    await expect(hob.runtime.desktopScreens.ensureScreenReady(localeOnly.id, "screen")).rejects.toThrow(UPGRADE_DESKTOP_LOCALE_ERROR);
    // 普通主屏依旧不受影响
    await expect(hob.runtime.desktopScreens.ensureScreenReady("hob", "screen")).resolves.toEqual({});
  });
});

describe("P2A-5 代理缺失/更新/删除/引用关系与长期屏更新占用守卫", () => {
  it("处理代理缺失、引用拦截删除、强制删除后 fail-closed 拒直连、预设更新生效与删屏/归档清理单屏凭据", async () => {
    const sim = await startSimDesktopd();
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    // 创建需要认证但暂未填凭据的预设 → 建屏直接 fail-closed 拒绝
    expect((await app.request("/api/desktop/proxies/no-creds", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "缺密节点", protocol: "socks5", host: "missing.example.net", port: 1080, hasAuth: true }),
    })).status).toBe(200);
    await expect(
      hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "测试屏", proxyPresetId: "no-creds" }),
    ).rejects.toThrow(/缺少认证凭据|尚未填写/);

    // 补填凭据后创建长期屏并唤醒
    expect((await app.request("/api/desktop/proxies/no-creds", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "日本节点1",
        protocol: "socks5",
        host: "jp1.example.net",
        port: 1080,
        username: "u1",
        password: "p1-old-password",
      }),
    })).status).toBe(200);
    const sc = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "东京长期屏",
      proxyPresetId: "no-creds",
    });
    await hob.runtime.desktopScreens.ensureScreenReady(sc.id, "screen");
    hob.runtime.desktopEvents.screens = [
      { id: sc.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: new Date().toISOString() },
    ];

    // 删除被引用预设（未传 force）→ 409 拒绝并指出引用屏幕
    const delBlocked = await app.request("/api/desktop/proxies/no-creds", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(delBlocked.status).toBe(409);
    expect(await delBlocked.text()).toContain(sc.id);

    // 更新预设节点与密码：运行中屏幕被列在 affectedRunningScreens；直接再 start 遇 409 screen_config_conflict
    const updatePresetRes = await app.request("/api/desktop/proxies/no-creds", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "日本节点2",
        protocol: "socks5",
        host: "jp2.example.net",
        port: 1081,
        username: "u2",
        password: "p2-new-password",
      }),
    });
    expect(updatePresetRes.status).toBe(200);
    const updPresetJson = await updatePresetRes.json() as { affectedRunningScreens: string[] };
    expect(updPresetJson.affectedRunningScreens).toEqual([sc.id]);

    // 屏幕仍运行旧桥时唤醒，desktopd 报 409 screen_config_conflict，绝不静默吞错
    await expect(hob.runtime.desktopScreens.ensureScreenReady(sc.id, "screen")).rejects.toMatchObject({
      status: 409,
      code: "screen_config_conflict",
    });

    // 停止屏幕后再唤醒：自动使用新节点 jp2.example.net:1081 与新凭据 u2:p2-new-password
    await hob.runtime.desktop.request(`/api/screens/${sc.id}/stop`, { method: "POST" });
    sim.requests.length = 0;
    await hob.runtime.desktopScreens.ensureScreenReady(sc.id, "screen");
    const restartedReq = sim.requests.find((r) => r.method === "POST" && r.path === `/api/screens/${sc.id}/start`)!;
    expect(restartedReq.body).toMatchObject({
      proxy: { protocol: "socks5", host: "jp2.example.net", port: 1081, hasAuth: true },
      proxyUrl: "socks5://u2:p2-new-password@jp2.example.net:1081",
    });

    // 强制删除预设：同步清 secrets.json；后续唤醒该屏严格 fail-closed 绝不发 /start 改直连
    const forceDel = await app.request("/api/desktop/proxies/no-creds?force=1", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(forceDel.status).toBe(200);
    expect(readSecrets(hob.home)[proxyPresetSecretKey("no-creds")]).toBeUndefined();

    sim.requests.length = 0;
    await expect(hob.runtime.desktopScreens.ensureScreenReady(sc.id, "screen")).rejects.toMatchObject({
      status: 409,
      code: "proxy_preset_missing",
    });
    expect(sim.requests.filter((r) => r.path.includes("/start"))).toEqual([]);

    // 删屏与归档助手同步清理单屏独立凭据 desktop:screen-proxy:<id>
    const baseAssistant = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({
      ...baseAssistant,
      id: "ops",
      name: "运维",
      primary: false,
      pinned: false,
    });
    const directSc1 = await hob.runtime.desktopScreens.createScreen({
      assistantId: "ops",
      kind: "named",
      name: "单屏直配1",
      proxy: { protocol: "http", host: "d1.example.net", port: 8080, hasAuth: true },
      proxyCredentials: { username: "du1", password: "dp1" },
    });
    const directSc2 = await hob.runtime.desktopScreens.createScreen({
      assistantId: "ops",
      kind: "named",
      name: "单屏直配2",
      proxy: { protocol: "http", host: "d2.example.net", port: 8080, hasAuth: true },
      proxyCredentials: { username: "du2", password: "dp2" },
    });
    expect(readSecrets(hob.home)[screenProxySecretKey(directSc1.id)]).toBeDefined();
    expect(readSecrets(hob.home)[screenProxySecretKey(directSc2.id)]).toBeDefined();

    await hob.runtime.desktopScreens.deleteScreen(directSc1.id);
    expect(readSecrets(hob.home)[screenProxySecretKey(directSc1.id)]).toBeUndefined();

    await hob.runtime.desktopScreens.cleanupAssistant("ops");
    expect(readSecrets(hob.home)[screenProxySecretKey(directSc2.id)]).toBeUndefined();
  });

  it("临时屏不可改，长期屏在休眠直接保存、空闲运行重启生效，接管/任务/登录卡/常驻应用/观看占用一律拒绝，且正确透传并擦除 desktopd 错误", async () => {
    const sim = await startSimDesktopd({ rejectLangs: ["xx-YY"] });
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    await app.request("/api/desktop/proxies/eu-exit", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "欧洲出口",
        protocol: "http",
        host: "eu.example.net",
        port: 8080,
        username: "eu-user",
        password: "EuSecretPassword!42",
      }),
    });

    const routerTools = buildRouterTools(hob.runtime, "hob");
    const screenTool = routerTools.find((t) => t.name === "desktop_screen")!;

    // 1. 临时屏禁止修改环境（工具 + HTTP）
    const ep = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "ephemeral",
      name: "临时调研",
      owner: { kind: "session", sessionKey: "hob", place: {} },
    });
    const epToolUpdate = await screenTool.execute("u-ep", { action: "update", screen_id: ep.id, timezone: "Europe/Berlin" });
    expect(epToolUpdate.isError).toBe(true);
    expect(toolText(epToolUpdate)).toContain("临时屏幕创建后环境与配置不可修改");
    const epHttpUpdate = await app.request(`/api/desktop/screens/${ep.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Europe/Berlin" }),
    });
    expect(epHttpUpdate.status).toBe(409);

    // 2. 主屏禁止修改
    expect((await app.request("/api/desktop/screens/hob", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Europe/Berlin" }),
    })).status).toBe(400);

    // 3. 长期屏休眠/未启动态更新：直接保存并明确下次启动生效（PATCH /meta 返回 404 不报错）
    const named = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "欧美账号",
      loginIsolation: "isolated",
    });
    const sleepUpdate = await screenTool.execute("u-sleep", {
      action: "update",
      screen_id: named.id,
      proxy_preset: "eu-exit",
      timezone: "Europe/Berlin",
      lang: "de-DE",
    });
    expect(sleepUpdate.isError).toBeUndefined();
    expect(toolText(sleepUpdate)).toContain("休眠状态");
    expect(toolText(sleepUpdate)).toContain("用到时自动唤醒");
    expect(toolText(sleepUpdate)).toContain("下次唤醒");

    // 4. 启动该长期屏进入空闲运行态，再更新并清除 lang（验证 PATCH /meta 显式 null 与自动重启生效）
    await hob.runtime.desktopScreens.ensureScreenReady(named.id, "browser");
    sim.requests.length = 0;

    const idleRunUpdate = await screenTool.execute("u-run", {
      action: "update",
      screen_id: named.id,
      timezone: "America/Los_Angeles",
      lang: null,
    });
    expect(idleRunUpdate.isError).toBeUndefined();
    expect(toolText(idleRunUpdate)).toContain("自动重启");
    expect(toolText(idleRunUpdate)).toContain("立即生效");

    const patchReq = sim.requests.find((r) => r.method === "PATCH" && r.path === `/api/screens/${named.id}/meta`)!;
    expect(patchReq).toBeDefined();
    expect(patchReq.body).toEqual({ timezone: "America/Los_Angeles", lang: null });
    expect(patchReq.body).not.toHaveProperty("proxyUrl");
    expect(patchReq.body).not.toHaveProperty("proxy");

    // 重启请求携带了最新时区与代理且不含 lang
    const restartBrowserReq = sim.requests.find((r) => r.method === "POST" && r.path === `/api/screens/${named.id}/browser/start`)!;
    expect(restartBrowserReq).toBeDefined();
    expect(restartBrowserReq.body).toMatchObject({
      timezone: "America/Los_Angeles",
      proxy: { protocol: "http", host: "eu.example.net", port: 8080, hasAuth: true },
    });
    expect(restartBrowserReq.body).not.toHaveProperty("lang");

    // 5. desktopd 返回 400 invalid_lang 时不落盘本地修改
    const badLangHttp = await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ lang: "xx-YY" }),
    });
    expect(badLangHttp.status).toBe(400);
    expect(hob.runtime.desktopScreens.resolve(named.id)?.lang).toBeUndefined();

    // 6. 占用守卫：接管 / 活跃任务 / 待答登录卡 / 常驻应用 / desktopd 409 screen_busy 一律拒绝且不改本地状态
    const client = "11111111-1111-4111-8111-111111111111";
    hob.runtime.desktopControl.connected(client, named.id);
    hob.runtime.desktopControl.take(client, named.id);
    expect((await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    })).status).toBe(409);
    hob.runtime.desktopControl.release(client, named.id);

    // 活跃任务占用
    const activeJob: Job = {
      id: "j-occupy-1",
      assistantId: "hob",
      title: "正在跑的业务",
      instruction: "跑",
      status: "running",
      desktop: { mode: "named", screenId: named.id, loginIsolation: "isolated" },
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    };
    hob.runtime.store.saveJob(activeJob);
    expect((await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    })).status).toBe(409);
    hob.runtime.store.saveJob({ ...activeJob, status: "done" });

    // 待答登录卡占用
    const loginApproval: Approval = {
      id: "q-login-occ",
      assistantId: "hob",
      title: "登录确认",
      detail: "需要确认",
      options: [{ key: "A", label: "允许" }],
      status: "pending",
      source: "router",
      login: { site: "example.com", reason: "登录", screenId: named.id, isolation: "isolated" },
      createdAt: new Date().toISOString(),
    };
    hob.runtime.store.saveApproval(loginApproval);
    expect((await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    })).status).toBe(409);
    hob.runtime.store.saveApproval({ ...loginApproval, status: "answered" });

    // 运行中常驻应用占用
    sim.screens.get(named.id)!.managedAppsRunning = 1;
    sim.screens.get(named.id)!.managedAppNames = ["MailClient"];
    expect((await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    })).status).toBe(409);
    sim.screens.get(named.id)!.managedAppsRunning = 0;
    sim.screens.get(named.id)!.managedAppNames = [];

    // desktopd 返回 409 screen_busy（如运行中命令）
    sim.screens.get(named.id)!.busyReason = "屏幕上有正在运行的命令，暂不能修改代理、时区或语言";
    const busyRes = await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    });
    expect(busyRes.status).toBe(409);
    expect((await busyRes.json() as { code?: string }).code).toBe("screen_busy");
    expect(hob.runtime.desktopScreens.resolve(named.id)?.timezone).toBe("America/Los_Angeles");
    sim.screens.get(named.id)!.busyReason = undefined;

    // 7. 清除代理（显式 proxy: null）同步给 desktopd 并成功生效
    sim.requests.length = 0;
    const clearProxyRes = await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ proxy: null }),
    });
    expect(clearProxyRes.status).toBe(200);
    const clearPatchReq = sim.requests.find((r) => r.method === "PATCH" && r.path === `/api/screens/${named.id}/meta`)!;
    expect(clearPatchReq.body).toEqual({ proxy: null });
    expect(hob.runtime.desktopScreens.resolve(named.id)?.proxy).toBeUndefined();

    // 8. 上游返回含凭据与令牌的错误文本时，DesktopService 与 redactDesktopOutput 完整擦除；409 proxy_credentials_required / 400 proxy_mismatch 透传状态码
    await hob.runtime.desktopScreens.updateScreen(named.id, { proxyPresetId: "eu-exit" });
    sim.setOnStartError(() => ({
      status: 409,
      code: "proxy_credentials_required",
      message: `proxy failed for http://eu-user:EuSecretPassword!42@eu.example.net:8080 with token ${sim.token}`,
    }));
    const startErrHttp = await app.request(`/api/desktop/screens/${named.id}/start`, {
      method: "POST",
      headers: { cookie },
    });
    expect(startErrHttp.status).toBe(409);
    const startErrText = await startErrHttp.text();
    expect(startErrText).toContain("proxy_credentials_required");
    expect(startErrText).not.toContain("EuSecretPassword!42");
    expect(startErrText).not.toContain("eu-user");
    expect(startErrText).not.toContain(sim.token);

    sim.setOnStartError(() => ({
      status: 400,
      code: "proxy_mismatch",
      message: "proxy 元信息与运行时 proxyUrl 不一致",
    }));
    const mismatchHttp = await app.request(`/api/desktop/screens/${named.id}/start`, {
      method: "POST",
      headers: { cookie },
    });
    expect(mismatchHttp.status).toBe(400);
    expect((await mismatchHttp.json() as { code?: string }).code).toBe("proxy_mismatch");

    const redactedOut = redactDesktopOutput(
      hob.runtime,
      named.id,
      `stdout leaked eu-user EuSecretPassword!42 and ${sim.token}`,
    );
    expect(redactedOut).not.toContain("EuSecretPassword!42");
    expect(redactedOut).not.toContain("eu-user");
    expect(redactedOut).not.toContain(sim.token);
  });

  it("非字符串凭据明确 400、更新预设后改时区语言同步脱敏快照、切屏前预检代理/区域能力", async () => {
    const sim = await startSimDesktopd({ capabilities: FULL_CAPABILITIES });
    const hob = makeTempHob();
    configureDesktop(hob, sim.url, sim.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    // 1. PUT /api/desktop/proxies/:id 拒绝非字符串 username/password，明确 400 且不写盘
    for (const badPayload of [
      { name: "坏预设1", protocol: "http", host: "proxy-a.example.test", port: 8080, username: 12345 },
      { name: "坏预设2", protocol: "http", host: "proxy-a.example.test", port: 8080, password: true },
      { name: "坏预设3", protocol: "http", host: "proxy-a.example.test", port: 8080, username: null },
      { name: "坏预设4", protocol: "http", host: "proxy-a.example.test", port: 8080, password: { secret: "x" } },
      { name: "坏预设5", protocol: "http", host: "proxy-a.example.test", port: 8080, hasAuth: false, username: 99 },
    ]) {
      const res = await app.request("/api/desktop/proxies/bad-type", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(badPayload),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("须为字符串");
    }
    expect(hob.runtime.desktop.proxyPreset("bad-type")).toBeUndefined();

    // 2. 创建合法预设与长期独立屏，并检验 PATCH /api/desktop/screens/:id 拒绝非字符串 username/password
    const createPreset = await app.request("/api/desktop/proxies/edge-jp", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "东京旧节点",
        protocol: "socks5",
        host: "jp-old.example.test",
        port: 1080,
        hasAuth: true,
        username: "demo-user",
        password: "demo-pass-initial",
      }),
    });
    expect(createPreset.status).toBe(200);

    const named = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "区域同步测试屏",
      loginIsolation: "isolated",
      proxyPresetId: "edge-jp",
      timezone: "Asia/Tokyo",
      lang: "ja-JP",
    });

    for (const badProxy of [
      { protocol: "http", host: "direct.example.test", port: 8080, username: 123 },
      { protocol: "http", host: "direct.example.test", port: 8080, password: false },
      { protocol: "http", host: "direct.example.test", port: 8080, username: ["u"] },
      { protocol: "http", host: "direct.example.test", port: 8080, clearCredentials: "yes" },
    ]) {
      const res = await app.request(`/api/desktop/screens/${named.id}`, {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ proxy: badProxy }),
      });
      expect(res.status).toBe(400);
    }

    // 3. 更新预设 host/port/name 后，仅改名不停屏；仅改 timezone/lang 时同步刷新 desktop-screens.json 与远端脱敏快照
    await hob.runtime.desktopScreens.ensureScreenReady(named.id, "screen");
    const updatePreset = await app.request("/api/desktop/proxies/edge-jp", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "东京新节点",
        protocol: "socks5",
        host: "jp-new.example.test",
        port: 2080,
        hasAuth: true,
      }),
    });
    expect(updatePreset.status).toBe(200);

    // 仅改名保持 immediate_metadata，不因预设变更误停运行中屏幕
    sim.screens.get(named.id)!.managedAppsRunning = 1;
    const renameRes = await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "区域同步改名屏" }),
    });
    expect(renameRes.status).toBe(200);
    expect((await renameRes.json() as { effectiveTiming: string }).effectiveTiming).toBe("immediate_metadata");
    sim.screens.get(named.id)!.managedAppsRunning = 0;

    // 空闲时仅更新 timezone（未再传 proxyPresetId）→ 同步落盘脱敏新预设快照并推送到 desktopd
    sim.requests.length = 0;
    const tzRes = await app.request(`/api/desktop/screens/${named.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Asia/Singapore" }),
    });
    expect(tzRes.status).toBe(200);
    const persistedRaw = readFileSync(join(hob.home, "system", "desktop-screens.json"), "utf8");
    expect(persistedRaw).not.toContain("demo-pass-initial");
    expect(persistedRaw).not.toContain("demo-user");
    const persisted = JSON.parse(persistedRaw) as { screens: Array<{ id: string; proxy?: { host: string; port: number; presetName?: string } }> };
    const storedScreen = persisted.screens.find((item) => item.id === named.id)!;
    expect(storedScreen.proxy?.host).toBe("jp-new.example.test");
    expect(storedScreen.proxy?.port).toBe(2080);
    expect(storedScreen.proxy?.presetName).toBe("东京新节点");
    const metaPatchReq = sim.requests.find((r) => r.method === "PATCH" && r.path === `/api/screens/${named.id}/meta`);
    expect(metaPatchReq?.body).toMatchObject({
      timezone: "Asia/Singapore",
      proxy: { protocol: "socks5", host: "jp-new.example.test", port: 2080, hasAuth: true },
    });

    // 4. desktop_screen(action="use") 切屏前预检目标屏 proxy/locale 能力：旧镜像提前拦截且不改当前绑定，切主屏照常
    const localeOnlyScreen = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "仅时区屏",
      loginIsolation: "shared",
      timezone: "Europe/Berlin",
    });

    // 模拟降级到仅支持多屏、缺 screen-proxy 与 screen-locale 的旧镜像
    sim.setCapabilities([...MULTI_SCREEN_CAPABILITIES, "exec"]);
    hob.runtime.desktopScreens.resetHealth();

    const routerTools = buildRouterTools(hob.runtime, "hob");
    const routerScreenTool = routerTools.find((item) => item.name === "desktop_screen")!;

    const routerUseProxy = await routerScreenTool.execute("u-proxy", { action: "use", screen_id: named.id });
    expect(routerUseProxy.isError).toBe(true);
    expect(toolText(routerUseProxy)).toContain(UPGRADE_DESKTOP_PROXY_ERROR);
    expect(hob.runtime.desktopScreens.sessionScreen("hob")).toBe("hob");

    const routerUseLocale = await routerScreenTool.execute("u-locale", { action: "use", screen_id: localeOnlyScreen.id });
    expect(routerUseLocale.isError).toBe(true);
    expect(toolText(routerUseLocale)).toContain(UPGRADE_DESKTOP_LOCALE_ERROR);
    expect(hob.runtime.desktopScreens.sessionScreen("hob")).toBe("hob");

    // 仅具备 screen-locale、缺 screen-proxy 时：仅时区屏可切，代理屏仍被预检拦截且保留当前绑定
    sim.setCapabilities([...MULTI_SCREEN_CAPABILITIES, DESKTOP_LOCALE_CAPABILITY, "exec"]);
    hob.runtime.desktopScreens.resetHealth();
    const routerUseLocaleOk = await routerScreenTool.execute("u-locale-ok", { action: "use", screen_id: localeOnlyScreen.id });
    expect(routerUseLocaleOk.isError).not.toBe(true);
    expect(toolText(routerUseLocaleOk)).toContain("已切换到");
    expect(hob.runtime.desktopScreens.sessionScreen("hob")).toBe(localeOnlyScreen.id);

    const routerUseProxyStillBlocked = await routerScreenTool.execute("u-proxy-2", { action: "use", screen_id: named.id });
    expect(routerUseProxyStillBlocked.isError).toBe(true);
    expect(toolText(routerUseProxyStillBlocked)).toContain(UPGRADE_DESKTOP_PROXY_ERROR);
    expect(hob.runtime.desktopScreens.sessionScreen("hob")).toBe(localeOnlyScreen.id);

    // 切回主屏在旧镜像下始终允许
    sim.setCapabilities([...MULTI_SCREEN_CAPABILITIES, "exec"]);
    hob.runtime.desktopScreens.resetHealth();
    const routerBackPrimary = await routerScreenTool.execute("u-primary", { action: "use", screen_id: "primary" });
    expect(routerBackPrimary.isError).not.toBe(true);
    expect(toolText(routerBackPrimary)).toContain("已切换到");
    expect(hob.runtime.desktopScreens.sessionScreen("hob")).toBe("hob");

    // Worker 侧 desktop_screen(action="use") 同样预检目标屏 proxy/locale 能力且不篡改绑定
    const workerJob: Job = {
      id: "j-use-precheck",
      assistantId: "hob",
      title: "预检测试任务",
      instruction: "检查",
      status: "running",
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    };
    hob.runtime.store.saveJob(workerJob);
    const workerDesktop = new DesktopToolSession(hob.runtime, "hob", false, workerJob.title, false, undefined, { jobId: workerJob.id }, { ownerJobId: workerJob.id });
    activeCleanups.push(() => workerDesktop.dispose());
    const workerScreenTool = buildWorkerDesktopScreenTool(hob.runtime, workerJob.id, workerDesktop);

    const workerUseProxy = await workerScreenTool.execute("wu-proxy", { action: "use", screen_id: named.id });
    expect(workerUseProxy.isError).toBe(true);
    expect(toolText(workerUseProxy)).toContain(UPGRADE_DESKTOP_PROXY_ERROR);
    expect(workerDesktop.screenId).toBe("hob");

    const workerUseLocale = await workerScreenTool.execute("wu-locale", { action: "use", screen_id: localeOnlyScreen.id });
    expect(workerUseLocale.isError).toBe(true);
    expect(toolText(workerUseLocale)).toContain(UPGRADE_DESKTOP_LOCALE_ERROR);
    expect(workerDesktop.screenId).toBe("hob");
  });
});
