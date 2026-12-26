import { randomUUID } from "node:crypto";
import { sanitizeErrorSummary } from "./text.ts";
import { userError } from "./user-facing.ts";
import { t } from "../../shared/i18n.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { findReleaseAsset, readWebVersion } from "./web-release.ts";
import { Hono, type Context } from "hono";
import { runInUserContext } from "./user-context.ts";
import { getMimeType } from "hono/utils/mime";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import type {
  AboutInfo,
  AppConfigUpdateRequest,
  BackupRestoreBody,
  BackupSaveBody,
  BackupSettings,
  ClaudeCodeSettings,
  Assistant,
  HobEvent,
  ImageKeyView,
  AnswerApprovalBody,
  CardActionRequest,
  CardValuesRequest,
  FileMeta,
  JobStatus,
  ModelThinkingPatch,
  PluginModelOverridePatch,
  ModelsView,
  PushSubscriptionJson,
  RoutineCheck,
  SettingsPatch,
  UsagePricePatch,
  UsageRange,
} from "../../shared/types.ts";
import { CARD_TICKET_PATH, openCardTicket, readCardPage } from "./card-page.ts";
import { MAX_APP_CARD_ACTION_BODY_BYTES, MAX_CARD_ACTION_BODY_BYTES, MAX_CARD_VALUES_BODY_BYTES } from "./cards.ts";
import { answerApproval, answerCard, archiveAssistant, retirePluginCards, createFromDraft, dismissDraft, enableAssistantTopics, saveCardValues, updateAssistant } from "./actions.ts";
import { answerLoginCapture } from "./login-capture.ts";
import { iconUploadExt } from "./app-icon.ts";
import { assertPublicUrl, proxyFeedImage } from "./feed-image-proxy.ts";
import { LRUCache } from "./lru-cache.ts";
import { AppMissingConfigError } from "./app-env.ts";
import { AppSnapshotMismatchError, cachedAppSnapshotDigest, installMarketApp, rollbackMarketApp, updateMarketApp } from "./app-market.ts";
import { startAppPublishJob } from "./app-publish.ts";
import { isGitSourceUrl, OFFICIAL_SOURCE } from "./plugin-sources.ts";
import { offersPlugin } from "./quota.ts";
import { appIconTint, isAppIconPreset, isAppIconTint } from "../../shared/app-icons.ts";import { TopicError } from "./assistant-topics.ts";
import { assistantsUsingFace, spriteForFace } from "./faces.ts";
import { assistantFilesDir } from "./config.ts";
import { newId } from "./ids.ts";
import { claudeStatus } from "./claude-status.ts";
import { NewerBackupVersionError } from "./backup-restore.ts";
import { DesktopHttpError } from "./desktop.ts";
import { desktopAgentSnapshot } from "./desktop-agent-glow.ts";
import { desktopScreenUsers, openDesktopBrowserScreen, parseBrowserOpenUrl } from "./desktop-tools.ts";
import {
  collectStoredDesktopProxySecrets,
  hasForbiddenProxyCredentialKey,
  normalizeDesktopProxyCredentials,
  parseDesktopProxyUrl,
  redactDesktopProxySecrets,
  sanitizeDesktopScreenProxyInfo,
} from "./desktop-proxy.ts";
import { DesktopScreenError, SCREEN_ID_RE, type UpdateDesktopScreenPatch } from "./desktop-screens.ts";
import {
  deleteScreenFile,
  ensureScreenFilesReady,
  formatBytes,
  listScreenFiles,
  multipartRequestLimitBytes,
  normalizeDesktopRelPath,
  openScreenFileDownload,
  sanitizeUploadFilename,
  uploadScreenFileStream,
  type DesktopFileConflictMode,
  type DesktopFileUploadResult,
} from "./desktop-files.ts";
import { listJobFiles, lookupFile, MAX_TEXT_BYTES, saveUploadBuffer } from "./files.ts";
import { allowedWorkspaceDirs, CWD_IMMUTABLE, isWorkspaceCwdChanged, localCwd, PRIMARY_CWD_FORBIDDEN } from "./workspace.ts";
import { pluginSeriesIds } from "./avatar-series-registry.ts";
import type { DesignInput } from "./avatar-design.ts";
import { exportSeriesPlugin, installPluginZipEntries } from "./avatar-series-plugin.ts";
import {
  APP_UPLOAD_ZIP_LIMITS,
  detectUploadZipKind,
  exportAppZip,
  installLocalApp,
  removeStagedAppUpload,
  stagedAppIconFile,
  stageAppUpload,
} from "./app-zip.ts";
import { readZip } from "./zip.ts";
import { avatarSeriesDirName, canGenerateAvatars, getAvatarSeries } from "../../shared/avatar-series.ts";
import { thumbnail } from "./thumbs.ts";
import { pluginToolName } from "./plugin-host.ts";
import { completePluginOAuth, disconnectPluginOAuth, handBackPluginOAuth, pendingPluginOAuthId, startPluginOAuth } from "./plugin-oauth.ts";
import type { PluginPatch } from "../../shared/types.ts";
import { imageConfigured, imageKey } from "./image.ts";
import { parseSprite } from "../../shared/sprites.ts";
import { embeddingKey } from "./embedding.ts";
import { failureReason } from "./failure-reason.ts";
import { checkDisk, QuotaError, requireOwnKeys } from "./quota.ts";
import { givenSearch } from "./search.ts";
import { groupDefaultModelPick, groupModelPick } from "./models.ts";
import { groupNodeOf, nodeOf, resolveCwd, resolveReplyMode } from "./ownership.ts";
import { CHANNEL_HOOK_PATH } from "./channels/manager.ts";
import { builtProgram } from "./computers/program.ts";
import { registerMultiUserRoutes } from "./auth/multi-user.ts";
import { COMPUTER_PAIR_PATH, registerComputerRoutes } from "./computers/routes.ts";
import { registerChannelRoutes } from "./channels/routes.ts";
import { deleteTopicRule, hiddenRules as topicHiddenRules, resetTopicRule, setTopicRule } from "./topic-config.ts";
import { sessionToken, validCookie } from "./auth/cookie.ts";
import { isOpenSingleAuthPath, singleAuthRoutes } from "./auth/single.ts";
import { assertCodeHere, forwardedPrefix, requestOrigin } from "./apps.ts";
import { webhookError } from "./webhooks.ts";
import { redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { replyPlainText } from "simple-intelligent-ui";
import type { WebhookInput, WebhookPatch } from "../../shared/webhooks.ts";
import { WEBHOOK_MAX_BODY_BYTES, WEBHOOK_PATH_PREFIX } from "../../shared/webhooks.ts";
import type { HobRuntime } from "./runtime.ts";
import { readSecrets } from "./secrets.ts";
import {
  applySettingsPatch,
  deleteDesktopProxyPreset,
  requireHost,
  SettingsActionError,
  testBackupConnection,
  testDesktopConnection,
  testEmbeddingSettings,
  testImageSettings,
  testProviderSetting,
  testSearchProvider,
  updateBackupSettings,
  updateClaudeSettings,
  updateDesktopSettings,
  upsertDesktopProxyPreset,
  updateEmbeddingSettings,
  updateGlobalRules,
  updateImageSettings,
  updateMemoryProviderSetting,
  updateModelThinking,
  updateProviderSetting,
  updateSearchSettings,
  updateUsagePrice,
  type SettingsAreaContext,
} from "./settings-areas.ts";
import { inspectOpenAISearchStatus } from "./openai-search.ts";
import { archiveSkill, groupSkillsDir, listAssistantSkills, listSkills, rollbackAssistantSkill, rollbackSkill, setAssistantSkillEnabled, setSkillEnabled } from "./assistant-skills.ts";
import { generalSkillsDir, importSkills, listImportSkills, skillViews, visibleSkills } from "./skills.ts";
import { deleteSkill } from "./delete-skill.ts";
import type { SkillImportSource } from "../../shared/skills.ts";
import { searchHistory } from "./history.ts";
import { readLoginAuto, removeLoginAuto } from "./login-auto.ts";
import {
  deletePassword,
  exportPasswordsCsv,
  getPasswordCode,
  getPasswordSecret,
  importPasswords,
  importPasswordsFromPlugin,
  listPasswords,
  MAX_IMPORT_ROWS,
  restorePassword,
  savePassword,
} from "./passwords.ts";
import { credentialUriText, normalizeCredentialUris } from "./uri-match.ts";
import {
  formatConversationMarkdown,
  itemsToExportMessages,
  safeExportFilename,
} from "../../shared/export-markdown.ts";
import { readInside, streamChecked } from "./sandbox/workspace.ts";
import { sandboxFor } from "./sandbox/index.ts";

const JOB_STATUSES: JobStatus[] = ["queued", "running", "waiting", "done", "stuck", "failed", "stopped"];
/** 头像图片的路径：目录名是系列 id 里的「/」换成「__」（插件 id 允许大写、下划线），文件名只认安全字符，不许带路径。 */
const AVATAR_SERIES_ID = /^[A-Za-z0-9_-]+$/;
const AVATAR_FILE = /^[A-Za-z0-9-]+\.(?:webp|png|jpe?g)$/
/** 插件里头像系列的图片：avatars/<系列 id>/<文件>，每段都是安全名字。 */
const PLUGIN_AVATAR_FILE = /^avatars\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(?:webp|png|jpe?g)$/

/**
 * 请求的 Origin 不是 Hob 自己的（Host，或反代带的 X-Forwarded-Host）就是跨源。没有 Origin 的（非浏览器请求）不管。
 * 浏览器里的应用页面、别的网站发来的改动请求和 WebSocket 握手都会被它挡住；GET 读不到响应，不用管。
 */
export function crossOrigin(origin: string | undefined, hosts: (string | undefined)[]): boolean {
  if (!origin) return false;
  let host: string;
  try { host = new URL(origin).host; } catch { return true; }
  return !hosts.some((value) => value?.split(",")[0]?.trim() === host);
}

/** Authorization: Bearer <secret> 或直接给 x-webhook-secret 的值，取出来。 */
function bearerOf(value: string | undefined): string {
  if (!value) return "";
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return (match?.[1] ?? value).trim();
}

/** 逐块流式读取请求正文，超过 maxBytes 立即取消流并抛 413；流读取异常抛 400，不静默当空正文。 */
async function readLimitedBody(req: Request, maxBytes: number): Promise<Buffer> {
  const body = req.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw webhookError(413, `正文超过 ${maxBytes} 字节`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if ((error as { status?: number })?.status === 413) throw error;
    await reader.cancel().catch(() => {});
    throw webhookError(400, "读取请求正文失败");
  } finally {
    reader.releaseLock();
  }
}

/**
 * 边读边控量解析 multipart/form-data 请求：无论有无 Content-Length，
 * 累计字节一旦超过 maxBytes 立即取消底层流并抛 413，绝不误吞为 400 或无界缓冲。
 */
async function readBoundedMultipartFormData(
  req: Request,
  contentType: string,
  maxBytes: number,
): Promise<FormData> {
  const source = req.body;
  if (!source) {
    throw new DesktopScreenError(400, "bad_multipart", "上传表单格式无效。");
  }
  const reader = source.getReader();
  let released = false;
  let doneReading = false;
  let readBytes = 0;
  let limitError: DesktopScreenError | undefined;
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };
  const cancelSource = async (reason?: unknown) => {
    try {
      await reader.cancel(reason);
    } catch {
      // 忽略底层流已关闭或重复取消异常
    } finally {
      release();
    }
  };

  const limited = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            doneReading = true;
            controller.close();
            release();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          readBytes += value.byteLength;
          if (readBytes > maxBytes) {
            limitError = new DesktopScreenError(
              413,
              "file_too_large",
              `表单上传总大小超过单次上传上限（${formatBytes(maxBytes)}），大批量文件请按单个文件顺序提交。`,
            );
            await cancelSource(limitError);
            controller.error(limitError);
            return;
          }
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        await cancelSource(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await cancelSource(reason);
    },
  });

  try {
    return await new Response(limited, { headers: { "content-type": contentType } }).formData();
  } catch (error) {
    if (!doneReading) {
      await cancelSource(limitError ?? error);
    }
    if (limitError) throw limitError;
    if (req.signal.aborted) throw error;
    throw new DesktopScreenError(400, "bad_multipart", "上传表单格式无效。");
  }
}

/** 插件和市场的图标：地址里没有版本号，一天内用本地的，过了再问。 */
const ICON_CACHE = "private, max-age=86400, stale-while-revalidate=604800";

/** 网页文件能在浏览器里放多久：文件名带哈希的不会变；网页入口和脚本每次都问；其余的图片、字体放一天。 */
function webFileCache(path: string, c: Context<any>): void {
  c.header("cache-control", c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : /\.(html|js|mjs|webmanifest)$/.test(path) ? "no-cache" : "public, max-age=86400");
}

/** 网页本身：和登录、和是哪个用户都无关。 */
export function serveWeb(app: Hono, webDir: string): void {
  let staticRoot: ReturnType<typeof serveStatic<any>> | undefined;
  const hasBuiltWeb = async () => {
    const indexFile = join(webDir, "index.html");
    if (existsSync(indexFile)) return true;
    // 首次从真实目录切换成软链接的极短间隙，等一次目录切好
    if (existsSync(join(dirname(webDir), "web-releases"))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return existsSync(indexFile);
    }
    return false;
  };
  const rootServe = () => (staticRoot ??= serveStatic<any>({ root: webDir, onFound: webFileCache }));
  // 要接入的电脑来下载连接程序，不用登录：只有这一个固定的文件，里面是公开的源码。每次都来问有没有变，中间的缓存不会给出旧版
  app.get("/connect.mjs", (c) => {
    const program = builtProgram(join(webDir, "connect.mjs"));
    if (!program) return c.text("这台 Hob 还没有构建，没有可以下载的连接程序。请先在 Hob 所在的目录执行 npm run build。\n", 404);
    const headers = { etag: `"${program.sha256}"`, "cache-control": "no-cache" };
    if (c.req.header("if-none-match")?.includes(program.sha256)) return c.body(null, 304, headers);
    return c.body(readFileSync(program.path), 200, { ...headers, "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" });
  });
  // iOS 添加到主屏幕时还会去根目录要 /apple-touch-icon(-180x180)(-precomposed).png，一律给同一张
  app.get("/:icon{apple-touch-icon.*\\.png}", async (c, next) => {
    if (!(await hasBuiltWeb())) return next();
    return serveStatic({ path: join(webDir, "icons/apple-touch-icon-180.png"), onFound: webFileCache })(c, next);
  });
  app.use("*", async (c, next) => {
    if (!(await hasBuiltWeb())) return next();
    return rootServe()(c, next);
  });
  // 已打开的旧页面按需加载的旧 chunk：当前版本找不到时，从最近保留的 web-releases 目录里找
  app.get("/assets/*", async (c, next) => {
    const found = findReleaseAsset(webDir, c.req.path);
    if (!found) return next();
    return serveStatic({ path: found, onFound: webFileCache })(c, next);
  });
  // 带扩展名的路径找不到就是 404：/favicon.ico、/apple-touch-icon.png 这类请求拿到网页会被当成坏图标
  app.get("*", async (c, next) => {
    if (!(await hasBuiltWeb())) return next();
    return /\.[a-z0-9]+$/i.test(c.req.path) ? c.notFound() : next();
  });
  app.get("*", async (c, next) => {
    if (!(await hasBuiltWeb())) return next();
    return serveStatic({ path: join(webDir, "index.html"), onFound: webFileCache })(c, next);
  });
}

