import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { DesktopScreen } from "../../shared/types.ts";
import { desktopScreensPath } from "../src/config.ts";
import {
  DESKTOP_LOCALE_CAPABILITY,
  DESKTOP_PROXY_CAPABILITY,
} from "../src/desktop-proxy.ts";
import {
  DESKTOP_KEEP_RUNNING_CAPABILITY,
  DesktopScreenManager,
  MULTI_SCREEN_CAPABILITIES,
} from "../src/desktop-screens.ts";
import { createApp } from "../src/http.ts";
import "../src/i18n/en/index.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";

afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

function enableDesktop(hob: TestHob, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) as Record<string, unknown> : {};
}

interface MockScreenState {
  id: string;
  running: boolean;
  browserRunning: boolean;
  viewers: number;
  lastActiveAt: string | null;
  isolated?: boolean;
  ephemeral?: boolean;
  keepRunning?: boolean;
  managedAppsRunning?: number;
  managedAppsTotal?: number;
  managedAppNames?: string[];
}

interface FakeKeepDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  maxScreens?: number;
  initialScreens?: MockScreenState[];
  failKeepRunning?: boolean;
  keepDelayByValue?: Partial<Record<"true" | "false", number>>;
}

async function startFakeKeepDesktopd(options: FakeKeepDesktopdOptions = {}) {
  const token = options.token ?? "test-keep-token";
  let capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_KEEP_RUNNING_CAPABILITY, "desktop-apps"]
    : options.capabilities;
  let maxScreens = options.maxScreens ?? 6;
  let failKeepRunning = Boolean(options.failKeepRunning);
  const screens = new Map<string, MockScreenState>();
  for (const s of options.initialScreens ?? []) screens.set(s.id, { ...s });
  const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(raw),
    });
    res.end(raw);
  };

  const list = (): DesktopScreen[] => [...screens.values()].map((s) => ({ ...s }));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }
    const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
      ? await readJson(req)
      : null;
    requests.push({ method: req.method ?? "GET", pathname: url.pathname, body });

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "1.33.0",
        display: { width: 1280, height: 800 },
        maxScreens,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: list(),
      });
    }

    const keepMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/keep-running$/.exec(url.pathname);
    if (keepMatch && req.method === "PUT") {
      if (!capabilities?.includes(DESKTOP_KEEP_RUNNING_CAPABILITY)) {
        return sendJson(res, 404, { error: { code: "not_found", message: "旧镜像不支持" } });
      }
      const next = body?.keepRunning === true;
      const delay = options.keepDelayByValue?.[next ? "true" : "false"] ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (failKeepRunning) {
        return sendJson(res, 502, { error: { code: "upstream_failed", message: "桌面服务暂时不可用" } });
      }
      const id = keepMatch[1]!;
      const cur = screens.get(id);
      if (cur?.ephemeral || body?.ephemeral === true) {
        return sendJson(res, 409, { error: { code: "ephemeral_keep_running_forbidden", message: "临时屏幕不允许开启保持运行" } });
      }
      screens.set(id, {
        id,
        running: cur?.running ?? false,
        browserRunning: cur?.browserRunning ?? false,
        viewers: cur?.viewers ?? 0,
        lastActiveAt: cur?.lastActiveAt ?? null,
        isolated: cur?.isolated ?? Boolean(body?.isolated),
        ephemeral: false,
        keepRunning: next,
        ...(cur?.managedAppsRunning !== undefined ? { managedAppsRunning: cur.managedAppsRunning } : {}),
        ...(cur?.managedAppsTotal !== undefined ? { managedAppsTotal: cur.managedAppsTotal } : {}),
        ...(cur?.managedAppNames !== undefined ? { managedAppNames: cur.managedAppNames } : {}),
      });
      return sendJson(res, 200, { id, keepRunning: next });
    }

    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|browser\/start)$/.exec(url.pathname);
    if (startMatch && req.method === "POST") {
      const id = startMatch[1]!;
      const cur = screens.get(id);
      const runningCount = [...screens.values()].filter((s) => s.running).length;
      if (!cur?.running && runningCount >= maxScreens) {
        return sendJson(res, 429, { error: { code: "too_many_screens", message: "屏幕数量已达上限" } });
      }
      screens.set(id, {
        id,
        running: true,
        browserRunning: startMatch[2] === "browser/start" ? true : (cur?.browserRunning ?? false),
        viewers: cur?.viewers ?? 0,
        lastActiveAt: new Date().toISOString(),
        isolated: cur?.isolated ?? Boolean(body?.isolated),
        ephemeral: cur?.ephemeral ?? Boolean(body?.ephemeral),
        keepRunning: typeof body?.keepRunning === "boolean" ? body.keepRunning : (cur?.keepRunning ?? false),
      });
      return sendJson(res, 200, {});
    }

    const stopMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/stop$/.exec(url.pathname);
    if (stopMatch && req.method === "POST") {
      const id = stopMatch[1]!;
      const cur = screens.get(id);
      if (cur) cur.running = false;
      return sendJson(res, 200, {});
    }

    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(url.pathname);
    if (delMatch && req.method === "DELETE") {
      screens.delete(delMatch[1]!);
      return sendJson(res, 200, { deleted: true });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `not found: ${req.method} ${url.pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    screens,
    requests,
    setCapabilities(next: string[] | null) { capabilities = next; },
    setFailKeepRunning(next: boolean) { failKeepRunning = next; },
    setMaxScreens(next: number) { maxScreens = next; },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("极简保持运行：Hob HTTP 代理、持久化、满屏让位保护、跨重启与并发序列化", () => {
  it("鉴权、跨源校验、错屏/参数/临时屏拦截、主屏与长期屏落盘 0600 及旧镜像 409", async () => {
    const fake = await startFakeKeepDesktopd({
      initialScreens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: "2026-12-12T00:00:00Z" }],
    });
    const hob = makeHob();
    enableDesktop(hob, fake.url, fake.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const named = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "演示后台",
        loginIsolation: "isolated",
      });
      const ep = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "临时核查",
      });

      const app = createApp(hob.runtime, { home: hob.home });

      // 1. 未登录 401
      expect((await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: true }),
      })).status).toBe(401);

      const cookie = await signIn(app);

      // 2. 跨源 Origin 和 Origin: null → 403
      for (const badOrigin of ["https://evil.example", "null"]) {
        const res = await app.request("/api/desktop/screens/hob/keep-running", {
          method: "PUT",
          headers: { cookie, host: "localhost:3000", origin: badOrigin, "content-type": "application/json" },
          body: JSON.stringify({ keepRunning: true }),
        });
        expect(res.status).toBe(403);
      }

      // 3. 错屏（body.screenId 与路径不一致）与非法参数 → 400
      const mismatch = await app.request(`/api/desktop/screens/${named.id}/keep-running`, {
        method: "PUT",
        headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ screenId: "hob", keepRunning: true }),
      });
      expect(mismatch.status).toBe(400);
      expect((await mismatch.json() as { code?: string }).code).toBe("screen_mismatch");

      const badType = await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: "yes" }),
      });
      expect(badType.status).toBe(400);

      // 4. 临时屏严格拒绝 → 409
      const epRes = await app.request(`/api/desktop/screens/${ep.id}/keep-running`, {
        method: "PUT",
        headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ screenId: ep.id, keepRunning: true }),
      });
      expect(epRes.status).toBe(409);
      expect((await epRes.json() as { code?: string }).code).toBe("ephemeral_keep_running_forbidden");

      // 5. 主屏与长期屏开启保持运行成功，文件 0600 落盘，GET /api/desktop/screens 暴露 keepRunning=true
      for (const sid of ["hob", named.id]) {
        const okRes = await app.request(`/api/desktop/screens/${sid}/keep-running`, {
          method: "PUT",
          headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
          body: JSON.stringify({ screenId: sid, keepRunning: true }),
        });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({ screenId: sid, keepRunning: true });
      }
      expect(statSync(desktopScreensPath(hob.home)).mode & 0o777).toBe(0o600);

      const screensRes = await app.request("/api/desktop/screens", { headers: { cookie } });
      const view = await screensRes.json() as { catalog: Array<{ id: string; keepRunning?: boolean }>; capabilities?: string[] };
      expect(view.capabilities).toContain(DESKTOP_KEEP_RUNNING_CAPABILITY);
      expect(view.catalog.find((m) => m.id === "hob")?.keepRunning).toBe(true);
      expect(view.catalog.find((m) => m.id === named.id)?.keepRunning).toBe(true);
      expect(view.catalog.find((m) => m.id === ep.id)?.keepRunning).toBeUndefined();

      // 6. 上游失败时绝不改本地状态
      fake.setFailKeepRunning(true);
      const failRes = await app.request(`/api/desktop/screens/${named.id}/keep-running`, {
        method: "PUT",
        headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ screenId: named.id, keepRunning: false }),
      });
      expect(failRes.status).toBe(502);
      expect(hob.runtime.desktopScreens.isKeepRunning(named.id)).toBe(true);
      fake.setFailKeepRunning(false);

      // 7. 删除长期屏后自动清理该屏 keepRunning 记录
      await hob.runtime.desktopScreens.deleteScreen(named.id);
      expect(hob.runtime.desktopScreens.isKeepRunning(named.id)).toBe(false);

      // 8. 旧镜像缺少 screen-keep-running 能力返回 409 升级提示
      fake.setCapabilities([...MULTI_SCREEN_CAPABILITIES]);
      await hob.runtime.desktopScreens.refreshHealth();
      const legacyRes = await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { cookie, host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: false }),
      });
      expect(legacyRes.status).toBe(409);
      expect((await legacyRes.json() as { code?: string }).code).toBe("desktop_upgrade_required");
    } finally {
      await fake.close();
      hob.close();
    }
  });

  it("429 满屏自动让位跳过保持运行屏；全被占满时诚实报错列出保持运行；且保留既有常驻应用保护", async () => {
    const fake = await startFakeKeepDesktopd({ maxScreens: 2 });
    const hob = makeHob();
    enableDesktop(hob, fake.url, fake.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const scKeep = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "保活屏" });
      const scIdle = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "普通空闲屏" });
      const scThird = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "新开屏" });

      await hob.runtime.desktopScreens.setScreenKeepRunning(scKeep.id, true);
      // scKeep 的 lastActiveAt 更早，但开启了 keepRunning；scIdle 较新但未开启
      fake.screens.set(scKeep.id, {
        id: scKeep.id,
        running: true,
        browserRunning: true,
        viewers: 0,
        lastActiveAt: "2026-12-12T01:00:00Z",
        keepRunning: true,
      });
      fake.screens.set(scIdle.id, {
        id: scIdle.id,
        running: true,
        browserRunning: true,
        viewers: 0,
        lastActiveAt: "2026-12-12T05:00:00Z",
        keepRunning: false,
      });

      await hob.runtime.desktopScreens.ensureScreenReady(scThird.id, "screen");
      // scIdle 被自动休眠让位，scKeep 纹丝不动
      expect(fake.screens.get(scIdle.id)?.running).toBe(false);
      expect(fake.screens.get(scKeep.id)?.running).toBe(true);
      expect(fake.screens.get(scThird.id)?.running).toBe(true);

      // 若两块运行中的屏幕一块是保持运行、另一块有运行中常驻应用，再开第 4 块应诚实报 429 并列出两者
      fake.screens.set(scThird.id, {
        ...fake.screens.get(scThird.id)!,
        managedAppsRunning: 1,
        managedAppsTotal: 1,
        managedAppNames: ["日志看板"],
      });
      const scFourth = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "第四屏" });
      await expect(hob.runtime.desktopScreens.ensureScreenReady(scFourth.id, "screen"))
        .rejects.toThrow(/保持运行.*常驻应用|常驻应用.*保持运行/);
    } finally {
      await fake.close();
      hob.close();
    }
  });

  it("跨 Hob 重启与 desktopd 重启对账保持设置，且同屏并发写按顺序串行执行", async () => {
    const fake = await startFakeKeepDesktopd({
      keepDelayByValue: { true: 120, false: 10 },
      initialScreens: [
        { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: false },
      ],
    });
    const hob = makeHob();
    enableDesktop(hob, fake.url, fake.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const scA = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "持久化屏" });

      // 1. 同屏并发：先发 true（延迟 120ms），紧接着发 false（延迟 10ms）→ 串行化后最终必须为 false
      const [r1, r2] = await Promise.all([
        hob.runtime.desktopScreens.setScreenKeepRunning(scA.id, true),
        hob.runtime.desktopScreens.setScreenKeepRunning(scA.id, false),
      ]);
      expect(r1.keepRunning).toBe(true);
      expect(r2.keepRunning).toBe(false);
      expect(hob.runtime.desktopScreens.isKeepRunning(scA.id)).toBe(false);
      expect(fake.screens.get(scA.id)?.keepRunning).toBe(false);

      // 2. 开启主屏与 scA 的保持运行，然后新建第二代 DesktopScreenManager 模拟 Hob 重启
      await hob.runtime.desktopScreens.setScreenKeepRunning("hob", true);
      await hob.runtime.desktopScreens.setScreenKeepRunning(scA.id, true);

      // 同时模拟 desktopd 清空内存（如重建数据目录后重启），但保留了 scRemoteKeep 的设置
      const scB = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "远端保留屏" });
      fake.screens.clear();
      fake.screens.set(scB.id, {
        id: scB.id,
        running: false,
        browserRunning: false,
        viewers: 0,
        lastActiveAt: null,
        keepRunning: true,
      });

      const restarted = new DesktopScreenManager(hob.runtime);
      expect(restarted.isKeepRunning("hob")).toBe(true);
      expect(restarted.isKeepRunning(scA.id)).toBe(true);
      expect(restarted.isKeepRunning(scB.id)).toBe(false);

      // 重启后连上 desktopd 执行 reconcile：Hob 侧设置同步推回 desktopd，desktopd 侧保留设置同步吸收回 Hob
      const health = await restarted.refreshHealth();
      await restarted.reconcile(health.screens);
      expect(fake.screens.get("hob")?.keepRunning).toBe(true);
      expect(fake.screens.get(scA.id)?.keepRunning).toBe(true);
      expect(restarted.isKeepRunning(scB.id)).toBe(true);
    } finally {
      await fake.close();
      hob.close();
    }
  });

  it("主屏首次唤醒在 healthLoaded=false 时先探测能力以首启带 keepRunning，旧镜像零干扰", async () => {
    const fake = await startFakeKeepDesktopd({
      initialScreens: [
        { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: false },
      ],
    });
    const hob = makeHob();
    enableDesktop(hob, fake.url, fake.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      await hob.runtime.desktopScreens.setScreenKeepRunning("hob", true);

      // 模拟 Hob 重启后 healthLoaded === false，desktopd 侧暂无 keepRunning 标记
      fake.screens.set("hob", { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: false });
      fake.requests.length = 0;

      const coldMgr = new DesktopScreenManager(hob.runtime);
      expect(coldMgr.isHealthLoaded()).toBe(false);
      expect(coldMgr.isKeepRunning("hob")).toBe(true);

      await coldMgr.ensureScreenReady("hob", "screen");
      const startReq = fake.requests.find((r) => r.method === "POST" && r.pathname === "/api/screens/hob/start");
      expect(startReq?.body?.keepRunning).toBe(true);
      expect(fake.screens.get("hob")?.keepRunning).toBe(true);

      // 切换为旧镜像（无 screen-keep-running 能力）：首次唤醒主屏仍成功且不发 keepRunning
      fake.setCapabilities(null);
      fake.screens.set("hob", { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null });
      fake.requests.length = 0;

      const legacyMgr = new DesktopScreenManager(hob.runtime);
      expect(legacyMgr.isHealthLoaded()).toBe(false);
      await legacyMgr.ensureScreenReady("hob", "screen");
      const legacyStartReq = fake.requests.find((r) => r.method === "POST" && r.pathname === "/api/screens/hob/start");
      expect(legacyStartReq).toBeDefined();
      expect(legacyStartReq?.body && "keepRunning" in legacyStartReq.body).toBe(false);
    } finally {
      await fake.close();
      hob.close();
    }
  });

  it("英文环境下真实 HTTP 报错返回英文，且带代理/时区/语言的长期屏与保持运行共存持久化", async () => {
    const fake = await startFakeKeepDesktopd({
      capabilities: [
        ...MULTI_SCREEN_CAPABILITIES,
        DESKTOP_KEEP_RUNNING_CAPABILITY,
        DESKTOP_PROXY_CAPABILITY,
        DESKTOP_LOCALE_CAPABILITY,
        "desktop-apps",
      ],
      initialScreens: [
        { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: false },
      ],
    });
    const hob = makeHob();
    enableDesktop(hob, fake.url, fake.token);
    const app = createApp(hob.runtime, { home: hob.home });

    try {
      const cookie = await signIn(app);
      await hob.runtime.desktopScreens.refreshHealth();

      // 1. 长期屏同时配置独立登录 + 代理 + 时区 + 语言，开启 keepRunning 时透传脱敏环境且不含凭据
      const scEnv = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "东京代理台",
        loginIsolation: "isolated",
        proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: true },
        proxyCredentials: { username: "jp-user", password: "jp-secret-password" },
        timezone: "Asia/Tokyo",
        lang: "en-US",
      });
      await hob.runtime.desktopScreens.setScreenKeepRunning(scEnv.id, true);
      const keepReq = fake.requests.find((r) => r.method === "PUT" && r.pathname === `/api/screens/${scEnv.id}/keep-running`);
      expect(keepReq?.body).toMatchObject({
        keepRunning: true,
        isolated: true,
        ephemeral: false,
        timezone: "Asia/Tokyo",
        lang: "en-US",
        proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: true },
      });
      expect(JSON.stringify(keepReq?.body ?? {})).not.toContain("jp-secret-password");
      expect(keepReq?.body && "proxyUrl" in keepReq.body).toBe(false);

      // 重启后 desktop-screens.json 同时保留代理、时区、语言和 keepRunning
      const restarted = new DesktopScreenManager(hob.runtime);
      const metaAfterRestart = restarted.resolve(scEnv.id);
      expect(metaAfterRestart?.keepRunning).toBe(true);
      expect(metaAfterRestart?.timezone).toBe("Asia/Tokyo");
      expect(metaAfterRestart?.lang).toBe("en-US");
      expect(metaAfterRestart?.proxy).toMatchObject({ protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: true });

      // 2. 切换服务端语言为英文：真实 HTTP 报错返回英文翻译
      setLocale("en");
      const ep = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "Audit" });

      const mismatchRes = await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ screenId: scEnv.id, keepRunning: true }),
      });
      expect(mismatchRes.status).toBe(400);
      expect((await mismatchRes.json() as { error: string }).error).toBe("Request body screen ID does not match the path.");

      const badTypeRes = await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: "yes" }),
      });
      expect(badTypeRes.status).toBe(400);
      expect((await badTypeRes.json() as { error: string }).error).toBe("keepRunning must be a boolean.");

      const epRes = await app.request(`/api/desktop/screens/${ep.id}/keep-running`, {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: true }),
      });
      expect(epRes.status).toBe(409);
      expect((await epRes.json() as { error: string }).error).toBe("Temporary screens cannot be kept running.");

      fake.setCapabilities([...MULTI_SCREEN_CAPABILITIES]);
      await hob.runtime.desktopScreens.refreshHealth();
      const legacyRes = await app.request("/api/desktop/screens/hob/keep-running", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ keepRunning: true }),
      });
      expect(legacyRes.status).toBe(409);
      expect((await legacyRes.json() as { error: string }).error).toBe(
        "This cloud desktop image does not support keeping screens running. Upgrade the hob-desktop image.",
      );
    } finally {
      await fake.close();
      hob.close();
    }
  });
});
