import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { DesktopScreen } from "../../shared/types.ts";
import {
  DESKTOP_KEEP_RUNNING_CAPABILITY,
  DESKTOP_PROMOTE_CAPABILITY,
  DesktopScreenError,
  DesktopScreenManager,
  MULTI_SCREEN_CAPABILITIES,
  UPGRADE_DESKTOP_PROMOTE_ERROR,
} from "../src/desktop-screens.ts";
import { buildRouterDesktopScreenTool, buildWorkerDesktopScreenTool } from "../src/desktop-screen-tools.ts";
import { DESKTOP_LOCALE_CAPABILITY, DESKTOP_PROXY_CAPABILITY } from "../src/desktop-proxy.ts";
import { createApp } from "../src/http.ts";
import "../src/i18n/en/index.ts";
import { writeSecret } from "../src/secrets.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolTitle } from "../src/transcript.ts";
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

interface MockPromoteDesktopdOptions {
  token?: string;
  capabilities?: string[];
  remoteScreens?: DesktopScreen[];
  promoteResponse?: (id: string, body: Record<string, unknown> | null) => { status: number; body: unknown } | null;
}

async function startFakePromoteDesktopd(options: MockPromoteDesktopdOptions = {}) {
  const token = options.token ?? "test-promote-token";
  const capabilities = options.capabilities ?? [
    ...MULTI_SCREEN_CAPABILITIES,
    DESKTOP_PROMOTE_CAPABILITY,
    DESKTOP_KEEP_RUNNING_CAPABILITY,
    DESKTOP_PROXY_CAPABILITY,
    DESKTOP_LOCALE_CAPABILITY,
  ];
  const screens = new Map<string, DesktopScreen>();
  for (const s of options.remoteScreens ?? []) screens.set(s.id, { ...s });
  const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
  const deletedIds: string[] = [];

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(raw),
    });
    res.end(raw);
  };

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
        version: "2.0.0",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities,
        screens: [...screens.values()],
      });
    }

    const promoteMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/promote$/.exec(url.pathname);
    if (promoteMatch && req.method === "POST") {
      const id = promoteMatch[1]!;
      const custom = options.promoteResponse?.(id, body);
      if (custom) return sendJson(res, custom.status, custom.body);
      const cur = screens.get(id);
      if (!cur) return sendJson(res, 404, { error: { code: "screen_not_found", message: `屏幕 ${id} 不存在` } });
      screens.set(id, { ...cur, ephemeral: false });
      return sendJson(res, 200, {
        ok: true,
        id,
        alreadyPermanent: cur.ephemeral === false,
        meta: { isolated: Boolean(cur.isolated), ephemeral: false, title: body?.title ?? null },
      });
    }

    const metaMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/meta$/.exec(url.pathname);
    if (metaMatch && req.method === "PATCH") {
      return sendJson(res, 200, { ok: true });
    }

    const keepMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/keep-running$/.exec(url.pathname);
    if (keepMatch && req.method === "PUT") {
      const id = keepMatch[1]!;
      const cur = screens.get(id);
      if (cur?.ephemeral) return sendJson(res, 409, { error: { code: "ephemeral_keep_running_forbidden", message: "临时屏幕不允许开启保持运行" } });
      if (cur) screens.set(id, { ...cur, keepRunning: body?.keepRunning === true });
      return sendJson(res, 200, { id, keepRunning: body?.keepRunning === true });
    }

    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(url.pathname);
    if (delMatch && req.method === "DELETE") {
      deletedIds.push(delMatch[1]!);
      screens.delete(delMatch[1]!);
      return sendJson(res, 200, { deleted: true });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `${req.method} ${url.pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    deletedIds,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("desktop ephemeral screen promote", () => {
  it("promotes in place via HTTP & manager, migrates session bindings across restart, unlocks update & keepRunning", async () => {
    const hob = makeHob();
    const fake = await startFakePromoteDesktopd();
    enableDesktop(hob, fake.url, fake.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const eph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "临时验证",
        purpose: "临时测试用途",
        loginIsolation: "isolated",
        timezone: "Asia/Tokyo",
        lang: "ja-JP",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      hob.runtime.desktopScreens.setSessionScreen("hob", eph.id);

      // 模拟远端已有该临时屏
      const promoteRes = await app.request(`/api/desktop/screens/${eph.id}/promote`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "东京长期工作台", purpose: "保留登录态" }),
      });
      expect(promoteRes.status).toBe(200);
      const data = await promoteRes.json() as { ok: true; screen: { id: string; kind: string; name: string; purpose?: string; loginIsolation: string; timezone?: string; lang?: string; owner?: unknown } };
      expect(data.ok).toBe(true);
      expect(data.screen.id).toBe(eph.id);
      expect(data.screen.kind).toBe("named");
      expect(data.screen.name).toBe("东京长期工作台");
      expect(data.screen.purpose).toBe("保留登录态");
      expect(data.screen.loginIsolation).toBe("isolated");
      expect(data.screen.timezone).toBe("Asia/Tokyo");
      expect(data.screen.lang).toBe("ja-JP");
      expect(data.screen.owner).toBeUndefined();

      // 模拟重启重新加载注册表：会话绑定已从内存迁移至持久化 sessionBindings
      const reloaded = new DesktopScreenManager(hob.runtime);
      expect(reloaded.sessionScreen("hob", "hob")).toBe(eph.id);
      expect(reloaded.resolve(eph.id)?.kind).toBe("named");

      // 转正后可立即调用 update 与 setScreenKeepRunning(true)
      const updated = await hob.runtime.desktopScreens.updateScreen(eph.id, { purpose: "已更新用途" });
      expect(updated.meta.purpose).toBe("已更新用途");
      const kept = await hob.runtime.desktopScreens.setScreenKeepRunning(eph.id, true);
      expect(kept).toEqual({ screenId: eph.id, keepRunning: true });
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("syncs owning job to mode=named so job finish does not destroy screen and reply_job reuses it", async () => {
    const hob = makeHob();
    const fake = await startFakePromoteDesktopd();
    enableDesktop(hob, fake.url, fake.token);
    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const job = {
        id: "j-promo-1",
        assistantId: "hob",
        title: "核查站点",
        instruction: "打开站点核查",
        status: "running" as const,
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      };
      hob.runtime.store.saveJob(job);
      const eph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        loginIsolation: "isolated",
        timezone: "Europe/Berlin",
        owner: { kind: "job", jobId: job.id, title: job.title },
      });
      hob.runtime.store.saveJob({
        ...job,
        desktop: {
          mode: "ephemeral",
          screenId: eph.id,
          loginIsolation: "isolated",
          timezone: "Europe/Berlin",
          destroyedAt: new Date().toISOString(),
        },
      });

      const promoted = await hob.runtime.desktopScreens.promoteScreen(eph.id, { name: "站点长期台" });
      expect(promoted.kind).toBe("named");
      expect(promoted.owner).toBeUndefined();

      // 任务记录同步更新为 mode: "named"，保留 screenId 与环境信息，清除 destroyedAt
      const updatedJob = hob.runtime.store.job(job.id)!;
      expect(updatedJob.desktop?.mode).toBe("named");
      expect(updatedJob.desktop?.screenId).toBe(eph.id);
      expect(updatedJob.desktop?.timezone).toBe("Europe/Berlin");
      expect(updatedJob.desktop?.destroyedAt).toBeUndefined();

      // 调用内部销毁逻辑：绝不删除已转正的屏幕
      await (hob.runtime.jobs as unknown as { destroyJobEphemeralScreens(j: typeof updatedJob): Promise<boolean> }).destroyJobEphemeralScreens(updatedJob);
      expect(hob.runtime.desktopScreens.resolve(eph.id)?.kind).toBe("named");
      expect(fake.deletedIds).toEqual([]);
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("enforces named quota, legacy capability gate, remote failure rollback, owner/kind/name checks, and router vs worker tool boundaries", async () => {
    const hob = makeHob();
    const fake = await startFakePromoteDesktopd();
    enableDesktop(hob, fake.url, fake.token);
    try {
      const limitedManager = new DesktopScreenManager(hob.runtime, { HOB_MAX_NAMED_SCREENS_PER_ASSISTANT: "1" });
      await limitedManager.refreshHealth();
      const eph = await limitedManager.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "临时屏",
      });

      // 主屏/长期屏拒绝
      await expect(limitedManager.promoteScreen("hob", { name: "主屏" })).rejects.toMatchObject({
        status: 409,
        code: "screen_not_ephemeral",
      });

      // 名称非法拒绝
      await expect(limitedManager.promoteScreen(eph.id, { name: "   " })).rejects.toMatchObject({
        status: 400,
        code: "invalid_name",
      });
      await expect(limitedManager.promoteScreen(eph.id, { name: "a".repeat(41) })).rejects.toMatchObject({
        status: 400,
        code: "invalid_name",
      });

      // 跨助手拒绝
      await expect(limitedManager.promoteScreen(eph.id, { assistantId: "other", name: "越权" })).rejects.toMatchObject({
        status: 403,
        code: "screen_owner_mismatch",
      });

      // 长期屏配额占满拒绝，不触碰远端也不改本地状态
      await limitedManager.createScreen({ assistantId: "hob", kind: "named", name: "已满" });
      await expect(limitedManager.promoteScreen(eph.id, { name: "超额" })).rejects.toMatchObject({
        status: 409,
        code: "quota_exceeded",
      });
      expect(limitedManager.resolve(eph.id)?.kind).toBe("ephemeral");
      expect(fake.requests.some((r) => r.pathname.endsWith("/promote"))).toBe(false);

      // worker 工具严禁 promote
      hob.runtime.store.saveJob({
        id: "j-worker-1",
        assistantId: "hob",
        title: "任务",
        instruction: "测权限",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });
      const workerTool = buildWorkerDesktopScreenTool(hob.runtime, "j-worker-1", { screenId: eph.id } as never);
      const workerRes = await workerTool.execute("c1", { action: "promote", screen_id: eph.id, name: "不可行" });
      expect(workerRes.isError).toBe(true);

      // router 工具拒绝带环境字段
      const routerTool = buildRouterDesktopScreenTool(hob.runtime, "hob", undefined);
      const badEnvRes = await routerTool.execute("c2", { action: "promote", screen_id: eph.id, name: "不可行", timezone: "Asia/Tokyo" });
      expect(badEnvRes.isError).toBe(true);
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("rejects promote on legacy image missing screen-promote and aborts on remote 500 without mutating local state", async () => {
    const legacyHob = makeHob();
    const legacyFake = await startFakePromoteDesktopd({
      capabilities: [...MULTI_SCREEN_CAPABILITIES, DESKTOP_KEEP_RUNNING_CAPABILITY],
    });
    enableDesktop(legacyHob, legacyFake.url, legacyFake.token);
    try {
      await legacyHob.runtime.desktopScreens.refreshHealth();
      const eph = await legacyHob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral" });
      await expect(legacyHob.runtime.desktopScreens.promoteScreen(eph.id, { name: "旧镜像" })).rejects.toMatchObject({
        status: 409,
        code: "desktop_upgrade_required",
        message: UPGRADE_DESKTOP_PROMOTE_ERROR,
      });
      expect(legacyHob.runtime.desktopScreens.resolve(eph.id)?.kind).toBe("ephemeral");
    } finally {
      legacyHob.close();
      await legacyFake.close();
    }

    const errHob = makeHob();
    const errFake = await startFakePromoteDesktopd({
      promoteResponse: () => ({ status: 500, body: { error: { code: "internal", message: "远端写盘失败" } } }),
    });
    enableDesktop(errHob, errFake.url, errFake.token);
    try {
      await errHob.runtime.desktopScreens.refreshHealth();
      const eph = await errHob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral" });
      await expect(errHob.runtime.desktopScreens.promoteScreen(eph.id, { name: "失败不改本地" })).rejects.toBeTruthy();
      expect(errHob.runtime.desktopScreens.resolve(eph.id)?.kind).toBe("ephemeral");
    } finally {
      errHob.close();
      await errFake.close();
    }
  });

  it("supports router desktop_screen(action=promote) end-to-end and formats activity/transcript labels", async () => {
    const hob = makeHob();
    const fake = await startFakePromoteDesktopd();
    enableDesktop(hob, fake.url, fake.token);
    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const eph = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "临时" });
      const routerTool = buildRouterDesktopScreenTool(hob.runtime, "hob", undefined);
      const res = await routerTool.execute("c-ok", {
        action: "promote",
        screen_id: eph.id,
        name: "常用账号台",
        purpose: "保留长期登录",
      });
      expect(res.isError).toBeUndefined();
      const text = res.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      expect(text).toContain("常用账号台");
      expect(text).toContain(eph.id);
      expect(text).toContain("长期屏幕 1/");
      expect(hob.runtime.desktopScreens.resolve(eph.id)?.kind).toBe("named");

      // 确保不会吞掉 DesktopScreenError
      const again = await routerTool.execute("c-again", { action: "promote", screen_id: eph.id, name: "重复" });
      expect(again.isError).toBe(true);
      expect(DesktopScreenError).toBeDefined();

      setLocale("zh-CN");
      expect(activityLabel("desktop_screen", { action: "promote", screen_id: eph.id })).toBe("桌面 · 转为长期屏幕");
      expect(toolTitle("desktop_screen", { action: "promote", screen_id: eph.id })).toBe("桌面 · 转为长期屏幕");
      setLocale("en");
      expect(toolTitle("desktop_screen", { action: "promote", screen_id: eph.id })).toBe("Desktop · Promote to persistent screen");
    } finally {
      hob.close();
      await fake.close();
    }
  });
});
