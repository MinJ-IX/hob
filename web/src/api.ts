// 真实客户端：REST 路由见 docs/architecture.md，事件契约见 shared/types.ts。
import type { MultiUserPatch, MultiUserView } from "../../shared/accounts.ts";
import type { AdoptedFolders, ComputerPairing, ComputersView, ComputerView } from "../../shared/computers.ts";
import type { Me } from "../../shared/accounts.ts";
import { t } from "../../shared/i18n.ts";
import { appUrl, wsUrl } from "./base-url.ts";
import type {
  ConversationRef,
  StarRequest,
  StarredMessage,
  HistorySearchResult,
  AboutInfo,
  AnswerApprovalBody,
  Approval,
  Assistant,
  BackupArchiveInfo,
  BackupInspectResult,
  BackupPendingRestore,
  BackupRestoreBody,
  BackupSaveBody,
  BackupSettings,
  BackupTestResult,
  BackupView,
  AppConfigUpdateRequest,
  AppConfigUpdateResponse,
  AppConfigView,
  AppLogLine,
  AppStats,
  AppSummary,
  AppAccess,
  AppsSettings,
  AssistantSummary,
  AvatarGenRun,
  AvatarGenView,
  AssistantTopicSummary,
  Bootstrap,
  ChannelLineView,
  ChannelLoginResult,
  ChannelTakeoverTopic,
  ChannelTestResult,
  RemoteAccessMode,
  RemoteAccessView,
  ChannelsView,
  ClaudeCodeSettings,
  ClaudeCodeView,
  CleanupRunResult,
  CompactContextResponse,
  DiscoveredModels,
  Draft,
  DesktopProxyPresetView,
  DesktopProxyProtocol,
  DesktopScreenMeta,
  DesktopScreenKeepRunningResult,
  DesktopScreenUser,
  DesktopScreensView,
  DesktopView,
  DesktopTestResult,
  HobEvent,
  EmbeddingSettings,
  EmbeddingKeyView,
  EmbeddingSettingsSaved,
  EmbeddingTestResult,
  ExportedMarkdown,
  Face,
  FeedPost,
  FeedWatchView,
  LookPatch,
  Group,
  GroupItemsPage,
  GroupProfile,
  GroupItem,
  GroupSummary,
  ImageKeyView,
  ImageSettings,
  ImageSettingsSaved,
  ImageTestResult,
  Item,
  ItemsPage,
  Job,
  JobFilesView,
  JobsPage,
  JobStatus,
  JobTranscript,
  TurnTranscript,
  FileMeta,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportView,
  KiokuTestResult,
  LocalMemoryMigrateResult,
  ModelsView,
  LoreImportView,
  LoreTestResult,
  MemoryConfig,
  MemoryProvider,
  ModelPick,
  ModelThinkingPatch,
  OwnerNodeRef,
  PluginModelOverridePatch,
  ModelThinkingSaved,
  PluginAuthPromptView,
  PluginCliStatusView,
  PluginProviderModelView,
  PluginProviderUsageView,
  PluginProviderView,
  PluginSignInSessionView,
  Profile,
  ProviderHostStatusView,
  ProviderImportView,
  ProvidersView,
  PushSubscriptionJson,
  PushView,
  Routine,
  RoutineTick,
  Rule,
  SendMessageBody,
  SettingsFile,
  SettingsPatch,
  StorageStats,
  TopicConfigView,
  UsagePricePatch,
  UsagePriceSaved,
  UsageRange,
  UsageView,
} from "../../shared/types.ts";

import type {
  AssistantWebhookLimitResult,
  WebhookCredential,
  WebhookInput,
  WebhookPatch,
  WebhookReceipt,
  WebhookView,
  WebhooksView,
} from "../../shared/webhooks.ts";

import type { KnowledgeCollection, KnowledgeEntry, KnowledgeGroup, KnowledgeOrigin, KnowledgePage, KnowledgeEntryView } from "../../shared/knowledge.ts";

import type { AssistantSkill, SkillImportResult, SkillImportSource, SkillImportView, SkillsView } from "../../shared/skills.ts";
import type { SearchSettings, SearchView } from "../../shared/search.ts";
import type { PasswordCode, PasswordImportResult, PasswordInput, PasswordSecret, PasswordsView, PluginCatalogView, PluginLoginsView, PluginPatch, PluginToolLoginPollResult, PluginToolLoginStartResult, PluginToolLoginStatus, PluginView, PluginsView, AppUploadPreview } from "../../shared/types.ts";

export type KnowledgeQuery = { origin?: KnowledgeOrigin; collection?: string; kind?: KnowledgeGroup; assistantId?: string; groupId?: string; topicId?: string; exact?: boolean; q?: string; before?: string; limit?: number };
export type ItemsQuery = string | { before?: string; around?: string; limit?: number };
export type DesktopScreenFileConflict = "rename" | "overwrite" | "fail";
export interface DesktopScreenFileEntry {
  path: string;
  desktopPath: string;
  name: string;
  dir?: string;
  type: "file" | "dir";
  size: number;
  modifiedAt: string;
  mtime?: string;
  incomplete?: boolean;
}
export interface DesktopScreenFileList {
  root: string;
  dir: string;
  entries: DesktopScreenFileEntry[];
  truncated: boolean;
  totalBytes: number;
}
export interface DesktopScreenFileUploadResult {
  path: string;
  desktopPath: string;
  name: string;
  size: number;
  sha256: string;
  file?: { path: string; desktopPath: string; name: string; size: number; sha256: string };
  files?: Array<{ path: string; desktopPath: string; name: string; size: number; sha256: string }>;
}
export interface DesktopScreenFilesQuery {
  dir?: string;
  prefix?: string;
  recursive?: boolean;
  limit?: number;
  signal?: AbortSignal;
}
export interface DesktopScreenFileUploadOptions {
  dir?: string;
  conflict?: DesktopScreenFileConflict;
  signal?: AbortSignal;
}
export interface DesktopProxyPresetsView {
  revision: number;
  presets: DesktopProxyPresetView[];
  defaultProxyPresetId?: string;
}
export interface SaveDesktopProxyPresetBody {
  revision?: number;
  name: string;
  protocol: DesktopProxyProtocol;
  host: string;
  port: number;
  hasAuth?: boolean;
  username?: string;
  password?: string;
  clearCredentials?: boolean;
  defaultTimezone?: string;
  defaultLang?: string;
}
export interface SaveDesktopProxyPresetResult {
  preset: DesktopProxyPresetView;
  proxyPresets: DesktopProxyPresetView[];
  revision: number;
  affectedRunningScreens: string[];
}
export interface DeleteDesktopProxyPresetResult {
  ok: true;
  deleted: true;
  revision: number;
  proxyPresets: DesktopProxyPresetView[];
}
export interface UpdateDesktopScreenBody {
  name?: string;
  purpose?: string | null;
  proxySource?: "default" | "screen" | "direct";
  proxyPresetId?: string | null;
  proxy?: null | {
    protocol: DesktopProxyProtocol;
    host: string;
    port: number;
    hasAuth?: boolean;
    username?: string;
    password?: string;
    clearCredentials?: boolean;
  };
  timezone?: string | null;
  lang?: string | null;
}
export interface PromoteDesktopScreenBody {
  name: string;
  purpose?: string | null;
}
export interface PromoteDesktopScreenResult {
  ok: true;
  screen: DesktopScreenMeta;
}
export interface UpdateDesktopScreenResult {
  ok: true;
  screen: DesktopScreenMeta;
  envChanged: boolean;
  restarted: boolean;
  effectiveTiming: "immediate_metadata" | "next_start" | "immediate_restarted";
  restartError?: string;
}

function itemsQueryUrl(base: string, q?: ItemsQuery): string {
  const opts = typeof q === "string" ? { before: q } : (q ?? {});
  const limit = opts.limit ?? 60;
  const params = new URLSearchParams({ limit: String(limit) });
  if (opts.before) params.set("before", opts.before);
  if (opts.around) params.set("around", opts.around);
  return `${base}?${params.toString()}`;
}
/** 自己设计一系列的表单：一句话、参考图、画风（画风库 id 或自己写的一句）、世界的来源（沿用哪一套的角色） */
export type AvatarDesignInput = { description: string; name?: string; refs?: string[]; style?: string; styleText?: string; source?: string };
/** 选角表里的一行（页面改完整张存） */
export type AvatarDesignRole = { face: string; name: string; subject: string; action: string; emblem: boolean };

export class ApiError extends Error {
  status: number;
  body?: Record<string, unknown>;
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(appUrl(path), { credentials: "same-origin", ...init });
  } catch (e) {
    throw new ApiError(0, t("无法连接 Hob：{error}", { error: e instanceof Error ? e.message : String(e) }));
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let parsedBody: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as Record<string, unknown>;
      if (body && typeof body === "object" && !Array.isArray(body)) {
        parsedBody = body;
        if (typeof body.error === "string" && body.error) message = body.error;
      }
    } catch {
      /* 非 JSON 错误体，保留状态码 */
    }
    throw new ApiError(res.status, message, parsedBody);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

