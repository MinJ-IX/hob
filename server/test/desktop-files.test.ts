import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleScreenFilesRequest, removeScreenFiles } from "../../desktop/desktopd/screen-files.mjs";
import { setLocale } from "../../shared/i18n.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_SCREEN_FILES_BYTES,
  DESKTOP_FILES_CAPABILITY,
  MULTIPART_HARD_MAX_BYTES,
  UPGRADE_DESKTOP_FILES_ERROR,
  deleteScreenFile,
  listScreenFiles,
  multipartRequestLimitBytes,
  openScreenFileDownload,
  pushFileToScreen,
} from "../src/desktop-files.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { createApp } from "../src/http.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";
import { existsSync, rmSync, writeFileSync } from "./stored-files.ts";


afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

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

interface MockFilesDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  limits?: { maxFileBytes: number; maxScreenFilesBytes: number } | null;
  /** 可选自定义下载拦截器，用于模拟恶意/异常上游（例如省略 Content-Disposition 或中断流） */
  onDownload?: (req: IncomingMessage, res: ServerResponse, screenId: string, relPath: string | null) => boolean | Promise<boolean>;
}

async function startMockFilesDesktopd(options: MockFilesDesktopdOptions = {}) {
  const token = options.token ?? "test-desktop-files-token";
  const dataDir = mkdtempSync(join(tmpdir(), "hob-desktopd-files-"));
  const capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_FILES_CAPABILITY]
    : options.capabilities;
  const limits = options.limits === undefined
    ? { maxFileBytes: DEFAULT_MAX_FILE_BYTES, maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES }
    : options.limits;

  const requests: Array<{ method: string; pathname: string; search: string }> = [];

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
    requests.push({ method: req.method ?? "GET", pathname: url.pathname, search: url.search });

    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "test",
        display: { width: 1280, height: 800 },
        browser: "chromium",
        maxScreens: 6,
        ...(capabilities !== null ? { capabilities } : {}),
        ...(limits !== null ? { limits } : {}),
        screens: [],
      });
    }

    const filesMatch = /^\/api\/screens\/([^/]+)\/files(?:\/content)?$/.exec(url.pathname);
    if (filesMatch) {
      const screenId = filesMatch[1]!;
      const isContent = url.pathname.endsWith("/files/content");
      if (isContent && req.method === "GET" && options.onDownload) {
        const handled = await options.onDownload(req, res, screenId, url.searchParams.get("path"));
        if (handled) return;
      }
      await handleScreenFilesRequest(req, res, {
        screenId,
        isContent,
        searchParams: url.searchParams,
        dataDir,
        limits: limits ?? { maxFileBytes: DEFAULT_MAX_FILE_BYTES, maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES },
      });
      return;
    }

    const delScreenMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(url.pathname);
    if (delScreenMatch && req.method === "DELETE") {
      removeScreenFiles(dataDir, delScreenMatch[1]!);
      return sendJson(res, 200, { deleted: true });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `未知接口：${req.method} ${url.pathname}` } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    dataDir,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("desktop-files service", () => {
  it("支持 list / push / pull / delete 流式全链路、本屏绝对路径自动剥离、冲突重命名/覆盖与拒绝跨屏绝对路径", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    mkdirSync(workDir, { recursive: true });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const scB = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "第二屏",
        loginIsolation: "shared",
      });

      // 1. 大文件（1.5 MiB 随机二进制）流式 push + SHA-256 核对 + 0 字节文件 + Unicode 文件名
      const bigData = randomBytes(1536 * 1024 + 97);
      const bigLocal = join(workDir, "dataset.bin");
      writeFileSync(bigLocal, bigData);

      const pushed = await pushFileToScreen(hob.runtime, "hob", "dataset.bin", undefined, { cwd: workDir });
      expect(pushed.path).toBe("inbox/dataset.bin");
      expect(pushed.name).toBe("dataset.bin");
      expect(pushed.size).toBe(bigData.length);
      expect(pushed.sha256).toBe(sha256(bigData));
      expect(pushed.desktopPath).toBe(join(desktopd.dataDir, "files", "hob", "inbox", "dataset.bin"));

      // 同名默认 rename（不静默覆盖）
      const pushed2 = await pushFileToScreen(hob.runtime, "hob", bigLocal);
      expect(pushed2.path).toBe("inbox/dataset-2.bin");

      // 显式 overwrite=true 覆盖原文件
      const smallLocal = join(workDir, "报告 2026.txt");
      writeFileSync(smallLocal, "第一版内容");
      const upCn = await pushFileToScreen(hob.runtime, "hob", smallLocal, "/data/files/hob/inbox/报告 2026.txt");
      expect(upCn.path).toBe("inbox/报告 2026.txt");
      writeFileSync(smallLocal, "覆盖后的内容");
      const upCnOver = await pushFileToScreen(hob.runtime, "hob", smallLocal, "/data/files/hob/inbox/报告 2026.txt", { overwrite: true });
      expect(upCnOver.path).toBe("inbox/报告 2026.txt");

      // 0 字节文件上传
      const emptyLocal = join(workDir, "empty.txt");
      writeFileSync(emptyLocal, "");
      const upEmpty = await pushFileToScreen(hob.runtime, "hob", emptyLocal, "inbox/");
      expect(upEmpty.path).toBe("inbox/empty.txt");
      expect(upEmpty.size).toBe(0);

      // 2. list 支持相对目录与本屏绝对路径，并拒绝跨屏绝对路径
      const listed = await listScreenFiles(hob.runtime, "hob", { dir: "/data/files/hob/inbox" });
      expect(listed.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["dataset.bin", "dataset-2.bin", "报告 2026.txt", "empty.txt"]));

      await expect(listScreenFiles(hob.runtime, "hob", { dir: `/data/files/${scB.id}/inbox` }))
        .rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, `/data/files/${scB.id}/inbox/evil.txt`))
        .rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, "/etc/passwd"))
        .rejects.toMatchObject({ status: 400, code: "invalid_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, "../profiles/hob/Cookies"))
        .rejects.toMatchObject({ status: 400, code: "invalid_path" });

      // 3. 下载：本屏绝对路径与相对路径都行，跨屏和别的绝对路径拒绝
      const dlDir = join(desktopd.dataDir, "files", "hob", "downloads");
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, "export.bin"), bigData);
      const download = await openScreenFileDownload(hob.runtime, "hob", "/data/files/hob/downloads/export.bin");
      expect(sha256(Buffer.from(await download.response.arrayBuffer()))).toBe(sha256(bigData));
      await expect(openScreenFileDownload(hob.runtime, "hob", `/data/files/${scB.id}/downloads/a.txt`)).rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(openScreenFileDownload(hob.runtime, "hob", "/data/token")).rejects.toMatchObject({ status: 400, code: "invalid_path" });

      // 4. delete 支持本屏绝对路径、幂等删除，并保护 inbox/downloads 顶层目录与拒绝跨屏删除
      expect(await deleteScreenFile(hob.runtime, "hob", "/data/files/hob/inbox/empty.txt")).toEqual({ deleted: true });
      expect(await deleteScreenFile(hob.runtime, "hob", "inbox/empty.txt")).toEqual({ deleted: false });
      await expect(deleteScreenFile(hob.runtime, "hob", "inbox")).rejects.toMatchObject({ status: 400, code: "protected_path" });
      await expect(deleteScreenFile(hob.runtime, "hob", "downloads")).rejects.toMatchObject({ status: 400, code: "protected_path" });
      await expect(deleteScreenFile(hob.runtime, "hob", `/data/files/${scB.id}/inbox/x.txt`)).rejects.toMatchObject({ status: 403, code: "cross_screen_path" });

      // 5. 全程未拉起 X/Chrome（无 /start 或 /browser/start 请求）
      expect(desktopd.requests.some((r) => r.pathname.endsWith("/start"))).toBe(false);
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("push 严格拦截敏感文件与目录", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    const extTemp = mkdtempSync(join(tmpdir(), "hob-df-sensitive-"));
    mkdirSync(workDir, { recursive: true });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();

      // 构造各类敏感文件
      const secretsPath = join(hob.home, "system", "hob.db");
      const localToolDir = join(hob.home, "local", "bin");
      mkdirSync(localToolDir, { recursive: true });
      const localToolFile = join(localToolDir, "my-cli");
      writeFileSync(localToolFile, "#!/bin/sh\necho secret\n");

      const envFile = join(workDir, ".env");
      const envProd = join(workDir, ".env.production");
      const keyFile = join(workDir, "server.key");
      const pemFile = join(workDir, "cert.pem");
      const idRsa = join(workDir, "id_rsa");
      const bakFile = join(workDir, "dump.bak");
      const sshDir = join(extTemp, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      const sshConfig = join(sshDir, "config");
      const gitDir = join(extTemp, ".git");
      mkdirSync(gitDir, { recursive: true });
      const gitConfig = join(gitDir, "config");
      for (const f of [envFile, envProd, keyFile, pemFile, idRsa, bakFile, sshConfig, gitConfig]) {
        writeFileSync(f, "SENSITIVE");
      }

      // 软链指向数据库
      const sneakyLink = join(workDir, "innocent.txt");
      symlinkSync(secretsPath, sneakyLink);

      for (const sensitive of [
        secretsPath,
        join(hob.home, "system", "config.json"),
        localToolFile,
        envFile,
        envProd,
        keyFile,
        pemFile,
        idRsa,
        bakFile,
        sshConfig,
        gitConfig,
        sneakyLink,
      ]) {
        await expect(pushFileToScreen(hob.runtime, "hob", sensitive), sensitive)
          .rejects.toMatchObject({ status: 403, code: "sensitive_path" });
      }

      // 自定义 HOB_USER_TOOLS_DIR 也拦截
      const customTools = join(extTemp, "custom-tools");
      mkdirSync(join(customTools, "bin"), { recursive: true });
      const customBin = join(customTools, "bin", "tool");
      writeFileSync(customBin, "bin");
      await expect(pushFileToScreen(hob.runtime, "hob", customBin, undefined, { env: { HOB_USER_TOOLS_DIR: customTools } }))
        .rejects.toMatchObject({ status: 403, code: "sensitive_path" });

      // 目录不能 push
      await expect(pushFileToScreen(hob.runtime, "hob", workDir))
        .rejects.toMatchObject({ status: 400, code: "not_a_file" });

      // 确认 desktopd 上没有任何敏感文件被上传
      const listed = await listScreenFiles(hob.runtime, "hob");
      expect(listed.entries).toEqual([]);

    } finally {
      rmSync(extTemp, { recursive: true, force: true });
      await desktopd.close();
      hob.close();
    }
  });

  it("旧版 desktopd（缺 screen-files 能力）诚实提示升级镜像；列表里标出 .crdownload/.part/.tmp 未完成下载", async () => {
    const legacyDesktopd = await startMockFilesDesktopd({
      capabilities: [...MULTI_SCREEN_CAPABILITIES], // 缺 "screen-files"
    });
    const modernDesktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    mkdirSync(workDir, { recursive: true });

    try {
      // 1. 旧版镜像
      enableDesktop(hob, legacyDesktopd.url, legacyDesktopd.token);
      await expect(listScreenFiles(hob.runtime, "hob")).rejects.toMatchObject({
        status: 409,
        code: "desktop_upgrade_required",
        message: UPGRADE_DESKTOP_FILES_ERROR,
      });

      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const legacyHttp = await app.request("/api/desktop/screens/hob/files", { headers: { cookie } });
      expect(legacyHttp.status).toBe(409);
      expect(await legacyHttp.json()).toMatchObject({ error: UPGRADE_DESKTOP_FILES_ERROR });

      // 2. 新版镜像 + 未完成下载文件提醒
      enableDesktop(hob, modernDesktopd.url, modernDesktopd.token);
      hob.runtime.desktopScreens.resetHealth();
      const dlDir = join(modernDesktopd.dataDir, "files", "hob", "downloads");
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, "archive.zip.crdownload"), "half-downloaded");
      writeFileSync(join(dlDir, "movie.part"), "partial-part");
      writeFileSync(join(dlDir, "sheet.tmp"), "partial-tmp");

      const listed = await listScreenFiles(hob.runtime, "hob", { dir: "downloads" });
      expect(listed.entries.every((e) => e.incomplete === true)).toBe(true);

    } finally {
      await legacyDesktopd.close();
      await modernDesktopd.close();
      hob.close();
    }
  });

  it("HTTP 代理端点鉴权、Origin 校验、屏幕校验、multipart/raw 流式上传、413/507 透传、列目录、删除与强制 attachment + nosniff 下载", async () => {
    const smallLimitDesktopd = await startMockFilesDesktopd({
      limits: { maxFileBytes: 64 * 1024, maxScreenFilesBytes: 128 * 1024 },
    });
    const hob = makeHob();
    enableDesktop(hob, smallLimitDesktopd.url, smallLimitDesktopd.token);

    try {
      const app = createApp(hob.runtime, { home: hob.home });

      // 1. 未登录一律 401
      expect((await app.request("/api/desktop/screens/hob/files")).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files/upload?filename=a.txt", { method: "POST", body: "hi" })).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files/download?path=inbox/a.txt")).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files?path=inbox/a.txt", { method: "DELETE" })).status).toBe(401);

      const cookie = await signIn(app);

      // 2. 写接口跨站 Origin 校验 → 403
      const csrfUpload = await app.request("/api/desktop/screens/hob/files/upload?filename=a.txt", {
        method: "POST",
        headers: { cookie, host: "localhost:3000", origin: "https://evil.example" },
        body: "hi",
      });
      expect(csrfUpload.status).toBe(403);
      const csrfDelete = await app.request("/api/desktop/screens/hob/files?path=inbox/a.txt", {
        method: "DELETE",
        headers: { cookie, host: "localhost:3000", origin: "https://evil.example" },
      });
      expect(csrfDelete.status).toBe(403);

      // 3. 非法屏幕 ID → 400；不存在的屏幕 → 404
      expect((await app.request("/api/desktop/screens/BAD_ID/files", { headers: { cookie } })).status).toBe(400);
      expect((await app.request("/api/desktop/screens/nonexistent/files", { headers: { cookie } })).status).toBe(404);

      // 4. 无需接管即可上传（multipart/form-data 单/多文件）
      expect(hob.runtime.desktopControl.state("", "hob").taken).toBe(false);
      const form = new FormData();
      form.append("file", new File(["<html><script>alert(1)</script></html>"], "report.html", { type: "text/html" }));
      form.append("file", new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(2)</script></svg>'], "icon.svg", { type: "image/svg+xml" }));
      const multiRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie },
        body: form,
      });
      expect(multiRes.status).toBe(201);
      const multiJson = await multiRes.json() as { files: Array<{ path: string; name: string }> };
      expect(multiJson.files.map((f) => f.path)).toEqual(["inbox/report.html", "inbox/icon.svg"]);

      // 5. Raw body + X-File-Name（含 UTF-8 编码与路径穿越名清理）
      const rawBuf = Buffer.from("raw-upload-body-内容", "utf8");
      const rawRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent("../../季度汇总.txt"),
        },
        body: rawBuf,
      });
      expect(rawRes.status).toBe(201);
      const rawJson = await rawRes.json() as { path: string; desktopPath: string; size: number; sha256: string };
      expect(rawJson.path).toBe("inbox/季度汇总.txt");
      expect(rawJson.size).toBe(rawBuf.length);
      expect(rawJson.sha256).toBe(sha256(rawBuf));

      // 6. 列目录
      const listRes = await app.request("/api/desktop/screens/hob/files?dir=inbox", { headers: { cookie } });
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json() as { entries: Array<{ name: string }> };
      expect(listJson.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["report.html", "icon.svg", "季度汇总.txt"]));

      // 7. 下载 .html 与 .svg 强制 Content-Disposition: attachment + X-Content-Type-Options: nosniff
      for (const name of ["report.html", "icon.svg"]) {
        const dlRes = await app.request(`/api/desktop/screens/hob/files/download?path=${encodeURIComponent(`inbox/${name}`)}`, {
          headers: { cookie },
        });
        expect(dlRes.status).toBe(200);
        expect(dlRes.headers.get("content-disposition")).toMatch(new RegExp(`^attachment; filename="${name.replace(".", "\\.")}"; filename\\*=UTF-8''`));
        expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(dlRes.headers.get("cache-control")).toBe("private, no-store");
        expect(await dlRes.text()).toContain("<script>");
      }

      // 即使上游 desktopd 返回 inline 且不带 nosniff，Hob 代理依然强制 attachment + nosniff
      const inlineMockDesktopd = await startMockFilesDesktopd({
        onDownload: (_req, res) => {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": "inline",
          });
          res.end("<h1>inline-attempt</h1>");
          return true;
        },
      });
      try {
        enableDesktop(hob, inlineMockDesktopd.url, inlineMockDesktopd.token);
        hob.runtime.desktopScreens.resetHealth();
        const safeRes = await app.request("/api/desktop/screens/hob/files/download?path=inbox/evil.html", {
          headers: { cookie },
        });
        expect(safeRes.status).toBe(200);
        expect(safeRes.headers.get("content-disposition")).toBe('attachment; filename="evil.html"; filename*=UTF-8\'\'evil.html');
        expect(safeRes.headers.get("x-content-type-options")).toBe("nosniff");
      } finally {
        await inlineMockDesktopd.close();
      }

      // 切回小配额 desktopd 测试 413 与 507 透传以及 DELETE
      enableDesktop(hob, smallLimitDesktopd.url, smallLimitDesktopd.token);
      hob.runtime.desktopScreens.resetHealth();

      // 单文件超过 64 KiB → 413（带 Content-Length 与无 Content-Length 流式分块两种场景）
      const tooLargeRes = await app.request("/api/desktop/screens/hob/files/upload?filename=big.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(70 * 1024),
      });
      expect(tooLargeRes.status).toBe(413);

      const chunkedTooLarge = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 6; i++) controller.enqueue(randomBytes(16 * 1024));
          controller.close();
        },
      });
      const chunkedReq = new Request("http://localhost/api/desktop/screens/hob/files/upload?filename=chunked-big.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: chunkedTooLarge,
        duplex: "half",
      } as RequestInit);
      const chunkedRes = await app.request(chunkedReq);
      expect(chunkedRes.status).toBe(413);

      // 缺少文件名的原始上传 → 400
      const noNameRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: "abc",
      });
      expect(noNameRes.status).toBe(400);

      // 累计超过 128 KiB 屏幕总配额 → 507 透传
      const ok1 = await app.request("/api/desktop/screens/hob/files/upload?filename=p1.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(55 * 1024),
      });
      expect(ok1.status).toBe(201);
      const ok2 = await app.request("/api/desktop/screens/hob/files/upload?filename=p2.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(55 * 1024),
      });
      expect(ok2.status).toBe(201);
      const fullRes = await app.request("/api/desktop/screens/hob/files/upload?filename=p3.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(30 * 1024),
      });
      expect(fullRes.status).toBe(507);

      // DELETE 代理
      const delRes = await app.request("/api/desktop/screens/hob/files?path=inbox/p1.bin", {
        method: "DELETE",
        headers: { cookie },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ deleted: true });

      const delProtected = await app.request("/api/desktop/screens/hob/files?path=inbox", {
        method: "DELETE",
        headers: { cookie },
      });
      expect(delProtected.status).toBe(400);
    } finally {
      await smallLimitDesktopd.close();
      hob.close();
    }
  });

  it("真实本地 HTTP 服务：multipart 有无 Content-Length 均强制有界预算、超限返回 413 且无残留、空文件名按备选头兜底", async () => {
    // 1. 预算公式校验：按单文件上限 + 少量开销并设硬封顶，绝不拿 1 GiB 整屏磁盘配额当内存预算
    const defaultBudget = multipartRequestLimitBytes({
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
      maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES,
    });
    expect(defaultBudget).toBe(MULTIPART_HARD_MAX_BYTES);
    expect(defaultBudget).toBeGreaterThan(DEFAULT_MAX_FILE_BYTES);
    expect(defaultBudget).toBeLessThan(DEFAULT_MAX_SCREEN_FILES_BYTES / 8);

    expect(multipartRequestLimitBytes({
      maxFileBytes: 500 * 1024 * 1024,
      maxScreenFilesBytes: 2 * 1024 * 1024 * 1024,
    })).toBe(MULTIPART_HARD_MAX_BYTES);

    const smallLimits = { maxFileBytes: 64 * 1024, maxScreenFilesBytes: 128 * 1024 };
    const smallBudget = multipartRequestLimitBytes(smallLimits);
    expect(smallBudget).toBe(80 * 1024);

    const desktopd = await startMockFilesDesktopd({ limits: smallLimits });
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    const app = createApp(hob.runtime, { home: hob.home });
    const server = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
      overrideGlobalObjects: false,
    });
    await new Promise<void>((resolveReady) => server.once("listening", resolveReady));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const inboxDir = join(desktopd.dataDir, "files", "hob", "inbox");
    const listDiskInbox = () => (existsSync(inboxDir) ? readdirSync(inboxDir).sort() : []);
    const waitNoTempResidue = async () => {
      for (let i = 0; i < 40; i++) {
        if (!listDiskInbox().some((name) => name.startsWith(".hob-up-"))) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(listDiskInbox().filter((name) => name.startsWith(".hob-up-"))).toEqual([]);
    };

    try {
      // 登录拿真实 Cookie
      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toContain("hob=");

      const boundary = "----hobHardeningBoundary";
      const partHeader = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      );
      const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`);
      const countDesktopdPuts = () => desktopd.requests.filter((r) => r.method === "PUT").length;

      // 2. 分块传输（无 Content-Length）超过 multipart 预算（80 KiB）→ 413（不误吞 400），零 desktopd 写入、零残留
      const putBeforeChunked = countDesktopdPuts();
      let chunkedWritesSent = 0;
      const chunkedRes = await new Promise<{ status: number; body: Record<string, unknown>; connection?: string }>((resolveResp, rejectResp) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/desktop/screens/hob/files/upload",
            method: "POST",
            headers: {
              cookie,
              "content-type": `multipart/form-data; boundary=${boundary}`,
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolveResp({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on("error", () => {
          // 服务端提前返回 413 并关闭连接后，客户端继续写可能触发 EPIPE/ECONNRESET
        });
        req.write(partHeader);
        const timer = setInterval(() => {
          if (req.destroyed || req.writableEnded || chunkedWritesSent >= 24) {
            clearInterval(timer);
            if (!req.destroyed && !req.writableEnded) req.end(partFooter);
            return;
          }
          chunkedWritesSent += 1;
          req.write(Buffer.alloc(16 * 1024, 0x41));
        }, 4);
        req.on("close", () => clearInterval(timer));
        setTimeout(() => {
          clearInterval(timer);
          rejectResp(new Error("chunked multipart 413 timed out"));
        }, 10_000).unref();
      });
      expect(chunkedRes.status).toBe(413);
      expect(chunkedRes.body.code).toBe("file_too_large");
      expect(String(chunkedRes.body.error)).toContain("顺序提交");
      expect(chunkedRes.connection).toBe("close");
      expect(countDesktopdPuts()).toBe(putBeforeChunked);
      expect(listDiskInbox()).toEqual([]);

      // 校验底层 ReadableStream 在超限时立即 cancel 并停止拉取后续块
      let pulledChunks = 0;
      let sourceCancelled = false;
      const trackedMultipartStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulledChunks === 0) {
            pulledChunks += 1;
            controller.enqueue(partHeader);
            return;
          }
          if (pulledChunks <= 40) {
            pulledChunks += 1;
            controller.enqueue(Buffer.alloc(16 * 1024, 0x42));
            return;
          }
          controller.enqueue(partFooter);
          controller.close();
        },
        cancel() {
          sourceCancelled = true;
        },
      });
      const abortCheckRes = await app.request(new Request("http://localhost/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie, "content-type": `multipart/form-data; boundary=${boundary}` },
        body: trackedMultipartStream,
        duplex: "half",
      } as RequestInit));
      expect(abortCheckRes.status).toBe(413);
      expect(sourceCancelled).toBe(true);
      expect(pulledChunks).toBeLessThan(12);
      expect(listDiskInbox()).toEqual([]);

      // 3. 声明 Content-Length 超限 → 解析前直接返回 413，不等发完正文，零残留
      const declaredTotal = partHeader.length + 120 * 1024 + partFooter.length;
      const declaredRes = await new Promise<{ status: number; body: Record<string, unknown>; connection?: string }>((resolveResp, rejectResp) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/desktop/screens/hob/files/upload",
            method: "POST",
            headers: {
              cookie,
              "content-type": `multipart/form-data; boundary=${boundary}`,
              "content-length": String(declaredTotal),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolveResp({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on("error", () => {});
        req.write(partHeader);
        req.write(Buffer.alloc(4 * 1024, 0x43));
        setTimeout(() => rejectResp(new Error("declared multipart 413 timed out")), 10_000).unref();
      });
      expect(declaredRes.status).toBe(413);
      expect(declaredRes.body.code).toBe("file_too_large");
      expect(String(declaredRes.body.error)).toContain("顺序提交");
      expect(declaredRes.connection).toBe("close");
      expect(countDesktopdPuts()).toBe(putBeforeChunked);
      expect(listDiskInbox()).toEqual([]);

      // 4. 总请求体在 80 KiB 预算内但单文件（70 KiB）超 64 KiB 单文件上限 → 413 且前面小文件也不会被部分上传
      const mixedForm = new FormData();
      mixedForm.append("files", new File([Buffer.alloc(2048, 0x31)], "small-ok.txt", { type: "text/plain" }));
      mixedForm.append("files", new File([Buffer.alloc(70 * 1024, 0x32)], "too-big.bin", { type: "application/octet-stream" }));
      const mixedRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload`, {
        method: "POST",
        headers: { cookie },
        body: mixedForm,
      });
      expect(mixedRes.status).toBe(413);
      expect(countDesktopdPuts()).toBe(putBeforeChunked);
      expect(listDiskInbox()).toEqual([]);

      // 4b. 批量多文件各自不超过单文件 64 KiB，但总和（2 x 45 KiB = 90 KiB）超 80 KiB 单次预算 → 413 提示按单个文件顺序提交且零残留
      const batchTooBig = new FormData();
      batchTooBig.append("files", new File([Buffer.alloc(45 * 1024, 0x33)], "part-a.bin", { type: "application/octet-stream" }));
      batchTooBig.append("files", new File([Buffer.alloc(45 * 1024, 0x34)], "part-b.bin", { type: "application/octet-stream" }));
      const batchTooBigRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload`, {
        method: "POST",
        headers: { cookie },
        body: batchTooBig,
      });
      expect(batchTooBigRes.status).toBe(413);
      const batchTooBigJson = await batchTooBigRes.json() as { code?: string; error?: string };
      expect(batchTooBigJson.code).toBe("file_too_large");
      expect(batchTooBigJson.error).toContain("顺序提交");
      expect(countDesktopdPuts()).toBe(putBeforeChunked);
      expect(listDiskInbox()).toEqual([]);

      // 5. 畸形 multipart（未超限）→ 仍准确返回 400（不和 413 混淆）；非法 Content-Length → 400
      const malformedRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload`, {
        method: "POST",
        headers: { cookie, "content-type": `multipart/form-data; boundary=${boundary}` },
        body: "not-a-valid-multipart-payload",
      });
      expect(malformedRes.status).toBe(400);

      const badClRes = await app.request(new Request("http://localhost/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie, "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": "not-a-number" },
        body: "abc",
      }));
      expect(badClRes.status).toBe(400);

      // 6. raw 分块传输（无 Content-Length）超 64 KiB 单文件上限 → 413，且 desktopd 磁盘无文件与无 .hob-up-*.tmp 残留
      const rawChunkedRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolveResp, rejectResp) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/desktop/screens/hob/files/upload?filename=raw-overflow.bin",
            method: "POST",
            headers: {
              cookie,
              "content-type": "application/octet-stream",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolveResp({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
              });
            });
          },
        );
        req.on("error", () => {});
        let n = 0;
        const timer = setInterval(() => {
          if (req.destroyed || req.writableEnded || n >= 10) {
            clearInterval(timer);
            if (!req.destroyed && !req.writableEnded) req.end();
            return;
          }
          n += 1;
          req.write(Buffer.alloc(16 * 1024, 0x44));
        }, 4);
        req.on("close", () => clearInterval(timer));
        setTimeout(() => {
          clearInterval(timer);
          rejectResp(new Error("raw chunked 413 timed out"));
        }, 10_000).unref();
      });
      expect(rawChunkedRes.status).toBe(413);
      expect(rawChunkedRes.body.code).toBe("file_too_large");
      await waitNoTempResidue();
      expect(listDiskInbox()).toEqual([]);

      // 7. 正常单文件（刚好贴近 64 KiB 单文件上限）与多文件 multipart、raw 流式上传均照常成功
      const exactLimitPayload = randomBytes(64 * 1024);
      const exactForm = new FormData();
      exactForm.append("file", new File([exactLimitPayload], "exact-64k.bin", { type: "application/octet-stream" }));
      const exactRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload`, {
        method: "POST",
        headers: { cookie },
        body: exactForm,
      });
      expect(exactRes.status).toBe(201);
      const exactJson = await exactRes.json() as { path: string; size: number; sha256: string };
      expect(exactJson.path).toBe("inbox/exact-64k.bin");
      expect(exactJson.size).toBe(64 * 1024);
      expect(exactJson.sha256).toBe(sha256(exactLimitPayload));

      // 删除 exact-64k.bin 释放屏幕配额，再测多文件 multipart（两份共 40 KiB）
      expect((await fetch(`${baseUrl}/api/desktop/screens/hob/files?path=inbox/exact-64k.bin`, { method: "DELETE", headers: { cookie } })).status).toBe(200);

      const multiA = randomBytes(20 * 1024);
      const multiB = randomBytes(20 * 1024);
      const multiForm = new FormData();
      multiForm.append("files", new File([multiA], "batch-1.bin", { type: "application/octet-stream" }));
      multiForm.append("files", new File([multiB], "batch-2.bin", { type: "application/octet-stream" }));
      const multiRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload`, {
        method: "POST",
        headers: { cookie },
        body: multiForm,
      });
      expect(multiRes.status).toBe(201);
      const multiJson = await multiRes.json() as { files: Array<{ path: string; sha256: string }> };
      expect(multiJson.files).toHaveLength(2);
      expect(multiJson.files[0]).toMatchObject({ path: "inbox/batch-1.bin", sha256: sha256(multiA) });
      expect(multiJson.files[1]).toMatchObject({ path: "inbox/batch-2.bin", sha256: sha256(multiB) });

      // 8. 空串 / 空白文件名查询参数按可用备选参数与请求头兜底（raw 流式）
      const fallbackCases: Array<{ path: string; headers: Record<string, string>; expectedPath: string; body: string }> = [
        {
          path: "/api/desktop/screens/hob/files/upload?filename=",
          headers: { "x-file-name": "from-x-file-name.txt" },
          expectedPath: "inbox/from-x-file-name.txt",
          body: "v-x-file-name",
        },
        {
          path: "/api/desktop/screens/hob/files/upload?filename=%20%20&name=from-name.txt",
          headers: {},
          expectedPath: "inbox/from-name.txt",
          body: "v-name",
        },
        {
          path: "/api/desktop/screens/hob/files/upload?filename=&name=",
          headers: { "x-file-name": "   ", "x-filename": encodeURIComponent("测试备选.txt") },
          expectedPath: "inbox/测试备选.txt",
          body: "v-x-filename",
        },
        {
          path: "/api/desktop/screens/hob/files/upload?filename=",
          headers: { "content-disposition": 'attachment; filename="from-disp.csv"' },
          expectedPath: "inbox/from-disp.csv",
          body: "a,b\n1,2",
        },
        {
          path: "/api/desktop/screens/hob/files/upload?filename=",
          headers: { "content-disposition": `attachment; filename=""; filename*=UTF-8''${encodeURIComponent("合同.pdf")}` },
          expectedPath: "inbox/合同.pdf",
          body: "%PDF-1.4",
        },
      ];
      for (const item of fallbackCases) {
        const res = await fetch(`${baseUrl}${item.path}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/octet-stream", ...item.headers },
          body: item.body,
        });
        expect(res.status, item.expectedPath).toBe(201);
        const json = await res.json() as { path: string };
        expect(json.path).toBe(item.expectedPath);
      }

      // 全部候选均为空串/空白时返回 400
      const allEmptyRes = await fetch(`${baseUrl}/api/desktop/screens/hob/files/upload?filename=&name=%20`, {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream", "content-disposition": 'attachment; filename=""' },
        body: "nope",
      });
      expect(allEmptyRes.status).toBe(400);
      await waitNoTempResidue();
    } finally {
      await new Promise<void>((resolveClosed) => {
        server.close(() => resolveClosed());
        server.closeAllConnections();
      });
      await desktopd.close();
      hob.close();
    }
  });

});