export function createApp(runtime: HobRuntime, options: { webDir?: string; home: string; shutdownSignal?: AbortSignal }): Hono {
  const { store, bus, router, jobs, routines } = runtime;
  const settingsCtx: SettingsAreaContext = { runtime, home: options.home, releaseSessions: () => router.releaseSessions() };
  const settingsErr = (c: Context, error: unknown, fallback = 400) => {
    const status = error instanceof SettingsActionError ? error.status : fallback;
    const code = error instanceof SettingsActionError ? error.code : undefined;
    return c.json({ error: sanitizeErrorSummary(error, { fallback: "操作失败，请稍后重试。" }), ...(code ? { code } : {}) }, status as 400);
  };
  const app = new Hono();
  // 动态卡片外链图的内存代理缓存：最多 200 张、单图超 2MB 不缓存（在 feed-image-proxy 里判断），重启即清，不写磁盘
  const feedImageCache = new LRUCache<string, { body: Uint8Array; contentType?: string }>(200);
  app.use("*", (_c, next) => runInUserContext(runtime.context, next));
  app.use("*", async (c, next) => {
    await next();
    if (c.res.status < 400 || !c.res.headers.get("content-type")?.includes("application/json")) return;
    const body = await c.res.clone().json().catch(() => undefined) as { error?: unknown } | undefined;
    if (!body || typeof body.error !== "string") return;
    const localized = new Response(JSON.stringify({ ...body, error: userError(body.error) }), { status: c.res.status, headers: c.res.headers });
    localized.headers.delete("content-length");
    c.res = localized;
  });
  // ponytail: 每次取文件都扫一遍 job.json（几十上百个），慢了再缓存
  const workDirs = () => [...new Set([...store.jobs().flatMap((job) => (localCwd(job.cwd) ?? [])), ...allowedWorkspaceDirs(store)])];

  // 管理接口跟随本次请求的外部地址。固定公网地址与助手工具在同一处处理。
  const webhookBase = (c: Context): string => {
    const origin = requestOrigin(c.req.raw);
    const prefix = forwardedPrefix(c.req.header("x-forwarded-prefix"));
    return runtime.webhooks.baseUrl(origin ? `${origin.origin}${prefix}` : `http://${runtime.config.host}:${runtime.config.port}`);
  };
  // 发送方给的去重 id：几个常见的头都认；都没带就让引擎自己生成
  const deliveryIdOf = (c: Context): string | undefined =>
    (c.req.header("idempotency-key") ?? c.req.header("x-webhook-id") ?? c.req.header("x-github-delivery") ?? c.req.header("x-delivery-id"))?.trim() || undefined;

  app.use("/api/*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && crossOrigin(c.req.header("origin"), [c.req.header("x-forwarded-host"), c.req.header("host")])) {
      return c.json({ error: "这个请求来自别的网站，Hob 不接受" }, 403);
    }
    if (isOpenSingleAuthPath(c.req.path)) return next();
    // 仅放行入站 POST /api/webhooks/in/:endpointId（不放行非 POST 及 /rotate、/test 等管理路径）
    if (
      c.req.method === "POST" &&
      /^\/api\/webhooks\/in\/[^/]+$/.test(c.req.path) &&
      c.req.path !== `${WEBHOOK_PATH_PREFIX}/rotate` &&
      c.req.path !== `${WEBHOOK_PATH_PREFIX}/test`
    ) return next();
    if (c.req.path.startsWith(CARD_TICKET_PATH) || c.req.path.startsWith(CHANNEL_HOOK_PATH)) return next();
    if (c.req.method === "POST" && c.req.path === COMPUTER_PAIR_PATH) return next();
    if (!validCookie(runtime.config, sessionToken(c.req.header("cookie"), c.req.header("authorization")))) return handBackPluginOAuth(c.req.raw) ?? c.json({ error: "未登录" }, 401);
    return next();
  });

  singleAuthRoutes(app, runtime, options.home);

  app.get("/api/bootstrap", (c) => {
    const version = options.webDir ? readWebVersion(options.webDir) : undefined;
    return c.json({ ...router.bootstrap(), ...(version ? { webVersion: version } : {}) });
  });

  app.get("/api/history/search", async (c) => {
    const query = c.req.query("query")?.trim() ?? "";
    if (!query) return c.json({ error: "搜索文字不能为空" }, 400);
    try { return c.json(await searchHistory(store, { query })); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 500); }
  });

  app.get("/api/stars", (c) => {
    const kind = c.req.query("kind");
    const id = c.req.query("id");
    let stars = store.stars();
    if (kind && id) stars = stars.filter((star) => star.conversation.kind === kind && star.conversation.id === id);
    return c.json({ stars: stars.sort((a, b) => b.starredAt.localeCompare(a.starredAt)) });
  });
  app.post("/api/stars", async (c) => {
    const body = await c.req.json().catch(() => null) as import("../../shared/types.ts").StarRequest | null;
    const ref = body?.conversation;
    if (!ref || (ref.kind !== "assistant" && ref.kind !== "group" && ref.kind !== "topic" && ref.kind !== "feed") || typeof ref.id !== "string" || !ref.id || typeof body?.itemId !== "string" || !body.itemId) return c.json({ error: "对话或消息无效" }, 400);
    // 动态的收藏：会话 kind 是 feed，id 是发这条的助手；正文从动态里取
    if (ref.kind === "feed") {
      const post = runtime.feed.starOf(body.itemId);
      if (!post || post.assistantId !== ref.id) return c.json({ error: "这条动态已不在" }, 404);
      const star = store.saveStar({ conversation: ref, itemId: body.itemId, speaker: post.assistantId, at: post.at, starredAt: new Date().toISOString(), text: post.text });
      bus.emit({ type: "stars" });
      bus.emit({ type: "feed" });
      return c.json({ star });
    }
    const assistantTopic = ref.kind === "topic" ? store.assistantTopicById(ref.id) : undefined;
    if (ref.kind === "assistant" ? !store.assistant(ref.id) : ref.kind === "group" ? !store.group(ref.id) : !assistantTopic) return c.json({ error: "对话不存在" }, 404);
    let before: string | undefined;
    let item: import("../../shared/types.ts").Item | import("../../shared/types.ts").GroupItem | undefined;
    do {
      const page = ref.kind === "assistant"
        ? router.items(ref.id, { before, limit: 200 })
        : ref.kind === "topic"
          ? router.items(assistantTopic!.assistantId, { before, limit: 200 }, { topicId: assistantTopic!.id })
          : runtime.groups.items(ref.id, { before, limit: 200 });
      item = page.items.find((entry) => entry.id === body.itemId);
      before = page.hasMore ? page.items[0]?.id : undefined;
    } while (!item && before);
    if (!item || (item.kind !== "user" && item.kind !== "assistant") || !item.text.trim() || (item.kind === "assistant" && item.streaming)) return c.json({ error: "原消息已不在，或不能收藏" }, 404);
    const speaker = "speaker" in item ? String(item.speaker) : item.kind === "user" ? "user" : assistantTopic ? assistantTopic.assistantId : ref.id;
    // 助手回复里写的卡片换成文字：收藏的是用户看得到的内容
    const star = store.saveStar({ conversation: ref, itemId: item.id, speaker, at: item.at, starredAt: new Date().toISOString(), text: item.kind === "assistant" ? replyPlainText(item.text) : item.text });
    bus.emit({ type: "stars" });
    return c.json({ star });
  });
  app.delete("/api/stars", async (c) => {
    const body = await c.req.json().catch(() => null) as import("../../shared/types.ts").StarRequest | null;
    const ref = body?.conversation;
    if (!ref || (ref.kind !== "assistant" && ref.kind !== "group" && ref.kind !== "topic" && ref.kind !== "feed") || typeof ref.id !== "string" || !ref.id || typeof body?.itemId !== "string") return c.json({ error: "对话或消息无效" }, 400);
    store.deleteStar(ref, body.itemId);
    bus.emit({ type: "stars" });
    if (ref.kind === "feed") bus.emit({ type: "feed" });
    return c.json({ ok: true });
  });

  // 首页动态：新的在前；标「不感兴趣」或撤销；看过（点「聊聊」时带 chat: true）
  app.get("/api/feed", (c) => c.json({ posts: runtime.feed.posts() }));
  // 动态卡片外链图代理：浏览器直接拉微博/微信等源站图会被防盗链 403 或混合内容拦截，统一走这里
  app.get("/api/feed/image", async (c) => {
    const raw = c.req.query("url");
    if (!raw) return c.json({ error: "缺 url 参数" }, 400);
    const target = await assertPublicUrl(raw);
    if ("error" in target) return c.json({ error: target.error }, 400);
    const result = await proxyFeedImage(target.url, feedImageCache);
    if (!result.ok) {
      if (result.status >= 400 && result.status < 500 && result.error.includes("内网")) return c.json({ error: result.error }, 400);
      return c.json({ error: result.error }, result.status === 504 || result.status === 502 || result.status === 415 ? result.status as 502 : 502);
    }
    return c.body(result.body as unknown as ArrayBuffer, 200, {
      ...(result.contentType ? { "content-type": result.contentType } : {}),
      "cache-control": "private, max-age=86400",
    });
  });
  app.get("/api/feed/:id/cover", async (c) => {
    const cover = await runtime.feed.cover(c.req.param("id"));
    if (!cover) return c.json({ error: "没有取到这张图片" }, 404);
    return c.body(new Uint8Array(cover.data), 200, { "x-content-type-options": "nosniff", "content-type": cover.mime, "cache-control": "private, max-age=604800" });
  });
  // 动态页与右栏「正在关注」：按助手分组列出、取消关注与撤销放回原位
  app.get("/api/feed/watch", (c) => c.json(runtime.feed.watchView()));
  app.delete("/api/feed/watch/:assistantId/:id", (c) => {
    const result = runtime.feed.removeWatchItem(c.req.param("assistantId"), c.req.param("id"));
    if (!result) return c.json({ error: "这条关注已不在" }, 404);
    return c.json(result.view);
  });
  app.post("/api/feed/watch/:assistantId/:id/restore", (c) => {
    const result = runtime.feed.restoreWatchItem(c.req.param("assistantId"), c.req.param("id"));
    if (!result) return c.json({ error: "这条关注已无法撤销" }, 404);
    return c.json(result.view);
  });
  app.post("/api/feed/watch/:assistantId/:id/resume", (c) => {
    const view = runtime.feed.resumeWatchItem(c.req.param("assistantId"), c.req.param("id"));
    if (!view) return c.json({ error: "这条关注已不在" }, 404);
    return c.json(view);
  });
  app.post("/api/feed/:id/reaction", async (c) => {
    const body = await c.req.json().catch(() => null) as { reaction?: unknown } | null;
    const reaction = body?.reaction;
    if (reaction !== "less" && reaction !== "useful" && reaction !== "stop" && reaction !== null) return c.json({ error: "反应只能是 less、useful、stop 或 null" }, 400);
    const target = runtime.feed.record(c.req.param("id"));
    if (reaction && target && (target.kind === "done" ? reaction === "less" : reaction !== "less")) return c.json({ error: "这类动态不支持这个反应" }, 400);
    const post = runtime.feed.setReaction(c.req.param("id"), reaction);
    if (!post) return c.json({ error: "这条动态已不在" }, 404);
    return c.json({ post });
  });
  app.post("/api/feed/:id/seen", async (c) => {
    const body = await c.req.json().catch(() => null) as { chat?: unknown } | null;
    const post = runtime.feed.markSeen(c.req.param("id"), body?.chat === true);
    if (!post) return c.json({ error: "这条动态已不在" }, 404);
    return c.json({ post });
  });

  app.get("/api/rules", (c) => c.json({ rules: store.globalRules() }));
  app.put("/api/rules", async (c) => {
    const body = await c.req.json().catch(() => null) as { rules?: unknown } | null;
    try { return c.json(updateGlobalRules(settingsCtx, body?.rules)); }
    catch (error) { return settingsErr(c, error); }
  });

  // 设置页：整份设置（带 revision）与按节合并的写入（revision 不对 → 409）
  app.get("/api/settings", (c) => c.json(runtime.settings.get()));

  app.put("/api/settings", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; patch?: SettingsPatch };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      return c.json(await applySettingsPatch(settingsCtx, body.revision, body.patch ?? {}));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  app.get("/api/desktop", async (c) => {
    const { managed, ...view } = runtime.desktop.clientView(), state = await runtime.desktop.state();
    return c.json({ ...view, ...(managed ? { managed: { ...managed, ...state } } : {}), ...runtime.desktopScreens.desktopVersionState() });
  });
  app.put("/api/desktop", async (c) => {
    if (runtime.desktop.deployed) return c.json({ error: "云桌面由部署配置，不能在此修改。" }, 403);
    const body = await c.req.json().catch(() => ({})) as { revision?: unknown; url?: unknown; enabled?: unknown; token?: unknown; defaultProxyPresetId?: unknown };
    if (typeof body.revision !== "number" || typeof body.url !== "string" || typeof body.enabled !== "boolean" || (body.token !== undefined && typeof body.token !== "string") || (body.defaultProxyPresetId !== undefined && body.defaultProxyPresetId !== null && typeof body.defaultProxyPresetId !== "string")) return c.json({ error: "云桌面配置无效。" }, 400);
    try {
      const saved = updateDesktopSettings(settingsCtx, {
        revision: body.revision,
        url: body.url,
        enabled: body.enabled,
        ...(body.token !== undefined ? { token: body.token } : {}),
        ...(body.defaultProxyPresetId !== undefined ? { defaultProxyPresetId: body.defaultProxyPresetId } : {}),
      });
      return c.json({ ...saved, ...runtime.desktopScreens.desktopVersionState() });
    } catch (error) {
      return settingsErr(c, error);
    }
  });
  app.get("/api/desktop/proxies", (c) =>
    c.json({
      revision: runtime.settings.get().revision,
      presets: runtime.desktop.proxyPresetViews(),
      ...(runtime.desktop.defaultProxyPresetId() ? { defaultProxyPresetId: runtime.desktop.defaultProxyPresetId() } : {}),
    }));
  app.put("/api/desktop/proxies/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "出口代理预设请求体无效。" }, 400);
    }
    const obj = body as Record<string, unknown>;
    if (obj.revision !== undefined && typeof obj.revision !== "number") {
      return c.json({ error: "revision 须为数字。" }, 400);
    }
    if ("proxyUrl" in obj || "url" in obj) {
      return c.json({ error: "请使用 protocol、host、port 与可选 username/password 字段，不要传完整 proxyUrl。" }, 400);
    }
    try {
      const result = upsertDesktopProxyPreset(settingsCtx, {
        id,
        name: obj.name,
        protocol: obj.protocol,
        host: obj.host,
        port: obj.port,
        ...(obj.hasAuth !== undefined ? { hasAuth: obj.hasAuth } : {}),
        ...(obj.username !== undefined ? { username: obj.username } : {}),
        ...(obj.password !== undefined ? { password: obj.password } : {}),
        ...(obj.clearCredentials !== undefined ? { clearCredentials: obj.clearCredentials } : {}),
        ...(obj.defaultTimezone !== undefined ? { defaultTimezone: obj.defaultTimezone } : {}),
        ...(obj.defaultLang !== undefined ? { defaultLang: obj.defaultLang } : {}),
        ...(typeof obj.revision === "number" ? { revision: obj.revision } : {}),
      });
      return c.json(result);
    } catch (error) {
      return settingsErr(c, error);
    }
  });
  app.delete("/api/desktop/proxies/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({})) as { force?: unknown };
    const queryForce = c.req.query("force");
    const force = queryForce === "1" || queryForce === "true" || body?.force === true;
    try {
      const result = deleteDesktopProxyPreset(settingsCtx, id, { force });
      return c.json({ ok: true, ...result });
    } catch (error) {
      return settingsErr(c, error);
    }
  });
  const validScreen = (id: string) => Boolean(runtime.desktopScreens.resolve(id));
  const desktopErr = (c: Context, error: unknown, fallback: 400 | 404 | 409 | 502 = 502) => {
    if (error instanceof DesktopScreenError) {
      return c.json({ error: error.message, code: error.code }, error.status as 400);
    }
    if (error instanceof DesktopHttpError) {
      const passthrough = [400, 403, 404, 409, 429, 503].includes(error.status);
      const status = passthrough ? error.status : fallback;
      return c.json(
        { error: error.detail || error.message, ...(error.code ? { code: error.code } : {}) },
        status as 400,
      );
    }
    return c.json({ error: error instanceof Error ? error.message : String(error) }, fallback as 400);
  };
  const desktopFilesErr = (c: Context, error: unknown, fallback: 400 | 404 | 409 | 502 = 502) => {
    if (error instanceof DesktopScreenError) {
      const headers = error.status === 413 || error.status === 507 ? { connection: "close" } : undefined;
      return c.json({ error: error.message, code: error.code }, error.status as 400, headers);
    }
    if (error instanceof DesktopHttpError) {
      const passthrough = [400, 403, 404, 409, 413, 429, 507].includes(error.status);
      const status = passthrough ? error.status : fallback;
      const headers = status === 413 || status === 507 ? { connection: "close" } : undefined;
      return c.json({ error: error.detail || error.message, ...(error.code ? { code: error.code } : {}) }, status as 400, headers);
    }
    return c.json({ error: error instanceof Error ? error.message : String(error) }, fallback as 400);
  };
  const decodeHeaderFilename = (raw: string): string => {
    if (!raw.includes("%")) return raw;
    try { return decodeURIComponent(raw); } catch { return raw; }
  };
  const pickNonEmpty = (...candidates: Array<string | undefined>): string | undefined => {
    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }
    return undefined;
  };
  const filenameFromDisposition = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const extMatch = /(?:^|[;\s])filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/i.exec(raw);
    const extVal = extMatch?.[1] ? decodeHeaderFilename(extMatch[1]).trim() : "";
    if (extVal) return extVal;
    const quotedMatch = /(?:^|[;\s])filename\s*=\s*"([^"]*)"/i.exec(raw);
    if (quotedMatch) {
      const quotedVal = quotedMatch[1]?.trim() ?? "";
      return quotedVal || undefined;
    }
    const bareMatch = /(?:^|[;\s])filename\s*=\s*([^";\s]+)/i.exec(raw);
    const bareVal = bareMatch?.[1]?.trim() ?? "";
    return bareVal || undefined;
  };
  app.get("/api/desktop/screens", (c) => {
    const maxScreens = runtime.desktopScreens.maxScreens();
    const capabilities = runtime.desktopScreens.capabilities();
    return c.json({
      screens: runtime.desktopEvents.screens,
      profiles: Object.fromEntries(runtime.store.assistants().map((assistant) => [assistant.id, runtime.desktopScreens.primaryScreenId(assistant.id)])),
      catalog: runtime.desktopScreens.catalog(),
      agentActivity: desktopAgentSnapshot(runtime),
      users: desktopScreenUsers(runtime),
      connected: runtime.desktopEvents.reachable,
      ...(maxScreens !== undefined ? { maxScreens } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
    });
  });
  app.post("/api/desktop/screens/:id/start", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    if (!validScreen(id)) return c.json({ error: "屏幕不存在。" }, 404);
    try { await runtime.desktopScreens.ensureScreenReady(id, "screen"); return c.json({ ok: true }); }
    catch (error) { return desktopErr(c, error, 502); }
  });
  const readJsonObject = async (c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> => {
    const parsed = await c.req.json().catch(() => null);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  };
  app.patch("/api/desktop/screens/:id", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const parsed = await c.req.json().catch(() => null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "请求体须为 JSON 对象。" }, 400);
    }
    const body = parsed as Record<string, unknown>;
    if ("isolated" in body || "loginIsolation" in body || "ephemeral" in body || "kind" in body || "assistantId" in body) {
      return c.json({ error: "屏幕类型、归属和登录隔离方式创建后不可修改。" }, 400);
    }
    if ("proxyUrl" in body || "proxy_url" in body) {
      return c.json({ error: "不支持直接传 proxyUrl；请使用 proxyPresetId 或结构化 proxy 字段。" }, 400);
    }

    const patch: UpdateDesktopScreenPatch = {};
    let hasAnyField = false;

    if ("name" in body && body.name !== undefined) {
      if (typeof body.name !== "string") return c.json({ error: "name 须为字符串。" }, 400);
      patch.name = body.name;
      hasAnyField = true;
    }
    if ("purpose" in body && body.purpose !== undefined) {
      if (body.purpose !== null && typeof body.purpose !== "string") return c.json({ error: "purpose 须为字符串或 null。" }, 400);
      patch.purpose = body.purpose;
      hasAnyField = true;
    }
    if ("timezone" in body && body.timezone !== undefined) {
      if (body.timezone !== null && typeof body.timezone !== "string") return c.json({ error: "timezone 须为字符串或 null。" }, 400);
      patch.timezone = body.timezone;
      hasAnyField = true;
    }
    if ("lang" in body && body.lang !== undefined) {
      if (body.lang !== null && typeof body.lang !== "string") return c.json({ error: "lang 须为字符串或 null。" }, 400);
      patch.lang = body.lang;
      hasAnyField = true;
    }
    const rawPreset = "proxyPresetId" in body ? body.proxyPresetId : ("proxy_preset" in body ? body.proxy_preset : undefined);
    if (rawPreset !== undefined) {
      if (rawPreset !== null && typeof rawPreset !== "string") return c.json({ error: "proxyPresetId 须为字符串或 null。" }, 400);
      patch.proxyPresetId = rawPreset;
      hasAnyField = true;
    }
    if ("proxy" in body && body.proxy !== undefined) {
      hasAnyField = true;
      if (body.proxy === null) {
        patch.proxy = null;
      } else if (typeof body.proxy === "string") {
        try {
          patch.proxy = parseDesktopProxyUrl(body.proxy, { allowCredentials: false }).info;
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
      } else if (typeof body.proxy === "object" && !Array.isArray(body.proxy)) {
        const pObj = body.proxy as Record<string, unknown>;
        if ("proxyUrl" in pObj || "url" in pObj) {
          return c.json({ error: "proxy 对象不支持 proxyUrl/url 字段，请分字段填写 protocol、host、port。" }, 400);
        }
        const clearCreds = pObj.clearCredentials === true;
        if (pObj.clearCredentials !== undefined && typeof pObj.clearCredentials !== "boolean") {
          return c.json({ error: "clearCredentials 须为布尔值。" }, 400);
        }
        const hasCredInput = pObj.username !== undefined || pObj.password !== undefined;
        if (
          (pObj.username !== undefined && typeof pObj.username !== "string")
          || (pObj.password !== undefined && typeof pObj.password !== "string")
        ) {
          return c.json({ error: "代理用户名和密码须为字符串。" }, 400);
        }
        if (clearCreds && hasCredInput) {
          return c.json({ error: "不能同时清除凭据并传入新的用户名或密码。" }, 400);
        }
        let creds: { username: string; password: string } | null | undefined;
        if (clearCreds) {
          creds = null;
        } else if (hasCredInput) {
          const u = typeof pObj.username === "string" ? pObj.username.trim() : "";
          const p = typeof pObj.password === "string" ? pObj.password : "";
          if (u || p) {
            try {
              creds = normalizeDesktopProxyCredentials(pObj.username, pObj.password);
            } catch (error) {
              return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
            }
          }
        }
        if (pObj.hasAuth === false && creds) {
          return c.json({ error: "hasAuth 为 false 时不能同时提供代理用户名或密码。" }, 400);
        }
        const effectiveHasAuth = clearCreds
          ? false
          : creds
            ? true
            : pObj.hasAuth === true;
        try {
          patch.proxy = sanitizeDesktopScreenProxyInfo({
            protocol: pObj.protocol,
            host: pObj.host,
            port: pObj.port,
            hasAuth: effectiveHasAuth,
          });
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        if (creds !== undefined) patch.proxyCredentials = creds;
      } else {
        return c.json({ error: "proxy 须为对象、无认证代理地址或 null。" }, 400);
      }
    } else if (hasForbiddenProxyCredentialKey(body)) {
      return c.json({ error: "代理凭据请放在受保护的代理预设配置或 proxy 对象中。" }, 400);
    }

    if (!hasAnyField) {
      return c.json({ error: "请至少提供一个要更新的字段（name、purpose、proxyPresetId、proxy、timezone、lang）。" }, 400);
    }

    try {
      const result = await runtime.desktopScreens.updateScreen(id, patch);
      return c.json({
        ok: true,
        screen: result.meta,
        envChanged: result.envChanged,
        restarted: result.restarted,
        effectiveTiming: result.effectiveTiming,
        ...(result.restartError ? { restartError: result.restartError } : {}),
      });
    } catch (error) {
      return desktopErr(c, error, 502);
    }
  });
  app.post("/api/desktop/screens/:id/promote", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const parsed = await c.req.json().catch(() => null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "请求体须为 JSON 对象。" }, 400);
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim()) {
      return c.json({ error: "长期屏幕名称须为 1–40 字。" }, 400);
    }
    if (body.purpose !== undefined && body.purpose !== null && typeof body.purpose !== "string") {
      return c.json({ error: "purpose 须为字符串或 null。" }, 400);
    }
    try {
      const screen = await runtime.desktopScreens.promoteScreen(id, {
        name: body.name,
        ...(body.purpose !== undefined ? { purpose: body.purpose as string | null } : {}),
      });
      return c.json({ ok: true, screen });
    } catch (error) {
      return desktopErr(c, error, 502);
    }
  });
  app.put("/api/desktop/screens/:id/keep-running", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const body = await readJsonObject(c);
    if (body.screenId !== undefined && body.screenId !== id) {
      return c.json({ error: "请求体与路径中的屏幕 ID 不一致。", code: "screen_mismatch" }, 400);
    }
    if (typeof body.keepRunning !== "boolean") {
      return c.json({ error: "keepRunning 须为布尔值。", code: "bad_request" }, 400);
    }
    try {
      const result = await runtime.desktopScreens.setScreenKeepRunning(id, body.keepRunning, c.req.raw.signal);
      return c.json(result);
    } catch (error) {
      if (error instanceof DesktopScreenError) {
        return c.json({ error: error.message, code: error.code }, error.status as 400);
      }
      if (error instanceof DesktopHttpError) {
        const status = [400, 403, 404, 409, 429].includes(error.status) ? error.status : 502;
        return c.json({ error: error.detail || error.message, ...(error.code ? { code: error.code } : {}) }, status as 400);
      }
      return desktopErr(c, error, 502);
    }
  });
  app.delete("/api/desktop/screens/:id", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const body = await readJsonObject(c);
    const queryClient = c.req.query("client");
    const allowReleaseClient = typeof queryClient === "string" && queryClient
      ? queryClient
      : typeof body.client === "string" && body.client
        ? body.client
        : undefined;
    try {
      const result = await runtime.desktopScreens.deleteScreen(id, {
        allowPrimary: false,
        ...(allowReleaseClient ? { allowReleaseClient } : {}),
      });
      return c.json({ ok: true, remoteDeleted: result.remoteDeleted });
    } catch (error) {
      return desktopErr(c, error, 502);
    }
  });
  app.get("/api/desktop/screens/:id/files", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const recursiveRaw = c.req.query("recursive");
    let recursive = false;
    if (recursiveRaw !== undefined && recursiveRaw !== "") {
      if (recursiveRaw === "1" || recursiveRaw === "true") recursive = true;
      else if (recursiveRaw === "0" || recursiveRaw === "false") recursive = false;
      else return c.json({ error: "recursive 参数仅支持 true/false/1/0。" }, 400);
    }
    const limitRaw = c.req.query("limit");
    let limit: number | undefined;
    if (limitRaw !== undefined && limitRaw !== "") {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) return c.json({ error: "limit 须为正整数。" }, 400);
      limit = Number(limitRaw);
    }
    try {
      const result = await listScreenFiles(runtime, id, {
        dir: c.req.query("dir") ?? undefined,
        prefix: c.req.query("prefix") ?? undefined,
        recursive,
        ...(limit !== undefined ? { limit } : {}),
        signal: c.req.raw.signal,
      });
      return c.json(result);
    } catch (error) {
      return desktopFilesErr(c, error, 502);
    }
  });
  app.post("/api/desktop/screens/:id/files/upload", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const conflictRaw = c.req.query("conflict") ?? "rename";
    if (conflictRaw !== "rename" && conflictRaw !== "overwrite" && conflictRaw !== "fail") {
      return c.json({ error: "conflict 参数仅支持 rename、overwrite 或 fail。" }, 400);
    }
    const conflict: DesktopFileConflictMode = conflictRaw;
    const dirRaw = c.req.query("dir");
    let uploadDir = "inbox";
    try {
      if (dirRaw !== undefined && dirRaw.trim() !== "") {
        uploadDir = normalizeDesktopRelPath(id, dirRaw, { allowEmpty: false, stripTrailingSlash: true });
      }
      const { limits } = await ensureScreenFilesReady(runtime, id, c.req.raw.signal);
      const rawContentType = c.req.header("content-type") ?? "";
      const isMultipart = /^multipart\/form-data(?:\s*;|$)/i.test(rawContentType.trim());

      if (isMultipart) {
        const multipartLimit = multipartRequestLimitBytes(limits);
        const rawLength = c.req.header("content-length")?.trim();
        if (rawLength !== undefined && rawLength !== "") {
          if (!/^\d+$/.test(rawLength)) {
            await c.req.raw.body?.cancel().catch(() => {});
            return c.json({ error: "Content-Length 无效。" }, 400);
          }
          const totalBytes = Number(rawLength);
          if (totalBytes > multipartLimit) {
            await c.req.raw.body?.cancel().catch(() => {});
            return c.json(
              {
                error: `表单上传总大小（${formatBytes(totalBytes)}）超过单次上传上限（${formatBytes(multipartLimit)}），大批量文件请按单个文件顺序提交。`,
                code: "file_too_large",
              },
              413,
              { connection: "close" },
            );
          }
        }
        const formData = await readBoundedMultipartFormData(c.req.raw, rawContentType, multipartLimit);
        const files = [...formData.values()].filter((value): value is File => value instanceof File);
        if (!files.length) return c.json({ error: "没有收到文件。" }, 400);
        for (const file of files) {
          if (file.size > limits.maxFileBytes) {
            return c.json(
              {
                error: `文件「${file.name}」过大（${formatBytes(file.size)}），超过云桌面单文件上限（${formatBytes(limits.maxFileBytes)}）。`,
                code: "file_too_large",
              },
              413,
              { connection: "close" },
            );
          }
        }
        const uploaded: DesktopFileUploadResult[] = [];
        for (const file of files) {
          const safeName = sanitizeUploadFilename(file.name);
          const result = await uploadScreenFileStream(
            runtime,
            id,
            `${uploadDir}/${safeName}`,
            file.size === 0 ? new Uint8Array(0) : (file.stream() as unknown as ReadableStream<Uint8Array>),
            {
              conflict,
              contentLength: file.size,
              contentType: file.type || "application/octet-stream",
              signal: c.req.raw.signal,
            },
          );
          uploaded.push(result);
        }
        return c.json({ ...uploaded[0]!, file: uploaded[0]!, files: uploaded }, 201);
      }

      const rawFilename = pickNonEmpty(
        c.req.query("filename"),
        c.req.query("name"),
        c.req.header("x-file-name") ? decodeHeaderFilename(c.req.header("x-file-name")!) : undefined,
        c.req.header("x-filename") ? decodeHeaderFilename(c.req.header("x-filename")!) : undefined,
        filenameFromDisposition(c.req.header("content-disposition")),
      );
      if (!rawFilename) {
        await c.req.raw.body?.cancel().catch(() => {});
        return c.json({ error: "缺少文件名（请通过 filename 查询参数或 X-File-Name 请求头传入）。" }, 400);
      }
      const rawLength = c.req.header("content-length")?.trim();
      let parsedLength: number | undefined;
      if (rawLength !== undefined && rawLength !== "") {
        if (!/^\d+$/.test(rawLength)) {
          await c.req.raw.body?.cancel().catch(() => {});
          return c.json({ error: "Content-Length 无效。" }, 400);
        }
        parsedLength = Number(rawLength);
        if (parsedLength > limits.maxFileBytes) {
          await c.req.raw.body?.cancel().catch(() => {});
          return c.json(
            {
              error: `上传文件过大（${formatBytes(parsedLength)}），超过云桌面单文件上限（${formatBytes(limits.maxFileBytes)}）。`,
              code: "file_too_large",
            },
            413,
            { connection: "close" },
          );
        }
      }
      const safeName = sanitizeUploadFilename(rawFilename);
      const uploaded = await uploadScreenFileStream(
        runtime,
        id,
        `${uploadDir}/${safeName}`,
        c.req.raw.body,
        {
          conflict,
          ...(parsedLength !== undefined ? { contentLength: parsedLength } : {}),
          contentType: c.req.header("content-type") || "application/octet-stream",
          signal: c.req.raw.signal,
        },
      );
      return c.json({ ...uploaded, file: uploaded, files: [uploaded] }, 201);
    } catch (error) {
      return desktopFilesErr(c, error, 502);
    }
  });
  app.get("/api/desktop/screens/:id/files/download", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const rawPath = c.req.query("path");
    if (!rawPath || !rawPath.trim()) return c.json({ error: "缺少 path 参数。" }, 400);
    try {
      const download = await openScreenFileDownload(runtime, id, rawPath, { signal: c.req.raw.signal });
      const headers: Record<string, string> = {
        "content-type": download.contentType,
        "content-disposition": download.contentDisposition,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        "x-desktop-path": download.desktopPathHeader,
      };
      if (download.contentLength !== undefined) {
        headers["content-length"] = download.contentLength;
      }
      return new Response(download.response.body, { status: 200, headers });
    } catch (error) {
      return desktopFilesErr(c, error, 502);
    }
  });
  app.delete("/api/desktop/screens/:id/files", async (c) => {
    const id = c.req.param("id");
    if (!SCREEN_ID_RE.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    const rawPath = c.req.query("path");
    if (!rawPath || !rawPath.trim()) return c.json({ error: "缺少 path 参数。" }, 400);
    try {
      const result = await deleteScreenFile(runtime, id, rawPath, { signal: c.req.raw.signal });
      return c.json(result);
    } catch (error) {
      return desktopFilesErr(c, error, 502);
    }
  });
  app.get("/api/desktop/control", (c) => {
    const screen = c.req.query("screen") ?? "hob";
    if (!validScreen(screen)) return c.json({ error: "屏幕不存在。" }, 404);
    return c.json(runtime.desktopControl.state(c.req.query("client") ?? "", screen));
  });
  app.post("/api/desktop/control", async (c) => {
    const body = await readJsonObject(c);
    const client = typeof body.client === "string" ? body.client : "";
    const action = typeof body.action === "string" ? body.action : "";
    const screen = typeof body.screen === "string" ? body.screen : "hob";
    if (!validScreen(screen)) return c.json({ error: "屏幕不存在。" }, 404);
    try {
      if (action === "take") {
        runtime.desktopControl.take(client, screen);
      } else if (action === "release") {
        runtime.desktopControl.release(client, screen);
        await runtime.desktop.request(`/api/screens/${encodeURIComponent(screen)}/browser/sync`, { method: "POST" });
      } else throw new Error("操作无效。");
      return c.json(runtime.desktopControl.state(client, screen));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  });
  app.post("/api/desktop/paste", async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.client !== "string" || typeof body.screen !== "string" || !validScreen(body.screen) || typeof body.text !== "string" || !body.text || body.text.includes("\0") || new TextEncoder().encode(body.text).length > 512 * 1024) return c.json({ error: "文字或屏幕无效。" }, 400);
    if (!runtime.desktopControl.state(body.client, body.screen).mine) return c.json({ error: "当前设备没有接管云桌面。" }, 403);
    try {
      await runtime.desktop.request(`/api/screens/${encodeURIComponent(body.screen)}/paste`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: body.text }) });
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 502); }
  });
  // 用户接管时打开同一 profile 的 CDP 浏览器，浏览器和页面在接管期间保持不变。
  app.post("/api/desktop/browser", async (c) => {
    const body = await readJsonObject(c);
    let screenId = "";
    if (typeof body.screen === "string" && body.screen.trim()) {
      const target = body.screen.trim();
      if (!validScreen(target)) return c.json({ error: "屏幕不存在。" }, 404);
      screenId = target;
    } else if (body.screen !== undefined && body.screen !== null && body.screen !== "") {
      return c.json({ error: "屏幕 id 无效。" }, 400);
    } else {
      const id = typeof body.assistantId === "string" ? body.assistantId : "";
      if (!runtime.store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
      screenId = runtime.desktopScreens.primaryScreenId(id);
    }
    let targetUrl: string | undefined;
    if (body.url !== undefined && body.url !== null && body.url !== "") {
      const parsed = parseBrowserOpenUrl(body.url);
      if (!parsed) return c.json({ error: "网址无效，只支持 http:// 或 https://。" }, 400);
      targetUrl = parsed;
    }
    try { await openDesktopBrowserScreen(runtime, screenId, targetUrl); return c.json({ ok: true }); }
    catch (error) { return desktopErr(c, error, 502); }
  });
  app.post("/api/desktop/test", async (c) => c.json(await testDesktopConnection(settingsCtx)));

  // 备份目标能填机器上的任意目录，SSH 也从这台机器连出去：几个人共用的服务器由管理员统一备份
  app.use("/api/backup/*", async (c, next) => {
    try { requireHost(options.home); } catch (error) { return settingsErr(c, error); }
    return next();
  });
  app.get("/api/backup", (c) => c.json(runtime.backup.view()));
  app.put("/api/backup", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<BackupSaveBody>;
    if (typeof body.revision !== "number" || !body.backup || typeof body.backup !== "object") {
      return c.json({ error: "备份配置无效。" }, 400);
    }
    try {
      return c.json(updateBackupSettings(settingsCtx, body as BackupSaveBody));
    } catch (error) {
      return settingsErr(c, error);
    }
  });
  app.post("/api/backup/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { backup?: BackupSettings; secrets?: BackupSaveBody["secrets"] };
    return c.json(await testBackupConnection(settingsCtx, body.backup ? { backup: body.backup, secrets: body.secrets } : undefined));
  });
  app.post("/api/backup/run", async (c) => {
    const res = await runtime.backup.runNow();
    if (res.busy) return c.json({ error: res.error ?? "正在备份" }, 409);
    if (!res.ok) return c.json({ error: res.error ?? "备份失败", view: runtime.backup.view() }, 400);
    return c.json({ ...res, view: runtime.backup.view() });
  });
  app.get("/api/backup/recovery-kit", (c) => {
    const text = runtime.backup.recoveryKitText();
    return c.body(text, 200, {
      "content-type": "text/plain; charset=utf-8",
      "content-disposition": 'attachment; filename="hob-recovery-kit.txt"',
    });
  });
  app.get("/api/backup/archives", async (c) => {
    try {
      return c.json({ archives: await runtime.backup.listArchives() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  app.post("/api/backup/inspect", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { archiveName?: unknown; password?: unknown };
    if (typeof body.archiveName !== "string" || !body.archiveName.trim()) {
      return c.json({ error: "未指定要检查的备份文件。" }, 400);
    }
    try {
      const result = await runtime.backup.inspectArchive(
        body.archiveName.trim(),
        typeof body.password === "string" ? body.password : undefined,
      );
      return c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  app.post("/api/backup/restore", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<BackupRestoreBody>;
    if (typeof body.archiveName !== "string" || !body.archiveName.trim() || !Array.isArray(body.categories)) {
      return c.json({ error: "恢复参数无效。" }, 400);
    }
    try {
      const result = await runtime.backup.stageRestore({
        archiveName: body.archiveName.trim(),
        password: typeof body.password === "string" ? body.password : undefined,
        categories: body.categories,
        confirmNewerVersion: body.confirmNewerVersion === true,
      });
      return c.json(result);
    } catch (error) {
      const status = error instanceof NewerBackupVersionError ? 409 : 400;
      return c.json(
        {
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof NewerBackupVersionError
            ? { newerVersion: true, backupVersion: error.backupVersion, currentVersion: error.currentVersion }
            : {}),
        },
        status,
      );
    }
  });
  app.delete("/api/backup/restore", (c) => {
    const view = runtime.backup.cancelRestore();
    return c.json({ view });
  });

  app.get("/api/skills", async (c) => {
    const memory = runtime.settings.memory();
    const skillsCap = runtime.memory.activeSkillsCapability(memory.provider);
    let loreError: string | undefined;
    if (skillsCap && !skillsCap.getCachedPaths(runtime.pi).length) {
      try { await runtime.pi.discoverExternalSkills(memory.provider); }
      catch (error) { loreError = error instanceof Error ? error.message : String(error); }
    }
    const externalPaths = skillsCap ? skillsCap.getCachedPaths(runtime.pi) : [];
    return c.json({
      skills: skillViews(options.home, runtime.settings.settings.skills?.disabled ?? [], externalPaths, runtime.userHome, skillsCap?.sourceTag ?? "lore"),
      loreActive: Boolean(skillsCap),
      loreUrl: skillsCap ? skillsCap.consoleUrl(options.home) : memory.lore.baseUrl,
      loreError,
    });
  });
  app.get("/api/skills/import/:source", (c) => {
    try { return c.json(listImportSkills(options.home, c.req.param("source") as SkillImportSource, runtime.userHome)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/skills/import/:source", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { ids?: unknown; overwrite?: unknown };
    if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string") || typeof body.overwrite !== "boolean") return c.json({ error: "导入参数无效" }, 400);
    try {
      const result = importSkills(options.home, c.req.param("source") as SkillImportSource, body.ids, body.overwrite, runtime.userHome);
      // 通用技能变了：所有助手看得到的清单都变了
      if (result.imported.length) bus.emit({ type: "skills", assistantId: "hob" });
      return c.json(result);
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  // 设置页删除通用技能：和助手删技能一样移到归档，不直接删掉
  app.delete("/api/skills/:id", (c) => {
    const name = c.req.param("id");
    try {
      archiveSkill(generalSkillsDir(options.home), name);
      bus.emit({ type: "skills", assistantId: "hob" });
      return c.json({ ok: true });
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/skills/:name/rollback", (c) => {
    try {
      const skill = rollbackSkill(generalSkillsDir(options.home), c.req.param("name"));
      bus.emit({ type: "skills", assistantId: "hob" });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  // 一个助手看得到哪些技能：本群、自己、通用和只读技能。
  app.get("/api/skills/visible", (c) => {
    const assistantId = c.req.query("assistantId") ?? "hob";
    if (!store.assistant(assistantId)) return c.json({ error: "助手不存在" }, 404);
    const groupId = c.req.query("groupId");
    const group = groupId ? store.group(groupId) : undefined;
    if (groupId && !group) return c.json({ error: "群不存在" }, 404);
    try { return c.json(visibleSkills(runtime, assistantId, group)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  const pluginView = (id: string) => {
    let view: ReturnType<typeof runtime.plugins.store.view>;
    try { view = runtime.plugins.store.view(id); }
    catch { view = { plugin: { ...runtime.plugins.store.get(id), config: {} }, manifest: {}, config: {}, missing: [], canSleep: false }; }
    if (view.plugin.source !== OFFICIAL_SOURCE && view.plugin.source !== "custom" && view.plugin.source !== "local" && view.plugin.source !== "builtin") {
      const matchedSource = runtime.plugins.store.sources.list().find((s) => s.id === view.plugin.source);
      if (matchedSource) {
        view = { ...view, plugin: { ...view.plugin, sourceName: matchedSource.name } };
      } else if (view.plugin.sourceName === "Hob 官方") {
        view = { ...view, plugin: { ...view.plugin, sourceName: view.plugin.source } };
      }
    }
    const services = runtime.plugins.states(id);
    const appOnly = (tool: { _meta?: unknown }) => {
      const meta = tool._meta && typeof tool._meta === "object" && !Array.isArray(tool._meta) ? tool._meta as Record<string, unknown> : undefined;
      const ui = meta?.ui && typeof meta.ui === "object" && !Array.isArray(meta.ui) ? meta.ui as Record<string, unknown> : undefined;
      const visibility = ui?.visibility;
      return Array.isArray(visibility) && visibility.includes("app") && !visibility.includes("model");
    };
    const credentialRoles = runtime.plugins.credentialRolesForPlugin(id);
    const supportsPasskeys = credentialRoles.includes("list") && runtime.plugins.supportsPasskeys(id);
    const login = runtime.plugins.loginView(id);
    const providers = runtime.providerPlugins.pluginProvidersView(id);
    const hasDeclaredProviders = (() => {
      try { return runtime.plugins.store.providersOf(id).length > 0; } catch { return false; }
    })();
    // 插件声明的头像系列：合格的和没进的都在（没进的带原因）
    const avatarSeries = [
      ...runtime.avatarSeries.list().filter((series) => series.origin?.source === "plugin" && series.origin.pluginId === id).map((series) => ({ id: series.id, name: series.name, errors: [] as string[] })),
      ...runtime.avatarSeries.errorsList().filter((error) => error.source === "plugin" && error.pluginId === id).map((error) => ({ id: error.id, name: error.name ?? error.id, errors: error.errors })),
    ];
    // 钩子的处理程序不列在工具里，列在「自动运行」里（声明了 alsoTool 的两处都列）
    const hookOnly = runtime.plugins.hooks.hookOnlyTools(id);
    const hooks = runtime.plugins.hooks.view(id);
    return {
      ...view,
      credentialRoles,
      ...(supportsPasskeys ? { supportsPasskeys: true } : {}),
      ...(login ? { login } : {}),
      ...(avatarSeries.length ? { avatarSeries } : {}),
      ...(hooks.length ? { hooks } : {}),
      skills: runtime.plugins.store.skills(id),
      autoLogins: readLoginAuto(options.home).filter((entry) => entry.provider === id),
      services: services.map(({ login: _login, ...service }) => ({ ...service, tools: service.tools.filter(tool => !appOnly(tool) && !hookOnly.has(`${service.name}/${tool.name}`)).map(tool => ({ ...tool, toolName: pluginToolName(id, tool.name), enabled: view.plugin.tools[tool.name]?.enabled !== false })) })),
      ...(hasDeclaredProviders ? { providers, providerHost: runtime.providerPlugins.hostStatus() } : {}),
    };
  };
  const pluginError = failureReason;
  /** 插件装了、卸了、更新了：登记表重读一遍；当前用的系列不在了就退回火苗。 */
  const refreshAvatarSeries = () => {
    runtime.avatarSeries.refresh();
    runtime.avatarSeries.ensureCurrent(runtime.settings);
  };
  app.get("/api/plugins", (c) => {
    try { return c.json({ plugins: runtime.plugins.store.list().map(p => pluginView(p.id)), migrationErrors: runtime.plugins.migrationErrors, providerHost: runtime.providerPlugins.hostStatus() }); }
    catch (error) { return c.json({ error: pluginError(error) }, 500); }
  });
  app.get("/api/plugins/provider-host", (c) => c.json(runtime.providerPlugins.hostStatus()));
  app.get("/api/plugins/:id/icon", c => {
    try {
      const icon = runtime.plugins.store.icon(c.req.param("id"), c.req.query("source"));
      if (!icon) return c.notFound();
      return new Response(new Uint8Array(icon.content), { headers: { "Content-Type": icon.type, "X-Content-Type-Options": "nosniff", "Cache-Control": ICON_CACHE } });
    } catch { return c.notFound(); }
  });
  app.get("/api/plugins/:id/logins", async c => {
    try {
      const id = c.req.param("id");
      const service = c.req.query("service");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "list").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码库列表工具");
      const result = await runtime.plugins.callCredential(provider, {});
      const rawLogins = Array.isArray(result.logins) ? result.logins : [];
      const logins = rawLogins.map((login) => {
        if (!login || typeof login !== "object") return login;
        // 列表只给概况：备注里常有恢复码、密保答案这类东西，模型和界面列表都不需要
        const { notes: _notes, ...item } = login as Record<string, unknown>;
        return { ...item, uris: normalizeCredentialUris(item.uris).map(credentialUriText) };
      });
      const folders = [...new Set(logins.map(login => login && typeof login === "object" && typeof login.folder === "string" ? login.folder : "").filter(Boolean))].sort();
      return c.json({ service: provider.service, logins, folders });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/logins/secret", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => null) as { id?: unknown; service?: unknown } | null;
      if (typeof body?.id !== "string" || !body.id) throw new Error("登录 id 无效");
      const service = typeof body.service === "string" ? body.service : undefined;
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "secret").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码读取工具");
      // 通行密钥的私钥只在 Hob 出示通行密钥时经过内存，界面不看它
      const { passkeys: _passkeys, ...secret } = await runtime.plugins.callCredential(provider, { id: body.id });
      c.header("cache-control", "no-store");
      return c.json(secret);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/logins", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => null) as { id?: unknown; service?: unknown; name?: unknown; uris?: unknown; username?: unknown; password?: unknown; folder?: unknown; totp?: unknown; notes?: unknown } | null;
      if (typeof body?.name !== "string" || !Array.isArray(body.uris) || body.uris.some(uri => typeof uri !== "string") || typeof body.username !== "string" || typeof body.password !== "string") throw new Error("登录信息格式无效");
      if (body.id !== undefined && typeof body.id !== "string") throw new Error("登录 id 无效");
      if (body.service !== undefined && typeof body.service !== "string") throw new Error("插件服务无效");
      if (body.folder !== undefined && typeof body.folder !== "string") throw new Error("文件夹无效");
      if (body.totp !== undefined && typeof body.totp !== "string") throw new Error("两步验证密钥无效");
      if (body.notes !== undefined && typeof body.notes !== "string") throw new Error("备注无效");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "save").find(item => !body.service || item.service === body.service);
      if (!provider) throw new Error("这个插件没有可用的密码保存工具");
      const result = await runtime.plugins.callCredential(provider, { ...(body.id ? { id: body.id } : {}), name: body.name, uris: body.uris, username: body.username, password: body.password, ...(body.folder !== undefined ? { folder: body.folder } : {}), ...(body.totp !== undefined ? { totp: body.totp } : {}), ...(body.notes !== undefined ? { notes: body.notes } : {}) });
      return c.json(result);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/logins/:loginId", async c => {
    try {
      const id = c.req.param("id");
      const service = c.req.query("service");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "delete").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码删除工具");
      await runtime.plugins.callCredential(provider, { id: c.req.param("loginId") });
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });

  // 设置 → 密码（自带密码库）：直接读写数据库中的 system/passwords.json
  const parsePasswordInput = (raw: unknown, allowId: boolean): { id?: string; name: string; uris: string[]; username: string; password: string; folder?: string; totp?: string; notes?: string } => {
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!body || typeof body.name !== "string" || !Array.isArray(body.uris) || body.uris.some((uri) => typeof uri !== "string") || typeof body.username !== "string" || typeof body.password !== "string") {
      throw new Error("登录信息格式无效");
    }
    if (allowId && body.id !== undefined && typeof body.id !== "string") throw new Error("登录 id 无效");
    if (body.folder !== undefined && typeof body.folder !== "string") throw new Error("文件夹无效");
    if (body.totp !== undefined && typeof body.totp !== "string") throw new Error("两步验证密钥无效");
    if (body.notes !== undefined && typeof body.notes !== "string") throw new Error("备注无效");
    return {
      ...(allowId && typeof body.id === "string" && body.id ? { id: body.id } : {}),
      name: body.name,
      uris: body.uris as string[],
      username: body.username,
      password: body.password,
      ...(body.folder !== undefined ? { folder: body.folder } : {}),
      ...(body.totp !== undefined ? { totp: body.totp } : {}),
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    };
  };

  app.get("/api/passwords", async (c) => {
    try {
      return c.json(await listPasswords(options.home));
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.get("/api/passwords/export", async (c) => {
    try {
      const csv = await exportPasswordsCsv(options.home);
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="hob-passwords.csv"',
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords", async (c) => {
    try {
      const input = parsePasswordInput(await c.req.json().catch(() => null), true);
      const saved = await savePassword(options.home, input);
      return c.json({ id: saved.id });
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords/import", async (c) => {
    try {
      const body = await c.req.json().catch(() => null) as { rows?: unknown } | null;
      if (!body || !Array.isArray(body.rows)) throw new Error("导入数据格式无效");
      if (body.rows.length > MAX_IMPORT_ROWS) throw new Error(`一次最多导入 ${MAX_IMPORT_ROWS} 条登录`);
      const rows = body.rows.map((row, index) => {
        try {
          return parsePasswordInput(row, false);
        } catch (err) {
          throw new Error(`第 ${index + 1} 条：${err instanceof Error ? err.message : "格式无效"}`);
        }
      });
      return c.json(await importPasswords(options.home, rows));
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords/import/:pluginId", async (c) => {
    try {
      const pluginId = c.req.param("pluginId");
      const result = await importPasswordsFromPlugin(options.home, runtime.plugins, pluginId);
      return c.json(result);
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords/:id/secret", async (c) => {
    try {
      const secret = await getPasswordSecret(options.home, c.req.param("id"));
      c.header("cache-control", "no-store");
      return c.json(secret);
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords/:id/code", async (c) => {
    try {
      const code = await getPasswordCode(options.home, c.req.param("id"));
      c.header("cache-control", "no-store");
      return c.json(code);
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.delete("/api/passwords/:id", async (c) => {
    try {
      const forever = c.req.query("forever") === "1" || c.req.query("forever") === "true";
      await deletePassword(options.home, c.req.param("id"), { forever });
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.post("/api/passwords/:id/restore", async (c) => {
    try {
      await restorePassword(options.home, c.req.param("id"));
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });
  app.get("/api/plugins/catalog", async (c) => {
    try {
      const store = runtime.plugins.store;
      await store.sources.open();
      const installed = store.list();
      const installedApps = runtime.apps.list();
      const sourceList = store.sources.list();
      const sourceById = new Map(sourceList.map((s) => [s.id, s]));
      const apps = store.sources.appCatalog().map((item) => {
        const { path: _path, ...entry } = item;
        let snapshot: string | undefined;
        let snapshotError: string | undefined;
        if (!item.error) {
          try {
            snapshot = cachedAppSnapshotDigest(store.sources, item, item.manifest, { source: sourceById.get(item.source) });
          } catch (error) {
            snapshotError = error instanceof Error ? error.message : String(error);
          }
        }
        const err = item.error ?? snapshotError;
        return {
          ...entry,
          official: entry.source === OFFICIAL_SOURCE,
          installedAssistants: installedApps
            .filter((rec) => rec.source?.appId === entry.id || rec.id === entry.id)
            .map((rec) => rec.assistantId),
          ...(snapshot ? { snapshot } : {}),
          ...(err ? { error: userError(err) } : {}),
        };
      });
      return c.json({
        sources: sourceList.map(source => ({
          ...source,
          git: isGitSourceUrl(source.url),
          official: source.id === OFFICIAL_SOURCE,
          ...(source.error ? { error: userError(source.error) } : {}),
          refreshing: store.sources.isRefreshing(source.id),
        })),
        plugins: store.catalog().filter(p => p.error || offersPlugin(options.home, p.manifest)).map(({ path: _path, ...p }) => ({ ...p, ...(p.error ? { error: userError(p.error) } : {}), installed: installed.some(item => item.id === p.id && item.source === p.source) })),
        apps,
      });
    } catch (error) { return c.json({ error: pluginError(error) }, 500); }
  });
  app.get("/api/market/apps/:id/icon", (c) => {
    try {
      const icon = runtime.plugins.store.sources.appIcon(c.req.param("id"), c.req.query("source"));
      if (!icon) return c.notFound();
      return new Response(new Uint8Array(icon.content), {
        headers: {
          "Content-Type": icon.type,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": ICON_CACHE,
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
      });
    } catch {
      return c.notFound();
    }
  });
  app.post("/api/plugins/sources", async c => {
    const body = await c.req.json().catch(() => null) as { url?: unknown } | null;
    try {
      // 几个人共用的服务器上，插件从哪里来由管理员定
      requireHost(options.home);
      if (typeof body?.url !== "string") throw new Error("插件源地址无效");
      return c.json(await runtime.plugins.store.sources.add(body.url));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/sources/refresh", async c => {
    const sources = runtime.plugins.store.sources;
    // 每个源的失败已记在源上（市场页按源显示），这里不再整体报错
    await Promise.allSettled(sources.list().map(source => sources.refresh(source.id)));
    return c.json({ ok: true });
  });
  app.delete("/api/plugins/sources/:id", c => {
    try { runtime.plugins.store.sources.remove(c.req.param("id")); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/oauth/callback", async c => {
    const state = c.req.query("state"); const code = c.req.query("code");
    if (!state || !code) {
      const message = c.req.query("error_description") ?? c.req.query("error") ?? "OAuth 回调缺少 state 或 code";
      console.error(`插件 OAuth 回调失败：${message}`);
      return c.text(message, 400);
    }
    const pluginId = pendingPluginOAuthId(state, options.home);
    try {
      const result = await completePluginOAuth(state, code, options.home, c.req.query("iss"));
      await runtime.plugins.reload(result.id);
      return c.html('<!doctype html><html><head><meta charset="utf-8"></head><body>授权完成，可以关闭此窗口。<script>window.close()</script></body></html>');
    } catch (error) {
      const message = pluginId ? runtime.plugins.redact(pluginId, pluginError(error)) : pluginError(error);
      console.error(`插件 OAuth 回调失败${pluginId ? `（${pluginId}）` : ""}：${message}`);
      return c.text(message, 400);
    }
  });
  app.post("/api/plugins/custom", async c => {
    const body = await c.req.json().catch(() => ({})) as { id?: unknown; server?: unknown };
    try {
      if (typeof body.id !== "string") throw new Error("缺少插件 id");
      runtime.plugins.store.addCustom(body.id, body.server);
      await runtime.plugins.reload(body.id);
      return c.json(pluginView(body.id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/install", async c => {
    const id = c.req.param("id");
    let staged: string | undefined;
    try {
      const body = await c.req.json().catch(() => ({})) as { source?: string };
      staged = await runtime.plugins.store.prepareProviderDirectory(id, false, body.source);
      await runtime.providerPlugins.installPluginProviders(id, staged);
      runtime.plugins.store.install(id, false, false, body.source, staged);
      refreshAvatarSeries();
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.onPluginStateChanged(id);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
    finally { if (staged) rmSync(staged, { recursive: true, force: true }); }
  });
  // 本地安装：上传一个插件或应用目录打成的 zip（比如别人导出的头像系列或应用）。
  // 插件照旧直接装（只解压、校验，不运行任何东西）；应用先暂存并返回预览，用户确认后才装。
  app.post("/api/plugins/upload", async (c) => {
    try {
      const body = await c.req.parseBody({ all: true });
      const file = Object.values(body).flatMap((value) => (Array.isArray(value) ? value : [value])).find((value) => value instanceof File);
      if (!file) return c.json({ error: t("没有收到文件：要上传一个插件或应用的 zip。") }, 400);
      if (file.size > 20 * 1024 * 1024) return c.json({ error: t("包超过 20 MB。") }, 400);
      const entries = readZip(Buffer.from(await file.arrayBuffer()), APP_UPLOAD_ZIP_LIMITS);
      const kind = detectUploadZipKind(entries);
      if (kind.kind === "app") {
        const preview = stageAppUpload(runtime, entries, file.name);
        return c.json({ appUpload: preview });
      }
      if (kind.kind === "neither") {
        return c.json({ error: t("压缩包里找不到 plugin.json 或 app.json：要是插件或应用目录打成的 zip。") }, 400);
      }
      const installed = installPluginZipEntries(runtime.plugins.store, entries);
      refreshAvatarSeries();
      await runtime.plugins.reload(installed.id);
      await runtime.providerPlugins.onPluginStateChanged(installed.id);
      router.releaseSessions();
      return c.json(pluginView(installed.id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/update", async c => {
    const id = c.req.param("id");
    let staged: string | undefined;
    try {
      staged = await runtime.plugins.store.prepareProviderDirectory(id, true);
      await runtime.providerPlugins.installPluginProviders(id, staged);
      const before = runtime.plugins.store.list().find(plugin => plugin.id === id)?.version;
      if (runtime.plugins.store.install(id, true, false, undefined, staged).version !== before) retirePluginCards(runtime, id);
      refreshAvatarSeries();
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.onPluginStateChanged(id);
      return c.json(pluginView(id));
    } catch (error) {
      try { runtime.plugins.store.recordUpdateError(id, runtime.providerPlugins.redact(pluginError(error))); } catch { /* 保留原始失败响应 */ }
      return c.json({ error: pluginError(error) }, 400);
    } finally { if (staged) rmSync(staged, { recursive: true, force: true }); }
  });
  app.post("/api/plugins/:id/approve", async c => {
    const id = c.req.param("id");
    try {
      runtime.plugins.store.approve(id);
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.ensurePluginMetadata(id, true);
      await runtime.providerPlugins.onPluginStateChanged(id);
      router.releaseSessions();
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.patch("/api/plugins/:id", async c => {
    const body = await c.req.json().catch(() => ({})) as PluginPatch;
    try {
      const id = c.req.param("id");
      const enabled = runtime.plugins.store.get(id).enabled;
      const runMode = runtime.plugins.store.runMode(id);
      runtime.plugins.store.patch(id, body);
      if (runtime.plugins.store.get(id).enabled !== enabled) {
        await runtime.plugins.reload(id);
        await runtime.providerPlugins.onPluginStateChanged(id);
      } else if (runtime.plugins.store.runMode(id) !== runMode) {
        await runtime.plugins.syncRunMode(id);
      }
      router.releaseSessions();
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.put("/api/plugins/:id/config", async c => {
    const body = await c.req.json().catch(() => null) as { values?: unknown } | null;
    try {
      if (!body?.values || typeof body.values !== "object" || Array.isArray(body.values)) throw new Error("values 必须是对象");
      const id = c.req.param("id"); if (runtime.plugins.store.saveConfig(id, body.values as Record<string, unknown>)) await runtime.plugins.reload(id); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/profiles", async c => {
    const body = await c.req.json().catch(() => null) as { name?: unknown } | null;
    try {
      if (typeof body?.name !== "string") throw new Error("名称不能为空");
      const id = c.req.param("id"); runtime.plugins.store.addProfile(id, body.name); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.patch("/api/plugins/:id/profiles/:profileId", async c => {
    const body = await c.req.json().catch(() => null) as { name?: unknown } | null;
    try {
      if (typeof body?.name !== "string") throw new Error("名称不能为空");
      const id = c.req.param("id"); runtime.plugins.store.renameProfile(id, c.req.param("profileId"), body.name); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/profiles/:profileId", async c => {
    try { const id = c.req.param("id"); runtime.plugins.store.deleteProfile(id, c.req.param("profileId")); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id)); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.put("/api/plugins/:id/profiles/:profileId/config", async c => {
    const body = await c.req.json().catch(() => null) as { values?: unknown } | null;
    try {
      if (!body?.values || typeof body.values !== "object" || Array.isArray(body.values)) throw new Error("values 必须是对象");
      const id = c.req.param("id"); if (runtime.plugins.store.saveProfileConfig(id, c.req.param("profileId"), body.values as Record<string, unknown>)) await runtime.plugins.reload(id); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id", async c => {
    try {
      const id = c.req.param("id");
      // 它声明的头像系列名下生成的图（avatars/<插件 id>__<系列 id>/）跟插件一起删
      const seriesIds = pluginSeriesIds(options.home, id);
      await runtime.plugins.stopPlugin(id);
      await runtime.providerPlugins.onPluginRemoved(id);
      runtime.plugins.store.remove(id);
      for (const seriesId of seriesIds) runtime.avatars.removeSeries(seriesId);
      refreshAvatarSeries();
      router.releaseSessions();
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });

  // ---- 带模型的插件（供应商插件）HTTP 接口 ---------------------------------
  app.get("/api/plugins/:id/providers", async c => {
    try {
      const id = c.req.param("id");
      const load = c.req.query("load") === "1";
      const providers = await runtime.providerPlugins.ensurePluginMetadata(id, load);
      return c.json({ providers, providerHost: runtime.providerPlugins.hostStatus() });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/models/refresh", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => ({})) as { accountId?: unknown };
      const accountId = typeof body.accountId === "string" && body.accountId ? body.accountId : undefined;
      const models = await runtime.providerPlugins.refreshModels(id, providerId, accountId);
      return c.json({ models, plugin: pluginView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  // 插件页：改供应商插件里一个模型的参数（能看图、会推理、上下文窗口、单次最多输出），override 为 null 恢复插件给的
  app.put("/api/plugins/:id/providers/:providerId/model", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => ({})) as Partial<PluginModelOverridePatch>;
      const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
      if (!modelId) return c.json({ error: t("未指定模型。") }, 400);
      const override = body.override && typeof body.override === "object" ? body.override : null;
      await runtime.providerPlugins.setModelOverride(id, c.req.param("providerId"), modelId, override);
      return c.json({ providers: runtime.providerPlugins.pluginProvidersView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/usage", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const accountId = c.req.query("accountId") || undefined;
      const usage = await runtime.providerPlugins.fetchUsage(id, providerId, accountId);
      return c.json(usage);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/accounts/active", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { accountId?: unknown } | null;
      if (typeof body?.accountId !== "string" || !body.accountId) throw new Error("accountId 不能为空");
      await runtime.providerPlugins.setActiveAccount(id, providerId, body.accountId);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/providers/:providerId/accounts/:accountId", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const accountId = c.req.param("accountId");
      await runtime.providerPlugins.removeAccount(id, providerId, accountId);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/prompt", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; inputs?: unknown; validateKey?: unknown; validateValue?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      if (typeof body.validateKey === "string") {
        const error = await runtime.providerPlugins.validatePrompt({
          pluginId: id,
          providerId,
          methodIndex: body.methodIndex,
          key: body.validateKey,
          value: typeof body.validateValue === "string" ? body.validateValue : "",
        });
        return c.json({ error });
      }
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const prompt = await runtime.providerPlugins.nextPrompt({ pluginId: id, providerId, methodIndex: body.methodIndex, inputs });
      const method = runtime.providerPlugins.pluginProvidersView(id).find((p) => p.providerId === providerId)?.methods[body.methodIndex];
      return c.json({ prompt, ...(typeof method?.hasAuthorize === "boolean" ? { hasAuthorize: method.hasAuthorize } : {}) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/api-key", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; key?: unknown; displayName?: unknown; inputs?: unknown; accountId?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const result = await runtime.providerPlugins.signInApiKey({
        pluginId: id,
        providerId,
        methodIndex: body.methodIndex,
        key: typeof body.key === "string" ? body.key : undefined,
        displayName: typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : undefined,
        inputs,
        accountId: typeof body.accountId === "string" && body.accountId ? body.accountId : undefined,
      });
      return c.json({ accountId: result.account.id, models: result.models, ...(result.modelsError ? { modelsError: result.modelsError } : {}), plugin: pluginView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/start", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; inputs?: unknown; accountId?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const session = await runtime.providerPlugins.startSignIn({
        pluginId: id,
        providerId,
        methodIndex: body.methodIndex,
        inputs,
        accountId: typeof body.accountId === "string" && body.accountId ? body.accountId : undefined,
      });
      return c.json(session);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/auth/session/:sessionId", c => {
    const session = runtime.providerPlugins.getSignInSession(c.req.param("sessionId"), c.req.param("id"), c.req.param("providerId"));
    if (!session) return c.json({ error: "找不到该登录会话" }, 404);
    return c.json(session);
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/paste", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown; url?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      if (typeof body?.url !== "string" || !body.url.trim()) throw new Error("请粘贴浏览器地址");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      const res = await runtime.providerPlugins.pasteLoopbackCallback(body.sessionId, body.url);
      return c.json(res);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/code", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown; code?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      if (typeof body?.code !== "string" || !body.code.trim()) throw new Error("请输入授权码");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      const session = await runtime.providerPlugins.submitSignInCode(body.sessionId, body.code);
      return c.json(session);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/cancel", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      return c.json(runtime.providerPlugins.cancelSignIn(body.sessionId));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/cli", async c => {
    try {
      return c.json(await runtime.providerPlugins.checkCli(c.req.param("id"), c.req.param("providerId")));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/cli/install", async c => {
    try {
      return c.json(await runtime.providerPlugins.installCli(c.req.param("id"), c.req.param("providerId")));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  const pluginCallbackUrl = (c: Context, origin: string) => `${origin}${forwardedPrefix(c.req.header("x-forwarded-prefix"))}/api/plugins/oauth/callback`;
  app.get("/api/plugins/:id/services/:service/oauth", c => {
    try {
      const target = runtime.plugins.oauthTarget(c.req.param("id"), c.req.param("service"));
      const browser = c.req.header("origin") ?? c.req.header("referer") ?? c.req.url;
      const parsed = new URL(browser);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("浏览器地址无效");
      return c.json({ callbackUrl: pluginCallbackUrl(c, parsed.origin), declared: Object.keys(target.config).length > 0 });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/services/:service/oauth", async c => {
    try {
      const target = runtime.plugins.oauthTarget(c.req.param("id"), c.req.param("service"));
      const origin = c.req.header("origin");
      if (!origin) throw new Error("缺少浏览器 Origin，无法确定回调地址");
      const parsed = new URL(origin);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) throw new Error("浏览器 Origin 无效");
      const callbackUrl = pluginCallbackUrl(c, parsed.origin);
      return c.json({ ...(await startPluginOAuth(target, callbackUrl)), callbackUrl });
    } catch (error) {
      const id = c.req.param("id");
      let reason = pluginError(error);
      try { reason = runtime.plugins.redact(id, reason); } catch { /* invalid or missing plugin */ }
      return c.json({ error: reason }, 400);
    }
  });
  app.delete("/api/plugins/:id/services/:service/oauth", async c => {
    try { const id = c.req.param("id"); disconnectPluginOAuth(runtime.plugins.oauthTarget(id, c.req.param("service"))); await runtime.plugins.reload(id); return c.json(pluginView(id)); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/login/status", async c => {
    try {
      const status = await runtime.plugins.loginStatus(c.req.param("id"), c.req.query("service") || undefined);
      return c.json(status);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/start", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginStart(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/poll", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginPoll(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/logout", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginLogout(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/login-auto", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => ({})) as { host?: unknown; username?: unknown };
      if (typeof body.host !== "string" || typeof body.username !== "string") return c.json({ error: "网站和用户名不能为空" }, 400);
      removeLoginAuto(options.home, id, body.host, body.username);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });

  // 设置 → 模型：引擎注册表里现在能用的聊天模型 + 名单里哪些已经不可用
  app.get("/api/models", async (c) => {
    const models = await runtime.models.get();
    const roster = runtime.settings.settings.models.roster;
    const view: ModelsView = {
      models,
      roster: roster.map((entry) => ({ ...entry, ...(runtime.models.find(entry.ref) ? {} : { unavailable: true }) })),
    };
    return c.json(view);
  });

  // 设置 → 服务商 → 模型：存一个模型的自定义思考档（levels 为 null 就恢复默认）
  app.put("/api/models/thinking", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<ModelThinkingPatch>;
    try {
      return c.json(await updateModelThinking(settingsCtx, typeof body.ref === "string" ? body.ref : "", body.levels));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  // 设置 → 消耗：会话文件里的用量和价格表；按时间范围返回；改单价走 settings.json，price 为 null 恢复默认
  app.get("/api/usage", async (c) => {
    const raw = c.req.query("range");
    const aliases: Record<string, UsageRange> = {
      today: "today",
      "1d": "today",
      week: "week",
      "7d": "week",
      month: "month",
      "30d": "month",
      all: "all",
    };
    const range = raw ? aliases[raw] : "month";
    if (raw && !range) return c.json({ error: "时间范围无效，可选：today / week / month / all。" }, 400);
    return c.json(await runtime.usage.view({ range }));
  });

  app.put("/api/usage/price", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<UsagePricePatch>;
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      return c.json(await updateUsagePrice(settingsCtx, body.revision, typeof body.model === "string" ? body.model : "", body.price ?? null));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  // 管理员没让用自己的 Key 的：这几处只能看。填了也不会生效（SettingsStore.get），在这里拦下是为了说清楚原因
  for (const path of ["/api/providers/*", "/api/search/*", "/api/image/*", "/api/knowledge/embedding/*"]) app.use(path, async (c, next) => {
    if (c.req.method !== "GET") try { requireOwnKeys(options.home); } catch (error) { return c.json({ error: (error as Error).message, code: "forbidden.own_keys" }, 403); }
    return next();
  });
  // 把记忆接到别处的服务（下面这些子路径都是）：几个人共用的服务器由管理员定。只在本地记忆和关闭之间换不受限
  app.use("/api/memory/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.path !== "/api/memory") try { requireHost(options.home); } catch (error) { return settingsErr(c, error); }
    return next();
  });

  // 设置 → 服务商：列表（Key 只报配没配）、引擎自带的服务商目录、整份设置
  app.get("/api/providers/claude-status", async (c) => c.json(await claudeStatus(runtime.home, runtime.settings.settings.claude?.executable || undefined)));
  app.get("/api/claude", async (c) => {
    await runtime.providers.apply();
    return c.json({ settings: runtime.settings.get(), status: await claudeStatus(runtime.home, runtime.settings.settings.claude?.executable || undefined) });
  });
  app.put("/api/claude", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { revision?: number; claude?: ClaudeCodeSettings };
    try {
      if (!body.claude) throw new Error("Claude Code 设置无效。");
      return c.json(await updateClaudeSettings(settingsCtx, body.revision ?? -1, body.claude));
    } catch (error) {
      return settingsErr(c, error);
    }
  });
  app.get("/api/providers", async (c) => c.json(await runtime.providers.view()));

  // 新建或改一个服务商；Key 可选，留空就沿用已存的
  app.put("/api/providers/:id", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      return c.json(await updateProviderSetting(settingsCtx, c.req.param("id"), body));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  // 删服务商：Key 一起删，名单里用到它的模型变成不可用
  app.delete("/api/providers/:id", async (c) => {
    let view;
    try {
      view = await runtime.providers.remove(c.req.param("id"));
    } catch (error) {
      return c.json({ error: sanitizeErrorSummary(error, { fallback: "删除服务商失败，请稍后重试。" }) }, 400);
    }
    if (!view) return c.json({ error: "服务商不存在" }, 404);
    router.releaseSessions();
    runtime.bus.emit({ type: "settings", settings: runtime.settings.get() });
    return c.json(view);
  });

  app.post("/api/providers/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      await testProviderSetting(settingsCtx, body);
      return c.json({ ok: true });
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  // 从兼容接口拉模型列表：失败也是 200 以外的具体原因
  app.post("/api/providers/discover", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(await runtime.providers.discover(body));
    } catch (error) {
      return c.json({ error: sanitizeErrorSummary(error, { fallback: "拉取模型列表失败，请检查地址与凭据。" }) }, 400);
    }
  });

  // 从本机已有的配置导入服务商：只读来源文件，返回短期一次性 previewId 且没有 Key 明文
  app.get("/api/providers/import", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await runtime.providers.importView());
  });

  app.post("/api/providers/import", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      previewId?: unknown;
      ids?: unknown;
      allowEnv?: unknown;
      confirmInsecureHttpIds?: unknown;
      confirmConfigOnlyIds?: unknown;
    };
    const previewId = typeof body.previewId === "string" ? body.previewId.trim() : "";
    if (!previewId) return c.json({ error: "缺少导入预览标识（previewId），请重新预览后再导入。" }, 400);
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
    if (!ids.length) return c.json({ error: "请选择要导入的服务商。" }, 400);
    let allowEnv: Record<string, string[]> | undefined;
    if (body.allowEnv && typeof body.allowEnv === "object" && !Array.isArray(body.allowEnv)) {
      const parsed: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(body.allowEnv as Record<string, unknown>)) {
        if (Array.isArray(v)) {
          const names = v.filter((item): item is string => typeof item === "string" && item.trim() !== "");
          if (names.length) parsed[k] = names;
        }
      }
      if (Object.keys(parsed).length) allowEnv = parsed;
    }
    const confirmInsecureHttpIds = Array.isArray(body.confirmInsecureHttpIds)
      ? body.confirmInsecureHttpIds.filter((id): id is string => typeof id === "string" && id.trim() !== "")
      : undefined;
    const confirmConfigOnlyIds = Array.isArray(body.confirmConfigOnlyIds)
      ? body.confirmConfigOnlyIds.filter((id): id is string => typeof id === "string" && id.trim() !== "")
      : undefined;
    try {
      const view = await runtime.providers.importFromLocal(ids, {
        previewId,
        ...(allowEnv ? { allowEnv } : {}),
        ...(confirmInsecureHttpIds?.length ? { confirmInsecureHttpIds } : {}),
        ...(confirmConfigOnlyIds?.length ? { confirmConfigOnlyIds } : {}),
      });
      router.releaseSessions();
      return c.json(view);
    } catch (error) {
      return c.json({ error: sanitizeErrorSummary(error, { fallback: "导入失败，请重新预览后再试。" }) }, 400);
    }
  });

  // 设置 → 记忆：提供者选择 + 各记忆适配器自注册路由（Token / API Key 只写不读）
  app.get("/api/memory", (c) => c.json(runtime.settings.memory()));

  app.put("/api/memory", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; provider?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      return c.json(updateMemoryProviderSetting(settingsCtx, body.revision, body.provider));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  runtime.memory.registerRoutes(app, {
    home: options.home,
    pi: runtime.pi,
    getMemoryConfig: () => runtime.settings.memory(),
    releaseSessions: () => router.releaseSessions(),
  });

  app.get("/api/search", async (c) => {
    const provided = givenSearch(options.home);
    const keys = readSecrets(options.home);
    const modelProviders = runtime.settings.settings.providers;
    return c.json({
      providers: runtime.settings.settings.search.map((p) =>
        p.name === "openai"
          ? { ...p, ...inspectOpenAISearchStatus(p, modelProviders, keys) }
          : { ...p, keyConfigured: Boolean(keys[`search:${p.name}`]) }),
      ...(provided ? { given: (await provided.today?.()) ?? {} } : {}),
    });
  });

  app.put("/api/search", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { revision?: number; providers?: unknown; keys?: Record<string, unknown> };
    if (typeof body.revision !== "number" || !Array.isArray(body.providers)) return c.json({ error: "联网搜索配置无效。" }, 400);
    try {
      return c.json(updateSearchSettings(settingsCtx, body.revision, body.providers, body.keys));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  app.post("/api/search/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; baseUrl?: string; apiKey?: string; providerId?: string; model?: string; setting?: Record<string, unknown> };
    return c.json(await testSearchProvider(settingsCtx, body));
  });

  app.get("/api/knowledge/embedding", (c) => c.json({ keyConfigured: Boolean(embeddingKey(options.home)) }));

  app.put("/api/knowledge/embedding", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { revision?: number; embedding?: unknown; apiKey?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      return c.json(await updateEmbeddingSettings(settingsCtx, body.revision, body.embedding, body.apiKey));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  app.post("/api/knowledge/embedding/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { embedding?: unknown; apiKey?: unknown };
    return c.json(await testEmbeddingSettings(settingsCtx, body));
  });

  // 设置 → 图像生成：接口的 Key 配没配（Key 永不回显）
  app.get("/api/image", (c) => {
    const view: ImageKeyView = { keyConfigured: Boolean(imageKey(options.home)) };
    return c.json(view);
  });

  // 保存图像生成配置；带了新 Key 就写进 secrets.json（留空 = 沿用已保存的）
  app.put("/api/image", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; image?: unknown; apiKey?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      return c.json(updateImageSettings(settingsCtx, body.revision, body.image, body.apiKey));
    } catch (error) {
      return settingsErr(c, error);
    }
  });

  // 生成测试图片：真生成一张图（用户点了才发生），失败也是 200，原因原样给页面
  app.post("/api/image/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { image?: unknown; apiKey?: unknown };
    return c.json(await testImageSettings(settingsCtx, body));
  });

  // 头像生成（设置 → 外观 → 头像系列详情页）：本机生成的图和生成过程；给一个头像开始 / 重试。
  // 生成在服务端跑，进度通过 avatar-gen 事件推；页面刷新从 GET 这份接着看。
  runtime.avatarGen.setWebDir(options.webDir);
  app.get("/api/avatar-gen", (c) => c.json(runtime.avatarGen.view()));
  app.post("/api/avatar-gen", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { seriesId?: unknown; faces?: unknown } | null;
    if (typeof body?.seriesId !== "string" || !Array.isArray(body.faces) || !body.faces.length || body.faces.some((face) => typeof face !== "string")) {
      return c.json({ error: t("参数无效：要指定系列和头像。") }, 400);
    }
    const faces = body.faces as string[];
    // 先给每个头像选角（提示词同选角，只有一行），再带着基准画；不马上有 run，页面靠事件接
    let failure: { error: string; status: number } | undefined;
    for (const face of new Set(faces)) {
      const started = runtime.avatarDesign.generateForFace(body.seriesId, face);
      if (started.error && !failure) failure = { error: started.error, status: started.status ?? 400 };
    }
    if (failure) return c.json({ error: failure.error }, failure.status as 400);
    return c.json({ runs: [] });
  });
  app.post("/api/avatar-gen/:id/retry", (c) => {
    const result = runtime.avatarGen.retry(c.req.param("id"));
    if (result.error) return c.json({ error: result.error }, result.status as 400);
    return c.json({ run: result.run });
  });
  // 生成角色的图片（图片系列的 webp、像素系列的放大预览）和过程里的原图：只认 avatars/<系列 id>/ 下的图片文件名
  const avatarImage = (dir: string, file: string, c: Context) => {
    if (!AVATAR_FILE.test(file)) return c.json({ error: "文件不存在" }, 404);
    const path = join(dir, file);
    if (!existsSync(path)) return c.json({ error: "文件不存在" }, 404);
    const ext = extname(file).toLowerCase();
    return c.body(readFileSync(path), 200, { "content-type": ext === ".webp" ? "image/webp" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png", "cache-control": "private, max-age=86400" });
  };
  app.get("/api/avatars/:seriesId/runs/:file", (c) => {
    const seriesId = c.req.param("seriesId");
    if (!AVATAR_SERIES_ID.test(seriesId)) return c.json({ error: "文件不存在" }, 404);
    return avatarImage(runtime.avatars.runsDir(seriesId), c.req.param("file"), c);
  });
  app.get("/api/avatars/:seriesId/:file", (c) => {
    const seriesId = c.req.param("seriesId");
    if (!AVATAR_SERIES_ID.test(seriesId)) return c.json({ error: "文件不存在" }, 404);
    return avatarImage(runtime.avatars.seriesDir(seriesId), c.req.param("file"), c);
  });
  // 插件里头像系列的图片（图片系列的角色图）：只认 avatars/<系列 id>/<图片文件名>，不解符号链接
  app.get("/api/plugins/:id/avatars/*", (c) => {
    const id = c.req.param("id");
    const prefix = `/api/plugins/${id}/avatars/`;
    const rest = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    if (!AVATAR_SERIES_ID.test(id) || !PLUGIN_AVATAR_FILE.test(`avatars/${rest}`)) return c.json({ error: "文件不存在" }, 404);
    const dir = join(options.home, "plugins", id);
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return c.json({ error: "文件不存在" }, 404);
    const file = join(dir, "avatars", rest);
    if (!existsSync(file) || lstatSync(file).isSymbolicLink() || !statSync(file).isFile()) return c.json({ error: "文件不存在" }, 404);
    const ext = extname(file).toLowerCase();
    return c.body(readFileSync(file), 200, { "content-type": ext === ".webp" ? "image/webp" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png", "cache-control": "private, max-age=86400" });
  });
  // 挑头像的面板最后一格「＋」：给这个助手新做一个自定义头像（空手），指过去，开始画它在当前这一套里的图。
  // 标志物照新建助手的做法在后台写；画图没开始就把原因带回去（面板上能重试）。
  app.post("/api/faces", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { assistantId?: unknown } | null;
    const assistant = typeof body?.assistantId === "string" ? store.assistant(body.assistantId) : undefined;
    if (!assistant) return c.json({ error: t("助手不存在。") }, 404);
    const seriesId = runtime.settings.settings.general.avatarSeries ?? "flame";
    const series = getAvatarSeries(seriesId);
    if (!canGenerateAvatars(series)) return c.json({ error: t("这套系列不能画图：没有给头像画图的设计（世界描述、画风、基准），或者不是像素 / 图片系列。") }, 400);
    if (!imageConfigured(runtime.settings.settings.image)) return c.json({ error: t("图像生成还没配置：去 设置 → 图像生成 配置以后再生成。") }, 400);
    const color = parseSprite(assistant.sprite)?.color ?? "orange";
    const created = runtime.faces.create({ name: `${assistant.name}的头像`, createdBy: assistant.id });
    const next = { ...assistant, sprite: spriteForFace(created.id, color) };
    store.saveAssistant(next);
    runtime.bus.emit({ type: "faces", faces: [...runtime.faces.list()] });
    runtime.bus.emit({ type: "assistant", assistant: router.summary(next) });
    void runtime.assistantLook.writeInBackground(assistant.id);
    const started = runtime.avatarDesign.generateForFace(seriesId, created.id);
    return c.json({ faces: runtime.faces.list(), assistant: router.summary(next), ...(started.error ? { error: started.error } : {}) });
  });
  // 自己做的头像：列在 bootstrap / 事件里；没人在用的可以删，还有助手在用的拒并说清原因。删头像时它在各系列里生成的图一起删。
  app.delete("/api/faces/:id", (c) => {
    const id = c.req.param("id");
    const face = runtime.faces.face(id);
    if (!face) return c.json({ error: t("没有这个头像。") }, 404);
    const users = assistantsUsingFace(store.assistants(), id);
    if (users.length) return c.json({ error: t("仍有 {n} 个助手使用此头像，请先更换再删除。", { n: users.length }) }, 400);
    runtime.avatars.removeForFace(id);
    runtime.faces.remove(id);
    runtime.bus.emit({ type: "faces", faces: [...runtime.faces.list()] });
    runtime.bus.emit({ type: "avatar-gen", generated: [...runtime.avatars.list()] });
    return c.json({ ok: true, faces: runtime.faces.list() });
  });
  // 删掉一套自己设计的系列（整套目录）；看过「退回火苗」的说明了就清掉
  app.delete("/api/avatar-series/:id", (c) => {
    try {
      runtime.avatarSeries.removeUser(c.req.param("id"), runtime.settings);
      return c.json({ ok: true, ...runtime.avatarGen.view() });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/avatar-series/notice", (c) => {
    runtime.avatarSeries.clearNotice();
    return c.json({ ok: true });
  });
  // 自己设计一整套系列：开始 / 保存选角表 / 重新选角 / 定基准 / 重画一张 / 画其余的 / 启用。都返回整份视图（登记表变了）。
  const designResult = (c: Context, result: { error?: string; status?: number }) => (result.error ? c.json({ error: result.error }, result.status as 400) : c.json(runtime.avatarGen.view()));
  app.post("/api/avatar-series/design", async (c) => {
    const body = (await c.req.json().catch(() => null)) as DesignInput | null;
    return designResult(c, runtime.avatarDesign.start(body ?? {}));
  });
  app.post("/api/avatar-series/design/:id/roles", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { roles?: unknown };
    return designResult(c, runtime.avatarDesign.saveRoles(c.req.param("id"), body.roles));
  });
  app.post("/api/avatar-series/design/:id/cast", (c) => designResult(c, runtime.avatarDesign.recast(c.req.param("id"))));
  app.post("/api/avatar-series/design/:id/recast", (c) => designResult(c, runtime.avatarDesign.recastReset(c.req.param("id"))));
  app.post("/api/avatar-series/design/:id/base", (c) => designResult(c, runtime.avatarDesign.drawBase(c.req.param("id"))));
  app.post("/api/avatar-series/design/:id/base/confirm", (c) => designResult(c, runtime.avatarDesign.confirmBase(c.req.param("id"))));
  app.post("/api/avatar-series/design/:id/redraw", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { face?: unknown; role?: unknown };
    return designResult(c, runtime.avatarDesign.redraw(c.req.param("id"), body));
  });
  app.post("/api/avatar-series/design/:id/generate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { face?: unknown; regenerate?: unknown };
    if (typeof body.face !== "string") return c.json({ error: t("没有这个头像。") }, 400);
    return designResult(c, runtime.avatarDesign.generateForFace(c.req.param("id"), body.face, { regenerate: body.regenerate === true }));
  });
  app.post("/api/avatar-series/design/:id/generate-all", (c) => designResult(c, runtime.avatarDesign.generateAll(c.req.param("id"))));
  app.post("/api/avatar-series/design/:id/finish", (c) => designResult(c, runtime.avatarDesign.finish(c.req.param("id"))));
  // 自己设计的系列导出成插件 zip（下载）
  app.get("/api/avatar-series/:id/export", (c) => {
    try {
      const series = runtime.avatarSeries.list().find((item) => item.id === c.req.param("id"));
      if (!series || series.origin?.source !== "user") return c.json({ error: t("只能导出自己设计的系列。") }, 404);
      const full = getAvatarSeries(series.id);
      const { filename, zip } = exportSeriesPlugin(full, {
        // 角色的图：按 src 的文件名在系列目录里找（生成的是一个 run 一张图；按角色表画的也是），老的按角色 id 命名的也认
        imageOf: (characterId) => {
          const character = full.characters.find((c) => c.id === characterId);
          const prefix = `/api/avatars/${avatarSeriesDirName(series.id)}/`;
          const fromSrc = character && "src" in character && character.src.startsWith(prefix) ? join(runtime.avatars.seriesDir(series.id), basename(character.src)) : undefined;
          const file = fromSrc && existsSync(fromSrc) ? fromSrc : runtime.avatars.imageFile(series.id, characterId, "webp");
          return existsSync(file) ? readFileSync(file) : undefined;
        },
        subjectOf: (characterId) => runtime.avatars.character(series.id, characterId)?.subject,
      });
      return new Response(zip as unknown as BodyInit, { status: 200, headers: { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } });
    } catch (error) {
      return c.json({ error: pluginError(error) }, 400);
    }
  });

  // 设置 → 通知：推送公开密钥 + 已订阅设备（VAPID 密钥和订阅在 HOB_HOME/push.json）
  app.get("/api/push", (c) => c.json(runtime.push.view()));

  app.post("/api/push/subscribe", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { subscription?: PushSubscriptionJson; label?: unknown };
    try {
      const device = runtime.push.subscribe(body.subscription as PushSubscriptionJson, typeof body.label === "string" ? body.label : "");
      return c.json({ device, push: runtime.push.view() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/push/subscribe", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown };
    if (typeof body.endpoint !== "string" || !body.endpoint) return c.json({ error: "缺 endpoint" }, 400);
    runtime.push.unsubscribe(body.endpoint);
    return c.json(runtime.push.view());
  });

  // iOS 应用的实时活动：挂在已订阅的那台设备上
  app.put("/api/push/live", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown; start?: unknown; update?: unknown };
    if (typeof body.endpoint !== "string" || !body.endpoint) return c.json({ error: "缺 endpoint" }, 400);
    const valid = (v: unknown): v is string | null | undefined => v === undefined || v === null || (typeof v === "string" && v !== "");
    if (!valid(body.start) || !valid(body.update)) return c.json({ error: "start、update 要是地址或 null" }, 400);
    try {
      if (!runtime.push.registerLive(body.endpoint, { start: body.start, update: body.update })) return c.json({ error: "这台设备尚未订阅推送" }, 404);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    return c.json({ ok: true });
  });

  app.post("/api/push/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown };
    const endpoint = typeof body.endpoint === "string" && body.endpoint ? body.endpoint : undefined;
    const result = await runtime.push.test(endpoint);
    if (endpoint && result.skipped === "no-devices") return c.json({ error: "这台设备尚未订阅推送" }, 404);
    if (!result.sent && result.error) return c.json({ error: `发送失败：${result.error}` }, 502);
    return c.json(result);
  });

  // 页面有没有在前台、正在看哪个对话：只存内存，SSE 断掉就当不可见
  app.post("/api/visibility", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { clientId?: unknown; visible?: unknown; target?: unknown };
    if (typeof body.clientId !== "string" || !body.clientId) return c.json({ error: "缺 clientId" }, 400);
    const target = body.target === undefined ? undefined : typeof body.target === "string" ? body.target : null;
    runtime.push.setVisibility(body.clientId, body.visible === true, target);
    return c.json({ ok: true });
  });

  // 设置 → 关于
  app.get("/api/about", (c) => {
    const update = runtime.update.status();
    const desktop = runtime.desktopScreens.desktopVersionState();
    const about: AboutInfo = {
      version: runtime.update.currentVersion,
      home: options.home,
      ...(update ? { update } : {}),
      ...(Object.keys(desktop).length ? { desktop } : {}),
    };
    return c.json(about);
  });

  // 任务记录：全部任务，新的在前，可按助手 / 状态筛选
  app.get("/api/jobs", (c) => {
    const assistantId = c.req.query("assistantId");
    const status = c.req.query("status");
    if (status && !JOB_STATUSES.includes(status as JobStatus)) {
      return c.json({ error: `无效的状态：${status}` }, 400);
    }
    const limit = Number(c.req.query("limit") ?? 30);
    const exact = c.req.query("exact") === "1" || c.req.query("exact") === "true";
    return c.json(
      jobs.page({
        ...(assistantId ? { assistantId } : {}),
        ...(c.req.query("groupId") ? { groupId: c.req.query("groupId")! } : {}),
        ...(c.req.query("topicId") ? { topicId: c.req.query("topicId")! } : {}),
        ...(exact ? { exact: true } : {}),
        ...(status ? { status: status as JobStatus } : {}),
        ...(c.req.query("before") ? { before: c.req.query("before")! } : {}),
        ...(Number.isFinite(limit) ? { limit } : {}),
      }),
    );
  });

  // 任务详情：从任务会话推导完整过程；在跑时带上任务会话的上下文比例和压缩态
  app.get("/api/jobs/:id/transcript", (c) => {
    const job = store.job(c.req.param("id"));
    if (!job) return c.json({ error: "任务不存在" }, 404);
    return c.json({ job, steps: jobs.transcript(job.id), ...jobs.contextOf(job.id) });
  });

  app.get("/api/assistants/:id/skills", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try { return c.json(listAssistantSkills(options.home, id)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.patch("/api/assistants/:id/skills/:name", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return c.json({ error: "启用状态无效" }, 400);
    try {
      const skill = setAssistantSkillEnabled(options.home, id, c.req.param("name"), body.enabled);
      bus.emit({ type: "skills", assistantId: id });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/assistants/:id/skills/:name/rollback", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try {
      const skill = rollbackAssistantSkill(options.home, id, c.req.param("name"));
      bus.emit({ type: "skills", assistantId: id });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.delete("/api/assistants/:id/skills/:name", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try {
      deleteSkill(runtime, id, c.req.param("name"));
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  const formatExportTime = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const timeZone = runtime.settings.settings.general.timezone;
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(date);
    } catch {
      return iso;
    }
  };

  const formatExportDate = (date: Date): string => {
    const timeZone = runtime.settings.settings.general.timezone;
    try {
      return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
    } catch {
      return date.toISOString().slice(0, 10);
    }
  };

  const exportContext = (defaultAssistantName: string) => ({
    defaultAssistantName,
    assistantName: (id: string) => store.assistant(id)?.name,
    formatTime: formatExportTime,
    job: (id: string) => store.job(id),
    approval: (id: string) => store.approval(id),
    card: (id: string) => store.card(id),
    delegation: (id: string) => store.delegation(id),
    draft: (id: string) => store.draft(id),
    topic: (id: string) => store.group(id) ?? store.assistantTopicById(id),
  });

  app.get("/api/assistants/:id/items", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const limit = Number(c.req.query("limit") ?? 50);
    const before = c.req.query("before") ?? undefined;
    const around = c.req.query("around") ?? undefined;
    return c.json(router.items(id, { ...(before ? { before } : {}), ...(around ? { around } : {}), limit }));
  });

  app.get("/api/assistants/:id/turns/:itemId", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const since = c.req.query("since");
    const turn = router.turnTranscript(id, c.req.param("itemId"), undefined, since ? { since } : undefined);
    if (!turn) return c.json({ error: "找不到这一轮的记录" }, 404);
    return c.json(turn);
  });

  app.get("/api/assistants/:id/export", (c) => {
    const id = c.req.param("id");
    const assistant = store.assistant(id);
    if (!assistant) return c.json({ error: "助手不存在" }, 404);
    const topicId = c.req.query("topicId") || undefined;
    let topic: import("../../shared/types.ts").AssistantTopic | undefined;
    if (topicId) {
      try {
        topic = runtime.assistantTopics.requireTopic(id, topicId);
      } catch (error) {
        return topicErr(c, error);
      }
    }
    const allItems = router.allItems(id, topic ? { topicId: topic.id } : undefined);
    const messages = itemsToExportMessages(allItems, exportContext(assistant.name));
    const title = topic ? `${assistant.name} · ${topic.name}` : assistant.name;
    const subtitle = topic ? (topic.closeNote || assistant.duty || undefined) : (assistant.duty || undefined);
    const now = new Date();
    const content = redactDesktopProxySecrets(
      redactWebhookSecrets(formatConversationMarkdown({
        title,
        ...(subtitle ? { subtitle } : {}),
        exportedAt: formatExportTime(now.toISOString()),
        messages,
      })),
      collectStoredDesktopProxySecrets(runtime.home),
    );
    const filename = safeExportFilename(title, formatExportDate(now));
    return c.json({ filename, content });
  });

  app.get("/api/assistants/:id/profile", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    return c.json(router.profile(id));
  });

  app.post("/api/assistants/:id/messages", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      text?: string;
      quote?: { itemId: string; text: string };
      files?: string[];
    };
    const text = (body.text ?? "").trim();
    // 和 Telegram 一样，只发图片 / 文件不写字也行
    if (!text && !body.files?.length) return c.json({ error: "消息内容为空" }, 400);
    runtime.channels.onWeb({ kind: "assistant", assistantId: id });
    const item = await router.send(id, {
      text,
      ...(body.quote ? { quote: body.quote } : {}),
      ...(body.files?.length ? { files: body.files } : {}),
    });
    return c.json({ item }, 202);
  });

  app.post("/api/assistants/:id/stop", async (c) => {
    await router.stop(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/assistants/:id/compact", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try {
      const result = await router.compactManual(id);
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({
        ok: true,
        compacted: result.compacted,
        ...(result.contextPercent !== undefined ? { contextPercent: result.contextPercent } : {}),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/assistants/:id/read", (c) => {
    router.read(c.req.param("id"));
    runtime.channels.outbox.seenOnWeb({ kind: "assistant", assistantId: c.req.param("id") });
    return c.json({ ok: true });
  });

  app.patch("/api/assistants/:id", async (c) => {
    const id = c.req.param("id");
    const assistant = store.assistant(id);
    if (!assistant) return c.json({ error: "助手不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<Assistant> & { rule?: { id?: unknown; text?: unknown } };
    if (isWorkspaceCwdChanged(body.cwd, assistant.primary ? undefined : assistant.cwd)) {
      return c.json({ error: assistant.primary ? PRIMARY_CWD_FORBIDDEN : CWD_IMMUTABLE }, 400);
    }
    if (body.rule !== undefined) {
      const edit = body.rule;
      if (!edit || typeof edit !== "object" || (edit.id !== undefined && (typeof edit.id !== "string" || !edit.id))) return c.json({ error: "规则无效。" }, 400);
      if (typeof edit.text !== "string" || !edit.text.trim() || edit.text.trim().length > 1000) return c.json({ error: "规则内容不能为空或超过 1000 字。" }, 400);
      const rules = store.rules(id);
      const existing = edit.id === undefined ? undefined : rules.find((item) => item.id === edit.id);
      if (edit.id !== undefined && !existing) return c.json({ error: "规则不存在。" }, 404);
      const text = edit.text.trim();
      if (rules.some((item) => item.id !== edit.id && item.text === text)) return c.json({ error: "规则内容已存在。" }, 400);
      const rule = { id: existing?.id ?? newId("r-"), text, changedAt: new Date().toISOString() };
      if (existing) Object.assign(existing, rule);
      else rules.push(rule);
      store.saveRules(id, rules);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule });
    }
    const result = await updateAssistant(runtime, id, body);
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/assistants/:id/topic-mode", async (c) => {
    const result = await enableAssistantTopics(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  // 让模型写标志物：只填空着的项；rewrite 整份重写。写失败也是 200，原因在 error 里并记在 assistant.faceError；written 是这次有没有写进东西
  app.post("/api/assistants/:id/look", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { rewrite?: boolean };
    const result = await runtime.assistantLook.write(c.req.param("id"), { rewrite: body.rewrite === true });
    if (!result.ok) return c.json({ error: result.error }, result.status as 200);
    return c.json({ assistant: result.assistant, written: result.written, ...(result.error ? { error: result.error } : {}) });
  });

  const topicErr = (c: { json: (data: unknown, status?: any) => any }, error: unknown) => {
    const status = error instanceof TopicError ? error.status : 500;
    return c.json({ error: error instanceof Error ? error.message : String(error) }, status);
  };

  app.get("/api/assistants/:id/topics", (c) => {
    try {
      return c.json(runtime.assistantTopics.list(c.req.param("id")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown;
      cwd?: unknown;
      text?: unknown;
      quote?: unknown;
      files?: unknown;
    };
    try {
      const aid = c.req.param("id");
      const result = await runtime.assistantTopics.create(aid, {
        ...body,
        via: undefined,
        beforeSend: (topicId) => runtime.channels.onWeb({ kind: "assistantTopic", assistantId: aid, topicId }),
      });
      return c.json(result, 201);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.patch("/api/assistants/:id/topics/:tid", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; cwd?: unknown };
    try {
      runtime.assistantTopics.requireAssistant(id);
      runtime.assistantTopics.requireTopic(id, tid);
      const currentCwd = resolveCwd({ kind: "assistantTopic", assistantId: id, topicId: tid }, store).value;
      if (isWorkspaceCwdChanged(body.cwd, currentCwd)) return c.json({ error: CWD_IMMUTABLE }, 400);
      return c.json(runtime.assistantTopics.rename(id, tid, body.title));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/close", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    try {
      return c.json(await runtime.assistantTopics.close(c.req.param("id"), c.req.param("tid"), body.note));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/reopen", (c) => {
    try {
      return c.json(runtime.assistantTopics.reopen(c.req.param("id"), c.req.param("tid")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.get("/api/assistants/:id/topics/:tid/items", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const limit = Number(c.req.query("limit") ?? 50);
      const before = c.req.query("before") ?? undefined;
      const around = c.req.query("around") ?? undefined;
      return c.json(router.items(id, { ...(before ? { before } : {}), ...(around ? { around } : {}), limit }, { topicId: tid }));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.get("/api/assistants/:id/topics/:tid/turns/:itemId", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const since = c.req.query("since");
      const turn = router.turnTranscript(id, c.req.param("itemId"), { topicId: tid }, since ? { since } : undefined);
      if (!turn) return c.json({ error: "找不到这一轮的记录" }, 404);
      return c.json(turn);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/messages", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; quote?: unknown; files?: unknown };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const files = Array.isArray(body.files) ? body.files.filter((path): path is string => typeof path === "string" && !!path) : [];
      if (!text && !files.length) return c.json({ error: "消息内容为空" }, 400);
      const quote = body.quote as { itemId?: unknown; text?: unknown } | undefined;
      if (quote !== undefined && (typeof quote?.itemId !== "string" || typeof quote?.text !== "string")) {
        return c.json({ error: "引用的消息无效：要 itemId 和 text" }, 400);
      }
      runtime.channels.onWeb({ kind: "assistantTopic", assistantId: id, topicId: tid });
      const item = await router.send(
        id,
        {
          text,
          ...(quote ? { quote: { itemId: quote.itemId as string, text: quote.text as string } } : {}),
          ...(files.length ? { files } : {}),
        },
        { topicId: tid },
      );
      return c.json({ item }, 202);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/read", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      router.read(id, { topicId: tid });
      runtime.channels.outbox.seenOnWeb({ kind: "assistantTopic", assistantId: id, topicId: tid });
      return c.json({ ok: true });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/stop", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      await router.stop(id, { topicId: tid });
      return c.json({ ok: true });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/compact", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const result = await router.compactManual(id, { topicId: tid });
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({
        ok: true,
        compacted: result.compacted,
        ...(result.contextPercent !== undefined ? { contextPercent: result.contextPercent } : {}),
      });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.get("/api/assistants/:id/topics/:tid/config", async (c) => {
    try {
      return c.json(await runtime.assistantTopics.configView(c.req.param("id"), c.req.param("tid")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.patch("/api/assistants/:id/topics/:tid/config", async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(await runtime.assistantTopics.updateConfig(c.req.param("id"), c.req.param("tid"), body));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  const validateTopicRuleBody = (
    body: unknown,
  ): { text: string } | { error: string } => {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "规则无效。" };
    const raw = body as { text?: unknown };
    if (raw.text === undefined) return { error: "规则无效。" };
    if (typeof raw.text !== "string" || !raw.text.trim() || raw.text.trim().length > 1000) {
      return { error: "规则内容不能为空或超过 1000 字。" };
    }
    return { text: raw.text.trim() };
  };

  app.post("/api/assistants/:id/topics/:tid/rules", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const parsed = validateTopicRuleBody(await c.req.json().catch(() => null));
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      if (store.topicRules(id, tid).some((item) => item.text === parsed.text)) {
        return c.json({ error: "规则内容已存在。" }, 400);
      }
      const rule = setTopicRule(store.assistantTopicConfigHost(id, tid), { text: parsed.text });
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule }, 201);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.put("/api/assistants/:id/topics/:tid/rules/:rid", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const parsed = validateTopicRuleBody(await c.req.json().catch(() => null));
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      const rules = store.topicRules(id, tid);
      const existing = rules.find((item) => item.id === rid);
      if (!existing) return c.json({ error: "规则不存在。" }, 404);
      if (rules.some((item) => item.id !== rid && item.text === parsed.text)) {
        return c.json({ error: "规则内容已存在。" }, 400);
      }
      const rule = setTopicRule(store.assistantTopicConfigHost(id, tid), { id: rid, text: parsed.text });
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.delete("/api/assistants/:id/topics/:tid/rules/:rid", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      deleteTopicRule(store.assistantTopicConfigHost(id, tid), rid);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof TopicError) return topicErr(c, error);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/rules/:rid/reset", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      resetTopicRule(store.assistantTopicConfigHost(id, tid), rid);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof TopicError) return topicErr(c, error);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  // 归档助手：档案、对话、规则和定时进归档，助手从列表移除
  app.post("/api/assistants/:id/archive", async (c) => {
    const result = await archiveAssistant(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.get("/api/groups/:id/skills", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try { return c.json(listSkills(groupSkillsDir(options.home, group.parentId ?? group.id))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.patch("/api/groups/:id/skills/:name", async (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return c.json({ error: "启用状态无效" }, 400);
    try {
      const skill = setSkillEnabled(groupSkillsDir(options.home, group.parentId ?? group.id), c.req.param("name"), body.enabled);
      bus.emit({ type: "skills", assistantId: group.ownerId });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/groups/:id/skills/:name/rollback", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try {
      const skill = rollbackSkill(groupSkillsDir(options.home, group.parentId ?? group.id), c.req.param("name"));
      bus.emit({ type: "skills", assistantId: group.ownerId });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.delete("/api/groups/:id/skills/:name", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try {
      const name = c.req.param("name");
      if (!listSkills(groupSkillsDir(options.home, group.parentId ?? group.id)).some((skill) => skill.name === name)) throw new Error("技能不存在");
      deleteSkill(runtime, group.ownerId, name, undefined, group.id, true);
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  // ---------- 群 ----------
  app.get("/api/groups", (c) => c.json(runtime.groups.list()));

  app.post("/api/groups", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      await runtime.computers.checkCwd(body?.cwd);
      return c.json(runtime.groups.create(body), 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/groups/:id/profile", async (c) => {
    const selected = store.group(c.req.param("id"));
    if (!selected) return c.json({ error: "群不存在" }, 404);
    const parent = selected.parentId ? store.group(selected.parentId)! : selected;
    const isTopic = Boolean(selected.parentId);
    const overrides = isTopic ? (selected.overrides ?? {}) : undefined;
    await runtime.models.get();
    const settings = runtime.settings.settings.models;
    const memberModels = Object.fromEntries(parent.members.flatMap((id) => {
      const assistant = store.assistant(id);
      if (!assistant) return [];
      return [[id, groupModelPick(assistant, parent, runtime.models, settings, overrides)]];
    }));
    const hiddenRules = isTopic ? topicHiddenRules(store.groupParentRules(parent.id), store.groupRuleOverrides(selected.id)) : [];
    const resolvedReplyMode = resolveReplyMode(groupNodeOf(selected), store);
    const replyMode = {
      value: resolvedReplyMode.value,
      source:
        resolvedReplyMode.source !== "global" &&
        resolvedReplyMode.source !== "default" &&
        resolvedReplyMode.source.kind === "groupTopic"
          ? ("topic" as const)
          : ("group" as const),
    };
    const defaultModel = groupDefaultModelPick(parent, overrides, runtime.models, settings);
    return c.json({
      group: selected,
      rules: store.groupRules(selected.id),
      hiddenRules,
      replyMode,
      defaultModel,
      memberModels,
    });
  });

  app.delete("/api/groups/:id/rules/:rid", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const rid = c.req.param("rid");
    if (group.parentId) {
      try {
        deleteTopicRule(store.groupTopicConfigHost(id), rid);
        return c.json({ ok: true });
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
      }
    }
    const rules = store.groupParentRules(id);
    const kept = rules.filter((rule) => rule.id !== rid);
    if (kept.length === rules.length) return c.json({ error: "规则不存在。" }, 404);
    store.saveGroupRules(id, kept);
    return c.json({ ok: true });
  });

  app.post("/api/groups/:id/rules/:rid/reset", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    if (!group.parentId) return c.json({ error: "只有话题可以恢复跟随规则。" }, 400);
    try {
      resetTopicRule(store.groupTopicConfigHost(id), c.req.param("rid"));
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.patch("/api/groups/:id", async (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const currentCwd = resolveCwd(groupNodeOf(group), store).value;
    if (isWorkspaceCwdChanged(body.cwd, currentCwd)) {
      return c.json({ error: CWD_IMMUTABLE }, 400);
    }
    if (body.rule !== undefined) {
      const edit = body.rule as { id?: unknown; text?: unknown };
      if (!edit || typeof edit !== "object" || (edit.id !== undefined && (typeof edit.id !== "string" || !edit.id))) return c.json({ error: "规则无效。" }, 400);
      if (typeof edit.text !== "string" || !edit.text.trim() || edit.text.trim().length > 1000) return c.json({ error: "规则内容不能为空或超过 1000 字。" }, 400);
      const rules = store.groupRules(id);
      const existing = edit.id === undefined ? undefined : rules.find((item) => item.id === edit.id);
      if (edit.id !== undefined && !existing) return c.json({ error: "规则不存在。" }, 404);
      const text = edit.text.trim();
      if (rules.some((item) => item.id !== edit.id && item.text === text)) return c.json({ error: "规则内容已存在。" }, 400);
      if (group.parentId) {
        const rule = setTopicRule(store.groupTopicConfigHost(id), {
          ...(edit.id !== undefined ? { id: edit.id as string } : {}),
          text,
        });
        return c.json({ ok: true, rule });
      }
      const parentRules = store.groupParentRules(id);
      const existingParent = edit.id === undefined ? undefined : parentRules.find((item) => item.id === edit.id);
      const rule = { id: existingParent?.id ?? newId("r-"), text, changedAt: new Date().toISOString() };
      if (existingParent) Object.assign(existingParent, rule);
      else parentRules.push(rule);
      store.saveGroupRules(id, parentRules);
      return c.json({ ok: true, rule });
    }
    try {
      if (body.models !== undefined) {
        const { models, ...rest } = body;
        await runtime.groups.updateModels(id, models);
        if (Object.keys(rest).length) return c.json(runtime.groups.update(id, rest));
        return c.json(store.group(id));
      }
      return c.json(runtime.groups.update(id, body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch("/api/groups/:id/members/:assistantId/models", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(await runtime.groups.updateMemberModels(id, c.req.param("assistantId"), body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/archive", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      await runtime.groups.archive(id);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    return c.json({ ok: true });
  });

  // 用户开一个话题：话题是挂在群下面的群，综合里落一张话题卡
  app.post("/api/groups/:id/topics", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; cwd?: unknown };
    try {
      await runtime.computers.checkCwd(body.cwd);
      return c.json(runtime.groups.createTopic(id, body.title, "user", body.cwd !== undefined ? { cwd: body.cwd } : undefined), 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 用户关闭话题：记录关闭结论；正在跑的回合和任务不停
  app.post("/api/groups/:id/close", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    try {
      return c.json(runtime.groups.closeByUser(id, body.note));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/reopen", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      return c.json(runtime.groups.reopen(id));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/groups/:id/items", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const limit = Number(c.req.query("limit") ?? 50);
    const before = c.req.query("before") ?? undefined;
    const around = c.req.query("around") ?? undefined;
    return c.json(runtime.groups.items(id, { ...(before ? { before } : {}), ...(around ? { around } : {}), limit }));
  });

  app.get("/api/groups/:id/turns/:itemId", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const assistantId = c.req.query("assistantId") || undefined;
    const turn = router.groupTurnTranscript(id, c.req.param("itemId"), assistantId, c.req.query("since") || undefined);
    if (!turn) return c.json({ error: "找不到这一轮的记录" }, 404);
    return c.json(turn);
  });

  app.get("/api/groups/:id/export", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const parent = group.parentId ? store.group(group.parentId) : undefined;
    const ownerName = store.assistant(group.ownerId)?.name ?? group.ownerId;
    const messages = itemsToExportMessages(runtime.groups.timeline(id), exportContext(ownerName));
    const title = parent ? `${parent.name} · ${group.name}` : group.name;
    const subtitle = parent ? (group.closeNote || parent.purpose || undefined) : (group.purpose || undefined);
    const now = new Date();
    const content = redactDesktopProxySecrets(
      redactWebhookSecrets(formatConversationMarkdown({
        title,
        ...(subtitle ? { subtitle } : {}),
        exportedAt: formatExportTime(now.toISOString()),
        messages,
      })),
      collectStoredDesktopProxySecrets(runtime.home),
    );
    const filename = safeExportFilename(title, formatExportDate(now));
    return c.json({ filename, content });
  });

  app.post("/api/groups/:id/messages", async (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; quote?: unknown; files?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const files = Array.isArray(body.files) ? body.files.filter((path): path is string => typeof path === "string" && !!path) : [];
    if (!text && !files.length) return c.json({ error: "消息内容为空" }, 400);
    const quote = body.quote as { itemId?: unknown; text?: unknown } | undefined;
    if (quote !== undefined && (typeof quote?.itemId !== "string" || typeof quote?.text !== "string")) return c.json({ error: "引用的消息无效：要 itemId 和 text" }, 400);
    try {
      runtime.channels.onWeb(groupNodeOf(group));
      const item = await runtime.groups.send(id, {
        text,
        ...(quote ? { quote: { itemId: quote.itemId as string, text: quote.text as string } } : {}),
        ...(files.length ? { files } : {}),
      });
      return c.json({ item }, 202);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/read", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    runtime.groups.read(id);
    runtime.channels.outbox.seenOnWeb(nodeOf("", { groupId: id }, runtime.store));
    return c.json({ ok: true });
  });

  app.post("/api/groups/:id/stop", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    await runtime.groups.stop(id);
    return c.json({ ok: true });
  });

  app.delete("/api/assistants/:id/rules/:rid", (c) => {
    const id = c.req.param("id");
    const rules = store.rules(id).filter((rule) => rule.id !== c.req.param("rid"));
    store.saveRules(id, rules);
    bus.emit({ type: "profile", assistantId: id });
    return c.json({ ok: true });
  });

  app.post("/api/delegations/:id/retry", async (c) => {
    const record = store.delegation(c.req.param("id"));
    if (!record) return c.json({ error: "委派不存在" }, 404);
    if (record.status !== "interrupted") return c.json({ error: "只有已中断的委派可以重新转交" }, 400);
    try {
      return c.json({ delegation: await runtime.delegations.retry(record) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/approvals/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as AnswerApprovalBody;
    // 多问题卡只带 answers（没写补充说明）也算答了；登录卡的「我自己登录」单独一个标记
    if (body.key === undefined && body.text === undefined && body.candidateId === undefined && body.folder === undefined && !body.self && !body.answers?.length) return c.json({ error: "缺答案：key、text、answers 至少给一个" }, 400);
    const approval = runtime.store.approval(c.req.param("id"));
    if (approval) runtime.channels.onWeb(nodeOf(approval.assistantId, approval, runtime.store));
    const result = await answerApproval(runtime, c.req.param("id"), {
      ...(body.key !== undefined ? { key: body.key } : {}),
      ...(body.candidateId !== undefined ? { candidateId: body.candidateId } : {}),
      ...(body.folder !== undefined ? { folder: body.folder } : {}),
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.answers?.length ? { answers: body.answers } : {}),
      ...(body.self ? { self: true } : {}),
      ...(typeof body.username === "string" ? { username: body.username } : {}),
      ...(typeof body.password === "string" ? { password: body.password } : {}),
      ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    });
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/approvals/:id/capture", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { action?: unknown; username?: unknown; notes?: unknown; provider?: unknown };
    if (body.action !== "save" && body.action !== "dismiss") return c.json({ error: "缺操作：save 或 dismiss" }, 400);
    const result = await answerLoginCapture(runtime, c.req.param("id"), {
      action: body.action,
      ...(typeof body.username === "string" ? { username: body.username } : {}),
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
      ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
    });
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  const postCard = async (c: Context, cardId: string) => {
    const existing = store.card(cardId);
    const maxBodyBytes = existing?.appInstall || existing?.appEnv
      ? MAX_APP_CARD_ACTION_BODY_BYTES
      : MAX_CARD_ACTION_BODY_BYTES;
    const contentLength = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      return c.json({ error: `卡片操作请求不能超过 ${maxBodyBytes} 字节` }, 413);
    }
    let raw: Buffer;
    try {
      raw = await readLimitedBody(c.req.raw, maxBodyBytes);
    } catch (error) {
      const status = (error as { status?: number })?.status === 413 ? 413 : 400;
      const message = error instanceof Error ? error.message : "读取请求正文失败";
      return c.json({ error: message }, status as 400 | 413);
    }
    let body: CardActionRequest;
    try {
      body = (raw.length ? JSON.parse(raw.toString("utf8")) : {}) as CardActionRequest;
    } catch {
      return c.json({ error: "卡片操作请求不是有效的 JSON" }, 400);
    }
    const result = await answerCard(runtime, cardId, body);
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  };

  const patchCard = async (c: Context, cardId: string) => {
    const contentLength = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > MAX_CARD_VALUES_BODY_BYTES) {
      return c.json({ error: `卡片存值请求不能超过 ${MAX_CARD_VALUES_BODY_BYTES} 字节` }, 413);
    }
    let raw: Buffer;
    try {
      raw = await readLimitedBody(c.req.raw, MAX_CARD_VALUES_BODY_BYTES);
    } catch (error) {
      const status = (error as { status?: number })?.status === 413 ? 413 : 400;
      const message = error instanceof Error ? error.message : "读取请求正文失败";
      return c.json({ error: message }, status as 400 | 413);
    }
    let body: CardValuesRequest;
    try {
      body = (raw.length ? JSON.parse(raw.toString("utf8")) : {}) as CardValuesRequest;
    } catch {
      return c.json({ error: "卡片存值请求不是有效的 JSON" }, 400);
    }
    const result = saveCardValues(runtime, cardId, body);
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  };

  app.post("/api/cards/:id", (c) => {
    const card = runtime.store.card(c.req.param("id"));
    if (card) runtime.channels.onWeb(nodeOf(card.owner.assistantId, card, runtime.store));
    return postCard(c, c.req.param("id"));
  });
  app.patch("/api/cards/:id/values", (c) => patchCard(c, c.req.param("id")));

  // 单张卡的网页（/card.html）：登录了按 id 或消息位置取；聊天软件里的链接带票，票只管那一张
  app.get("/api/cards", (c) => {
    const page = readCardPage(runtime, new URL(c.req.url).searchParams);
    return page ? c.json(page) : c.json({ error: t("卡片不存在") }, 404);
  });
  const ticketed = (act: (c: Context, cardId: string) => Promise<Response>) => async (c: Context) => {
    const page = openCardTicket(runtime, c.req.param("ticket") ?? "");
    if (!page) return c.json({ error: t("链接已过期，请返回聊天重新打开。") }, 410);
    return page.record ? act(c, page.record.id) : c.json({ error: t("卡片不存在") }, 404);
  };
  app.get(`${CARD_TICKET_PATH}:ticket`, (c) => {
    const page = openCardTicket(runtime, c.req.param("ticket"));
    return page ? c.json(page) : c.json({ error: t("链接已过期，请返回聊天重新打开。") }, 410);
  });
  app.post(`${CARD_TICKET_PATH}:ticket`, ticketed(postCard));
  app.patch(`${CARD_TICKET_PATH}:ticket`, ticketed(patchCard));

  app.post("/api/drafts/:id/create", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { topics?: unknown };
    const result = await createFromDraft(
      runtime,
      c.req.param("id"),
      typeof body.topics === "boolean" ? { topics: body.topics } : undefined,
    );
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/drafts/:id/dismiss", (c) => {
    const result = dismissDraft(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/routines", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      assistantId?: string;
      groupId?: string;
      topicId?: string;
      active?: boolean;
      name?: string;
      instruction?: string;
      schedules?: string[];
      check?: RoutineCheck;
      once?: boolean;
    };
    if ((!body.assistantId && !body.groupId) || !body.name || !body.instruction || !body.schedules?.length) {
      return c.json({ error: "缺字段：assistantId、name、instruction、schedules" }, 400);
    }
    try {
      const routine = routines.create({
        assistantId: body.assistantId ?? "",
        ...(body.groupId ? { groupId: body.groupId } : {}),
        ...(body.topicId !== undefined ? { topicId: body.topicId } : {}),
        name: body.name,
        instruction: body.instruction,
        // 界面上建的：「要做的事」是用户自己写的，也没有助手转述时那一轮的原话
        instructionBy: "user",
        schedules: body.schedules,
        ...(body.active !== undefined ? { active: body.active } : {}),
        ...(body.check ? { check: body.check } : {}),
        ...(body.once ? { once: true } : {}),
      });
      return c.json({ routine });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch("/api/routines/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      assistantId?: string;
      groupId?: string;
      name?: string;
      instruction?: string;
      schedules?: string[];
      active?: boolean;
      check?: RoutineCheck | null;
      once?: boolean;
    };
    try {
      const id = c.req.param("id");
      const found = store.routine(id);
      // 界面常常整张表单一起提交：内容没变的不算用户改了它
      const changed = typeof body.instruction === "string" && body.instruction !== found?.instruction;
      const { instructionBy: _ignoredBy, userWords: _ignoredWords, skill: _ignoredSkill, ...patch } = body as typeof body & { instructionBy?: unknown; userWords?: unknown; skill?: unknown };
      const routine = routines.update(id, {
        ...patch,
        ...(changed ? { instructionBy: "user" } : {}),
      });
      return c.json({ routine });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.delete("/api/routines/:id", (c) => {
    try {
      routines.remove(c.req.param("id"));
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
    }
  });


  // ---------- 入站 Webhook ----------
  // 别的程序（手机脚本、GitHub、路由器……）调的地址。不走登录 Cookie：带的是这条 Webhook 自己的密钥。
  // 路线：POST /api/webhooks/in/<endpointId>，正文 JSON / 表单 / 纯文本都收，最多 256 KB。
  app.post(`${WEBHOOK_PATH_PREFIX}/:endpointId`, async (c) => {
    const endpointId = c.req.param("endpointId");
    const record = runtime.webhooks.byEndpoint(endpointId);
    if (!record) return c.json({ error: "没有这个 webhook 地址" }, 404);
    const deliveryId = deliveryIdOf(c);
    // 不在这里先看锁：锁只挡错的密钥，对的密钥锁着也要进得来（见 WebhookManager.settle）
    // Bearer 模式先验密钥再读正文，避免未鉴权大请求占内存
    if (record.auth === "bearer") {
      let authorized: boolean;
      try {
        authorized = runtime.webhooks.checkBearer(endpointId, bearerOf(c.req.header("authorization") ?? c.req.header("x-webhook-secret")));
      } catch (error) {
        runtime.webhooks.noteLockedAttempt(record, deliveryId);
        return c.json({ error: error instanceof Error ? error.message : "暂时锁住" }, 429);
      }
      if (!authorized) {
        runtime.webhooks.recordAuthFailure(record, deliveryId, 401, "密钥不对。");
        return c.json({ error: "密钥不对" }, 401);
      }
    }
    // 预检 Content-Length，再逐块流式读取，超过 256 KB 立即取消流并返回 413
    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader !== undefined) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > WEBHOOK_MAX_BODY_BYTES) {
        return c.json({ error: `正文超过 ${WEBHOOK_MAX_BODY_BYTES} 字节` }, 413);
      }
    }
    let raw: Buffer;
    try {
      raw = await readLimitedBody(c.req.raw, WEBHOOK_MAX_BODY_BYTES);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400;
      return c.json({ error: error instanceof Error ? error.message : "读取请求正文失败" }, status as 400);
    }
    if (record.auth === "hmac") {
      let authorized: boolean;
      try {
        authorized = runtime.webhooks.checkSignature(endpointId, raw, c.req.header("x-webhook-signature"));
      } catch (error) {
        runtime.webhooks.noteLockedAttempt(record, deliveryId);
        return c.json({ error: error instanceof Error ? error.message : "暂时锁住" }, 429);
      }
      if (!authorized) {
        runtime.webhooks.recordAuthFailure(record, deliveryId, 401, "密钥不对。");
        return c.json({ error: "密钥不对" }, 401);
      }
    }
    const text = raw.toString("utf8");
    const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    let payload: unknown;
    if (!text) payload = {};
    else if (contentType.includes("json") || (!contentType && /^\s*[[{]/.test(text))) {
      try { payload = JSON.parse(text); } catch { return c.json({ error: "正文不是合法的 JSON" }, 400); }
    } else if (contentType.includes("application/x-www-form-urlencoded")) payload = Object.fromEntries(new URLSearchParams(text));
    else payload = text;
    // 事件类型会进任务标题和对话里的摘要（不在外部数据的定界块里）：只留常见事件名用的字符
    const eventName = (c.req.header("x-webhook-event") ?? c.req.header("x-event-type") ?? c.req.header("x-github-event") ?? "").replace(/[^\w.:-]/g, "").slice(0, 100);
    try {
      const result = await runtime.webhooks.receive(endpointId, {
        payload,
        ...(contentType ? { contentType } : {}),
        ...(eventName ? { eventName } : {}),
        ...(c.req.header("user-agent") ? { userAgent: c.req.header("user-agent")! } : {}),
        deliveryId,
      });
      return c.json({ ok: true, ...result.receipt }, result.status as 200);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      // 我们自己定的拒收理由（停用、限流……）照说；内部出错的原文只进投递记录，不回给外部发送方
      if (status >= 500) return c.json({ error: "投递失败，详情看 Hob 设置里的投递记录" }, 500);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, status as 400);
    }
  });

  // 管理接口（要登录）：列出、新建、改、停用、换密钥、删、试跑、看投递记录
  app.get("/api/webhooks", (c) => c.json(runtime.webhooks.snapshot(webhookBase(c))));
  app.post("/api/webhooks", async (c) => {
    const body = (await c.req.json().catch(() => null)) as WebhookInput | null;
    if (!body || typeof body !== "object") return c.json({ error: "缺字段：至少要有 name 和 assistantId" }, 400);
    try {
      return c.json(runtime.webhooks.create(body, webhookBase(c)), 201);
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, ((error as { status?: number }).status ?? 400) as 400);
    }
  });
  app.patch("/api/webhooks/assistants/:assistantId", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { maxPendingRuns?: unknown } | null;
    if (!body || typeof body !== "object" || !("maxPendingRuns" in body)) {
      return c.json({ error: "请求体需要包含 maxPendingRuns（整数或 null）" }, 400);
    }
    const raw = body.maxPendingRuns;
    if (raw !== null && (typeof raw !== "number" || !Number.isInteger(raw))) {
      return c.json({ error: "maxPendingRuns 必须是整数或 null" }, 400);
    }
    try {
      return c.json(runtime.webhooks.setAssistantLimit(c.req.param("assistantId"), raw));
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, ((error as { status?: number }).status ?? 400) as 400);
    }
  });
  app.get("/api/webhooks/:id", (c) => {
    const found = runtime.webhooks.get(c.req.param("id"));
    if (!found) return c.json({ error: "没有这条 Webhook" }, 404);
    return c.json({ webhook: found, attempts: runtime.webhooks.attemptsFor(found.id) });
  });
  app.patch("/api/webhooks/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as WebhookPatch | null;
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是对象" }, 400);
    try {
      const updated = runtime.webhooks.updateWithCredential(c.req.param("id"), body, webhookBase(c));
      return updated ? c.json(updated) : c.json({ error: "没有这条 Webhook" }, 404);
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, ((error as { status?: number }).status ?? 400) as 400);
    }
  });
  app.delete("/api/webhooks/:id", (c) => (runtime.webhooks.remove(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "没有这条 Webhook" }, 404)));
  // 换密钥：地址不变，旧密钥立即失效。新密钥的明文只在这个返回里出现一次。
  app.post("/api/webhooks/:id/rotate", (c) => {
    const rotated = runtime.webhooks.rotateSecret(c.req.param("id"), webhookBase(c));
    return rotated ? c.json(rotated) : c.json({ error: "没有这条 Webhook" }, 404);
  });
  // 界面上的「试跑」：走和真投递一样的路，但不管停用、事件类型、正文过滤和限流
  app.post("/api/webhooks/:id/test", async (c) => {
    try {
      return c.json(await runtime.webhooks.test(c.req.param("id")), 202);
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, ((error as { status?: number }).status ?? 400) as 400);
    }
  });

  registerChannelRoutes(app, runtime);
  registerComputerRoutes(app, runtime);

  // 远程访问（Tailscale serve / funnel）：多用户服务器上由管理员在启动配置里定死，不开放此接口
  app.get("/api/remote-access", async (c) => {
    if (runtime.config.multiUser) return c.json({ error: t("多用户模式不支持远程访问设置。") }, 404);
    return c.json(await runtime.tailscale.view());
  });
  app.put("/api/remote-access", async (c) => {
    if (runtime.config.multiUser) return c.json({ error: t("多用户模式不支持远程访问设置。") }, 404);
    const body = (await c.req.json().catch(() => null)) as { mode?: unknown } | null;
    const mode = body?.mode;
    if (mode !== "off" && mode !== "serve" && mode !== "funnel") {
      return c.json({ error: t("远程访问模式无效，请填 off、serve 或 funnel。") }, 400);
    }
    return c.json(await runtime.tailscale.setMode(mode));
  });
  registerMultiUserRoutes(app, runtime);

  app.post("/api/routines/:id/run", async (c) => {
    try {
      const result = await routines.runNow(c.req.param("id"));
      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.post("/api/jobs/:id/sediment", (c) => {
    const id = c.req.param("id");
    if (!store.job(id)) return c.json({ error: "任务不存在" }, 404);
    try { jobs.startSediment(id); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  });

  app.post("/api/jobs/:id/reply", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: string };
    if (!body.text?.trim()) return c.json({ error: "消息是空的" }, 400);
    try {
      await jobs.reply(c.req.param("id"), body.text.trim(), "user");
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.post("/api/jobs/:id/stop", async (c) => {
    await jobs.stop(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.put("/api/jobs/:id/keep-work", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { keepWork?: unknown };
    if (typeof body.keepWork !== "boolean") return c.json({ error: "keepWork 要填 true 或 false" }, 400);
    try {
      return c.json({ job: jobs.setKeepWork(c.req.param("id"), body.keepWork) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.get("/api/storage", (c) => c.json(runtime.cleanup.storageView()));

  app.post("/api/storage/refresh", async (c) => {
    return c.json({ stats: await runtime.cleanup.refreshStats() });
  });

  app.post("/api/storage/cleanup", async (c) => {
    try {
      const result = await runtime.cleanup.runCleanup("manual");
      const { stats } = runtime.cleanup.storageView();
      return c.json({ result, stats });
    } catch (error) {
      const { stats } = runtime.cleanup.storageView();
      return c.json({ error: error instanceof Error ? error.message : String(error), stats }, 400);
    }
  });

  app.get("/api/knowledge", async (c) => {
    const limit = Number(c.req.query("limit"));
    const exact = c.req.query("exact") === "1" || c.req.query("exact") === "true";
    return c.json(await runtime.knowledge.list({ origin: c.req.query("origin"), collection: c.req.query("collection"), kind: c.req.query("kind"), assistantId: c.req.query("assistantId"), groupId: c.req.query("groupId"), ...(c.req.query("topicId") ? { topicId: c.req.query("topicId")! } : {}), ...(exact ? { exact: true } : {}), q: c.req.query("q"), before: c.req.query("before"), ...(Number.isFinite(limit) && limit > 0 ? { limit: Math.floor(limit) } : {}) }));
  });

  app.post("/api/knowledge/collections", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: unknown };
    if (typeof body.name !== "string" || !body.name.trim()) return c.json({ error: "名称不能为空" }, 400);
    const collection = await runtime.knowledge.createCollection(body.name.trim());
    return c.json({ collection: { ...collection, count: 0 } });
  });

  app.patch("/api/knowledge/collections/:id", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: unknown };
    if (typeof body.name !== "string" || !body.name.trim()) return c.json({ error: "名称不能为空" }, 400);
    const collection = await runtime.knowledge.renameCollection(c.req.param("id"), body.name.trim());
    if (!collection) return c.json({ error: "知识库不存在" }, 404);
    const count = (await runtime.knowledge.list()).collections.find((item) => item.id === collection.id)?.count ?? 0;
    return c.json({ collection: { ...collection, count } });
  });

  app.delete("/api/knowledge/collections/:id", async (c) => {
    const deleted = await runtime.knowledge.deleteCollection(c.req.param("id"));
    if (deleted === undefined) return c.json({ error: "知识库不存在" }, 404);
    return c.json({ deleted });
  });

  app.get("/api/knowledge/entries/:id", async (c) => {
    const raw = c.req.query("chunk");
    if (raw !== undefined && !/^\d+$/.test(raw)) return c.json({ error: "段号无效" }, 400);
    const view = await runtime.knowledge.entry(c.req.param("id"), raw === undefined ? undefined : Number(raw));
    return view ? c.json(view) : c.json({ error: "条目不存在" }, 404);
  });

  app.post("/api/knowledge/collections/:id/reindex", async (c) => {
    return await runtime.knowledge.reindex(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "知识库不存在" }, 404);
  });

  app.patch("/api/knowledge/entries/:id", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: unknown; collections?: unknown };
    if ((body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) || (body.collections !== undefined && (!Array.isArray(body.collections) || !body.collections.every((id) => typeof id === "string")))) return c.json({ error: "条目参数无效" }, 400);
    try {
      const entry = await runtime.knowledge.updateEntry(c.req.param("id"), { ...(typeof body.name === "string" ? { name: body.name.trim() } : {}), ...(Array.isArray(body.collections) ? { collections: body.collections as string[] } : {}) });
      return entry ? c.json({ entry }) : c.json({ error: "条目不存在" }, 404);
    } catch (error) {
      if (error instanceof Error && error.message === "知识库不存在") return c.json({ error: error.message }, 404);
      throw error;
    }
  });

  app.delete("/api/knowledge/entries/:id", async (c) => {
    return await runtime.knowledge.deleteEntry(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "条目不存在" }, 404);
  });

  app.post("/api/knowledge/upload", async (c) => {
    const collectionId = c.req.query("collection");
    if (!collectionId || !(await runtime.knowledge.list()).collections.some((item) => item.id === collectionId)) return c.json({ error: "知识库不存在" }, 404);
    const body = await c.req.parseBody({ all: true });
    const files = Object.values(body).flatMap((value) => Array.isArray(value) ? value : [value]).filter((value): value is File => value instanceof File);
    if (!files.length) return c.json({ error: "没有收到文件" }, 400);
    if (files.some((file) => file.size > 100 * 1024 * 1024)) return c.json({ error: "文件超过 100 MB" }, 400);
    const dir = join(options.home, "knowledge", "incoming");
    mkdirSync(dir, { recursive: true });
    const entries = [];
    for (const file of files) {
      const name = file.name.replace(/[/\\\\]/g, "_") || "file";
      const path = join(dir, `${newId("u-")}-${name}`);
      try {
        writeFileSync(path, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
        const entry = await runtime.knowledge.upload({ path, name }, collectionId);
        if (entry) entries.push(entry);
      } catch (error) {
        if (error instanceof Error && error.message === "知识库不存在") return c.json({ error: error.message }, 404);
        throw error;
      } finally { rmSync(path, { force: true }); }
    }
    return c.json({ entries });
  });

  app.post("/api/uploads", async (c) => {
    const groupId = (c.req.query("groupId") ?? "").trim();
    const assistantId = (c.req.query("assistantId") ?? "").trim();
    let uploads: string;
    if (groupId) {
      if (!store.group(groupId)) return c.json({ error: `群不存在：${groupId}` }, 404);
      uploads = store.groupFiles(groupId, "uploads");
    } else {
      if (!assistantId) return c.json({ error: "缺少 assistantId 或 groupId：上传的文件要放在某个助手或群的目录下" }, 400);
      if (!store.assistant(assistantId)) return c.json({ error: `助手不存在：${assistantId}` }, 404);
      uploads = assistantFilesDir(options.home, assistantId, "uploads");
    }
    const body = await c.req.parseBody({ all: true });
    const saved: { path: string; name: string }[] = [];
    const values = Object.values(body).flatMap((value) => (Array.isArray(value) ? value : [value]));
    try { checkDisk(options.home, values.reduce((sum, value) => sum + (value instanceof File ? value.size : 0), 0)); }
    catch (error) { if (error instanceof QuotaError) return c.json({ error: error.message, code: error.code, limit: error.limit }, 402); throw error; }
    for (const value of values) {
      if (!(value instanceof File)) continue;
      saved.push(saveUploadBuffer(uploads, value.name, Buffer.from(await value.arrayBuffer())));
    }
    if (!saved.length) return c.json({ error: "没有收到文件" }, 400);
    return c.json({ files: saved.map((item) => item.path), file: saved[0] });
  });

  app.get("/api/files", async (c) => {
    const requested = c.req.query("path");
    const lookup = requested ? lookupFile(options.home, requested, workDirs()) : null;
    const nosniff = { "x-content-type-options": "nosniff" };
    if (!lookup) return c.json({ error: "缺 path" }, 400, nosniff);
    if (!lookup.ok) return c.json({ error: lookup.error }, lookup.status, nosniff);
    const { info } = lookup;
    // 能跑脚本的类型（html / svg / xml）：默认当附件下载，只有预览面板带 ?inline=1 才内联，并且始终加 sandbox CSP
    const scriptable = info.kind === "html" || info.kind === "svg" || info.kind === "xml";
    // 代码/纯文本按扩展名只有 octet-stream，不带 charset 会被浏览器当 latin1 解码，中文变乱码
    const mime = info.text && !info.mime.includes("charset") ? `${info.mime}; charset=utf-8` : info.mime;
    const headers: Record<string, string> = { ...nosniff, "content-type": mime };
    if (scriptable) {
      headers["content-security-policy"] = info.kind === "html"
        ? info.page && c.req.query("inline") === "1" ? "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox" : "sandbox allow-scripts"
        : "sandbox";
      const name = encodeURIComponent(info.name);
      headers["content-disposition"] = `${c.req.query("inline") === "1" ? "inline" : "attachment"}; filename*=UTF-8''${name}`;
    }
    // 对话里的图片只要缩略图（?thumb=1）；缩不了 / 不值得缩就给原图
    if (c.req.query("thumb") === "1" && info.kind === "image") {
      const thumb = await thumbnail(options.home, info);
      if (thumb) return c.body(new Uint8Array(thumb.data), 200, { ...nosniff, "content-type": thumb.mime, "cache-control": "private, max-age=604800" });
    }
    // 文本只拉 1 MB：预览面板对超大文件只显示前 1 MB，剩下的走下载
    const { size, body } = streamChecked(info.path, info.text && c.req.query("truncate") === "1" ? MAX_TEXT_BYTES : undefined);
    return c.body(body, 200, { ...headers, "content-length": String(size) });
  });

  // 预览面板要的元数据：大小、修改时间、类型、是不是文本
  app.get("/api/files/meta", (c) => {
    const requested = c.req.query("path");
    if (!requested) return c.json({ error: "缺 path" }, 400);
    const lookup = lookupFile(options.home, requested, workDirs());
    if (!lookup.ok) return c.json({ error: lookup.error }, lookup.status);
    const { info } = lookup;
    const meta: FileMeta = {
      path: info.path,
      name: info.name,
      size: info.size,
      modifiedAt: info.modifiedAt,
      mime: info.mime,
      kind: info.kind,
      text: info.text,
      ...(info.page ? { page: true } : {}),
    };
    return c.json(meta);
  });

  // 任务工作目录，一次只列一层。
  app.get("/api/jobs/:id/files", (c) => {
    const job = store.job(c.req.param("id"));
    if (!job) return c.json({ error: "任务不存在" }, 404);
    try {
      return c.json(listJobFiles(options.home, localCwd(job.cwd) ?? store.workDirPath(job.id, job.assistantId), c.req.query("path")));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "无法读取工作目录" }, 400);
    }
  });

  app.get("/api/apps", (c) => c.json({ apps: runtime.apps.list().map((rec) => runtime.apps.summary(rec)) }));
  // 应用从哪个地址提供：只显示，改在启动配置 config.json 的 apps 段里改，改完重启 Hob
  app.get("/api/apps/settings", (c) => c.json(runtime.apps.settings()));

  const appOrNotFound = (c: { req: { param: (name: string) => string } }) => {
    const rec = runtime.apps.get(c.req.param("id"));
    return rec ?? null;
  };
  app.get("/api/apps/:id/log", (c) => {
    const rec = appOrNotFound(c);
    return rec ? c.json({ lines: runtime.apps.logs(rec.id) }) : c.json({ error: "应用不存在" }, 404);
  });
  // 打开一个应用时的数据：今天、7 天、30 天的访问，最近一次访问，14 天曲线，7 天重启次数
  app.get("/api/apps/:id/stats", (c) => {
    const rec = appOrNotFound(c);
    return rec ? c.json(runtime.apps.statsOf(rec)) : c.json({ error: "应用不存在" }, 404);
  });
  // 应用配置与自定义环境变量：受登录鉴权保护，绝不返回任何敏感明文
  app.get("/api/apps/:id/config", (c) => {
    const rec = appOrNotFound(c);
    return rec ? c.json(runtime.apps.configView(rec)) : c.json({ error: "应用不存在" }, 404);
  });
  app.put("/api/apps/:id/config", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => null)) as AppConfigUpdateRequest | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: userError("请求体无效") }, 400);
    }
    try {
      return c.json(await runtime.apps.saveConfig(rec, body));
    } catch (error) {
      if (error instanceof AppMissingConfigError) {
        return c.json({ error: userError(`缺少必填配置项：${error.missing.join("、")}`), missing: error.missing }, 400);
      }
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    }
  });
  app.post("/api/apps/:id/start", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    try {
      runtime.apps.assertReadyToStart(rec);
      if (!rec.running) await runtime.apps.run(rec);
      return c.json({ app: runtime.apps.summary(rec) });
    } catch (error) {
      if (error instanceof AppMissingConfigError) {
        return c.json({ error: userError(error.message), missing: error.missing }, 400);
      }
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    }
  });
  app.post("/api/apps/:id/stop", (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    runtime.apps.stop(rec);
    return c.json({ app: runtime.apps.summary(rec) });
  });
  app.post("/api/apps/:id/restart", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    try {
      runtime.apps.assertReadyToStart(rec);
      runtime.apps.stop(rec);
      await runtime.apps.run(rec);
      return c.json({ app: runtime.apps.summary(rec) });
    } catch (error) {
      if (error instanceof AppMissingConfigError) {
        return c.json({ error: userError(error.message), missing: error.missing }, 400);
      }
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    }
  });
  app.put("/api/apps/:id/access", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { access?: unknown };
    if (body.access !== "private" && body.access !== "key" && body.access !== "public") return c.json({ error: "access 要填 private、key 或 public" }, 400);
    runtime.apps.setAccess(rec, body.access);
    return c.json({ app: runtime.apps.summary(rec) });
  });
  app.put("/api/apps/:id/autostart", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { autostart?: unknown };
    if (typeof body.autostart !== "boolean") return c.json({ error: "autostart 要填 true 或 false" }, 400);
    runtime.apps.setAutostart(rec, body.autostart);
    return c.json({ app: runtime.apps.summary(rec) });
  });
  // 图标的图片由 Hob 自己发（设过的优先，其次是应用自带的）：地址里带版本，文件变了地址跟着变，可以长缓存
  app.get("/api/apps/:id/icon", (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const file = runtime.apps.iconFile(rec);
    if (!file) return c.json({ error: "这个应用没有图片图标" }, 404, { "cache-control": "no-store" });
    return c.body(new Uint8Array(readInside(options.home, file)), 200, {
      "content-type": getMimeType(file) ?? "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      // 允许 SVG：直接打开这张图时脚本不许跑（嵌在 <img> 里本来就不会跑）
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });
  // 换图标（应用详情里的「换图标」）：kind 是 preset（name、color）、image（file）或 default（用默认）。
  // 用户在界面上设的记成 by: "user"，之后助手用 start_app 重启不会覆盖它。
  app.post("/api/apps/:id/icon", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = await c.req.parseBody({ all: true }).catch(() => null);
    if (!body) return c.json({ error: "没有收到表单：少了 kind" }, 400);
    const kind = String(body.kind ?? "");
    if (kind === "default") {
      runtime.apps.setIcon(rec, undefined);
      return c.json({ app: runtime.apps.summary(rec) });
    }
    if (kind === "preset") {
      const name = String(body.name ?? "");
      const color = String(body.color ?? "");
      if (!isAppIconPreset(name)) return c.json({ error: "没有这个预设图标。" }, 400);
      runtime.apps.setIcon(rec, { kind: "preset", name, color: isAppIconTint(color) ? color : appIconTint(rec.id), by: "user" });
      return c.json({ app: runtime.apps.summary(rec) });
    }
    if (kind === "image") {
      const file = Object.values(body).flatMap((value) => (Array.isArray(value) ? value : [value])).find((value): value is File => value instanceof File);
      if (!file) return c.json({ error: "没有收到图片。" }, 400);
      if (file.size > 2 * 1024 * 1024) return c.json({ error: "图片超过 2 MB，换一张小一点的。" }, 400);
      const ext = iconUploadExt(file.type, file.name);
      if (!ext) return c.json({ error: "只收图片：PNG、JPG、WebP、GIF、SVG、AVIF 都行。" }, 400);
      runtime.apps.saveIconImage(rec, Buffer.from(await file.arrayBuffer()), ext, "user");
      return c.json({ app: runtime.apps.summary(rec) });
    }
    return c.json({ error: "kind 要填 preset、image 或 default。" }, 400);
  });
  // 访问密钥和带密钥的链接：只给登录的用户（上面 /api/* 已挡），不进 AppSummary、事件和工具返回
  app.get("/api/apps/:id/key", (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    return c.json({ key: runtime.apps.keyOf(rec), url: runtime.apps.keyUrl(rec) });
  });
  app.post("/api/apps/:id/key/reset", (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    runtime.apps.resetKey(rec);
    return c.json({ key: rec.key!, url: runtime.apps.keyUrl(rec) });
  });
  app.post("/api/apps/install", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { appId?: unknown; source?: unknown; assistantId?: unknown; values?: unknown; start?: unknown; expectedVersion?: unknown; expectedSnapshot?: unknown } | null;
    try {
      const appId = typeof body?.appId === "string" ? body.appId.trim() : "";
      const assistantId = typeof body?.assistantId === "string" ? body.assistantId.trim() : "";
      if (!appId) throw new Error("缺少 appId");
      if (!assistantId) throw new Error("请选择要装到哪个助手下");
      const expectedVersion = typeof body?.expectedVersion === "string" ? body.expectedVersion.trim() : "";
      const expectedSnapshot = typeof body?.expectedSnapshot === "string" ? body.expectedSnapshot.trim() : "";
      if (!expectedVersion || !expectedSnapshot) {
        return c.json({ error: userError("缺少市场应用版本或快照信息，请刷新页面后重试。") }, 400);
      }
      const source = typeof body?.source === "string" && body.source.trim() ? body.source.trim() : undefined;
      const values = body?.values && typeof body.values === "object" && !Array.isArray(body.values) ? (body.values as Record<string, unknown>) : undefined;
      const start = typeof body?.start === "boolean" ? body.start : undefined;
      return c.json(await installMarketApp(runtime, { appId, source, assistantId, values, start, expectedVersion, expectedSnapshot }));
    } catch (error) {
      const status = error instanceof AppSnapshotMismatchError ? 409 : 400;
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, status);
    }
  });
  app.post("/api/apps/:id/update", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { confirmOverwrite?: unknown; values?: unknown; expectedVersion?: unknown; expectedSnapshot?: unknown };
    try {
      const expectedVersion = typeof body?.expectedVersion === "string" ? body.expectedVersion.trim() : "";
      const expectedSnapshot = typeof body?.expectedSnapshot === "string" ? body.expectedSnapshot.trim() : "";
      if (!expectedVersion || !expectedSnapshot) {
        return c.json({ error: userError("缺少市场应用版本或快照信息，请刷新页面后重试。") }, 400);
      }
      const values = body?.values && typeof body.values === "object" && !Array.isArray(body.values) ? (body.values as Record<string, unknown>) : undefined;
      return c.json(await updateMarketApp(runtime, rec.id, { confirmOverwrite: body?.confirmOverwrite === true, values, expectedVersion, expectedSnapshot }));
    } catch (error) {
      const status = error instanceof AppSnapshotMismatchError ? 409 : 400;
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, status);
    }
  });
  app.post("/api/apps/:id/rollback", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    try {
      return c.json(await rollbackMarketApp(runtime, rec.id));
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    }
  });
  // 把一个应用导出成可以发给别人、对方导入就能用的 zip（密钥扫描命中会拦下并写清原因）
  app.get("/api/apps/:id/export", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    // 服务器版：先由容器把代码整份送出来，查的和打包的是同一份
    const sandbox = sandboxFor(options.home);
    const copy = join(options.home, "cache", `export-${randomUUID()}`);
    try {
      assertCodeHere(rec);
      if (sandbox.kind === "container") await sandbox.copyOut(rec.dir, copy, [".git", "node_modules", ".venv", "__pycache__"]);
      const { filename, zip } = exportAppZip(runtime, sandbox.kind === "container" ? { ...rec, dir: copy, ...(rec.command ? { command: rec.command.replaceAll(rec.dir, copy) } : {}) } : rec);
      return new Response(zip as unknown as BodyInit, { status: 200, headers: { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } });
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    } finally { rmSync(copy, { recursive: true, force: true }); }
  });
  // 确认安装本地上传的应用：核对暂存快照后走市场安装的同一条路径
  app.post("/api/apps/install-local", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { id?: unknown; assistantId?: unknown; values?: unknown; start?: unknown; expectedSnapshot?: unknown } | null;
    try {
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      const assistantId = typeof body?.assistantId === "string" ? body.assistantId.trim() : "";
      if (!id) throw new Error("缺少上传内容，请重新上传");
      if (!assistantId) throw new Error("请选择要装到哪个助手下");
      const values = body?.values && typeof body.values === "object" && !Array.isArray(body.values) ? (body.values as Record<string, unknown>) : undefined;
      const start = typeof body?.start === "boolean" ? body.start : undefined;
      const expectedSnapshot = typeof body?.expectedSnapshot === "string" ? body.expectedSnapshot.trim() : "";
      return c.json(await installLocalApp(runtime, {
        id,
        assistantId,
        ...(values ? { values } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(expectedSnapshot ? { expectedSnapshot } : {}),
      }));
    } catch (error) {
      const status = error instanceof AppSnapshotMismatchError ? 409 : 400;
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, status);
    }
  });
  // 取消上传：清掉暂存的文件
  app.delete("/api/apps/staging/:id", (c) => {
    removeStagedAppUpload(runtime, c.req.param("id"));
    return c.json({ ok: true });
  });
  // 预览里应用的图标（暂存目录里清单声明的那张图）
  app.get("/api/apps/staging/:id/icon", (c) => {
    const file = stagedAppIconFile(runtime, c.req.param("id"));
    if (!file) return c.json({ error: "这个应用没有图片图标" }, 404, { "cache-control": "no-store" });
    return c.body(readFileSync(file), 200, {
      "content-type": getMimeType(file) ?? "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });
  app.post("/api/apps/:id/publish", async (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    const body = (await c.req.json().catch(() => null)) as { sourceId?: unknown; note?: unknown } | null;
    const sourceId = typeof body?.sourceId === "string" ? body.sourceId.trim() : "";
    if (!sourceId) return c.json({ error: t("请选择要发布到哪个市场来源") }, 400);
    const note = typeof body?.note === "string" ? body.note : undefined;
    try {
      const job = await startAppPublishJob(runtime, rec.id, { sourceId, ...(note !== undefined ? { note } : {}) });
      return c.json({ job });
    } catch (error) {
      return c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
    }
  });
  app.delete("/api/apps/:id", (c) => {
    const rec = appOrNotFound(c);
    if (!rec) return c.json({ error: "应用不存在" }, 404);
    runtime.apps.remove(rec);
    runtime.appUpdates.refresh();
    return c.json({ ok: true });
  });

  app.get("/api/events", (c) => {
    // 页面在连接上带自己的 clientId：连接断了就把这台设备的可见性清掉
    const clientId = c.req.query("clientId") ?? "";
    const shutdownSignal = options.shutdownSignal;
    const token = sessionToken(c.req.header("cookie"), c.req.header("authorization"));
    return streamSSE(c, async (stream) => {
      if (shutdownSignal?.aborted) return;
      await stream.write(": ok\n\n");
      const detach = runtime.push.attachClient(clientId);
      const unsubscribe = bus.subscribe((event: HobEvent) => {
        void stream.writeSSE({ data: JSON.stringify(redactDeep(event)) }).catch(() => undefined);
      });
      const heartbeat = setInterval(() => {
        // 改过密码以后，别的设备已经连着的也要断开
        if (!validCookie(runtime.config, token)) return void stream.close();
        void stream.write(": ping\n\n").catch(() => undefined);
      }, 25_000);
      heartbeat.unref?.();
      try {
        await new Promise<void>((resolveDone) => {
          if (c.req.raw.signal.aborted || shutdownSignal?.aborted) {
            resolveDone();
            return;
          }
          const finish = () => {
            c.req.raw.signal.removeEventListener("abort", finish);
            shutdownSignal?.removeEventListener("abort", finish);
            resolveDone();
          };
          c.req.raw.signal.addEventListener("abort", finish, { once: true });
          shutdownSignal?.addEventListener("abort", finish, { once: true });
        });
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
        detach();
      }
    });
  });

  if (options.webDir) serveWeb(app, options.webDir);
  app.get("/", (c) => c.text("Hob 服务端正在运行。前端尚未构建：请执行 npm run build。"));

  return app;
}