function json(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export interface EventHandlers {
  onEvent(ev: HobEvent): void;
  /** 第一次真正连上（不是开始连）：这之后拉的快照不会漏掉推送 */
  onOpen?(): void;
  onReconnect(): void;
  onDown(reason: string): void;
}

/** 动态里的一条：哪个助手发的、正文，可以带一个链接块或一张图；unread 是用户还没看过。 */
export type { FeedPost, FeedWatchView } from "../../shared/types.ts";

export interface HobApi {
  stars(conversation?: ConversationRef): Promise<{ stars: StarredMessage[] }>;
  addStar(body: StarRequest): Promise<{ star: StarredMessage }>;
  deleteStar(body: StarRequest): Promise<{ ok: true }>;
  /** 首页的动态：助手按用户聊过的事找来的东西，新的在前 */
  feed(): Promise<{ posts: FeedPost[] }>;
  /** 「正在关注」：每个助手现在盯的清单和最近状态 */
  feedWatch(): Promise<FeedWatchView>;
  /** 取消关注某一项，返回更新后的关注清单 */
  unwatchFeed(assistantId: string, itemId: string): Promise<FeedWatchView>;
  /** 撤销刚刚取消关注的那一项，放回原位置并保留巡查状态 */
  restoreWatchFeed(assistantId: string, itemId: string): Promise<FeedWatchView>;
  resumeWatchFeed(assistantId: string, itemId: string): Promise<FeedWatchView>;
  /** 标「不感兴趣」（less）或撤销（null） */
  feedReaction(id: string, reaction: NonNullable<FeedPost["reaction"]> | null): Promise<{ post: FeedPost }>;
  /** 看过这条；点「聊聊」时 chat 填 true，下一轮知道它被拿去聊过 */
  feedSeen(id: string, chat?: boolean): Promise<{ post: FeedPost }>;
  /** 应用：助手替用户挂着的后台进程，带网页的从 AppSummary.url 打开。服务端接口见票 326 */
  apps(): Promise<{ apps: AppSummary[] }>;
  /** 应用从哪个地址提供（只读，改在启动配置 config.json 的 apps 段里改） */
  appsSettings(): Promise<AppsSettings>;
  /** 这个应用最近的输出 */
  appLog(id: string): Promise<{ lines: AppLogLine[] }>;
  /** 这个应用的访问和运行数据：今天、7 天、30 天，最近一次访问，14 天曲线，7 天重启次数 */
  appStats(id: string): Promise<AppStats>;
  /** 应用声明配置与自定义环境变量（不含敏感明文） */
  appConfig(id: string): Promise<AppConfigView>;
  /** 保存应用声明配置与自定义环境变量（运行中默认重启并等待就绪） */
  saveAppConfig(id: string, body: AppConfigUpdateRequest): Promise<AppConfigUpdateResponse>;
  controlApp(id: string, action: "start" | "stop" | "restart"): Promise<{ app: AppSummary }>;
  /** 带网页的应用谁能打开：private 只有登录的用户，key 有访问密钥的人，public 任何拿到地址的人 */
  setAppAccess(id: string, access: AppAccess): Promise<{ app: AppSummary }>;
  /** 访问密钥和带密钥的链接（只给登录的用户） */
  appKey(id: string): Promise<{ key: string; url?: string }>;
  resetAppKey(id: string): Promise<{ key: string; url?: string }>;
  /** Hob 重启后要不要自动把它拉起来 */
  setAppAutostart(id: string, on: boolean): Promise<{ app: AppSummary }>;
  /** 换图标：表单里 kind 是 emoji（text）、image（file）或 default（用默认） */
  setAppIcon(id: string, form: FormData): Promise<{ app: AppSummary }>;
  installMarketApp(body: { appId: string; source?: string; assistantId: string; values?: Record<string, unknown>; start?: boolean; expectedVersion?: string; expectedSnapshot?: string }): Promise<{ app: AppSummary; error?: string }>;
  updateMarketApp(id: string, body?: { confirmOverwrite?: boolean; values?: Record<string, unknown>; expectedVersion?: string; expectedSnapshot?: string }): Promise<{ app: AppSummary }>;
  rollbackMarketApp(id: string): Promise<{ app: AppSummary }>;
  publishApp(id: string, body: { sourceId: string; note?: string }): Promise<{ job: Job }>;
  deleteApp(id: string): Promise<{ ok: true }>;
  searchHistory(query: string): Promise<HistorySearchResult>;
  knowledge(query?: KnowledgeQuery): Promise<KnowledgePage>;
  knowledgeEntry(id: string, chunk?: number): Promise<KnowledgeEntryView>;
  reindexKnowledge(id: string): Promise<{ ok: true }>;
  embeddingKey(): Promise<EmbeddingKeyView>;
  putEmbedding(revision: number, embedding: EmbeddingSettings, apiKey?: string): Promise<EmbeddingSettingsSaved>;
  embeddingTest(body: { embedding?: EmbeddingSettings; apiKey?: string }): Promise<EmbeddingTestResult>;
  createKnowledgeCollection(name: string): Promise<KnowledgeCollection>;
  renameKnowledgeCollection(id: string, name: string): Promise<KnowledgeCollection>;
  deleteKnowledgeCollection(id: string): Promise<{ deleted: number }>;
  patchKnowledgeEntry(id: string, patch: { name?: string; collections?: string[] }): Promise<KnowledgeEntry>;
  deleteKnowledgeEntry(id: string): Promise<{ ok: true }>;
  uploadKnowledge(collection: string, files: File[]): Promise<{ entries: KnowledgeEntry[] }>;
  me(): Promise<Me>;
  login(password: string): Promise<void>;
  logout(): Promise<void>;
  bootstrap(): Promise<Bootstrap>;
  settings(): Promise<SettingsFile>;
  rules(): Promise<{ rules: Rule[] }>;
  saveRules(rules: { id?: string; text: string }[]): Promise<{ rules: Rule[] }>;
  models(): Promise<ModelsView>;
  putSettings(revision: number, patch: SettingsPatch): Promise<SettingsFile>;
  providers(): Promise<ProvidersView>;
  claude(): Promise<ClaudeCodeView>;
  saveClaude(revision: number, claude: ClaudeCodeSettings): Promise<ClaudeCodeView>;
  putProvider(id: string, body: unknown): Promise<ProvidersView>;
  putThinking(body: ModelThinkingPatch): Promise<ModelThinkingSaved>;
  deleteProvider(id: string): Promise<ProvidersView>;
  testProvider(body: { kind: "builtin" | "custom"; id?: string; api?: string; baseUrl?: string; apiKey?: string }): Promise<void>;
  discoverProvider(body: {
    api: string;
    baseUrl: string;
    apiKey?: string;
    id?: string;
  }): Promise<DiscoveredModels>;
  providersImport(): Promise<ProviderImportView>;
  importProviders(
    ids: string[],
    options: {
      previewId: string;
      allowEnv?: Record<string, string[]>;
      confirmInsecureHttpIds?: string[];
      confirmConfigOnlyIds?: string[];
    },
  ): Promise<ProvidersView>;
  assistantSkills(assistantId: string): Promise<AssistantSkill[]>;
  patchAssistantSkill(assistantId: string, name: string, enabled: boolean): Promise<AssistantSkill>;
  rollbackAssistantSkill(assistantId: string, name: string): Promise<AssistantSkill>;
  deleteAssistantSkill(assistantId: string, name: string): Promise<{ ok: true }>;
  sedimentJob(jobId: string): Promise<{ ok: true }>;
  skills(): Promise<SkillsView>;
  skillsImport(source: SkillImportSource): Promise<SkillImportView>;
  importSkills(source: SkillImportSource, ids: string[], overwrite: boolean): Promise<SkillImportResult>;
  deleteSkill(id: string): Promise<void>;
  rollbackGeneralSkill(name: string): Promise<AssistantSkill>;
  desktop(): Promise<DesktopView>;
  desktopProxyPresets(): Promise<DesktopProxyPresetsView>;
  saveDesktopProxyPreset(id: string, body: SaveDesktopProxyPresetBody): Promise<SaveDesktopProxyPresetResult>;
  deleteDesktopProxyPreset(id: string, options?: { force?: boolean }): Promise<DeleteDesktopProxyPresetResult>;
  desktopScreens(): Promise<DesktopScreensView>;
  updateDesktopScreen(id: string, body: UpdateDesktopScreenBody): Promise<UpdateDesktopScreenResult>;
  promoteDesktopScreen(id: string, body: PromoteDesktopScreenBody): Promise<PromoteDesktopScreenResult>;
  deleteDesktopScreen(id: string, client?: string): Promise<{ ok: true; remoteDeleted: boolean }>;
  setDesktopScreenKeepRunning(screenId: string, keepRunning: boolean): Promise<DesktopScreenKeepRunningResult>;
  desktopScreenFiles(screenId: string, opts?: DesktopScreenFilesQuery): Promise<DesktopScreenFileList>;
  uploadDesktopScreenFile(screenId: string, file: File, opts?: DesktopScreenFileUploadOptions): Promise<DesktopScreenFileUploadResult>;
  desktopScreenFileDownloadUrl(screenId: string, relPath: string): string;
  deleteDesktopScreenFile(screenId: string, relPath: string): Promise<{ deleted: boolean }>;

  saveDesktop(body: { revision: number; url: string; enabled: boolean; token?: string; defaultProxyPresetId?: string | null }): Promise<DesktopView>;
  testDesktop(): Promise<DesktopTestResult>;
  openDesktopBrowser(target: string | { assistantId?: string; screen?: string; url?: string }): Promise<{ ok: true }>;
  plugins(): Promise<PluginsView>;
  pluginCatalog(): Promise<PluginCatalogView>;
  installPlugin(id: string, source?: string): Promise<PluginView>;
  addPluginSource(url: string): Promise<import("../../shared/types.ts").PluginSourceView>;
  deletePluginSource(id: string): Promise<{ ok: true }>;
  refreshPluginSources(): Promise<{ ok: true }>;
  updatePlugin(id: string): Promise<PluginView>;
  patchPlugin(id: string, patch: PluginPatch): Promise<PluginView>;
  savePluginConfig(id: string, values: Record<string, unknown>): Promise<PluginView>;
  addPluginProfile(id: string, name: string): Promise<PluginView>;
  updatePluginProfile(id: string, profileId: string, name: string): Promise<PluginView>;
  deletePluginProfile(id: string, profileId: string): Promise<PluginView>;
  savePluginProfileConfig(id: string, profileId: string, values: Record<string, unknown>): Promise<PluginView>;
  deletePlugin(id: string): Promise<{ ok: true }>;
  addCustomPlugin(id: string, server: Record<string, unknown>): Promise<PluginView>;
  startPluginOAuth(id: string, service: string): Promise<{ callbackUrl: string; authorizationUrl?: string; authorized?: boolean }>;
  disconnectPluginOAuth(id: string, service: string): Promise<PluginView>;
  pluginLoginStatus(id: string, service?: string): Promise<PluginToolLoginStatus>;
  startPluginToolLogin(id: string, service?: string): Promise<PluginToolLoginStartResult>;
  pollPluginToolLogin(id: string, service?: string): Promise<PluginToolLoginPollResult>;
  logoutPluginToolLogin(id: string, service?: string): Promise<{ ok: true; status?: PluginToolLoginStatus }>;
  removePluginLoginAuto(id: string, host: string, username: string): Promise<PluginView>;
  pluginLogins(id: string, service?: string): Promise<PluginLoginsView>;
  pluginLoginSecret(id: string, loginId: string, service?: string): Promise<{ username: string; password: string; totp?: string; notes?: string }>;
  savePluginLogin(id: string, body: { id?: string; service?: string; name: string; uris: string[]; username: string; password: string; folder?: string; totp?: string; notes?: string }): Promise<{ id: string; folder?: string }>;
  deletePluginLogin(id: string, loginId: string, service?: string): Promise<{ ok: true }>;
  passwords(): Promise<PasswordsView>;
  savePassword(body: PasswordInput): Promise<{ id: string }>;
  passwordSecret(id: string): Promise<PasswordSecret>;
  passwordCode(id: string): Promise<PasswordCode>;
  deletePassword(id: string, forever?: boolean): Promise<{ ok: true }>;
  restorePassword(id: string): Promise<{ ok: true }>;
  importPasswords(rows: PasswordInput[]): Promise<PasswordImportResult>;
  importPasswordsFromPlugin(pluginId: string): Promise<PasswordImportResult>;
  exportPasswords(): Promise<string>;
  pluginProviderHost(): Promise<ProviderHostStatusView>;
  approvePlugin(id: string): Promise<PluginView>;
  pluginProviders(id: string, load?: boolean): Promise<{ providers: PluginProviderView[]; providerHost: ProviderHostStatusView }>;
  refreshPluginModels(id: string, providerId: string, accountId?: string): Promise<{ models: PluginProviderModelView[]; plugin: PluginView }>;
  setPluginModelOverride(id: string, providerId: string, body: PluginModelOverridePatch): Promise<{ providers: PluginProviderView[] }>;
  pluginProviderUsage(id: string, providerId: string, accountId?: string): Promise<PluginProviderUsageView>;
  setPluginActiveAccount(id: string, providerId: string, accountId: string): Promise<PluginView>;
  deletePluginAccount(id: string, providerId: string, accountId: string): Promise<PluginView>;
  pluginAuthPrompt(id: string, providerId: string, body: { methodIndex: number; inputs?: Record<string, string>; validateKey?: string; validateValue?: string }): Promise<{ prompt?: PluginAuthPromptView | null; hasAuthorize?: boolean; error?: string | null }>;
  pluginAuthApiKey(id: string, providerId: string, body: { methodIndex: number; key?: string; displayName?: string; inputs?: Record<string, string>; accountId?: string }): Promise<{ accountId: string; models: PluginProviderModelView[]; modelsError?: string; plugin: PluginView }>;
  pluginAuthStart(id: string, providerId: string, body: { methodIndex: number; inputs?: Record<string, string>; accountId?: string }): Promise<PluginSignInSessionView>;
  pluginAuthSession(id: string, providerId: string, sessionId: string): Promise<PluginSignInSessionView>;
  pluginAuthPaste(id: string, providerId: string, body: { sessionId: string; url: string }): Promise<PluginSignInSessionView>;
  pluginAuthCode(id: string, providerId: string, body: { sessionId: string; code: string }): Promise<PluginSignInSessionView>;
  pluginAuthCancel(id: string, providerId: string, sessionId: string): Promise<PluginSignInSessionView>;
  pluginProviderCli(id: string, providerId: string): Promise<PluginCliStatusView>;
  installPluginProviderCli(id: string, providerId: string): Promise<PluginCliStatusView>;
  search(): Promise<SearchView>;
  putSearch(revision: number, providers: SearchSettings, keys?: Record<string, string>): Promise<SettingsFile>;
  testSearch(name: string, baseUrl?: string, apiKey?: string, extra?: { providerId?: string; model?: string; setting?: Record<string, unknown> }): Promise<{ ok: boolean; count?: number; error?: string }>;
  imageKey(): Promise<ImageKeyView>;
  putImage(revision: number, image: ImageSettings, apiKey?: string): Promise<ImageSettingsSaved>;
  imageTest(body: { image?: ImageSettings; apiKey?: string }): Promise<ImageTestResult>;
  changePassword(old: string, next: string): Promise<void>;
  about(): Promise<AboutInfo>;
  usage(range?: UsageRange): Promise<UsageView>;
  backup(): Promise<BackupView>;
  saveBackup(body: BackupSaveBody): Promise<BackupView>;
  testBackup(body?: { backup?: BackupSettings; secrets?: BackupSaveBody["secrets"] }): Promise<BackupTestResult>;
  runBackup(): Promise<{ ok: boolean; archiveName?: string; size?: number; deleted?: string[]; error?: string; view: BackupView }>;
  backupRecoveryKit(): Promise<string>;
  backupArchives(): Promise<{ archives: BackupArchiveInfo[] }>;
  inspectBackupArchive(archiveName: string, password?: string): Promise<BackupInspectResult>;
  restoreBackup(body: BackupRestoreBody): Promise<{ pending: BackupPendingRestore; preRestoreArchiveName?: string; view: BackupView }>;
  cancelBackupRestore(): Promise<{ view: BackupView }>;
  putUsagePrice(body: UsagePricePatch): Promise<UsagePriceSaved>;
  memory(): Promise<MemoryConfig>;
  putMemory(revision: number, provider: MemoryProvider): Promise<MemoryConfig>;
  putLore(body: { baseUrl: string; token?: string }): Promise<MemoryConfig>;
  loreTest(body: { baseUrl?: string; token?: string }): Promise<LoreTestResult>;
  loreImport(): Promise<LoreImportView>;
  importLore(): Promise<MemoryConfig>;
  putKioku(body: { baseUrl: string; apiKey?: string }): Promise<MemoryConfig>;
  kiokuTest(body: { baseUrl?: string; apiKey?: string }): Promise<KiokuTestResult>;
  startKiokuDeviceAuth(body: { baseUrl: string; clientName?: string }): Promise<KiokuDeviceStartResult>;
  pollKiokuDeviceAuth(id: string): Promise<KiokuDevicePollResult>;
  cancelKiokuDeviceAuth(id: string): Promise<{ ok: true }>;
  kiokuImport(): Promise<KiokuImportView>;
  importKioku(profile?: string): Promise<MemoryConfig>;
  migrateLocalMemoryToKioku(): Promise<LocalMemoryMigrateResult>;
  items(assistantId: string, query?: ItemsQuery): Promise<ItemsPage>;
  exportAssistant(assistantId: string, topicId?: string): Promise<ExportedMarkdown>;
  profile(assistantId: string): Promise<Profile>;
  sendMessage(assistantId: string, body: SendMessageBody): Promise<{ item: Item }>;
  compactAssistant(assistantId: string): Promise<CompactContextResponse>;
  compactAssistantTopic(assistantId: string, topicId: string): Promise<CompactContextResponse>;
  stopAssistant(assistantId: string): Promise<void>;
  markRead(assistantId: string): Promise<void>;
  assistantTopics(assistantId: string): Promise<AssistantTopicSummary[]>;
  createAssistantTopic(
    assistantId: string,
    body: { title?: string; cwd?: string; text?: string; quote?: SendMessageBody["quote"]; files?: string[] },
  ): Promise<{ topic: AssistantTopicSummary; item?: Item }>;
  renameAssistantTopic(assistantId: string, topicId: string, title: string): Promise<AssistantTopicSummary>;
  closeAssistantTopic(assistantId: string, topicId: string, body?: { note?: string }): Promise<AssistantTopicSummary>;
  reopenAssistantTopic(assistantId: string, topicId: string): Promise<AssistantTopicSummary>;
  assistantTopicItems(assistantId: string, topicId: string, query?: ItemsQuery): Promise<ItemsPage>;
  sendAssistantTopicMessage(assistantId: string, topicId: string, body: SendMessageBody): Promise<{ item: Item }>;
  readAssistantTopic(assistantId: string, topicId: string): Promise<void>;
  stopAssistantTopic(assistantId: string, topicId: string): Promise<void>;
  enableAssistantTopics(assistantId: string): Promise<AssistantSummary>;
  assistantTopicConfig(assistantId: string, topicId: string): Promise<TopicConfigView>;
  patchAssistantTopicConfig(
    assistantId: string,
    topicId: string,
    patch: { models?: { conversation?: ModelPick | null; work?: ModelPick | null } },
  ): Promise<TopicConfigView>;
  addAssistantTopicRule(
    assistantId: string,
    topicId: string,
    body: { text: string },
  ): Promise<{ ok: true; rule: Rule }>;
  updateAssistantTopicRule(
    assistantId: string,
    topicId: string,
    ruleId: string,
    patch: { text: string },
  ): Promise<{ ok: true; rule: Rule }>;
  deleteAssistantTopicRule(assistantId: string, topicId: string, ruleId: string): Promise<void>;
  resetAssistantTopicRule(assistantId: string, topicId: string, ruleId: string): Promise<void>;
  patchAssistant(assistantId: string, patch: Partial<Assistant> & { rule?: { id?: string; text: string }; look?: LookPatch }): Promise<{ rule?: Rule } | void>;
  /** 让模型写标志物：只填空着的项；rewrite 整份重写。写失败时 error 是原因（也记在 assistant.faceError） */
  writeAssistantLook(assistantId: string, rewrite?: boolean): Promise<{ assistant: AssistantSummary; written: boolean; error?: string }>;
  /** 删掉一个自己做的头像：没人在用的才删得掉，失败时给原因 */
  deleteFace(faceId: string): Promise<{ ok: true; faces: Face[] }>;
  /** 挑头像的面板最后一格「＋」：新建一个自定义头像、指过去、开始画；画图没开始就带回原因 */
  createAvatarFace(assistantId: string): Promise<{ faces: Face[]; assistant: AssistantSummary; error?: string }>;
  /** 头像生成：重试一个 run */
  avatarGenRetry(runId: string): Promise<{ run: AvatarGenRun }>;
  /** 「退回火苗」的说明看过了 */
  avatarNoticeDismiss(): Promise<{ ok: true }>;
  avatarDesignStart(input: AvatarDesignInput): Promise<AvatarGenView>;
  avatarDesignRoles(id: string, roles: AvatarDesignRole[]): Promise<AvatarGenView>;
  avatarDesignCast(id: string): Promise<AvatarGenView>;
  avatarDesignRecast(id: string): Promise<AvatarGenView>;
  avatarDesignBase(id: string): Promise<AvatarGenView>;
  avatarDesignConfirmBase(id: string): Promise<AvatarGenView>;
  avatarDesignRedraw(id: string, target: { face: string; role?: Partial<AvatarDesignRole> }): Promise<AvatarGenView>;
  /** regenerate：详情页的「重画」「重试」，标志物是模型写的会先重写再选角、出图 */
  avatarDesignGenerate(id: string, face: string, regenerate?: boolean): Promise<AvatarGenView>;
  avatarDesignGenerateAll(id: string): Promise<AvatarGenView>;
  avatarDesignFinish(id: string): Promise<AvatarGenView>;
  deleteAvatarSeries(id: string): Promise<AvatarGenView>;
  exportAvatarSeries(id: string): Promise<{ filename: string; blob: Blob }>;
  /** 上传一个插件或应用 zip：插件直接装（返回插件视图），应用先暂存并返回预览 */
  installPluginZip(file: File): Promise<PluginView | { appUpload: AppUploadPreview }>;
  /** 把一个应用导出成 zip（浏览器直接下载） */
  exportApp(id: string): Promise<{ filename: string; blob: Blob }>;
  /** 确认安装本地上传的应用 */
  installLocalApp(body: { id: string; assistantId: string; values?: Record<string, unknown>; start?: boolean; expectedSnapshot?: string }): Promise<{ app: AppSummary; error?: string }>;
  /** 取消上传：清掉暂存 */
  cancelAppUpload(id: string): Promise<void>;
  archiveAssistant(assistantId: string): Promise<void>;
  deleteRule(assistantId: string, ruleId: string): Promise<void>;
  retryDelegation(id: string): Promise<void>;
  answerApproval(approvalId: string, answer: AnswerApprovalBody): Promise<{ ok?: boolean; approval?: Approval; message?: string } | void>;
  answerLoginCapture(approvalId: string, answer: import("../../shared/types.ts").LoginCaptureAnswer): Promise<{ approval?: import("../../shared/types.ts").Approval }>;
  answerCard(cardId: string, action: import("../../shared/cards.ts").CardActionRequest): Promise<{ card?: import("../../shared/cards.ts").CardRecord }>;
  saveCardValues(cardId: string, values: Record<string, unknown>, options?: { clientId?: string; keepalive?: boolean }): Promise<{ card?: import("../../shared/cards.ts").CardRecord }>;
  createDraft(draftId: string, options?: { topics?: boolean }): Promise<void>;
  dismissDraft(draftId: string): Promise<void>;
  createRoutine(body: Omit<Routine, "id" | "createdAt" | "runs">): Promise<{ routine: Routine }>;
  patchRoutine(routineId: string, patch: Partial<Routine>): Promise<void>;
  deleteRoutine(routineId: string): Promise<void>;
  runRoutine(routineId: string): Promise<RoutineTick | undefined>;
  /** 入站 Webhook：列出触发器、最近的投递记录和拼地址用的根地址 */
  webhooks(): Promise<WebhooksView>;
  /** 新建：返回里带一次性的密钥明文和可以直接跑的 curl 示例 */
  createWebhook(body: WebhookInput): Promise<WebhookCredential>;
  patchWebhook(id: string, patch: WebhookPatch): Promise<{ webhook: WebhookView; credential?: WebhookCredential }>;
  deleteWebhook(id: string): Promise<void>;
  /** 换密钥：地址不变，旧密钥立即失效；新的明文只出现这一次 */
  rotateWebhookSecret(id: string): Promise<WebhookCredential>;
  /** 试跑：走和真投递一样的路，不管停用、事件类型、正文过滤和限流 */
  testWebhook(id: string): Promise<{ receipt?: WebhookReceipt; runId?: string }>;
  /** 调整某个助手的 Webhook 总并发上限（1–50；传 null 恢复默认 3） */
  patchWebhookAssistantLimit(assistantId: string, maxPendingRuns: number | null): Promise<AssistantWebhookLimitResult>;
  /** IM 渠道：列出可用平台、线路和 Hob 地址 */
  /** 设置 → 多用户：改动都回最新的一整份 */
  multiUser(search?: string): Promise<MultiUserView>;
  patchMultiUser(patch: MultiUserPatch): Promise<MultiUserView>;
  patchMember(id: string, patch: { disabled?: boolean }): Promise<MultiUserView>;
  deleteMember(id: string): Promise<MultiUserView>;
  /** 配了发信就寄给本人，没配才给链接转交 */
  resetMember(id: string): Promise<{ url: string } | { sent: true }>;
  computers(): Promise<ComputersView>;
  pairComputer(address?: string): Promise<ComputerPairing>;
  patchComputer(id: string, body: { name?: string; assistants?: string[] | null }): Promise<ComputerView>;
  deleteComputer(id: string): Promise<{ ok: true }>;
  adoptFolders(id: string): Promise<AdoptedFolders>;
  remoteAccess(): Promise<RemoteAccessView>;
  setRemoteAccess(mode: RemoteAccessMode): Promise<RemoteAccessView>;
  channels(): Promise<ChannelsView>;
  testChannel(body: { platform: string; values: Record<string, string> }): Promise<ChannelTestResult>;
  createChannel(body: { platform: string; values: Record<string, string>; botName?: string; card?: string }): Promise<{ line: ChannelLineView }>;
  startChannelLogin(body: { platform?: string; values?: Record<string, string>; lineId?: string; card?: string; again?: boolean }): Promise<ChannelLoginResult>;
  pollChannelLogin(sessionId: string): Promise<ChannelLoginResult>;
  submitChannelLogin(sessionId: string, values: Record<string, string>): Promise<ChannelLoginResult>;
  cancelChannelLogin(sessionId: string): Promise<{ ok: true }>;
  patchChannel(id: string, body: { values?: Record<string, string>; disabled?: boolean; name?: string }): Promise<{ line: ChannelLineView }>;
  deleteChannel(id: string): Promise<{ ok: true }>;
  regenerateChannelPairing(id: string): Promise<{ line: ChannelLineView }>;
  clearChannelOwner(id: string): Promise<{ line: ChannelLineView }>;
  bindChannel(id: string, body: { node: OwnerNodeRef | null; takeover?: boolean }): Promise<{ line: ChannelLineView; takenOver?: ChannelTakeoverTopic[] }>;
  setChannelPublicUrl(url: string): Promise<ChannelsView>;
  replyJob(jobId: string, text: string): Promise<void>;
  stopJob(jobId: string): Promise<void>;
  setJobKeepWork(jobId: string, keepWork: boolean): Promise<{ job: Job }>;
  storage(): Promise<{ stats: StorageStats | null; refreshing: boolean }>;
  refreshStorage(): Promise<{ stats: StorageStats }>;
  runCleanup(): Promise<{ result: CleanupRunResult; stats: StorageStats | null }>;
  transcript(jobId: string): Promise<JobTranscript>;
  /** since：itemId 为 "current" 时面板正在看的那一轮的开始时间，那一轮答完了也照样给它 */
  turnTranscript(assistantId: string, itemId: string, place?: { topicId?: string; groupId?: string }, since?: string): Promise<TurnTranscript>;
  jobs(query?: { assistantId?: string; groupId?: string; topicId?: string; exact?: boolean; status?: JobStatus; before?: string; limit?: number }): Promise<JobsPage>;
  upload(file: File, target: { assistantId?: string; groupId?: string }): Promise<string>;
  groupProfile(groupId: string): Promise<GroupProfile>;
  groupSkills(groupId: string): Promise<AssistantSkill[]>;
  patchGroupSkill(groupId: string, name: string, enabled: boolean): Promise<AssistantSkill>;
  rollbackGroupSkill(groupId: string, name: string): Promise<AssistantSkill>;
  deleteGroupSkill(groupId: string, name: string): Promise<{ ok: true }>;
  deleteGroupRule(groupId: string, ruleId: string): Promise<void>;
  resetGroupRule(groupId: string, ruleId: string): Promise<void>;
  groups(): Promise<GroupSummary[]>;
  createGroup(body: { name: string; purpose: string; ownerId: string; members: string[]; replyMode?: import("../../shared/types.ts").GroupReplyMode; cwd?: string }): Promise<Group>;
  patchGroup(groupId: string, patch: { rule?: { id?: string; text: string }; name?: string; purpose?: string; replyMode?: import("../../shared/types.ts").GroupReplyMode | null; listOrder?: number; pinOrder?: number; pinned?: boolean; models?: { default?: import("../../shared/types.ts").ModelPick | null }; ownerId?: string; members?: string[] }): Promise<Group>;
  patchGroupMemberModels(groupId: string, assistantId: string, patch: { model?: import("../../shared/types.ts").ModelPick | null }): Promise<Group>;
  archiveGroup(groupId: string): Promise<void>;
  /** 在群里开一个话题 */
  createTopic(groupId: string, body: { title: string; cwd?: string }): Promise<Group>;
  /** 关闭话题 */
  closeTopic(topicId: string, body?: { note?: string }): Promise<Group>;
  reopenTopic(topicId: string): Promise<Group>;
  groupItems(groupId: string, query?: ItemsQuery): Promise<GroupItemsPage>;
  exportGroup(groupId: string): Promise<ExportedMarkdown>;
  sendGroupMessage(groupId: string, body: SendMessageBody): Promise<{ item: GroupItem }>;
  markGroupRead(groupId: string): Promise<void>;
  stopGroup(groupId: string): Promise<void>;
  /** thumb：对话里显示的缩略图（长边 720），点开预览才拉原图 */
  fileUrl(path: string, opts?: { inline?: boolean; truncate?: boolean; thumb?: boolean }): string;
  fileMeta(path: string): Promise<FileMeta>;
  jobFiles(jobId: string, path?: string): Promise<JobFilesView>;
  push(): Promise<PushView>;
  subscribePush(subscription: PushSubscriptionJson, label: string): Promise<PushView>;
  unsubscribePush(endpoint: string): Promise<PushView>;
  testPush(endpoint?: string): Promise<{ sent: number; removed: number; error?: string }>;
  visibility(clientId: string, visible: boolean, target: string | null, opts?: { keepalive?: boolean }): Promise<void>;
  events(handlers: EventHandlers, clientId?: string): () => void;
}

export const realApi: HobApi = {
  knowledge: (query = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === "" || value === false) continue;
      params.set(key, value === true ? "1" : String(value));
    }
    return req<KnowledgePage>(`api/knowledge?${params}`);
  },
  knowledgeEntry: (id, chunk) => req<KnowledgeEntryView>(`api/knowledge/entries/${encodeURIComponent(id)}${chunk !== undefined ? `?chunk=${chunk}` : ""}`),
  reindexKnowledge: (id) => req<{ ok: true }>(`api/knowledge/collections/${encodeURIComponent(id)}/reindex`, { method: "POST" }),
  embeddingKey: () => req<EmbeddingKeyView>("api/knowledge/embedding"),
  putEmbedding: (revision, embedding, apiKey) => req<EmbeddingSettingsSaved>("api/knowledge/embedding", json({ revision, embedding, ...(apiKey ? { apiKey } : {}) }, "PUT")),
  embeddingTest: (body) => req<EmbeddingTestResult>("api/knowledge/embedding/test", json(body)),
  createKnowledgeCollection: (name) => req<{ collection: KnowledgeCollection }>("api/knowledge/collections", json({ name })).then((result) => result.collection),
  renameKnowledgeCollection: (id, name) => req<{ collection: KnowledgeCollection }>(`api/knowledge/collections/${encodeURIComponent(id)}`, json({ name }, "PATCH")).then((result) => result.collection),
  deleteKnowledgeCollection: (id) => req<{ deleted: number }>(`api/knowledge/collections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  patchKnowledgeEntry: (id, patch) => req<{ entry: KnowledgeEntry }>(`api/knowledge/entries/${encodeURIComponent(id)}`, json(patch, "PATCH")).then((result) => result.entry),
  deleteKnowledgeEntry: (id) => req<{ ok: true }>(`api/knowledge/entries/${encodeURIComponent(id)}`, { method: "DELETE" }),
  uploadKnowledge: (collection, files) => {
    const form = new FormData();
    for (const file of files) form.append("files", file);
    return req<{ entries: KnowledgeEntry[] }>(`api/knowledge/upload?collection=${encodeURIComponent(collection)}`, { method: "POST", body: form });
  },
  me: () => req<Me>("api/me"),
  login: (password) => req<void>("api/login", json({ password })),
  logout: () => req<void>("api/logout", { method: "POST" }),
  bootstrap: () => req<Bootstrap>("api/bootstrap"),
  settings: () => req<SettingsFile>("api/settings"),
  rules: () => req<{ rules: Rule[] }>("api/rules"),
  saveRules: (rules) => req<{ rules: Rule[] }>("api/rules", json({ rules }, "PUT")),
  models: () => req<ModelsView>("api/models"),
  putSettings: (revision, patch) => req<SettingsFile>("api/settings", json({ revision, patch }, "PUT")),
  providers: () => req<ProvidersView>("api/providers"),
  claude: () => req<ClaudeCodeView>("api/claude"),
  saveClaude: (revision, claude) => req<ClaudeCodeView>("api/claude", json({ revision, claude }, "PUT")),
  stars: (conversation) =>
    req<{ stars: StarredMessage[] }>(
      conversation
        ? `api/stars?kind=${encodeURIComponent(conversation.kind)}&id=${encodeURIComponent(conversation.id)}`
        : "api/stars",
    ),
  addStar: (body) => req<{ star: StarredMessage }>("api/stars", json(body)),
  deleteStar: (body) => req<{ ok: true }>("api/stars", json(body, "DELETE")),
  feed: () => req<{ posts: FeedPost[] }>("api/feed"),
  feedWatch: () => req<FeedWatchView>("api/feed/watch"),
  unwatchFeed: (assistantId, itemId) =>
    req<FeedWatchView>(`api/feed/watch/${encodeURIComponent(assistantId)}/${encodeURIComponent(itemId)}`, { method: "DELETE" }),
  restoreWatchFeed: (assistantId, itemId) =>
    req<FeedWatchView>(`api/feed/watch/${encodeURIComponent(assistantId)}/${encodeURIComponent(itemId)}/restore`, { method: "POST" }),
  resumeWatchFeed: (assistantId, itemId) =>
    req<FeedWatchView>(`api/feed/watch/${encodeURIComponent(assistantId)}/${encodeURIComponent(itemId)}/resume`, { method: "POST" }),
  feedReaction: (id, reaction) => req<{ post: FeedPost }>(`api/feed/${encodeURIComponent(id)}/reaction`, json({ reaction })),
  feedSeen: (id, chat) => req<{ post: FeedPost }>(`api/feed/${encodeURIComponent(id)}/seen`, json({ chat: chat === true })),
  apps: () => req<{ apps: AppSummary[] }>("api/apps"),
  appsSettings: () => req<AppsSettings>("api/apps/settings"),
  appLog: (id) => req<{ lines: AppLogLine[] }>(`api/apps/${encodeURIComponent(id)}/log`),
  appStats: (id) => req<AppStats>(`api/apps/${encodeURIComponent(id)}/stats`),
  appConfig: (id) => req<AppConfigView>(`api/apps/${encodeURIComponent(id)}/config`),
  saveAppConfig: (id, body) => req<AppConfigUpdateResponse>(`api/apps/${encodeURIComponent(id)}/config`, json(body, "PUT")),
  controlApp: (id, action) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/${action}`, { method: "POST" }),
  setAppAccess: (id, access) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/access`, json({ access }, "PUT")),
  appKey: (id) => req<{ key: string; url?: string }>(`api/apps/${encodeURIComponent(id)}/key`),
  resetAppKey: (id) => req<{ key: string; url?: string }>(`api/apps/${encodeURIComponent(id)}/key/reset`, { method: "POST" }),
  setAppAutostart: (id, on) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/autostart`, json({ autostart: on }, "PUT")),
  setAppIcon: (id, form) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/icon`, { method: "POST", body: form }),
  installMarketApp: (body) => req<{ app: AppSummary; error?: string }>("api/apps/install", json(body)),
  updateMarketApp: (id, body) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/update`, json(body ?? {})),
  rollbackMarketApp: (id) => req<{ app: AppSummary }>(`api/apps/${encodeURIComponent(id)}/rollback`, { method: "POST" }),
  publishApp: (id, body) => req<{ job: Job }>(`api/apps/${encodeURIComponent(id)}/publish`, json(body)),
  deleteApp: (id) => req<{ ok: true }>(`api/apps/${encodeURIComponent(id)}`, { method: "DELETE" }),
  searchHistory: (query) => req<HistorySearchResult>(`api/history/search?query=${encodeURIComponent(query)}`),
  putProvider: (id, body) => req<ProvidersView>(`api/providers/${encodeURIComponent(id)}`, json(body, "PUT")),
  putThinking: (body) => req<ModelThinkingSaved>("api/models/thinking", json(body, "PUT")),
  deleteProvider: (id) => req<ProvidersView>(`api/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testProvider: (body) => req<void>("api/providers/test", json(body)),
  discoverProvider: (body) => req<DiscoveredModels>("api/providers/discover", json(body)),
  providersImport: () => req<ProviderImportView>("api/providers/import"),
  importProviders: (ids, options) => {
    const payload: Record<string, unknown> = { previewId: options.previewId, ids };
    if (options.allowEnv && Object.keys(options.allowEnv).length) payload.allowEnv = options.allowEnv;
    if (options.confirmInsecureHttpIds?.length) payload.confirmInsecureHttpIds = options.confirmInsecureHttpIds;
    if (options.confirmConfigOnlyIds?.length) payload.confirmConfigOnlyIds = options.confirmConfigOnlyIds;
    return req<ProvidersView>("api/providers/import", json(payload));
  },
  assistantSkills: (id) => req<AssistantSkill[]>(`api/assistants/${encodeURIComponent(id)}/skills`),
  patchAssistantSkill: (id, name, enabled) => req<AssistantSkill>(`api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) }),
  rollbackAssistantSkill: (id, name) => req<AssistantSkill>(`api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  deleteAssistantSkill: (id, name) => req<{ ok: true }>(`api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  sedimentJob: (id) => req<{ ok: true }>(`api/jobs/${encodeURIComponent(id)}/sediment`, { method: "POST" }),
  skills: () => req<SkillsView>("api/skills"),
  skillsImport: (source) => req<SkillImportView>(`api/skills/import/${source}`),
  importSkills: (source: SkillImportSource, ids: string[], overwrite: boolean) => req<SkillImportResult>(`api/skills/import/${source}`, json({ ids, overwrite })),
  deleteSkill: (id) => req<void>(`api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
  rollbackGeneralSkill: (name) => req<AssistantSkill>(`api/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  desktop: () => req<DesktopView>("api/desktop"),
  desktopProxyPresets: () => req<DesktopProxyPresetsView>("api/desktop/proxies"),
  saveDesktopProxyPreset: (id, body) =>
    req<SaveDesktopProxyPresetResult>(`api/desktop/proxies/${encodeURIComponent(id)}`, json(body, "PUT")),
  deleteDesktopProxyPreset: (id, options) =>
    req<DeleteDesktopProxyPresetResult>(
      `api/desktop/proxies/${encodeURIComponent(id)}${options?.force ? "?force=1" : ""}`,
      { method: "DELETE" },
    ),
  desktopScreens: () => req<DesktopScreensView>("api/desktop/screens"),
  updateDesktopScreen: (id, body) =>
    req<UpdateDesktopScreenResult>(`api/desktop/screens/${encodeURIComponent(id)}`, json(body, "PATCH")),
  promoteDesktopScreen: (id, body) =>
    req<PromoteDesktopScreenResult>(`api/desktop/screens/${encodeURIComponent(id)}/promote`, json(body, "POST")),
  deleteDesktopScreen: (id, client) =>
    req<{ ok: true; remoteDeleted: boolean }>(
      `api/desktop/screens/${encodeURIComponent(id)}${client ? `?client=${encodeURIComponent(client)}` : ""}`,
      { method: "DELETE" },
    ),
  setDesktopScreenKeepRunning: (screenId, keepRunning) =>
    req<DesktopScreenKeepRunningResult>(
      `api/desktop/screens/${encodeURIComponent(screenId)}/keep-running`,
      json({ screenId, keepRunning }, "PUT"),
    ),
  desktopScreenFiles: (screenId, opts = {}) => {
    const params = new URLSearchParams();
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.prefix) params.set("prefix", opts.prefix);
    if (opts.recursive) params.set("recursive", "1");
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return req<DesktopScreenFileList>(
      `api/desktop/screens/${encodeURIComponent(screenId)}/files${qs ? `?${qs}` : ""}`,
      opts.signal ? { signal: opts.signal } : undefined,
    );
  },
  uploadDesktopScreenFile: (screenId, file, opts = {}) => {
    const params = new URLSearchParams();
    params.set("filename", file.name || "file");
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.conflict) params.set("conflict", opts.conflict);
    const rawType = (file.type || "").trim();
    const contentType = rawType && !rawType.toLowerCase().startsWith("multipart/form-data")
      ? rawType
      : "application/octet-stream";
    return req<DesktopScreenFileUploadResult>(
      `api/desktop/screens/${encodeURIComponent(screenId)}/files/upload?${params.toString()}`,
      {
        method: "POST",
        headers: { "content-type": contentType },
        body: file,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  },
  desktopScreenFileDownloadUrl: (screenId, relPath) =>
    appUrl(`api/desktop/screens/${encodeURIComponent(screenId)}/files/download?path=${encodeURIComponent(relPath)}`),
  deleteDesktopScreenFile: (screenId, relPath) =>
    req<{ deleted: boolean }>(
      `api/desktop/screens/${encodeURIComponent(screenId)}/files?path=${encodeURIComponent(relPath)}`,
      { method: "DELETE" },
    ),
  saveDesktop: (body) => req<DesktopView>("api/desktop", json(body, "PUT")),
  testDesktop: () => req<DesktopTestResult>("api/desktop/test", json({})),
  backup: () => req<BackupView>("api/backup"),
  saveBackup: (body) => req<BackupView>("api/backup", json(body, "PUT")),
  testBackup: (body) => req<BackupTestResult>("api/backup/test", json(body ?? {})),
  runBackup: () => req<{ ok: boolean; archiveName?: string; size?: number; deleted?: string[]; error?: string; view: BackupView }>("api/backup/run", { method: "POST" }),
  backupRecoveryKit: async () => {
    const res = await fetch(appUrl("api/backup/recovery-kit"), { credentials: "same-origin" });
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return await res.text();
  },
  backupArchives: () => req<{ archives: BackupArchiveInfo[] }>("api/backup/archives"),
  inspectBackupArchive: (archiveName, password) => req<BackupInspectResult>("api/backup/inspect", json({ archiveName, ...(password ? { password } : {}) })),
  restoreBackup: (body) => req<{ pending: BackupPendingRestore; preRestoreArchiveName?: string; view: BackupView }>("api/backup/restore", json(body)),
  cancelBackupRestore: () => req<{ view: BackupView }>("api/backup/restore", { method: "DELETE" }),
  openDesktopBrowser: (target) => {
    const body = typeof target === "string"
      ? { assistantId: target }
      : {
          ...(target.screen ? { screen: target.screen } : { assistantId: target.assistantId }),
          ...(target.url ? { url: target.url } : {}),
        };
    return req<{ ok: true }>("api/desktop/browser", json(body));
  },
  plugins: () => req<PluginsView>("api/plugins"),
  pluginCatalog: () => req<PluginCatalogView>("api/plugins/catalog"),
  installPlugin: (id, source) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/install`, json({ source })),
  addPluginSource: (url) => req<import("../../shared/types.ts").PluginSourceView>("api/plugins/sources", json({ url })),
  deletePluginSource: (id) => req<{ ok: true }>(`api/plugins/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
  refreshPluginSources: () => req<{ ok: true }>("api/plugins/sources/refresh", { method: "POST" }),
  updatePlugin: (id) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/update`, json({})),
  patchPlugin: (id, patch) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}`, json(patch, "PATCH")),
  savePluginConfig: (id, values) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/config`, json({ values }, "PUT")),
  addPluginProfile: (id, name) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/profiles`, json({ name }, "POST")),
  updatePluginProfile: (id, profileId, name) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}`, json({ name }, "PATCH")),
  deletePluginProfile: (id, profileId) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}`, { method: "DELETE" }),
  savePluginProfileConfig: (id, profileId, values) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}/config`, json({ values }, "PUT")),
  deletePlugin: (id) => req<{ ok: true }>(`api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addCustomPlugin: (id, server) => req<PluginView>("api/plugins/custom", json({ id, server })),
  startPluginOAuth: (id, service) => req<{ callbackUrl: string; authorizationUrl?: string; authorized?: boolean }>(`api/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(service)}/oauth`, json({})),
  disconnectPluginOAuth: (id, service) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(service)}/oauth`, { method: "DELETE" }),
  pluginLoginStatus: (id, service) => req<PluginToolLoginStatus>(`api/plugins/${encodeURIComponent(id)}/login/status${service ? `?service=${encodeURIComponent(service)}` : ""}`),
  startPluginToolLogin: (id, service) => req<PluginToolLoginStartResult>(`api/plugins/${encodeURIComponent(id)}/login/start`, json(service ? { service } : {})),
  pollPluginToolLogin: (id, service) => req<PluginToolLoginPollResult>(`api/plugins/${encodeURIComponent(id)}/login/poll`, json(service ? { service } : {})),
  logoutPluginToolLogin: (id, service) => req<{ ok: true; status?: PluginToolLoginStatus }>(`api/plugins/${encodeURIComponent(id)}/login/logout`, json(service ? { service } : {})),
  removePluginLoginAuto: (id, host, username) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/login-auto`, json({ host, username }, "DELETE")),
  pluginLogins: (id, service) => req<PluginLoginsView>(`api/plugins/${encodeURIComponent(id)}/logins${service ? `?service=${encodeURIComponent(service)}` : ""}`),
  pluginLoginSecret: (id, loginId, service) => req<{ username: string; password: string; totp?: string; notes?: string }>(`api/plugins/${encodeURIComponent(id)}/logins/secret`, json({ id: loginId, ...(service ? { service } : {}) })),
  savePluginLogin: (id, body) => req<{ id: string; folder?: string }>(`api/plugins/${encodeURIComponent(id)}/logins`, json(body)),
  deletePluginLogin: (id, loginId, service) => req<{ ok: true }>(`api/plugins/${encodeURIComponent(id)}/logins/${encodeURIComponent(loginId)}${service ? `?service=${encodeURIComponent(service)}` : ""}`, { method: "DELETE" }),
  passwords: () => req<PasswordsView>("api/passwords"),
  savePassword: (body) => req<{ id: string }>("api/passwords", json(body)),
  passwordSecret: (id) => req<PasswordSecret>(`api/passwords/${encodeURIComponent(id)}/secret`, { method: "POST" }),
  passwordCode: (id) => req<PasswordCode>(`api/passwords/${encodeURIComponent(id)}/code`, { method: "POST" }),
  deletePassword: (id, forever) => req<{ ok: true }>(`api/passwords/${encodeURIComponent(id)}${forever ? "?forever=1" : ""}`, { method: "DELETE" }),
  restorePassword: (id) => req<{ ok: true }>(`api/passwords/${encodeURIComponent(id)}/restore`, { method: "POST" }),
  importPasswords: (rows) => req<PasswordImportResult>("api/passwords/import", json({ rows })),
  importPasswordsFromPlugin: (pluginId) => req<PasswordImportResult>(`api/passwords/import/${encodeURIComponent(pluginId)}`, { method: "POST" }),
  exportPasswords: async () => {
    const res = await fetch(appUrl("api/passwords/export"), { credentials: "same-origin" });
    if (!res.ok) {
      const text = await res.text();
      let message = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed?.error) message = parsed.error;
      } catch { /* 非 JSON 响应直接按原文报错 */ }
      throw new ApiError(res.status, message || `HTTP ${res.status}`);
    }
    return await res.text();
  },
  pluginProviderHost: () => req<ProviderHostStatusView>("api/plugins/provider-host"),
  approvePlugin: (id) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/approve`, json({})),
  pluginProviders: (id, load) => req<{ providers: PluginProviderView[]; providerHost: ProviderHostStatusView }>(`api/plugins/${encodeURIComponent(id)}/providers${load ? "?load=1" : ""}`),
  refreshPluginModels: (id, providerId, accountId) => req<{ models: PluginProviderModelView[]; plugin: PluginView }>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/models/refresh`, json(accountId ? { accountId } : {})),
  setPluginModelOverride: (id, providerId, body) => req<{ providers: PluginProviderView[] }>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/model`, json(body, "PUT")),
  pluginProviderUsage: (id, providerId, accountId) => req<PluginProviderUsageView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/usage${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`),
  setPluginActiveAccount: (id, providerId, accountId) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/accounts/active`, json({ accountId })),
  deletePluginAccount: (id, providerId, accountId) => req<PluginView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" }),
  pluginAuthPrompt: (id, providerId, body) => req<{ prompt?: PluginAuthPromptView | null; hasAuthorize?: boolean; error?: string | null }>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/prompt`, json(body)),
  pluginAuthApiKey: (id, providerId, body) => req<{ accountId: string; models: PluginProviderModelView[]; modelsError?: string; plugin: PluginView }>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/api-key`, json(body)),
  pluginAuthStart: (id, providerId, body) => req<PluginSignInSessionView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/start`, json(body)),
  pluginAuthSession: (id, providerId, sessionId) => req<PluginSignInSessionView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/session/${encodeURIComponent(sessionId)}`),
  pluginAuthPaste: (id, providerId, body) => req<PluginSignInSessionView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/paste`, json(body)),
  pluginAuthCode: (id, providerId, body) => req<PluginSignInSessionView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/code`, json(body)),
  pluginAuthCancel: (id, providerId, sessionId) => req<PluginSignInSessionView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/cancel`, json({ sessionId })),
  pluginProviderCli: (id, providerId) => req<PluginCliStatusView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/cli`),
  installPluginProviderCli: (id, providerId) => req<PluginCliStatusView>(`api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/cli/install`, json({})),
  search: () => req<SearchView>("api/search"),
  putSearch: (revision, providers, keys) => req<SettingsFile>("api/search", json({ revision, providers, keys }, "PUT")),
  testSearch: (name, baseUrl, apiKey, extra) => req<{ ok: boolean; count?: number; error?: string }>("api/search/test", json({
    name,
    baseUrl,
    apiKey,
    ...(extra?.providerId !== undefined ? { providerId: extra.providerId } : {}),
    ...(extra?.model !== undefined ? { model: extra.model } : {}),
    ...(extra?.setting !== undefined ? { setting: extra.setting } : {}),
  })),
  imageKey: () => req<ImageKeyView>("api/image"),
  putImage: (revision, image, apiKey) =>
    req<ImageSettingsSaved>("api/image", json({ revision, image, ...(apiKey ? { apiKey } : {}) }, "PUT")),
  imageTest: (body) => req<ImageTestResult>("api/image/test", json(body)),
  changePassword: (old, next) => req<void>("api/password", json({ old, new: next })),
  about: () => req<AboutInfo>("api/about"),
  usage: (range) => req<UsageView>(`api/usage${range ? `?range=${encodeURIComponent(range)}` : ""}`),
  putUsagePrice: (body) => req<UsagePriceSaved>("api/usage/price", json(body, "PUT")),
  memory: () => req<MemoryConfig>("api/memory"),
  putMemory: (revision, provider) => req<MemoryConfig>("api/memory", json({ revision, provider }, "PUT")),
  putLore: (body) => req<MemoryConfig>("api/memory/lore", json(body, "PUT")),
  loreTest: (body) => req<LoreTestResult>("api/memory/lore-test", json(body)),
  loreImport: () => req<LoreImportView>("api/memory/lore/import"),
  importLore: () => req<MemoryConfig>("api/memory/lore/import", { method: "POST" }),
  putKioku: (body) => req<MemoryConfig>("api/memory/kioku", json(body, "PUT")),
  kiokuTest: (body) => req<KiokuTestResult>("api/memory/kioku-test", json(body)),
  startKiokuDeviceAuth: (body) => req<KiokuDeviceStartResult>("api/memory/kioku/device/start", json(body)),
  pollKiokuDeviceAuth: (id) => req<KiokuDevicePollResult>(`api/memory/kioku/device/${encodeURIComponent(id)}`),
  cancelKiokuDeviceAuth: (id) => req<{ ok: true }>(`api/memory/kioku/device/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  kiokuImport: () => req<KiokuImportView>("api/memory/kioku/import"),
  importKioku: (profile) => req<MemoryConfig>("api/memory/kioku/import", json(profile ? { profile } : {})),
  migrateLocalMemoryToKioku: () => req<LocalMemoryMigrateResult>("api/memory/kioku/migrate-local", { method: "POST" }),
  items: (assistantId, query) =>
    req<ItemsPage>(itemsQueryUrl(`api/assistants/${encodeURIComponent(assistantId)}/items`, query)),
  exportAssistant: (assistantId, topicId) =>
    req<ExportedMarkdown>(
      `api/assistants/${encodeURIComponent(assistantId)}/export${
        topicId ? `?topicId=${encodeURIComponent(topicId)}` : ""
      }`,
    ),
  profile: (assistantId) => req<Profile>(`api/assistants/${encodeURIComponent(assistantId)}/profile`),
  sendMessage: (assistantId, body) =>
    req<{ item: Item }>(`api/assistants/${encodeURIComponent(assistantId)}/messages`, json(body)),
  compactAssistant: (assistantId) =>
    req<CompactContextResponse>(`api/assistants/${encodeURIComponent(assistantId)}/compact`, { method: "POST" }),
  compactAssistantTopic: (assistantId, topicId) =>
    req<CompactContextResponse>(`api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/compact`, { method: "POST" }),
  stopAssistant: (assistantId) =>
    req<void>(`api/assistants/${encodeURIComponent(assistantId)}/stop`, { method: "POST" }),
  markRead: (assistantId) =>
    req<void>(`api/assistants/${encodeURIComponent(assistantId)}/read`, { method: "POST" }),
  assistantTopics: (assistantId) =>
    req<AssistantTopicSummary[]>(`api/assistants/${encodeURIComponent(assistantId)}/topics`),
  createAssistantTopic: (assistantId, body) =>
    req<{ topic: AssistantTopicSummary; item?: Item }>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics`,
      json(body),
    ),
  renameAssistantTopic: (assistantId, topicId, title) =>
    req<AssistantTopicSummary>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}`,
      json({ title }, "PATCH"),
    ),
  closeAssistantTopic: (assistantId, topicId, body) =>
    req<AssistantTopicSummary>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/close`,
      json(body ?? {}),
    ),
  reopenAssistantTopic: (assistantId, topicId) =>
    req<AssistantTopicSummary>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/reopen`,
      { method: "POST" },
    ),
  assistantTopicItems: (assistantId, topicId, query) =>
    req<ItemsPage>(itemsQueryUrl(`api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/items`, query)),
  sendAssistantTopicMessage: (assistantId, topicId, body) =>
    req<{ item: Item }>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/messages`,
      json(body),
    ),
  readAssistantTopic: (assistantId, topicId) =>
    req<void>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/read`,
      { method: "POST" },
    ),
  stopAssistantTopic: (assistantId, topicId) =>
    req<void>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/stop`,
      { method: "POST" },
    ),
  enableAssistantTopics: (assistantId) =>
    req<AssistantSummary>(`api/assistants/${encodeURIComponent(assistantId)}/topic-mode`, { method: "POST" }),
  assistantTopicConfig: (assistantId, topicId) =>
    req<TopicConfigView>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/config`,
    ),
  patchAssistantTopicConfig: (assistantId, topicId, patch) =>
    req<TopicConfigView>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/config`,
      json(patch, "PATCH"),
    ),
  addAssistantTopicRule: (assistantId, topicId, body) =>
    req<{ ok: true; rule: Rule }>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules`,
      json(body),
    ),
  updateAssistantTopicRule: (assistantId, topicId, ruleId, patch) =>
    req<{ ok: true; rule: Rule }>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}`,
      json(patch, "PUT"),
    ),
  deleteAssistantTopicRule: (assistantId, topicId, ruleId) =>
    req<void>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}`,
      { method: "DELETE" },
    ),
  resetAssistantTopicRule: (assistantId, topicId, ruleId) =>
    req<void>(
      `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}/reset`,
      { method: "POST" },
    ),
  patchAssistant: (assistantId, patch) =>
    req<{ rule?: Rule }>(`api/assistants/${encodeURIComponent(assistantId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  archiveAssistant: (assistantId) =>
    req<void>(`api/assistants/${encodeURIComponent(assistantId)}/archive`, { method: "POST" }),
  writeAssistantLook: (assistantId, rewrite) =>
    req<{ assistant: AssistantSummary; written: boolean; error?: string }>(`api/assistants/${encodeURIComponent(assistantId)}/look`, json({ rewrite })),
  deleteFace: (faceId) => req<{ ok: true; faces: Face[] }>(`api/faces/${encodeURIComponent(faceId)}`, { method: "DELETE" }),
  createAvatarFace: (assistantId) => req<{ faces: Face[]; assistant: AssistantSummary; error?: string }>("api/faces", json({ assistantId })),
  avatarGenRetry: (runId) => req<{ run: AvatarGenRun }>(`api/avatar-gen/${encodeURIComponent(runId)}/retry`, json({})),
  avatarNoticeDismiss: () => req<{ ok: true }>("api/avatar-series/notice", json({})),
  /** 自己设计一整套系列：开始 / 存选角表 / 重新选角 / 定基准 / 重画 / 画其余的 / 启用；删掉整套。都返回整份头像视图。 */
  avatarDesignStart: (input: AvatarDesignInput) => req<AvatarGenView>("api/avatar-series/design", json(input)),
  avatarDesignRoles: (id, roles) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/roles`, json({ roles })),
  avatarDesignCast: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/cast`, json({})),
  avatarDesignRecast: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/recast`, json({})),
  avatarDesignBase: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/base`, json({})),
  avatarDesignConfirmBase: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/base/confirm`, json({})),
  avatarDesignRedraw: (id, target) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/redraw`, json(target)),
  avatarDesignGenerate: (id, face, regenerate) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/generate`, json({ face, ...(regenerate ? { regenerate: true } : {}) })),
  avatarDesignGenerateAll: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/generate-all`, json({})),
  avatarDesignFinish: (id) => req<AvatarGenView>(`api/avatar-series/design/${encodeURIComponent(id)}/finish`, json({})),
  deleteAvatarSeries: (id) => req<AvatarGenView>(`api/avatar-series/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** 自己设计的系列导出成插件 zip */
  exportAvatarSeries: async (id) => {
    const response = await fetch(appUrl(`api/avatar-series/${encodeURIComponent(id)}/export`), { credentials: "same-origin" });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(response.status, body.error ?? t("导出失败"));
    }
    const filename = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "avatar-series.zip";
    return { filename: decodeURIComponent(filename), blob: await response.blob() };
  },
  /** 本地安装一个插件或应用 zip（插件直接装；应用返回预览等用户确认） */
  installPluginZip: (file) => {
    const form = new FormData();
    form.append("file", file);
    return req<PluginView | { appUpload: AppUploadPreview }>("api/plugins/upload", { method: "POST", body: form });
  },
  /** 把一个应用导出成 zip */
  exportApp: async (id) => {
    const response = await fetch(appUrl(`api/apps/${encodeURIComponent(id)}/export`), { credentials: "same-origin" });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(response.status, body.error ?? t("导出失败"));
    }
    const filename = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "app.zip";
    return { filename: decodeURIComponent(filename), blob: await response.blob() };
  },
  installLocalApp: (body) => req<{ app: AppSummary; error?: string }>("api/apps/install-local", json(body)),
  cancelAppUpload: async (id) => {
    await req<void>(`api/apps/staging/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  deleteRule: (assistantId, ruleId) =>
    req<void>(`api/assistants/${encodeURIComponent(assistantId)}/rules/${encodeURIComponent(ruleId)}`, {
      method: "DELETE",
    }),
  retryDelegation: (id) => req<void>(`api/delegations/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  answerApproval: (approvalId, answer) =>
    req<{ ok?: boolean; approval?: Approval; message?: string } | void>(`api/approvals/${encodeURIComponent(approvalId)}`, json(answer)),
  answerLoginCapture: (approvalId, answer) =>
    req<{ approval?: import("../../shared/types.ts").Approval }>(`api/approvals/${encodeURIComponent(approvalId)}/capture`, json(answer)),
  answerCard: (cardId, action) =>
    req<{ card?: import("../../shared/cards.ts").CardRecord }>(`api/cards/${encodeURIComponent(cardId)}`, json(action)),
  saveCardValues: (cardId, values, options) =>
    req<{ card?: import("../../shared/cards.ts").CardRecord }>(
      `api/cards/${encodeURIComponent(cardId)}/values`,
      {
        ...json({ values, ...(options?.clientId ? { clientId: options.clientId } : {}) }, "PATCH"),
        ...(options?.keepalive ? { keepalive: true } : {}),
      },
    ),
  createDraft: (draftId, options) =>
    req<void>(`api/drafts/${encodeURIComponent(draftId)}/create`, options ? json(options) : { method: "POST" }),
  dismissDraft: (draftId) =>
    req<void>(`api/drafts/${encodeURIComponent(draftId)}/dismiss`, { method: "POST" }),
  createRoutine: (body) => req<{ routine: Routine }>("api/routines", json(body)),
  patchRoutine: (routineId, patch) =>
    req<void>(`api/routines/${encodeURIComponent(routineId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  deleteRoutine: (routineId) =>
    req<void>(`api/routines/${encodeURIComponent(routineId)}`, { method: "DELETE" }),
  runRoutine: (routineId) =>
    req<RoutineTick | undefined>(`api/routines/${encodeURIComponent(routineId)}/run`, { method: "POST" }),
  webhooks: () => req<WebhooksView>("api/webhooks"),
  createWebhook: (body) => req<WebhookCredential>("api/webhooks", json(body)),
  patchWebhook: (id, patch) => req<{ webhook: WebhookView; credential?: WebhookCredential }>(`api/webhooks/${encodeURIComponent(id)}`, json(patch, "PATCH")),
  deleteWebhook: (id) => req<void>(`api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  rotateWebhookSecret: (id) => req<WebhookCredential>(`api/webhooks/${encodeURIComponent(id)}/rotate`, { method: "POST" }),
  testWebhook: (id) => req<{ receipt?: WebhookReceipt; runId?: string }>(`api/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" }),
  patchWebhookAssistantLimit: (assistantId, maxPendingRuns) =>
    req<AssistantWebhookLimitResult>(`api/webhooks/assistants/${encodeURIComponent(assistantId)}`, json({ maxPendingRuns }, "PATCH")),
  multiUser: (search) => req<MultiUserView>(`api/multi-user${search ? `?search=${encodeURIComponent(search)}` : ""}`),
  patchMultiUser: (patch) => req<MultiUserView>("api/multi-user", json(patch, "PATCH")),
  patchMember: (id, patch) => req<MultiUserView>(`api/multi-user/users/${encodeURIComponent(id)}`, json(patch, "PATCH")),
  deleteMember: (id) => req<MultiUserView>(`api/multi-user/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
  resetMember: (id) => req<{ url: string } | { sent: true }>(`api/multi-user/users/${encodeURIComponent(id)}/reset-link`, { method: "POST" }),
  computers: () => req<ComputersView>("api/computers"),
  pairComputer: (address) => req<ComputerPairing>("api/computers/pairings", address ? json({ address }) : { method: "POST" }),
  patchComputer: (id, body) => req<ComputerView>(`api/computers/${encodeURIComponent(id)}`, json(body, "PATCH")),
  adoptFolders: (id) => req<AdoptedFolders>(`api/computers/${encodeURIComponent(id)}/folders`, { method: "POST" }),
  deleteComputer: (id) => req<{ ok: true }>(`api/computers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  remoteAccess: () => req<RemoteAccessView>("api/remote-access"),
  setRemoteAccess: (mode) => req<RemoteAccessView>("api/remote-access", json({ mode }, "PUT")),
  channels: () => req<ChannelsView>("api/channels"),
  testChannel: (body) => req<ChannelTestResult>("api/channels/test", json(body)),
  createChannel: (body) => req<{ line: ChannelLineView }>("api/channels", json(body)),
  startChannelLogin: (body) => req<ChannelLoginResult>("api/channels/login/start", json(body)),
  pollChannelLogin: (sessionId) => req<ChannelLoginResult>(`api/channels/login/${encodeURIComponent(sessionId)}`),
  submitChannelLogin: (sessionId, values) =>
    req<ChannelLoginResult>(`api/channels/login/${encodeURIComponent(sessionId)}/submit`, json({ values })),
  cancelChannelLogin: (sessionId) =>
    req<{ ok: true }>(`api/channels/login/${encodeURIComponent(sessionId)}/cancel`, { method: "POST" }),
  patchChannel: (id, body) => req<{ line: ChannelLineView }>(`api/channels/${encodeURIComponent(id)}`, json(body, "PATCH")),
  deleteChannel: (id) => req<{ ok: true }>(`api/channels/${encodeURIComponent(id)}`, { method: "DELETE" }),
  regenerateChannelPairing: (id) => req<{ line: ChannelLineView }>(`api/channels/${encodeURIComponent(id)}/pairing`, { method: "POST" }),
  clearChannelOwner: (id) => req<{ line: ChannelLineView }>(`api/channels/${encodeURIComponent(id)}/owner`, { method: "DELETE" }),
  bindChannel: (id, body) =>
    req<{ line: ChannelLineView; takenOver?: ChannelTakeoverTopic[] }>(`api/channels/${encodeURIComponent(id)}/binding`, json(body, "PUT")),
  setChannelPublicUrl: (url) => req<ChannelsView>("api/channels/public-url", json({ url }, "PUT")),
  replyJob: (jobId, text) => req<void>(`api/jobs/${encodeURIComponent(jobId)}/reply`, json({ text })),
  stopJob: (jobId) => req<void>(`api/jobs/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
  setJobKeepWork: (jobId, keepWork) => req<{ job: Job }>(`api/jobs/${encodeURIComponent(jobId)}/keep-work`, json({ keepWork }, "PUT")),
  storage: () => req<{ stats: StorageStats | null; refreshing: boolean }>("api/storage"),
  refreshStorage: () => req<{ stats: StorageStats }>("api/storage/refresh", { method: "POST" }),
  runCleanup: () => req<{ result: CleanupRunResult; stats: StorageStats | null }>("api/storage/cleanup", { method: "POST" }),
  transcript: (jobId) => req<JobTranscript>(`api/jobs/${encodeURIComponent(jobId)}/transcript`),
  turnTranscript: (assistantId, itemId, place, since) => {
    const query = new URLSearchParams({ ...(place?.groupId && assistantId ? { assistantId } : {}), ...(since ? { since } : {}) }).toString();
    const qs = query ? `?${query}` : "";
    if (place?.groupId) return req<TurnTranscript>(`api/groups/${encodeURIComponent(place.groupId)}/turns/${encodeURIComponent(itemId)}${qs}`);
    return req<TurnTranscript>(
      place?.topicId
        ? `api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(place.topicId)}/turns/${encodeURIComponent(itemId)}${qs}`
        : `api/assistants/${encodeURIComponent(assistantId)}/turns/${encodeURIComponent(itemId)}${qs}`,
    );
  },
  jobs: (query = {}) => {
    const params = new URLSearchParams();
    if (query.assistantId) params.set("assistantId", query.assistantId);
    if (query.groupId) params.set("groupId", query.groupId);
    if (query.topicId) params.set("topicId", query.topicId);
    if (query.exact) params.set("exact", "1");
    if (query.status) params.set("status", query.status);
    if (query.before) params.set("before", query.before);
    if (query.limit) params.set("limit", String(query.limit));
    const qs = params.toString();
    return req<JobsPage>(`api/jobs${qs ? `?${qs}` : ""}`);
  },
  upload: async (file, target) => {
    const form = new FormData();
    form.append("file", file);
    const query = target.groupId ? `groupId=${encodeURIComponent(target.groupId)}` : `assistantId=${encodeURIComponent(target.assistantId ?? "")}`;
    const out = await req<{ file: { path: string } }>(`api/uploads?${query}`, { method: "POST", body: form });
    if (!out.file?.path) throw new Error(t("上传响应缺少文件路径"));
    return out.file.path;
  },
  groupProfile: (id) => req<GroupProfile>(`api/groups/${encodeURIComponent(id)}/profile`),
  groupSkills: (id) => req<AssistantSkill[]>(`api/groups/${encodeURIComponent(id)}/skills`),
  patchGroupSkill: (id, name, enabled) => req<AssistantSkill>(`api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, json({ enabled }, "PATCH")),
  rollbackGroupSkill: (id, name) => req<AssistantSkill>(`api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  deleteGroupSkill: (id, name) => req<{ ok: true }>(`api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  deleteGroupRule: (id, ruleId) => req<void>(`api/groups/${encodeURIComponent(id)}/rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" }),
  resetGroupRule: (id, ruleId) => req<void>(`api/groups/${encodeURIComponent(id)}/rules/${encodeURIComponent(ruleId)}/reset`, { method: "POST" }),
  groups: () => req<GroupSummary[]>("api/groups"),
  createGroup: (body) => req<Group>("api/groups", json(body)),
  patchGroup: (groupId, patch) => req<Group>(`api/groups/${encodeURIComponent(groupId)}`, json(patch, "PATCH")),
  patchGroupMemberModels: (groupId, assistantId, patch) => req<Group>(`api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(assistantId)}/models`, json(patch, "PATCH")),
  archiveGroup: (groupId) => req<void>(`api/groups/${encodeURIComponent(groupId)}/archive`, { method: "POST" }),
  createTopic: (groupId, body) => req<Group>(`api/groups/${encodeURIComponent(groupId)}/topics`, json(body)),
  closeTopic: (topicId, body) => req<Group>(`api/groups/${encodeURIComponent(topicId)}/close`, json(body ?? {})),
  reopenTopic: (topicId) => req<Group>(`api/groups/${encodeURIComponent(topicId)}/reopen`, { method: "POST" }),
  groupItems: (groupId, query) =>
    req<GroupItemsPage>(itemsQueryUrl(`api/groups/${encodeURIComponent(groupId)}/items`, query)),
  exportGroup: (groupId) => req<ExportedMarkdown>(`api/groups/${encodeURIComponent(groupId)}/export`),
  sendGroupMessage: (groupId, body) =>
    req<{ item: GroupItem }>(`api/groups/${encodeURIComponent(groupId)}/messages`, json(body)),
  markGroupRead: (groupId) => req<void>(`api/groups/${encodeURIComponent(groupId)}/read`, { method: "POST" }),
  stopGroup: (groupId) => req<void>(`api/groups/${encodeURIComponent(groupId)}/stop`, { method: "POST" }),
  fileUrl: (path, opts) =>
    appUrl(`api/files?path=${encodeURIComponent(path)}${opts?.inline ? "&inline=1" : ""}${opts?.truncate ? "&truncate=1" : ""}${opts?.thumb ? "&thumb=1" : ""}`),
  fileMeta: (path) => req<FileMeta>(`api/files/meta?path=${encodeURIComponent(path)}`),
  jobFiles: (jobId, path) => req<JobFilesView>(`api/jobs/${encodeURIComponent(jobId)}/files${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  push: () => req<PushView>("api/push"),
  // 服务端回 { device, push }：取 push 那份视图
  subscribePush: (subscription, label) =>
    req<{ push: PushView }>("api/push/subscribe", json({ subscription, label })).then((r) => r.push),
  unsubscribePush: (endpoint) =>
    req<PushView>("api/push/subscribe", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    }),
  testPush: (endpoint) =>
    req<{ sent: number; removed: number; error?: string }>("api/push/test", json(endpoint ? { endpoint } : {})),
  visibility: (clientId, visible, target, opts) =>
    req<void>("api/visibility", {
      ...json({ clientId, visible, target }),
      ...(opts?.keepalive ? { keepalive: true } : {}),
    }),
  events: ({ onEvent, onOpen, onReconnect, onDown }, clientId) => {
    const query = clientId ? `?clientId=${encodeURIComponent(clientId)}` : "";
    const url = wsUrl(`api/events/ws${query}`);
    let closed = false;
    let wasDown = false;
    let opened = false;
    let delay = 1000;
    let socket: WebSocket | null = null;
    let sse: EventSource | null = null;
    let useSse = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connected = () => {
      const first = !opened;
      opened = true;
      delay = 1000;
      if (wasDown) {
        wasDown = false;
        onReconnect();
      } else if (first) onOpen?.();
    };

    const deliver = (data: unknown) => {
      if (typeof data !== "string") return;
      try {
        onEvent(JSON.parse(data) as HobEvent);
      } catch {
        /* 坏事件丢弃，不影响其他事件 */
      }
    };

    const retry = (again: () => void) => {
      wasDown = true;
      onDown(t("实时连接中断，正在重连"));
      timer = setTimeout(again, delay);
      delay = Math.min(delay * 2, 15_000);
    };

    // 反向代理没配 WebSocket 升级时，握手一次都成功不了：退回这一条 SSE，页面仍只占一条连接。
    // 断网时 EventSource 自己重连；服务重启时代理回 502，它就关掉不再连，这时按退避重新建一条
    const connectSse = () => {
      if (closed) return;
      useSse = true;
      const es = new EventSource(appUrl(`api/events${query}`));
      sse = es;
      es.onmessage = (e) => {
        if (!closed && sse === es) deliver(e.data);
      };
      es.onerror = () => {
        if (closed || sse !== es) return;
        if (es.readyState !== EventSource.CLOSED) {
          wasDown = true;
          onDown(t("实时连接中断，正在重连"));
          return;
        }
        es.close();
        sse = null;
        retry(connectSse);
      };
      es.onopen = () => {
        if (!closed && sse === es) connected();
      };
    };

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.onopen = () => {
        if (!closed && socket === ws) connected();
      };
      ws.onmessage = (e) => {
        if (!closed && socket === ws) deliver(e.data);
      };
      ws.onclose = () => {
        if (closed || socket !== ws) return;
        socket = null;
        if (!opened) {
          connectSse();
          return;
        }
        retry(connect);
      };
      ws.onerror = () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      };
    };

    const onOnline = () => {
      if (closed || socket || sse) return;
      clearTimeout(timer);
      delay = 1000;
      if (useSse) connectSse();
      else connect();
    };
    globalThis.addEventListener?.("online", onOnline);
    connect();

    return () => {
      closed = true;
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", onOnline);
      const current = socket;
      socket = null;
      current?.close();
      sse?.close();
      sse = null;
    };
  },
};
