// 一个小的外部 store：bootstrap + 当前对话 + jobs/approvals/drafts 按 id 存，SSE 事件合并进来。
import type { AdoptedFolders, ComputerView } from "../../shared/computers.ts";
import "./i18n/en/index.ts";
import { parseRoute, type SettingsSection } from "./route.ts";
import { openDesktopFullscreen } from "./ui-state.ts";
import { settingsAskPrompt } from "./settings-nav.ts";
import { mergeCardList, mergeCardRecord } from "./card-merge.ts";
import { homeLayout, sessionEndedMark, type HomeLayout } from "./home.ts";
import { clampSideWidth, SIDE_WIDTH_MAX, SIDE_WIDTH_MIN } from "./sidebar-resize.ts";
import { useRef, useSyncExternalStore } from "react";
import { setGeneratedAvatarCharacters } from "../../shared/avatar-series.ts";
import { setCustomFaces } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import { allAvatarSeries, avatarName, getAvatarSeries, registeredAvatarSeries, setExtraAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { mergeBackgroundModels } from "../../shared/background.ts";
import { cleanupSettings } from "../../shared/cleanup.ts";
import { feedSettings } from "../../shared/feed.ts";
import { proactiveSettings } from "../../shared/proactive.ts";
import { localMemoryIssueText } from "../../shared/local-memory.ts";
import { currentLocale, localeFromBrowser, setLocale as setSharedLocale, t, tIn, type Locale } from "../../shared/i18n.ts";
import { conversationTarget } from "../../shared/push-target.ts";
import type { AuthInfo, Me } from "../../shared/accounts.ts";
import { greet, holdPage } from "./hosted.tsx";
import { accountApi, authEntry, demoLogin, demoMe, forgetPreviousUser, hasAccount } from "./account.ts";
import { closeReadShownNotifications, closeShownNotificationsOf } from "./push.ts";
import type {
  AppAccess,
  AppConfigUpdateRequest,
  AppConfigUpdateResponse,
  AppConfigView,
  AppLogLine,
  AppStats,
  AppSummary,
  AppUpdate,
  AppsSettings,
  AppUploadPreview,
  PluginModelOverridePatch,
  StarredMessage,
  ConversationRef,
  AnswerApprovalBody,
  Approval,
  CardRecord,
  Assistant,
  AssistantSummary,
  AssistantTopicSummary,
  RemoteAccessMode,
  RemoteAccessView,
  AvatarGenRun,
  AvatarGenView,
  Face,
  HomeSuggestion,
  LookPatch,
  Bootstrap,
  ChannelLineView,
  ChannelLoginResult,
  ChannelsView,
  ClaudeCodeSettings,
  CleanupRunResult,
  Delegation,
  DesktopView,
  Draft,
  ExportedMarkdown,
  FileMeta,
  FeedWatchItem,
  Group,
  GroupItem,
  GroupItemsPage,
  GroupProfile,
  GroupSummary,
  HobEvent,
  JobFilesView,
  ImageKeyView,
  ImageSettings,
  ImageTestResult,
  Item,
  Job,
  JobsPage,
  JobStatus,
  JobStep,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportView,
  KiokuTestResult,
  LocalMemoryMigrateResult,
  LoreImportView,
  ModelsView,
  MemoryConfig,
  MemoryProvider,
  ModelPick,
  OwnerNodeRef,
  PluginInstallProgress,
  PluginSignInSessionView,
  PluginUpdate,
  ModelThinkingView,
  Profile,
  ProviderImportView,
  ProvidersView,
  PushView,
  Routine,
  RouterActivity,
  Rule,
  SendMessageBody,
  Settings,
  SettingsFile,
  SettingsPatch,
  StorageStats,
  ThinkingLevelMapSetting,
  TokenPrice,
  TopicConfigView,
  TurnTranscript,
  UpdateCheck,
  UsageModelPrice,
  UsageRange,
  UsageView,
} from "../../shared/types.ts";
import type { AssistantSkill } from "../../shared/skills.ts";
import type { KnowledgeCollection, KnowledgeEntry, KnowledgeGroup } from "../../shared/knowledge.ts";
import { defaultSearch, type SearchProviderName, type SearchSettings } from "../../shared/search.ts";
import { ApiError, realApi, type AvatarDesignInput, type AvatarDesignRole, type FeedPost, type FeedWatchView, type HobApi } from "./api.ts";
import type { AssistantWebhookLimitResult, WebhookCredential, WebhookInput, WebhookPatch, WebhookReceipt, WebhookView, WebhooksView } from "../../shared/webhooks.ts";
import { applyDelta, ITEM_LIMIT, mergeItems } from "./merge.ts";
import { clearFresh, flashItem, markFresh } from "./motion.ts";
import { isSentAs, localPath, pendingItem, type Attachment, type PendingMessage } from "./outbox.ts";
import { isImagePath } from "../../shared/media.ts";
import { collectImages, fileImage, isPreviewImage, type ImageGroup } from "./image-group.ts";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import { preloadMermaid } from "simple-intelligent-ui";
import { createMock, SCENE_UI, type SceneId } from "./mock.ts";
import { currentSubscription, deviceLabel, subscribePush } from "./push.ts";
import { mergeStep, mergeSteps } from "./steps.ts";
import { applyPalette, flashThemeSwitch, readStoredPalette, storePalette, type Palette } from "./palette.ts";
import { applyLayout, readStoredLayout, storeLayout, type Layout } from "./layout.ts";
import { sideHiddenOf } from "./side-fit.ts";
import { isNarrow, resolveTheme, updateManifest, updateStatusColor } from "./theme.ts";
import { popPage, pushPage, replacePage, selectPanelStack, type AssistantField, type AssistantPick, type PanelPage } from "./panel-stack.ts";
export type { AssistantField, AssistantPick, FilePreviewState, PanelPage } from "./panel-stack.ts";

export type Theme = "system" | "light" | "dark";
export type PanelState =
  | { kind: "now" }
  | { kind: "routine"; id: string }
  | { kind: "newRoutine" } // 还没创建的定时任务：填好名称和任务内容才真正创建
  | { kind: "assistant" }
  | { kind: "routines" | "skills" | "knowledge" | "rules" | "topicRules" | "topicModels" };
export interface WorklogState {
  jobs: Job[];
  assistantId: string | null;
  status: JobStatus | null;
  hasMore: boolean;
  loading: boolean;
  error?: string | null;
}
export type PluginPage = "installed" | "market" | "new";
export type MobilePage = "list" | "topics" | "chat";
/** 手机底部标签栏：首页、对话、我。切标签不进历史，返回键照旧退对话、退设置这些叠上去的页。 */
export type MobileTab = "home" | "chats" | "feed" | "apps" | "me";
export type { SettingsSection } from "./route.ts";

/** 设置分栏下的一层：手机标题栏显示 title，返回回到分栏。 */
export type SettingsSub =
  | { kind: "model"; ref: string; title: string }
  | { kind: "addModels"; title: string }
  | { kind: "provider"; id: string; title: string }
  | { kind: "addProvider"; title: string }
  | { kind: "importProviders"; title: string; targetId?: string }
  | { kind: "skill"; key: string; title: string }
  | { kind: "importSkills"; title: string }
  | { kind: "searchProvider"; name: SearchProviderName; title: string }
  | { kind: "avatarSeries"; id: string; title: string }
  /** 设计一套新系列（#/settings/appearance/series/new） */
  | { kind: "avatarSeriesDesign"; id: string; title: string }
  | { kind: "channelLine"; id: string; title: string }
  | { kind: "addChannel"; title: string; platformId?: string }
  /** 设置 → 密码的子页：新建、最近删除、单条详情 */
  | { kind: "passwordNew"; title: string }
  | { kind: "passwordsDeleted"; title: string }
  | { kind: "passwordDetail"; id: string; title: string }
  /** 设置 → 多用户里点开的一个人 */
  | { kind: "member"; id: string; title: string };

const EMPTY_SETTINGS: Settings = {
  general: { theme: "system", timezone: "UTC", proxy: "", noProxy: "localhost,127.0.0.1,::1", aboutYou: { name: "", language: "", notes: "" } },
  providers: [],
  models: {
    roster: [],
    conversation: { ref: "", thinking: "low" },
    work: { ref: "", thinking: "high" },
  },
  image: { source: "off" },
  search: defaultSearch(),
  work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
  push: { email: "" },
};

export interface SidebarPage<T> { items: T[]; loaded: boolean; loading: boolean; loadingMore: boolean; hasMore: boolean; error: string | null; failedMore?: boolean; cursor?: string }

interface ComposerDraft {
  text: string;
  quote: NonNullable<SendMessageBody["quote"]> | null;
  attachments: Attachment[];
}

const EMPTY_COMPOSER: ComposerDraft = { text: "", quote: null, attachments: [] };

export interface ScrollTarget {
  key: string;
  itemId?: string;
  domId?: string;
  ready: boolean;
  nonce: number;
}

export interface NoticeAction {
  label: string;
  onClick: () => void;
}

export interface NoticeItem {
  id: number;
  text: string;
  action?: NoticeAction;
}

export interface UnwatchedFeedEntry {
  key: string;
  assistantId: string;
  assistantName: string;
  groupIndex: number;
  itemIndex: number;
  beforeIds: string[];
  item: FeedWatchItem;
}

export interface State {
  stars: StarredMessage[];
  starsLoaded: boolean;
  starsLoading: boolean;
  starsError: string | null;
  /** 按对话键缓存当前窗口里已收藏的消息 id，避免首屏拉全量 /api/stars */
  conversationStars: Record<string, string[]>;
  /** 页面：助手做出来的网页，定时更新的排在前面 */
  /** 首页的动态（新的在前）；拉不到就是空的，首页那一块不出现 */
  feed: FeedPost[];
  feedLoaded: boolean;
  feedLoading: boolean;
  feedUnreadCount: number;
  /** 动态拉不到时的原因；首页那一块照实说，不用空列表冒充没有内容 */
  feedError: string | null;
  /** 动态页和右栏共用的只读关注清单 */
  feedWatch: FeedWatchView | null;
  feedWatchLoading: boolean;
  feedWatchError: string | null;
  /** 本地持久保留的已取消关注项，供用户在列表原位按目标恢复或显式收起（不自动超时消失）。 */
  unwatchedFeedItems: UnwatchedFeedEntry[];
  /** 每个助手在出现取消关注暂留项时记录的完整顺序，保证恢复与原位显示顺序稳定。 */
  feedWatchOrder: Record<string, string[]>;
  feedWatchOpen: boolean; // 动态页下面打开了完整关注清单
  feedFromTab: boolean; // 手机从底部「动态」标签打开关注清单，返回回到标签页
  /** 从首页点某条动态预览跳到动态页时定位到这一条；滚到后清掉 */
  feedFocusId: string | null;
  apps: AppSummary[];
  appsLoaded: boolean;
  appsLoading: boolean;
  appsError: string | null;
  appsFilter: string | null; // 按哪个助手或群筛（id）；null 是全部
  openAppId: string | null; // 打开着的应用；null 是列表
  appReturn: PanelPage[] | null; // 从对话里点进应用时记下右栏，返回时回到对话；null 是从列表进的
  appReturnSheet: boolean; // 手机从右栏「应用」页签进应用时记下右栏是否展开
  appFromTab: boolean; // 手机从底部「应用」标签进应用时记下，返回回到标签页
  settingsReturn: { openAppId: string | null; appReturn: PanelPage[] | null; appReturnSheet: boolean; appFromTab: boolean } | null; // 从应用页跳到设置→应用时记下上一级
  settingsOrigin: { kind: "home" } | { kind: "chat" } | { kind: "page"; page: Exclude<State["page"], "main" | "settings"> } | null; // 进设置前所在的页面：配好第一个模型时直接回去
  hasAssistantReply: boolean; // 是否收到过至少一条非流式助手回复：第一次收到后才弹通知提示
  appLog: AppLogLine[] | null; // 打开着的应用最近的输出；null 是还没取到
  /** 打开着的应用的访问和运行数据；null 是还没取到 */
  appStats: AppStats | null;
  /** 打开着的应用的配置与自定义环境变量；null 是还没取到 */
  appConfig: AppConfigView | null;
  appConfigError: string | null;
  appKey: AppKeyInfo | null; // 打开着的应用的访问密钥和带密钥的链接（只有「有密钥的人」档位才取）；null 是还没取到
  /** 设置 → 应用：现在的方式、端口和地址（只读） */
  appsSettings: AppsSettings | null;
  appsSettingsLoading: boolean;
  appsSettingsError: string | null;
  appsProbe: AppsProbe | null;
  backupTick: number;
  settingsTick: number;
  /** 入站 Webhook 变了（设置页按它重拉） */
  webhookTick: number;
  /** 聊天渠道（平台、线路、Hob 的网址），设置页和各对话右栏共用 */
  /** 接进来的电脑；还没拉过是 null */
  computers: ComputerView[] | null;
  /** 绑定着、Hob 所在的电脑上却没有的文件夹有几个 */
  missingFolders: number;
  channels: ChannelsView | null;
  channelsError: string | null;
  storage: { stats: StorageStats | null; refreshing: boolean; cleaning: boolean; lastResult: CleanupRunResult | null; error: string | null };
  phase: "loading" | "login" | "ready" | "error";
  error: string | null; // 致命错误（无法连接后端）
  notice: string | null; // 一次性的操作失败提示（兼容只读最后一条的调用方）
  notices: NoticeItem[]; // 最多同时叠 3 条，各自计时
  offline: string | null; // 实时连接断开
  assistants: AssistantSummary[];
  assistantTopics: AssistantTopicSummary[];
  groups: GroupSummary[];
  groupItems: Record<string, GroupItem[]>;
  groupGen: Record<string, number>; // 重新拉这个群的整条时间线 +1
  groupPages: Record<string, { hasMore: boolean; hasMoreAfter?: boolean; loading: boolean; loadingAfter?: boolean; error: string | null; afterError?: string | null; initLoading?: boolean; initError?: string | null }>;
  groupActivity: Record<string, Record<string, RouterActivity>>; // 群 id → 正在说话的成员 → 当前活动
  jobs: Record<string, Job>;
  delegations: Record<string, Delegation>;
  routines: Routine[];
  approvals: Record<string, Approval>;
  drafts: Record<string, Draft>;
  homeSuggestions: HomeSuggestion[]; // 首页输入框下面的推荐，服务端后台生成
  cards: Record<string, CardRecord>;
  settings: SettingsFile;
  settingsError: string | null;
  locale: Locale;
  globalRules: { rules: Rule[] | null; error: string | null; busy: boolean };
  page: "main" | "settings" | "knowledge" | "plugins" | "stars" | "apps" | "feed";
  pluginId: string | null;
  pluginPage: PluginPage;
  pluginInstall: Record<string, PluginInstallProgress>;
  pluginProviderTick: number;
  pluginSignIn: Record<string, PluginSignInSessionView>;
  pluginUpdates: PluginUpdate[];
  appUpdates: AppUpdate[];
  /** 本机生成的头像角色和生成过程（设置 → 外观 → 头像系列详情页）；角色同时登记进 shared 的表，getAvatarSeries 会合并它们 */
  avatarGen: AvatarGenView;
  /** 自己做的头像（预设的在前端代码里）：火苗下挑头像用，同时登记进 shared/faces 的表 */
  faces: Face[];
  knowledge: { category: string; q: string; kind: KnowledgeGroup | ""; assistantId: string; entries: (KnowledgeEntry & { snippet?: string })[]; collections: KnowledgeCollection[]; collectionsLoaded: boolean; hasMore: boolean; loading: boolean; error: string | null };
  section: SettingsSection | null; // 设置页当前分栏；null = 手机上的列表（桌面当通用看）
  sub: SettingsSub | null; // 分栏里再进一层（模型详情、添加模型）；null = 分栏本身
  settingsAnchor: "backup" | "storage" | null; // #/settings/backup 或 #/settings/storage 的锚点定位
  items: Record<string, Item[]>;
  itemGen: Record<string, number>; // 每次重新拉这段对话 +1，聊天区据此判断“整批换了”而不是“新到一条”
  itemPages: Record<string, { hasMore: boolean; hasMoreAfter?: boolean; loading: boolean; loadingAfter?: boolean; error: string | null; afterError?: string | null; initLoading?: boolean; initError?: string | null }>;
  groupProfiles: Record<string, { value?: GroupProfile; error?: string }>;
  assistantTopicConfigs: Record<string, { value?: TopicConfigView; error?: string }>;
  profiles: Record<string, Profile>;
  assistantSkills: Record<string, { skills: AssistantSkill[]; loaded: boolean; loading: boolean; error: string | null }>;
  sidebarJobs: Record<string, SidebarPage<Job>>;
  sidebarFiles: Record<string, SidebarPage<KnowledgeEntry>>;
  sel: string | null;
  gsel: string | null; // 选中的群；和 sel 互斥（群和助手分开选中）
  tsel: string | null; // 选中的助手话题；有值时 sel 为所属助手 id
  newTopic: { title: string; cwd: string } | null; // 空白新话题页；发出第一句话才创建
  newTopicBusy: boolean;
  newTopicError: string | null;
  /** 桌面左栏在首页列表：选中群或开启多话题助手时左栏换成二级页，点返回又回到首页 */
  sideHome: boolean;
  panelStack: PanelPage[];
  viewer: ImageGroup | null; // 全屏看图
  textReader: TextReaderState | null; // 手机长按「选择文字」全屏阅读页
  steps: Record<string, JobStep[]>; // 打开了详情的任务才有过程
  jobContext: Record<string, { percent?: number; compacting?: boolean }>; // 任务会话的上下文比例和压缩态（在跑时服务端推）
  turns: Record<string, TurnTranscript>; // 打开了过程面板的回复轮次
  turnLoading: Record<string, boolean>;
  turnErrors: Record<string, string | null>;
  worklog: WorklogState | null;
  collapsed: boolean;
  sideCollapsed: boolean;
  /** 三栏摆不下（右栏打开、窗口窄）：左栏先让出来，空间回来了自己回来。由 App 照窗口和右栏算好写进来，见 side-fit.ts */
  sideCrowded: boolean;
  /** 摆不下时用户还是点了展开左栏：这一阵照他的意思开着，摆得下以后或者他再收起就清掉 */
  sideOverride: boolean;
  nowWide: boolean; // 右栏「正在做」展开成宽栏
  theme: Theme;
  palette: Palette;
  layout: Layout;
  query: string;
  homeFilter: "all" | "assistants" | "jobs" | "routines";
  homeOrder: "recent" | "custom";
  composerDrafts: Map<string, ComposerDraft>; // 和发件箱共用会话键，只在当前页面保留
  pending: Record<string, PendingMessage[]>; // 发件箱：点了发送还没被服务端那条顶替的消息
  nonce: number; // 让输入框重新聚焦／重新量高度
  focusComposerNonce?: number; // 显式调用 focusComposer 时的序号，切进刚挂载的对话也能聚焦
  mobile: MobilePage;
  mtab: MobileTab; // 手机根页显示哪个标签（mobile 是 list 时）
  sheet: boolean; // 手机上右栏内容的全屏页
  menu: { id: string; x: number; y: number } | null; // 助手右键 / 长按菜单（视口坐标）
  tick: number; // 定时刷新“进行中 · N 分钟”
  update: UpdateCheck | null; // 服务端 npm 版本检查结果
  desktop: DesktopView | null; // 最近一次云桌面配置与健康版本
  updateReady: boolean; // 新版本装好了，等用户点「刷新」
  loggingIn: boolean;
  /** 登录的是谁；还没问到时是 null */
  me: Me | null;
  /** 登录页要知道的：单机一个密码框，多用户是邮箱登录 */
  auth: AuthInfo | null;
  desktopLogin: { approvalId: string; assistantId: string; screenId?: string } | null;
  /** 电脑上在右栏展开里就地接管的屏幕 */
  deskTake: string | null;
  scrollTarget: ScrollTarget | null;
  bootSettled?: boolean;
}

const params = new URLSearchParams(location.search);
export const MOCK = params.get("mock") === "1";
const sceneParam = params.get("scene") as SceneId | null;
const scene: SceneId = sceneParam && sceneParam in SCENE_UI ? sceneParam : "s1";
const THEME_KEY = "hob.theme";
const LOCALE_KEY = "hob.locale";
const HOME_FILTER_KEY = "hob.home.filter";
const HOME_ORDER_KEY = "hob.home.order";
const UI_KEY = "hob.ui";

function loadUi(): Record<string, unknown> {
  try { const saved = JSON.parse(localStorage.getItem(UI_KEY) ?? "{}"); return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}; }
  catch { return {}; } // 损坏的偏好按默认处理
}

function saveUi(patch: Record<string, unknown>) {
  localStorage.setItem(UI_KEY, JSON.stringify({ ...loadUi(), ...patch }));
}

function loadSideCollapsed(): boolean {
  return loadUi().sideCollapsed === true;
}

/** 用户拖过的云桌面右栏宽度；没拖过就用样式里的默认值 */
export function loadDesktopWidth(): number | undefined {
  const width = loadUi().desktopWidth;
  return typeof width === "number" && width > 0 ? width : undefined;
}

export function saveDesktopWidth(width: number) {
  saveUi({ desktopWidth: Math.round(width) });
}

export function loadSideWidth(): number | undefined {
  const width = loadUi().sideWidth;
  return typeof width === "number" && Number.isFinite(width) && width >= SIDE_WIDTH_MIN && width <= SIDE_WIDTH_MAX
    ? Math.round(width)
    : undefined;
}

export function saveSideWidth(width: number | null) {
  saveUi({ sideWidth: width === null ? null : clampSideWidth(width) });
}

/** 电脑首页的模块排布：存在这台浏览器里，没排过就用默认的。 */
export function loadHomeLayout(): HomeLayout {
  return homeLayout(loadUi().homeLayout);
}

export function saveHomeLayout(layout: HomeLayout) {
  saveUi({ homeLayout: layout });
}
/** 这台页面客户端的标识：上报可见性；SSE 断了服务端就把这台当不可见。 */
const CLIENT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
let watchingVisibility = false;

function parsePanel(raw: string): PanelState {
  if (raw === "assistant" || raw === "now" || raw === "routines" || raw === "skills" || raw === "knowledge" || raw === "rules" || raw === "topicRules" || raw === "topicModels" || raw === "newRoutine") return { kind: raw };
  if (raw.startsWith("routine:")) return { kind: "routine", id: raw.slice("routine:".length) };
  return { kind: "now" };
}

function storedHomeFilter(): "all" | "assistants" | "jobs" | "routines" {
  const value = localStorage.getItem(HOME_FILTER_KEY);
  return value === "assistants" || value === "jobs" || value === "routines" ? value : "all";
}

function storedHomeOrder(): "recent" | "custom" {
  return localStorage.getItem(HOME_ORDER_KEY) === "custom" ? "custom" : "recent";
}

function storedTheme(): Theme | null {
  const v = localStorage.getItem(THEME_KEY);
  return v === "light" || v === "dark" || v === "system" ? v : null;
}

function storedLocale(): Locale | null {
  const value = localStorage.getItem(LOCALE_KEY);
  return value === "zh-CN" || value === "en" ? value : null;
}

const urlParams = new URLSearchParams(location.search);
const urlLocale = urlParams.get("lang") === "en" ? "en" : urlParams.get("lang") === "zh-CN" ? "zh-CN" : null;
const initialLocale = urlLocale ?? storedLocale() ?? localeFromBrowser(navigator.languages);
setSharedLocale(initialLocale);
if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = initialLocale;
// 演示数据也按界面语言出：mock 要在定好语言以后才建
const api: HobApi = MOCK ? createMock(scene) : realApi;
/** 设置里的「多用户」页自己管自己的数据，不进 store */
export const multiUserApi: Pick<HobApi, "multiUser" | "patchMultiUser" | "patchMember" | "deleteMember" | "resetMember"> = api;

/** 群的置顶以前只记在浏览器里，现在记在服务器上：群列表到了就把还在这里的带上去，带完就清掉；没带成的下次再试。 */
const GROUP_PREFS_KEY = "hob.groups.local";
export async function moveGroupPins() {
  const raw = localStorage.getItem(GROUP_PREFS_KEY);
  if (!raw) return;
  let left: Record<string, { pinned?: boolean; pinOrder?: number } | null> = {};
  try { left = JSON.parse(raw) ?? {}; } catch { /* 坏了的不要了 */ }
  for (const [id, pref] of Object.entries(left)) {
    const group = state.groups.find((g) => g.id === id);
    // 别的设备已经带上去的，不再盖掉
    if (pref?.pinned && group && !group.pinnedAt) {
      try {
        const { pinnedAt, pinOrder } = await api.patchGroup(id, { pinned: true, ...(typeof pref.pinOrder === "number" ? { pinOrder: pref.pinOrder } : {}) });
        // 这时实时连接可能还没建好，推送会漏掉，直接用返回的
        set((s) => ({ groups: s.groups.map((g) => g.id === id ? { ...g, pinnedAt, pinOrder } : g) }));
      } catch { continue; }
    }
    delete left[id];
  }
  if (Object.keys(left).length) localStorage.setItem(GROUP_PREFS_KEY, JSON.stringify(left));
  else localStorage.removeItem(GROUP_PREFS_KEY);
}

/** 演示和截图可以用 ?dark=1 / ?light=1 固定主题（不然跟随系统）。 */
const themeFromUrl = params.get("dark") === "1" ? "dark" : params.get("light") === "1" ? "light" : undefined;
/** 手机打开先看首页；演示和测试可以用 ?tab=chats / ?tab=me 指定。 */
function initialTab(): MobileTab {
  const tab = params.get("tab");
  return tab === "chats" || tab === "feed" || tab === "apps" || tab === "me" ? tab : "home";
}

/** 打开页面时地址里的 hash；读一次，后面 history 会改写地址。 */
const bootRoute = parseRoute(authEntry.linked ? "#/settings/account" : location.hash);

/** 地址里的系列 id：自带的、user-…、<插件 id>/<系列 id>（编码后的 / 也认）。 */
const SERIES_ID_IN_URL = /^[A-Za-z0-9_-]+(?:(?:\/|%2[fF])[a-z0-9-]+)?$/;

/**
 * 地址里带着头像系列详情（#/settings/appearance/series/<id>）时对应的子页：new 是设计一套新系列；
 * 其他 id 先照着建（登记表要等 bootstrap 才到，这时候还不知道它认不认得），页面渲染时再按登记表里的数据画。
 */
export function settingsSubOf(
  seriesId: string | null | undefined,
  passwordSub?: ReturnType<typeof parseRoute>["passwordSub"],
): SettingsSub | null {
  if (passwordSub) {
    if (passwordSub.kind === "new") return { kind: "passwordNew", title: t("添加密码") };
    if (passwordSub.kind === "deleted") return { kind: "passwordsDeleted", title: t("最近删除") };
    return { kind: "passwordDetail", id: passwordSub.id, title: tIn("设置", "密码") };
  }
  if (!seriesId) return null;
  if (seriesId === "new") return { kind: "avatarSeriesDesign", id: "new", title: t("设计一套新头像") };
  if (!SERIES_ID_IN_URL.test(seriesId)) return null;
  return { kind: "avatarSeries", id: seriesId, title: avatarName(getAvatarSeries(seriesId)) };
}

function initial(): State {
  const ui = SCENE_UI[MOCK ? scene : "s1"];
  const state: State = {
    phase: "loading",
    error: null,
    notice: null,
    notices: [],
    offline: null,
    assistants: [],
    assistantTopics: [],
    groups: [],
    groupItems: {},
    groupGen: {},
    groupPages: {},
    groupActivity: {},
    jobs: {},
    delegations: {},
    routines: [],
    approvals: {},
    drafts: {},
    homeSuggestions: [],
    cards: {},
    settings: { revision: 0, settings: EMPTY_SETTINGS },
    settingsError: null,
    locale: initialLocale,
    globalRules: { rules: null, error: null, busy: false },
    stars: [],
    starsLoaded: false,
    starsLoading: false,
    starsError: null,
    conversationStars: {},
    feed: [],
    feedLoaded: false,
    feedLoading: false,
    feedUnreadCount: 0,
    feedError: null,
    feedWatch: null,
    feedWatchLoading: false,
    feedWatchError: null,
    unwatchedFeedItems: [],
    feedWatchOrder: {},
    feedWatchOpen: false,
    feedFromTab: false,
    feedFocusId: null,
    apps: [],
    appsLoaded: false,
    appsLoading: false,
    appsError: null,
    appsFilter: null,
    openAppId: null,
    appReturn: null,
    appReturnSheet: false,
    appFromTab: false,
    settingsReturn: null,
    settingsOrigin: null,
    hasAssistantReply: false,
    appLog: null,
    appStats: null,
    appConfig: null,
    appConfigError: null,
    appKey: null,
    appsSettings: null,
    appsSettingsLoading: false,
    appsSettingsError: null,
    appsProbe: null,
    backupTick: 0,
    settingsTick: 0,
    webhookTick: 0,
    computers: null,
    missingFolders: 0,
    channels: null,
    channelsError: null,
    storage: { stats: null, refreshing: false, cleaning: false, lastResult: null, error: null },
    page: "main",
    pluginId: null,
    pluginPage: "installed",
    pluginInstall: {},
    pluginProviderTick: 0,
    pluginSignIn: {},
    pluginUpdates: [],
    appUpdates: [],
    avatarGen: { generated: [], runs: [], series: [], seriesErrors: [] },
    faces: [],
    knowledge: { category: "all", q: "", kind: "", assistantId: "", entries: [], collections: [], collectionsLoaded: false, hasMore: false, loading: false, error: null },
    section: null,
    sub: null,
    settingsAnchor: null,
    items: {},
    itemGen: {},
    itemPages: {},
    profiles: {},
    groupProfiles: {},
    assistantTopicConfigs: {},
    assistantSkills: {},
    sidebarJobs: {},
    sidebarFiles: {},
    sel: null, // 没选中对话就是首页
    gsel: null,
    tsel: null,
    newTopic: null,
    newTopicBusy: false,
    newTopicError: null,
    sideHome: true,
    panelStack: [],
    viewer: null,
    textReader: null,
    steps: {},
    jobContext: {},
    turns: {},
    turnLoading: {},
    turnErrors: {},
    worklog: null,
    collapsed: false,
    sideCollapsed: loadSideCollapsed(),
    sideCrowded: false,
    sideOverride: false,
    nowWide: false,
    theme: storedTheme() ?? "system",
    palette: readStoredPalette() ?? "default",
    layout: readStoredLayout() ?? "rounded",
    query: "",
    homeFilter: storedHomeFilter(),
    homeOrder: storedHomeOrder(),
    composerDrafts: new Map(),
    pending: {},
    nonce: 0,
    focusComposerNonce: 0,
    mobile: "list",
    mtab: initialTab(),
    sheet: false,
    menu: null,
    tick: 0,
    update: null,
    desktop: null,
    updateReady: false,

    loggingIn: false,
    me: null,
    auth: null,
    desktopLogin: null,
    deskTake: null,
    scrollTarget: null,
  };
  if (MOCK) {
    state.sel = ui.gsel ? null : ui.sel;
    state.gsel = ui.gsel ?? null;
    state.tsel = ui.tsel ?? null;
    state.newTopic = ui.newTopic ? { title: "", cwd: "" } : null;
    state.sideHome = ui.sideHome ?? !ui.gsel;
    const panel = parsePanel(ui.panel);
    state.panelStack = panel.kind === "now" ? [] : [panel];
    state.collapsed = ui.collapsed;
    state.mobile = ui.mobile;
    state.theme = ui.dark ? "dark" : "light";
    const key = pendingKeyOf(state);
    if (key && ui.text) state.composerDrafts.set(key, { ...EMPTY_COMPOSER, text: ui.text });
  }
  // ?view=feed：演示直接停在动态。电脑上是竖栏「动态」那一整页，手机上是底部「动态」标签。
  if (params.get("view") === "feed") {
    state.mtab = "feed";
    if (!isNarrow()) state.page = "feed";
  }
  const aParam = params.get("a");
  if (aParam) state.sel = aParam;
  if (bootRoute.group) {
    state.gsel = bootRoute.group;
    state.sel = null;
    state.tsel = null;
    state.newTopic = null;
    state.sideHome = false;
  }
  if (bootRoute.sel) {
    state.sel = bootRoute.sel;
    state.tsel = bootRoute.topic ?? null;
    state.newTopic = null;
  }
  if (bootRoute.panel) state.panelStack = [bootRoute.panel];
  if (bootRoute.plugins) {
    state.page = "plugins";
    state.pluginId = bootRoute.pluginId ?? null;
    state.pluginPage = bootRoute.pluginPage ?? "installed";
  }
  if (bootRoute.stars) state.page = "stars";
  if (bootRoute.knowledge) state.page = "knowledge";
  if (bootRoute.apps) {
    state.page = "apps";
    state.openAppId = bootRoute.appId ?? null;
  }
  if (bootRoute.feed) {
    if (isNarrow()) {
      state.mtab = "feed";
      if (bootRoute.feedWatch) {
        state.page = "feed";
        state.feedWatchOpen = true;
        state.feedFromTab = true;
      }
    } else {
      state.page = "feed";
      state.feedWatchOpen = Boolean(bootRoute.feedWatch);
    }
  }
  if (bootRoute.settings) {
    state.page = "settings";
    state.section = bootRoute.section;
    state.sub = settingsSubOf(bootRoute.avatarSeries, bootRoute.passwordSub);
    if (MOCK && bootRoute.section === "channels") {
      const line = params.get("channelLine"), platformId = params.get("channelAdd");
      if (line) state.sub = { kind: "channelLine", id: line, title: "" };
      else if (platformId !== null) state.sub = { kind: "addChannel", title: t("添加线路"), ...(platformId ? { platformId } : {}) };
    }
    state.settingsAnchor = bootRoute.settingsAnchor ?? null;
  }
  const pParam = params.get("panel");
  if (pParam) { const panel = parsePanel(pParam); state.panelStack = panel.kind === "now" ? [] : [panel]; }
  if (params.get("collapsed") === "1") state.collapsed = true;
  if (themeFromUrl) state.theme = themeFromUrl;
  return state;
}

let state: State = initial();

/** 启动时要不要直接进对话页：手机默认停在列表，只有 URL/场景指定了才进对话。 */
function mobileWantsChat(): boolean {
  if (bootRoute.sel) return true;
  if (MOCK) return SCENE_UI[scene].mobile === "chat";
  return !!params.get("a") || !isNarrow();
}
let themeExplicit = MOCK || themeFromUrl || storedTheme() !== null;
const listeners = new Set<() => void>();

let nextNoticeId = 1;
const noticeTimers = new Map<number, ReturnType<typeof setTimeout>>();

function cancelNoticeTimer(id: number) {
  const timer = noticeTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    noticeTimers.delete(id);
  }
}

function appendNoticeEntry(current: NoticeItem[], text: string, action?: NoticeAction): { notices: NoticeItem[]; id: number } {
  const id = nextNoticeId++;
  const next = [...current, { id, text, ...(action ? { action } : {}) }];
  const trimmed = next.length > 3 ? next.slice(-3) : next;
  if (next.length > 3) {
    for (const dropped of next.slice(0, next.length - 3)) cancelNoticeTimer(dropped.id);
  }
  noticeTimers.set(id, setTimeout(() => dismissNotice(id), 6000));
  return { notices: trimmed, id };
}

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const resolved = typeof patch === "function" ? patch(state) : patch;
  if ("notice" in resolved && !("notices" in resolved)) {
    if (resolved.notice) {
      const { notices } = appendNoticeEntry(state.notices, resolved.notice);
      state = { ...state, ...resolved, notices };
    } else {
      for (const item of state.notices) cancelNoticeTimer(item.id);
      state = { ...state, ...resolved, notices: [] };
    }
  } else {
    state = { ...state, ...resolved };
  }
  listeners.forEach((l) => l());
}

export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const getState = () => state;
export function useApp(): State {
  return useSyncExternalStore(subscribe, getState, getState);
}

/**
 * 只订阅状态里的一部分：pick 出来的东西没变就不重渲染。
 * 外面的 store 每次 set 都换一个新对象，useApp 的人全都跟着重画；
 * 手机首页那种几千个节点的列表，切页改的只是 mobile/gsel，不该跟着重画一遍。
 * pick 要稳定（放模块顶层），返回的要么是原样的引用（数组、对象），要么是浅比较比值。
 */
export function useAppSelect<T>(pick: (s: State) => T, eq: (a: T, b: T) => boolean = Object.is): T {
  const cache = useRef<{ state: State; pick: (s: State) => T; value: T } | null>(null);
  const read = () => {
    const hit = cache.current;
    if (hit && hit.state === state && hit.pick === pick) return hit.value;
    const next = pick(state);
    if (hit && eq(hit.value, next)) {
      // 值没变：沿用原来那份，React 比到同一个引用就跳过这次渲染
      cache.current = { state, pick, value: hit.value };
      return hit.value;
    }
    cache.current = { state, pick, value: next };
    return next;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** 浅比较：pick 出来的字段逐个比。 */
export function shallow<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const ka = Object.keys(a) as (keyof T)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.is(a[k], b[k]));
}

function errText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

function index<T extends { id: string }>(list: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const x of list) out[x.id] = x;
  return out;
}

export { mergeCardList, mergeCardRecord };

/** 把这一页带来的任务/确认并进总表；一条都没有就把原来那张表原样返回，
 *  免得整张表换新、首页每一行都跟着重画一遍。 */
export function mergePage<T extends { id: string }>(base: Record<string, T>, list: T[] | undefined): Record<string, T> {
  return list && list.length ? { ...base, ...index(list) } : base;
}

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function applyLocale(locale: Locale) {
  setSharedLocale(locale);
  if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = locale;
  localStorage.setItem(LOCALE_KEY, locale);
}

/** 换界面语言；登录页还没登录，只换本机显示，登录后由 bootstrap 存进设置。 */
export function setLocale(locale: Locale, save = true) {
  applyLocale(locale);
  set({ locale });
  if (save) void saveSettings({ general: { locale } });
}

function mergeSettings(base: Settings, patch: SettingsPatch): Settings {
  const models = patch.models ?? {};
  const nextBackground = mergeBackgroundModels(base.models, models);
  return {
    ...base,
    ...(patch.skills ? { skills: patch.skills } : {}),
    general: {
      ...base.general,
      ...(patch.general ?? {}),
      aboutYou: { ...base.general.aboutYou, ...(patch.general?.aboutYou ?? {}) },
      ...(patch.general?.background ? { background: { ...base.general.background, ...patch.general.background } } : {}),
      proactive: patch.general?.proactive ? { ...proactiveSettings(base.general), ...patch.general.proactive } : base.general.proactive,
      feed: patch.general?.feed ? { ...feedSettings(base.general), ...patch.general.feed } : base.general.feed,
    },
    models: {
      roster: models.roster ?? base.models.roster,
      conversation: models.conversation ?? base.models.conversation,
      work: models.work ?? base.models.work,
      ...(nextBackground?.assist ? { suggest: nextBackground.assist } : {}),
      ...(nextBackground ? { background: nextBackground } : {}),
      thinkingChoice: models.thinkingChoice ?? base.models.thinkingChoice,
      compaction: models.compaction ?? base.models.compaction,
      ...(models.thinking ?? base.models.thinking ? { thinking: models.thinking ?? base.models.thinking } : {}),
    },
    image: base.image,
    search: base.search,
    providers: base.providers,
    work: { ...base.work, ...(patch.work ?? {}) },
    push: { ...base.push, ...(patch.push ?? {}) },
    ...(patch.cleanup ? { cleanup: { ...cleanupSettings(base), ...patch.cleanup } } : {}),
  };
}

let settingsWrite: Promise<void> = Promise.resolve();
let confirmedSettings: SettingsFile | undefined;
const pendingSettings: SettingsPatch[] = [];

/** 服务端确认的版本加上全部待写补丁，响应、失败和实时事件共用同一份投影。 */
function showPendingSettings() {
  const base = confirmedSettings!;
  const settings = pendingSettings.reduce(mergeSettings, base.settings);
  const locale = settings.general.locale;
  if (state.theme !== settings.general.theme) flashThemeSwitch();
  set({ settings: { revision: base.revision, settings }, theme: settings.general.theme, ...(locale ? { locale } : {}) });
  if (locale) applyLocale(locale);
  applyLook(settings.general.theme, state.palette);
  localStorage.setItem(THEME_KEY, settings.general.theme);
}

function confirmSettings(next: SettingsFile, adopt = false) {
  const current = pendingSettings.length ? confirmedSettings! : state.settings;
  // WebSocket 可能先于 HTTP 回包，也可能晚到；旧版本不能覆盖已经确认的版本。
  // 重新拉全量（启动、重连）且没有待写补丁时照单全收：从备份恢复后版本号可能变小。
  if (next.revision < current.revision && !(adopt && !pendingSettings.length)) return;
  confirmedSettings = next;
  showPendingSettings();
}

/** 点击即叠加到乐观状态；只有网络写入排队，函数补丁也在点击时计算。 */
export function saveSettings(
  patch: SettingsPatch | ((settings: SettingsFile["settings"]) => SettingsPatch),
  options?: { quiet?: boolean },
): Promise<boolean> {
  const change = typeof patch === "function" ? patch(state.settings.settings) : patch;
  if (!pendingSettings.length) confirmedSettings = state.settings;
  pendingSettings.push(change);
  set({ settingsError: null });
  showPendingSettings();
  const result = settingsWrite.then(() => writeSettings(change, options?.quiet));
  settingsWrite = result.then(() => undefined, () => undefined);
  return result;
}

/** 失败只移除这一项；409 刷新确认基底后重放后续补丁，它们使用新的 revision。 */
async function writeSettings(patch: SettingsPatch, quiet = false): Promise<boolean> {
  let message: string | null = null;
  let ok = false;
  try {
    const next = await api.putSettings(confirmedSettings!.revision, patch);
    confirmSettings(next);
    if (patch.models) refreshGroupProfiles();
    ok = true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      try {
        confirmSettings(await api.settings());
        message = t("设置已在别处修改，已刷新");
      } catch (refreshError) {
        message = t("保存失败：{error}", { error: errText(refreshError) });
      }
    } else {
      message = t("保存失败：{error}", { error: errText(e) });
    }
  } finally {
    pendingSettings.shift();
    showPendingSettings();
    set({ settingsError: message, ...(message && !quiet ? { notice: message } : {}) });
  }
  return ok;
}

export async function changePassword(old: string, next: string): Promise<string | null> {
  try {
    await api.changePassword(old, next);
    return null;
  } catch (e) {
    return errText(e);
  }
}

export async function loadAbout() {
  try {
    return await api.about();
  } catch (e) {
    set({ notice: t("无法读取版本信息：{error}", { error: errText(e) }) });
    return null;
  }
}

/** 设置 → 消耗：会话文件里的用量和价格表（按时间范围按需拉取）。 */
export async function loadUsage(range?: UsageRange): Promise<{ ok: true; view: UsageView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await api.usage(range) };
  } catch (e) {
    return { ok: false, error: t("无法读取消耗统计：{error}", { error: errText(e) }) };
  }
}

/** 改一个模型的单价（null = 恢复默认）；存完把新 revision 的整份设置收下来。 */
export async function saveUsagePrice(model: string, price: TokenPrice | null): Promise<{ ok: true; price: UsageModelPrice | null } | { ok: false; error: string }> {
  try {
    const saved = await api.putUsagePrice({ revision: getState().settings.revision, model, price });
    set({ settings: saved.settings });
    return { ok: true, price: saved.price };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 设置 → 模型：可用模型名单（打开页面时拉一次）。 */
export async function loadModels(): Promise<ModelsView | null> {
  try {
    return await api.models();
  } catch (e) {
    set({ notice: t("无法读取模型列表：{error}", { error: errText(e) }) });
    return null;
  }
}

export async function loadModelsResult(): Promise<{ ok: true; view: ModelsView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await api.models() };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/* ---------------- 全局规则 ---------------- */

let rulesGeneration = 0;
let rulesWrite: Promise<void> = Promise.resolve();

function queueRulesWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = rulesWrite.then(fn, fn);
  rulesWrite = run.then(() => undefined, () => undefined);
  return run;
}

function insertAt<T>(list: T[], index: number, item: T): T[] {
  const pos = Math.max(0, Math.min(index, list.length));
  return [...list.slice(0, pos), item, ...list.slice(pos)];
}

export async function loadRules() {
  const generation = ++rulesGeneration;
  try {
    const { rules } = await api.rules();
    if (generation === rulesGeneration) set((s) => ({ globalRules: { ...s.globalRules, rules, error: null } }));
  } catch (e) {
    if (generation === rulesGeneration) set((s) => ({ globalRules: { ...s.globalRules, error: t("无法读取全局规则：{error}", { error: errText(e) }) } }));
  }
}

export async function saveRules(rules: { id?: string; text: string }[]): Promise<boolean> {
  if (state.globalRules.busy) return false;
  set((s) => ({ globalRules: { ...s.globalRules, busy: true, error: null } }));
  try {
    const saved = await queueRulesWrite(() => api.saveRules(rules));
    ++rulesGeneration;
    set({ globalRules: { rules: saved.rules, error: null, busy: false } });
    return true;
  } catch (e) {
    set((s) => ({ globalRules: { ...s.globalRules, busy: false, error: t("保存失败：{error}", { error: errText(e) }) } }));
    return false;
  }
}

async function restoreDeletedGlobalRule(rule: Rule, index: number): Promise<void> {
  const before = state.globalRules.rules;
  if (!before) return;
  if (!before.some((item) => item.id === rule.id)) {
    set((s) => ({ globalRules: { ...s.globalRules, rules: insertAt(s.globalRules.rules ?? [], index, rule), error: null } }));
  }
  try {
    const saved = await queueRulesWrite(async () => {
      const current = state.globalRules.rules ?? [];
      const payload = current.some((item) => item.id === rule.id) ? current : insertAt(current, index, rule);
      const next = await api.saveRules(payload.map((item) => ({ id: item.id, text: item.text })));
      ++rulesGeneration;
      return next;
    });
    set((s) => ({ globalRules: { ...s.globalRules, rules: saved.rules, error: null } }));
  } catch (e) {
    const message = t("恢复失败：{error}", { error: errText(e) });
    set((s) => ({
      globalRules: { ...s.globalRules, rules: (s.globalRules.rules ?? []).filter((item) => item.id !== rule.id), error: message },
      notice: message,
    }));
  }
}

/** 立刻删除全局规则，并在提示条提供 6 秒撤销，点撤销把规则放回原位置。 */
export async function deleteGlobalRule(id: string): Promise<boolean> {
  const current = state.globalRules.rules;
  if (!current) return false;
  const index = current.findIndex((rule) => rule.id === id);
  if (index < 0) return false;
  const removed = current[index]!;
  set((s) => ({
    globalRules: { ...s.globalRules, rules: (s.globalRules.rules ?? []).filter((rule) => rule.id !== id), error: null },
  }));
  let undone = false;
  const noticeId = setNotice(t("已删除规则"), {
    label: t("撤销"),
    onClick: () => {
      undone = true;
      dismissNotice(noticeId);
      void restoreDeletedGlobalRule(removed, index);
    },
  });
  try {
    const saved = await queueRulesWrite(async () => {
      const latest = state.globalRules.rules ?? [];
      const next = await api.saveRules(latest.map((item) => ({ id: item.id, text: item.text })));
      ++rulesGeneration;
      return next;
    });
    if (!undone) set((s) => ({ globalRules: { ...s.globalRules, rules: saved.rules, error: null } }));
    return true;
  } catch (e) {
    if (!undone) {
      dismissNotice(noticeId);
      set((s) => {
        const existing = s.globalRules.rules ?? [];
        const next = existing.some((item) => item.id === removed.id) ? existing : insertAt(existing, index, removed);
        return { globalRules: { ...s.globalRules, rules: next, error: t("保存失败：{error}", { error: errText(e) }) } };
      });
    }
    return false;
  }
}

/* ---------------- 服务商 ---------------- */

export async function loadClaude() {
  const view = await api.claude();
  set({ settings: view.settings });
  return view;
}

export async function saveClaude(claude: ClaudeCodeSettings) {
  const view = await api.saveClaude(state.settings.revision, claude);
  set({ settings: view.settings });
  return view;
}

/** 服务商变动后：整份设置（新 revision）一起更新，并拉一次新的模型名单。 */
async function adoptProviders(view: ProvidersView): Promise<ProvidersView> {
  set({ settings: view.settings });
  return view;
}

/** 设置 → 服务商：已配的服务商 + 引擎自带的服务商目录（打开页面时拉一次）。 */
export async function loadProviders(): Promise<{ ok: true; view: ProvidersView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await api.providers() };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 新建或改一个服务商：Key 留空就沿用已存的。 */
export async function saveProvider(
  id: string,
  body: unknown,
): Promise<{ ok: true; view: ProvidersView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await adoptProviders(await api.putProvider(id, body)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/**
 * 服务商详情里改一个模型的思考档：存完马上生效（下一轮对话 / 下一个任务就用新的档和字符），
 * 整份设置换成新的 revision。
 */
export async function saveThinking(
  ref: string,
  levels: ThinkingLevelMapSetting | null,
): Promise<{ ok: true; settings: SettingsFile; thinking: ModelThinkingView } | { ok: false; error: string }> {
  try {
    const saved = await api.putThinking({ ref, levels });
    set({ settings: saved.settings });
    return { ok: true, settings: saved.settings, thinking: saved.thinking };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 删服务商：Key 一起删，名单里用到它的模型会变成不可用。 */
export async function removeProvider(id: string): Promise<{ ok: true; view: ProvidersView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await adoptProviders(await api.deleteProvider(id)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function testProviderConnection(body: { kind: "builtin" | "custom"; id?: string; api?: string; baseUrl?: string; apiKey?: string }): Promise<string | null> {
  try {
    await api.testProvider(body);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 从兼容接口拉模型列表（失败给具体原因）。 */
export async function discoverModels(
  body: { api: string; baseUrl: string; apiKey?: string; id?: string },
): Promise<{ ok: true; models: { id: string; name?: string }[] } | { ok: false; error: string }> {
  try {
    return { ok: true, models: (await api.discoverProvider(body)).models };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 设置 → 服务商「从本机导入」：列出本机能导入的服务商（只读来源文件）。 */
export async function loadProviderImports(): Promise<
  { ok: true; view: ProviderImportView } | { ok: false; error: string }
> {
  try {
    return { ok: true, view: await api.providersImport() };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 导入所选的服务商（同 id 覆盖，绑定一次性 previewId，Key 由服务端写进密钥文件）。 */
export async function importProviders(
  ids: string[],
  options: {
    previewId: string;
    allowEnv?: Record<string, string[]>;
    confirmInsecureHttpIds?: string[];
    confirmConfigOnlyIds?: string[];
  },
): Promise<{ ok: true; view: ProvidersView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await adoptProviders(await api.importProviders(ids, options)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export const loadSkills = () => api.skills();
export const loadSkillImports = (source: import("../../shared/skills.ts").SkillImportSource) => api.skillsImport(source);
export const importSelectedSkills = (source: import("../../shared/skills.ts").SkillImportSource, ids: string[], overwrite: boolean) => api.importSkills(source, ids, overwrite);
export const deleteSkill = (id: string) => api.deleteSkill(id);
export const rollbackGeneralSkill = (name: string) => api.rollbackGeneralSkill(name);
export const loadDesktop = () => api.desktop();
export const loadDesktopProxyPresets = () => api.desktopProxyPresets();
export async function saveDesktopProxyPreset(id: string, body: import("./api.ts").SaveDesktopProxyPresetBody) {
  const result = await api.saveDesktopProxyPreset(id, body);
  set({ settings: await api.settings() });
  return result;
}
export async function deleteDesktopProxyPreset(id: string, options?: { force?: boolean }) {
  const result = await api.deleteDesktopProxyPreset(id, options);
  set({ settings: await api.settings() });
  return result;
}
export const updateDesktopScreen = (id: string, body: import("./api.ts").UpdateDesktopScreenBody) =>
  api.updateDesktopScreen(id, body);
export const loadDesktopScreenFiles = (screenId: string, opts?: import("./api.ts").DesktopScreenFilesQuery) =>
  api.desktopScreenFiles(screenId, opts);
export const uploadDesktopScreenFile = (screenId: string, file: File, opts?: import("./api.ts").DesktopScreenFileUploadOptions) =>
  api.uploadDesktopScreenFile(screenId, file, opts);
export const desktopScreenFileDownloadUrl = (screenId: string, relPath: string) =>
  api.desktopScreenFileDownloadUrl(screenId, relPath);
export const deleteDesktopScreenFile = (screenId: string, relPath: string) =>
  api.deleteDesktopScreenFile(screenId, relPath);
export async function saveDesktop(body: { revision: number; url: string; enabled: boolean; token?: string; defaultProxyPresetId?: string | null }) {
  const view = await api.saveDesktop(body);
  set({ settings: await api.settings() });
  return view;
}
export const testDesktop = () => api.testDesktop();
export const loadBackup = () => api.backup();
export const saveBackup = async (body: import("../../shared/types.ts").BackupSaveBody) => {
  const view = await api.saveBackup(body);
  set({ settings: await api.settings() });
  return view;
};
export const testBackup = (body?: { backup?: import("../../shared/types.ts").BackupSettings; secrets?: import("../../shared/types.ts").BackupSaveBody["secrets"] }) => api.testBackup(body);
export const runBackup = () => api.runBackup();
export const downloadBackupRecoveryKit = () => api.backupRecoveryKit();
export const loadBackupArchives = () => api.backupArchives();
export const inspectBackupArchive = (archiveName: string, password?: string) => api.inspectBackupArchive(archiveName, password);
export const stageBackupRestore = (body: import("../../shared/types.ts").BackupRestoreBody) => api.restoreBackup(body);
export const cancelBackupRestore = () => api.cancelBackupRestore();
export const loadPlugins = () => api.plugins();
export const loadPluginCatalog = () => api.pluginCatalog();
export const installPlugin = (id: string, source?: string) => api.installPlugin(id, source);
export const addPluginSource = (url: string) => api.addPluginSource(url);
export const deletePluginSource = (id: string) => api.deletePluginSource(id);
export const refreshPluginSources = () => api.refreshPluginSources();
export const updatePlugin = async (id: string) => {
  const updated = await api.updatePlugin(id);
  set((s) => ({
    pluginUpdates: s.pluginUpdates.filter(
      (u) => !(u.id === updated.plugin.id && u.source === updated.plugin.source && !newerPluginVersion(u.latest, updated.plugin.version)),
    ),
  }));
  return updated;
};
export const savePluginConfig = (id: string, values: Record<string, unknown>) => api.savePluginConfig(id, values);
export const addPluginProfile = (id: string, name: string) => api.addPluginProfile(id, name);
export const updatePluginProfile = (id: string, profileId: string, name: string) => api.updatePluginProfile(id, profileId, name);
export const deletePluginProfile = (id: string, profileId: string) => api.deletePluginProfile(id, profileId);
export const savePluginProfileConfig = (id: string, profileId: string, values: Record<string, unknown>) => api.savePluginProfileConfig(id, profileId, values);
export const startPluginOAuth = (id: string, service: string) => api.startPluginOAuth(id, service);
export const disconnectPluginOAuth = (id: string, service: string) => api.disconnectPluginOAuth(id, service);
export const startPluginToolLogin = (id: string, service?: string) => api.startPluginToolLogin(id, service);
export const pollPluginToolLogin = (id: string, service?: string) => api.pollPluginToolLogin(id, service);
export const logoutPluginToolLogin = (id: string, service?: string) => api.logoutPluginToolLogin(id, service);
export const removePluginLoginAuto = (id: string, host: string, username: string) => api.removePluginLoginAuto(id, host, username);
export const loadPluginLogins = (id: string, service?: string) => api.pluginLogins(id, service);
export const loadPluginLoginSecret = (id: string, loginId: string, service?: string) => api.pluginLoginSecret(id, loginId, service);
export const savePluginLogin = (id: string, body: Parameters<typeof api.savePluginLogin>[1]) => api.savePluginLogin(id, body);
export const deletePluginLogin = (id: string, loginId: string, service?: string) => api.deletePluginLogin(id, loginId, service);
export const loadPasswords = () => api.passwords();
export const savePassword = (body: import("../../shared/types.ts").PasswordInput) => api.savePassword(body);
export const loadPasswordSecret = (id: string) => api.passwordSecret(id);
export const loadPasswordCode = (id: string) => api.passwordCode(id);
export const deletePassword = (id: string, forever?: boolean) => api.deletePassword(id, forever);
export const restorePassword = (id: string) => api.restorePassword(id);
export const importPasswords = (rows: import("../../shared/types.ts").PasswordInput[]) => api.importPasswords(rows);
export const importPasswordsFromPlugin = (pluginId: string) => api.importPasswordsFromPlugin(pluginId);
export const exportPasswords = () => api.exportPasswords();
export const addCustomPlugin = (id: string, server: Record<string, unknown>) => api.addCustomPlugin(id, server);
export const patchPlugin = (id: string, patch: import("../../shared/types.ts").PluginPatch) => api.patchPlugin(id, patch);
export const deletePlugin = async (id: string) => {
  const result = await api.deletePlugin(id);
  set((s) => ({ pluginUpdates: s.pluginUpdates.filter((u) => u.id !== id) }));
  return result;
};
export const approvePlugin = (id: string) => api.approvePlugin(id);
export const loadPluginProviders = (id: string, load = false) => api.pluginProviders(id, load);
export const refreshPluginModels = (id: string, providerId: string, accountId?: string) => api.refreshPluginModels(id, providerId, accountId);
export const setPluginModelOverride = (id: string, providerId: string, body: PluginModelOverridePatch) => api.setPluginModelOverride(id, providerId, body);
export const loadPluginProviderUsage = (id: string, providerId: string, accountId?: string) => api.pluginProviderUsage(id, providerId, accountId);
export const setPluginActiveAccount = (id: string, providerId: string, accountId: string) => api.setPluginActiveAccount(id, providerId, accountId);
export const deletePluginAccount = (id: string, providerId: string, accountId: string) => api.deletePluginAccount(id, providerId, accountId);
export const promptPluginAuth = (id: string, providerId: string, body: Parameters<typeof api.pluginAuthPrompt>[2]) => api.pluginAuthPrompt(id, providerId, body);
export const signInPluginApiKey = (id: string, providerId: string, body: Parameters<typeof api.pluginAuthApiKey>[2]) => api.pluginAuthApiKey(id, providerId, body);
export const startPluginSignIn = (id: string, providerId: string, body: Parameters<typeof api.pluginAuthStart>[2]) => api.pluginAuthStart(id, providerId, body);
export const pollPluginSignIn = (id: string, providerId: string, sessionId: string) => api.pluginAuthSession(id, providerId, sessionId);
export const pastePluginSignIn = (id: string, providerId: string, body: { sessionId: string; url: string }) => api.pluginAuthPaste(id, providerId, body);
export const submitPluginSignInCode = (id: string, providerId: string, body: { sessionId: string; code: string }) => api.pluginAuthCode(id, providerId, body);
export const cancelPluginSignIn = (id: string, providerId: string, sessionId: string) => api.pluginAuthCancel(id, providerId, sessionId);
export const checkPluginProviderCli = (id: string, providerId: string) => api.pluginProviderCli(id, providerId);
export const installPluginProviderCli = (id: string, providerId: string) => api.installPluginProviderCli(id, providerId);
export function clearPluginInstallProgress(pluginId: string) {
  set((s) => {
    if (!s.pluginInstall[pluginId]) return {};
    const next = { ...s.pluginInstall };
    delete next[pluginId];
    return { pluginInstall: next };
  });
}
export const loadSearch = () => api.search();
export const testSearch = (name: string, baseUrl?: string, apiKey?: string, extra?: { providerId?: string; model?: string; setting?: Record<string, unknown> }) => api.testSearch(name, baseUrl, apiKey, extra);
export async function saveSearch(providers: SearchSettings, keys?: Record<string, string>) {
  try { const saved = await api.putSearch(state.settings.revision, providers, keys); set({ settings: saved }); return null; }
  catch (e) { if (e instanceof ApiError && e.status === 409) set({ settings: await api.settings() }); return errText(e); }
}

/* ---------------- 知识库索引 ---------------- */
export const loadEmbeddingKey = () => api.embeddingKey();
export const testEmbedding = (body: Parameters<typeof api.embeddingTest>[0]) => api.embeddingTest(body);
export async function saveEmbedding(embedding: import("../../shared/types.ts").EmbeddingSettings, apiKey?: string) {
  try {
    const saved = await api.putEmbedding(state.settings.revision, embedding, apiKey);
    set({ settings: saved.settings });
    return saved;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) set({ settings: await api.settings() });
    throw e;
  }
}
export const getKnowledgeEntry = (id: string, chunk?: number) => api.knowledgeEntry(id, chunk);
export const reindexKnowledge = (id: string) => api.reindexKnowledge(id);

/* ---------------- 图像生成 ---------------- */

/** 设置 → 图像生成：接口的 Key 配没配（打开页面时拉一次）。 */
export async function loadImageKey(): Promise<ImageKeyView | null> {
  try {
    return await api.imageKey();
  } catch (e) {
    set({ notice: t("无法读取图像生成设置：{error}", { error: errText(e) }) });
    return null;
  }
}

/** 保存图像生成配置：Key 只写不读，留空则沿用已保存的。 */
export async function saveImage(
  image: ImageSettings,
  apiKey?: string,
): Promise<{ ok: true; keyConfigured: boolean } | { ok: false; error: string; conflict: boolean }> {
  try {
    const saved = await api.putImage(state.settings.revision, image, apiKey);
    set({ settings: saved.settings });
    return { ok: true, keyConfigured: saved.keyConfigured };
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      try {
        set({ settings: await api.settings() });
      } catch {
        /* 拉不到就等下一次操作 */
      }
      return { ok: false, error: t("设置已在别处修改，已刷新，请重新保存"), conflict: true };
    }
    return { ok: false, error: errText(e), conflict: false };
  }
}

/** 生成测试图片：用给的表单值（没给就用已保存的配置）实际生成一张小图。 */
export async function testImage(body: {
  image?: ImageSettings;
  apiKey?: string;
}): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  try {
    return await api.imageTest(body);
  } catch (e) {
    return { ok: false, error: t("生成测试图片的请求失败：{error}", { error: errText(e) }) };
  }
}

/* ---------------- 记忆 ---------------- */

/** 结果带成功/失败：记忆页要原样显示失败原因，不能静默回退。 */
export type MemoryResult =
  | { ok: true; config: MemoryConfig }
  | { ok: false; error: string; conflict?: boolean };

function syncMemoryRevision(config: MemoryConfig): MemoryConfig {
  set((s) => (config.revision > s.settings.revision ? { settings: { ...s.settings, revision: config.revision } } : {}));
  return config;
}

export async function loadMemory(): Promise<MemoryResult> {
  try {
    return { ok: true, config: syncMemoryRevision(await api.memory()) };
  } catch (e) {
    return { ok: false, error: t("无法读取记忆设置：{error}", { error: errText(e) }) };
  }
}

export async function saveMemoryProvider(revision: number, provider: MemoryProvider): Promise<MemoryResult> {
  try {
    const config = syncMemoryRevision(await api.putMemory(revision, provider));
    return { ok: true, config };
  } catch (e) {
    return {
      ok: false,
      error: errText(e),
      ...(e instanceof ApiError && e.status === 409 ? { conflict: true } : {}),
    };
  }
}

export async function saveMemoryLore(body: { baseUrl: string; token?: string }): Promise<MemoryResult> {
  try {
    return { ok: true, config: syncMemoryRevision(await api.putLore(body)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function testMemoryLore(body: { baseUrl?: string; token?: string }) {
  try {
    return { ok: true as const, result: await api.loreTest(body) };
  } catch (e) {
    return { ok: false as const, error: t("测试请求失败：{error}", { error: errText(e) }) };
  }
}

/** 设置 → 记忆「从本机导入」：本机的 Lore 连接（Token 只报有没有）。 */
export async function loadLoreImport(): Promise<{ ok: true; view: LoreImportView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await api.loreImport() };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 把本机的 Lore 连接导进 Hob 自己的配置。 */
export async function importLore(): Promise<MemoryResult> {
  try {
    return { ok: true, config: syncMemoryRevision(await api.importLore()) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function putKioku(body: { baseUrl: string; apiKey?: string }): Promise<MemoryResult> {
  try {
    return { ok: true, config: syncMemoryRevision(await api.putKioku(body)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function kiokuTest(body: { baseUrl?: string; apiKey?: string }): Promise<
  { ok: true; result: KiokuTestResult } | { ok: false; error: string }
> {
  try {
    return { ok: true, result: await api.kiokuTest(body) };
  } catch (e) {
    return { ok: false, error: t("测试请求失败：{error}", { error: errText(e) }) };
  }
}

export async function startKiokuDeviceAuth(body: { baseUrl: string; clientName?: string }): Promise<
  { ok: true; flow: KiokuDeviceStartResult } | { ok: false; error: string }
> {
  try {
    return { ok: true, flow: await api.startKiokuDeviceAuth(body) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function pollKiokuDeviceAuth(id: string): Promise<
  { ok: true; result: KiokuDevicePollResult } | { ok: false; error: string }
> {
  try {
    const result = await api.pollKiokuDeviceAuth(id);
    if (result.status === "approved") syncMemoryRevision(result.memory);
    return { ok: true, result };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function cancelKiokuDeviceAuth(id: string): Promise<void> {
  try {
    await api.cancelKiokuDeviceAuth(id);
  } catch {
    /* 取消失败不阻断页面关闭或切换 */
  }
}

export async function kiokuImport(): Promise<{ ok: true; view: KiokuImportView } | { ok: false; error: string }> {
  try {
    return { ok: true, view: await api.kiokuImport() };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function importKioku(profile?: string): Promise<MemoryResult> {
  try {
    return { ok: true, config: syncMemoryRevision(await api.importKioku(profile)) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function migrateLocalMemoryToKioku(): Promise<
  { ok: true; result: LocalMemoryMigrateResult } | { ok: false; error: string; blocked?: boolean }
> {
  try {
    return { ok: true, result: await api.migrateLocalMemoryToKioku() };
  } catch (e) {
    // 读取设置后文件可能已改变。预检拒绝时重查摘要，避免直接显示异常文本和本机路径。
    if (e instanceof ApiError && e.status === 400) {
      const fresh = await loadMemory();
      if (fresh.ok && fresh.config.localMemory.incomplete) {
        return { ok: false, error: localMemoryIssueText(fresh.config.localMemory.incompleteCode), blocked: true };
      }
    }
    return { ok: false, error: t("导入未完成。请检查 Kioku 连接和导入记录，确认后再试。") };
  }
}

/* ---------------- 推送（设置 → 通知） ---------------- */

export type PushResult = { ok: true; view: PushView } | { ok: false; error: string };

export async function loadPush(): Promise<PushResult> {
  try {
    return { ok: true, view: await api.push() };
  } catch (e) {
    return { ok: false, error: t("无法读取推送设置：{error}", { error: errText(e) }) };
  }
}

/** 本机推送开关：申请权限、订阅，再把订阅交给服务端存起来。 */
export async function connectPush(): Promise<PushResult> {
  const current = await loadPush();
  if (!current.ok) return current;
  try {
    const subscribed = await subscribePush(current.view.publicKey);
    if ("error" in subscribed) return { ok: false, error: subscribed.error };
    return {
      ok: true,
      view: await api.subscribePush(subscribed.subscription, deviceLabel(navigator.userAgent)),
    };
  } catch (e) {
    return { ok: false, error: t("订阅推送失败：{error}", { error: errText(e) }) };
  }
}

/** 关闭本机推送：先在浏览器退订，再删服务端记录。 */
export async function disconnectPush(): Promise<PushResult> {
  try {
    const subscription = await currentSubscription();
    // 只有当前 scope 的订阅能证明是哪台设备，不能从服务端列表猜。
    if (!subscription || !(await subscription.unsubscribe())) return { ok: false, error: t("离线页面尚未就绪，请刷新后重试") };
    return removePushDevice(subscription.endpoint);
  } catch (e) {
    return { ok: false, error: t("关闭推送失败：{error}", { error: errText(e) }) };
  }
}

export async function removePushDevice(endpoint: string): Promise<PushResult> {
  if (!endpoint) return loadPush();
  try {
    return { ok: true, view: await api.unsubscribePush(endpoint) };
  } catch (e) {
    return { ok: false, error: t("删除设备失败：{error}", { error: errText(e) }) };
  }
}

/** 设置页的「发送测试通知」：发给这台设备。 */
export async function sendTestPush(): Promise<{ ok: true; sent: number; removed: number } | { ok: false; error: string }> {
  try {
    const subscription = await currentSubscription();
    // 服务端没有收到 endpoint 时会向所有设备发送。
    if (!subscription?.endpoint) return { ok: false, error: t("未发送：这台设备尚未订阅") };
    const result = await api.testPush(subscription.endpoint);
    return { ok: true, sent: result.sent, removed: result.removed };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/* ---------------- 主题 ---------------- */

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme(theme: Theme) {
  const { dark } = resolveTheme(theme, darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  updateManifest(dark);
  // 冷启动时 innerWidth 可能还不准（见 index.html），手机按屏幕宽度认
  updateStatusColor(state, isNarrow());
}

/**
 * 两件事分开做：深浅（.dark 类）和配色（data-palette）。
 * 换配色时开一次全页颜色过渡，深浅切换也跟着过渡一下——都是同一个「整体换色」的感觉。
 */
function applyLook(theme: Theme, palette: Palette) {
  applyPalette(palette);
  applyTheme(theme);
}

export function setTheme(theme: Theme) {
  flashThemeSwitch();
  applyLook(theme, state.palette);
  set({ theme });
  localStorage.setItem(THEME_KEY, theme); // 只是下次打开时先按它刷一下，避免闪白
  void saveSettings({ general: { theme } });
}

/** 换配色只改这台浏览器：只写 localStorage，不调 saveSettings，服务端的设置一个字都不动。 */
export function setPalette(palette: Palette) {
  if (palette === state.palette) return;
  flashThemeSwitch();
  applyPalette(palette);
  set({ palette });
  storePalette(palette);
  // 状态栏和 meta theme-color 跟着新底色走
  updateStatusColor(state, isNarrow());
}

darkQuery.addEventListener("change", () => {
  flashThemeSwitch();
  applyLook(state.theme, state.palette);
});

/** 换界面样式只改这台浏览器：圆角画布和平铺的样式都在样式表里，挂属性就换过来了。 */
export function setLayout(layout: Layout) {
  if (layout === state.layout) return;
  applyLayout(layout);
  set({ layout });
  storeLayout(layout);
}

/* ---------------- 启动与事件 ---------------- */

let started = false;
let stopEvents: (() => void) | null = null;

/** 实时连接状态：open 是这次登录后第一次真正连上，reconnect 是断过之后又连上，down 是断开或退出登录。 */
export type ConnectionStatus = "open" | "reconnect" | "down";
const eventListeners = new Set<(ev: HobEvent) => void>();
const connectionListeners = new Set<(status: ConnectionStatus) => void>();
let connection: ConnectionStatus = "down";

export function subscribeEvents(listener: (ev: HobEvent) => void): () => void {
  eventListeners.add(listener);
  return () => { eventListeners.delete(listener); };
}

export function subscribeConnection(listener: (status: ConnectionStatus) => void): () => void {
  connectionListeners.add(listener);
  return () => { connectionListeners.delete(listener); };
}

/** 实时连接现在是不是连着：连着才收得到推送，这时拉的快照之后的变化不会漏。 */
export function liveConnected(): boolean {
  return connection !== "down";
}

/** 一个订阅者出错只记下来，不让它拦住其他订阅者和后面的补拉。 */
function notify<T>(listeners: Set<(value: T) => void>, value: T): void {
  for (const listener of listeners) {
    try {
      listener(value);
    } catch (error) {
      console.error("live event subscriber failed:", error);
    }
  }
}

function emitConnection(status: ConnectionStatus): void {
  connection = status;
  notify(connectionListeners, status);
}

export async function start() {
  if (started) return;
  started = true;
  applyLook(state.theme, state.palette);
  if (MOCK) {
    if (scene === "boot") return;
    if (demoLogin) { if (holdPage(demoMe)) setMe(demoMe); return showLogin(); }
    setMe(await api.me());
    await loadBootstrap();
    if (scene === "read-receipt-chat" && params.get("play") === "1") playReceiptDemo();
    return;
  }
  try {
    if (!(await knowMe())) return;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return showLogin();
    set({ phase: "error", error: errText(e) });
    return;
  }
  // 重设密码的链接、从 App 来的登录：登录着也要先走完那一步；还不能用的停在给他的那一页
  if (authEntry.reset || authEntry.app || (state.me && holdPage(state.me))) return showLogin();
  await loadBootstrap();
}

export const whoAmI = (): Promise<Me> => api.me();

function setMe(me: Me | null | undefined): void { greet(me ?? undefined); set({ me: me ?? null }); }

/** 问一下登录的是谁。这个浏览器上次是别人在用：清掉他留下的界面状态，重新打开页面。 */
async function knowMe(): Promise<boolean> {
  const me = await api.me();
  if (forgetPreviousUser(me?.id ?? "owner")) { location.reload(); return false; }
  setMe(me);
  return true;
}

async function showLogin(): Promise<void> {
  // 旧服务器没有这个接口：按单机的一个密码框来
  let auth: AuthInfo | null = null;
  try { auth = await accountApi.info(); } catch { /* 按单机来 */ }
  greet(auth ?? undefined);
  set({ phase: "login", auth });
}

export function updateMe(patch: Partial<Me>): void {
  if (state.me) set({ me: { ...state.me, ...patch } });
}

/** 退出登录：这台设备的推送一起关掉，别人接着用这个浏览器时收不到我的通知。 */
export async function signOut(): Promise<void> {
  await disconnectPush().catch(() => undefined);
  await accountApi.logout();
  location.reload();
}

/** 效果图：模型在这一轮里给你的消息点了个赞（还在接着回），表情弹出来 */
function playReceiptDemo() {
  setTimeout(() => {
    set((s) => ({ items: { ...s.items, hob: (s.items.hob ?? []).map((it) => (it.id === "rc-4" && it.kind === "user" ? { ...it, reactions: [{ by: "hob", emoji: "👍" }] } : it)) } }));
  }, 1200);
}

export async function login(password: string) {
  if (state.loggingIn) return;
  set({ loggingIn: true, error: null });
  try {
    await api.login(password);
  } catch (e) {
    set({
      loggingIn: false,
      error: e instanceof ApiError && e.status === 401 ? t("密码不正确") : t("登录失败：{error}", { error: errText(e) }),
    });
    return;
  }
  set({ loggingIn: false });
  await enterAfterLogin();
}

/** 登录好了，进主界面；从别处跳来登录的回到那里。 */
export async function enterAfterLogin() {
  set({ phase: "loading", error: null });
  if (!(await knowMe())) return;
  if (state.me && holdPage(state.me)) return showLogin();
  await loadBootstrap();
  // 从别的地址跳来登录的（比如打开私有应用时的登录握手，/?next=/apps-auth?…）：登录后回到那里，只认同一个源
  const next = new URLSearchParams(window.location?.search ?? "").get("next");
  if (!next) return;
  try {
    const target = new URL(next);
    if (target.origin === window.location?.origin) window.location.replace(target.href);
  } catch { /* 不合法的 next 就留在首页 */ }
}

let groupRetry: ReturnType<typeof setTimeout> | undefined;
/** 群列表不在 bootstrap 里，单独拉；手机从后台切回来时网络还没好，这一下常失败，失败了隔几秒再拉，不让群一直空着 */
async function loadGroups(): Promise<boolean> {
  clearTimeout(groupRetry);
  try {
    const groups = await api.groups();
    // 打开页面、断线重连时，正在说话的成员以服务端为准（之后跟 group-activity 事件）
    set({ groups, groupActivity: Object.fromEntries(groups.flatMap((group) => group.activity ? [[group.id, group.activity]] : [])) });
    // 群列表到之前认不出群的通知；到了再按服务端的未读收一遍
    void closeReadShownNotifications(isTargetUnread);
    void moveGroupPins();
    return true;
  } catch (e) {
    set({ notice: t("无法加载群：{error}，稍后自动重试", { error: errText(e) }) });
    groupRetry = setTimeout(() => void loadGroups(), 5000);
    return false;
  }
}

let initialWebVersion: string | null = null;
let mermaidPreloadScheduled = false;

/** 已登录并进入主界面后，在浏览器空闲时预热图示引擎（mock 演示与截图模式不预加载，避免影响稳定性）。 */
function scheduleMermaidPreload() {
  if (MOCK || mermaidPreloadScheduled) return;
  mermaidPreloadScheduled = true;
  const run = () => {
    if (state.phase === "ready") void preloadMermaid();
  };
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 5000 });
  } else {
    const timer = setTimeout(run, 3000);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
  }
}

async function loadBootstrap(reconnect = false) {
  try {
    const boot = await api.bootstrap();
    if (boot.webVersion) {
      if (initialWebVersion === null) initialWebVersion = boot.webVersion;
      else if (boot.webVersion !== initialWebVersion) markUpdateReady();
    }
    confirmSettings(boot.settings, true);
    set({
      phase: "ready",
      error: null,
      offline: null,
      assistants: mergeAssistantSummaries(boot.assistants),
      assistantTopics: mergeAssistantTopicSummaries(boot.assistantTopics ?? []),
      jobs: index(boot.jobs),
      delegations: index(boot.delegations ?? []),
      routines: boot.routines,
      approvals: index(boot.approvals),
      homeSuggestions: boot.homeSuggestions ?? [],
      ...(reconnect ? {} : { cards: {} }),
      update: boot.update ?? null,
      desktop: boot.desktop ?? null,
      pluginUpdates: boot.pluginUpdates ?? [],
      appUpdates: boot.appUpdates ?? [],
      avatarGen: applyAvatarGenView(boot.avatars ?? { generated: [], runs: [], series: [], seriesErrors: [] }),
      faces: applyFaces(boot.faces ?? []),
      // 登记表到了：开着的系列子页按真正的名字重算一遍标题（启动时登记表还没到，可能算成了火苗的名字）
      ...(state.sub?.kind === "avatarSeries" ? { sub: { ...state.sub, title: avatarName(getAvatarSeries(state.sub.id)) } } : {}),
      ...(typeof boot.feedUnreadCount === "number" ? { feedUnreadCount: boot.feedUnreadCount } : {}),
    });
    applyLocale(state.locale);
    // 直接打开了某张登录卡的云桌面（手机应用内嵌的整页）
    const login = !reconnect && bootRoute.login ? state.approvals[bootRoute.login] : undefined;
    if (login?.status === "pending") openLoginDesktop(login.id, login.assistantId, login.browserHandoff?.screenId ?? login.login?.screenId, login.browserHandoff?.url);
    if (!reconnect && bootRoute.screen) openDesktopFullscreen({ mode: "view", screenId: bootRoute.screen, sessionKey: `screen:${bootRoute.screen}` });
    // 第一次打开，还没定界面语言：存下现在显示的语言，服务端这时才按它建默认规则和敏捷团队。
    // 时区也跟着他的浏览器：服务器可能在别处，提醒会响错时间；早先装的、存过设置的不动。注册时填的名字先当称呼用
    if (!boot.settings.settings.general.locale) {
      // 默认内容是存下语言时才建的，建完重拉一遍，界面上的助手和群才是新建的那份
      const { name } = state.me ?? {}, fresh = boot.settings.revision === 1 || hasAccount(state.me);
      void saveSettings({ general: { locale: state.locale, ...(fresh ? { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}), ...(name && !boot.settings.settings.general.aboutYou?.name ? { aboutYou: { name } } : {}) } }).then((saved) => { if (saved) void loadBootstrap(true); });
    }
    if (!stopEvents) {
      stopEvents = api.events(
        {
          onEvent: applyEvent,
          onOpen: () => {
            emitConnection("open");
            reportVisibility({ force: true });
          },
          onReconnect: () => {
            set({ offline: null });
            emitConnection("reconnect");
            // 旧连接断开时服务端已把这页记成不可见，重连后强制再报一次，否则开着页面也会收到推送
            reportVisibility({ force: true });
            void loadBootstrap(true);
          },
          onDown: (reason) => {
            set({ offline: reason });
            emitConnection("down");
            // 连不上也可能是在别处退出、改了密码或账号停用了
            void whoAmI().catch((e) => { if (e instanceof ApiError && e.status === 401) location.reload(); });
          },
        },
        CLIENT_ID,
      );
      watchVisibility();
    }
    // 启动就把应用拉下来：对话里的应用卡、右栏「应用」页签都靠这份列表，不拉的话刷新后卡片会显示成「应用已删除」
    void loadApps();
    if (state.page === "stars") void loadStars();
    if (isViewingFeed()) {
      void loadFeed();
      void loadFeedWatch();
    }
    const sel =
      state.sel && boot.assistants.some((a) => a.id === state.sel)
        ? state.sel
        : (boot.assistants.find((a) => a.primary)?.id ?? boot.assistants[0]?.id ?? null);
    const groupsOk = await loadGroups();
    // 实时连接断了又连上：只补拉正看着的对话，不换页、不收右栏，正在打字的输入框和引用都留着
    if (reconnect) {
      if (state.gsel) await loadGroupItems(state.gsel);
      else if (state.sel && state.tsel) await Promise.all([loadItems(state.sel, state.tsel), loadProfile(state.sel)]);
      else if (state.sel && !state.newTopic) await Promise.all([loadItems(state.sel), loadProfile(state.sel)]);
    }
    // 群地址代表综合时间线；手机刷新也应直接回到综合。
    else if (state.gsel && state.groups.some((g) => g.id === state.gsel)) await selectGroup(state.gsel, true, false, Boolean(bootRoute.group));
    // 没指定对话就停在首页
    else if (state.page === "main" && sel && state.sel) {
      const keepPanel = Boolean(bootRoute.panel) || (MOCK && SCENE_UI[scene].panel !== "now");
      if (state.tsel && state.assistantTopics.some((t) => t.id === state.tsel && t.assistantId === sel)) {
        await openAssistantTopic(sel, state.tsel, mobileWantsChat(), keepPanel);
      } else if (state.newTopic) {
        openNewAssistantTopic(sel);
      } else {
        await select(sel, mobileWantsChat(), keepPanel, Boolean(bootRoute.sel) || (MOCK && SCENE_UI[scene].mobile === "chat"));
      }
    } else if (groupsOk && state.gsel && !state.groups.some((g) => g.id === state.gsel)) {
      set({ gsel: null });
    }
    if (!reconnect) set({ bootSettled: true });
    if (state.page === "knowledge") void loadKnowledge();
    if (state.page === "apps") { void loadApps(); if (state.openAppId) { void loadAppLog(state.openAppId); void loadAppStats(state.openAppId); void loadAppConfig(state.openAppId); } }
    // 断线期间漏掉的 channels 事件（比如切到聊天软件里配对，页面被挂起）：回来补拉一次
    // 新建助手、群、话题时要不要显示「工作目录」看它
    void loadComputers().catch(() => undefined);
    if (boot.hasChannels || state.channels !== null || (state.page === "settings" && state.section === "channels")) void loadChannels();
    // 刷新前开着的任务页：内容要自己拉
    const top = state.panelStack.at(-1);
    if (top?.kind === "job") void loadTranscript(top.id);
    if (top?.kind === "turn") void loadTurnTranscript(top.assistantId, top.itemId, { topicId: top.topicId, groupId: top.groupId });
    if (top?.kind === "jobs" && !state.worklog) void loadWorklog();
    if (top?.kind === "watch") void loadFeedWatch();
    scheduleMermaidPreload();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return showLogin();
    set({ phase: "error", error: errText(e) });
  }
}

export function applyEvent(ev: HobEvent) {
  applyEventState(ev);
  notify(eventListeners, ev);
}

function applyEventState(ev: HobEvent) {
  if (ev.type === "item" || ev.type === "delta") itemEvents.get(assistantSessionKey(ev.assistantId, ev.topicId))?.push(ev);
  if (ev.type === "group-item" || ev.type === "group-delta") groupEvents.get(ev.groupId)?.push(ev);
  switch (ev.type) {
    case "stars":
      if (state.page === "stars") void loadStars();
      else {
        set({ starsLoaded: false });
        const conv = activeStarConversation(state);
        if (conv) void loadConversationStars(conv);
      }
      break;
    case "feed":
      if (typeof ev.unreadCount === "number") set({ feedUnreadCount: ev.unreadCount });
      if (isViewingFeed() || (isViewingHome() && state.feedLoaded && feedSettings(state.settings?.settings?.general ?? {}).enabled)) void loadFeed();
      break;
    case "feed-watch":
      if (isViewingFeed() || state.panelStack.some((p) => p.kind === "watch")) void loadFeedWatch();
      break;
    case "home-suggestions":
      set({ homeSuggestions: ev.items });
      break;
    case "storage":
      set((s) => ({
        storage: {
          ...s.storage,
          stats: ev.stats,
          refreshing: false,
          cleaning: Boolean(ev.stats.cleaning),
          error: null,
        },
      }));
      break;
    case "desktop-screens":
      set((s) => ({
        desktop: s.desktop
          ? { ...s.desktop, version: ev.version, needsUpdate: ev.needsUpdate }
          : s.desktop,
      }));
      break;
    case "rules":
      if (state.page === "settings" && state.section === "rules") void loadRules();
      break;
    case "assistant": {
      const current = state.assistants.find((a) => a.id === ev.assistant.id);
      const read = ev.assistant.unread > 0 && viewing(ev.assistant.id);
      if (read) void api.markRead(ev.assistant.id).catch(() => {});
      // 已读请求和实时摘要可能交错：旧摘要不能把本地已经清掉的未读重新带回来。
      const assistant = mergeAssistantEvent(current, ev.assistant, read);
      const oldModels = state.assistants.find((a) => a.id === assistant.id)?.models;
      if (JSON.stringify(oldModels) !== JSON.stringify(assistant.models)) {
        refreshGroupProfiles(assistant.id);
        refreshAssistantTopicConfigs(assistant.id);
      }
      set((s) => ({
        assistants: upsert(s.assistants, assistant),
        profiles: s.profiles[assistant.id]
          ? { ...s.profiles, [assistant.id]: { ...s.profiles[assistant.id], assistant } }
          : s.profiles,
      }));
      break;
    }
    case "assistant_topic": {
      const current = state.assistantTopics.find((topic) => topic.id === ev.topic.id);
      const read = ev.topic.unread > 0 && viewingTopic(ev.topic.assistantId, ev.topic.id);
      if (read) void api.readAssistantTopic(ev.topic.assistantId, ev.topic.id).catch(() => {});
      const topic = mergeTopicEvent(current, ev.topic, read);
      const key = assistantSessionKey(topic.assistantId, topic.id);
      if (current && JSON.stringify(current.overrides) !== JSON.stringify(topic.overrides) && state.assistantTopicConfigs[key]) {
        void loadAssistantTopicConfig(topic.assistantId, topic.id);
      }
      set((s) => ({ assistantTopics: upsert(s.assistantTopics, topic) }));
      break;
    }
    case "router-activity": {
      if (ev.topicId) {
        set((s) => ({
          assistantTopics: s.assistantTopics.map((topic) => (topic.id === ev.topicId ? { ...topic, activity: ev.activity } : topic)),
        }));
      } else {
        set((s) => ({ assistants: s.assistants.map((a) => a.id === ev.assistantId ? { ...a, activity: ev.activity } : a) }));
      }
      const openRunning = state.panelStack.some(
        (page) => page.kind === "turn" && !page.groupId && page.assistantId === ev.assistantId && (page.topicId ?? undefined) === ev.topicId && !page.itemId,
      );
      // 面板停在已经答完的那一轮上时不用再拉
      if (openRunning && state.turns[turnKey(ev.assistantId, undefined, { topicId: ev.topicId })]?.running !== false) void loadTurnTranscript(ev.assistantId, undefined, { topicId: ev.topicId });
      break;
    }
    case "assistant_removed":
      for (const key of [...assistantTopicConfigRequests.keys()]) {
        if (key.startsWith(`${ev.id}@`)) assistantTopicConfigRequests.delete(key);
      }
      set((s) => {
        const removedTopics = s.assistantTopics.filter((topic) => topic.assistantId === ev.id);
        const drafts = new Map(s.composerDrafts);
        drafts.delete(ev.id);
        drafts.delete(`${ev.id}@new`);
        for (const topic of removedTopics) drafts.delete(assistantSessionKey(ev.id, topic.id));
        const keepKey = (key: string) => key !== ev.id && !key.startsWith(`${ev.id}@`);
        const assistantTopicConfigs = Object.fromEntries(
          Object.entries(s.assistantTopicConfigs).filter(([key]) => !key.startsWith(`${ev.id}@`)),
        );
        const pending = Object.fromEntries(Object.entries(s.pending).filter(([key]) => keepKey(key)));
        const items = Object.fromEntries(Object.entries(s.items).filter(([key]) => keepKey(key)));
        const itemPages = Object.fromEntries(Object.entries(s.itemPages).filter(([key]) => keepKey(key)));
        const itemGen = Object.fromEntries(Object.entries(s.itemGen).filter(([key]) => keepKey(key)));
        const removingCurrent = s.sel === ev.id;
        return {
          assistants: s.assistants.filter((a) => a.id !== ev.id),
          assistantTopics: s.assistantTopics.filter((topic) => topic.assistantId !== ev.id),
          assistantTopicConfigs,
          pending,
          items,
          itemPages,
          itemGen,
          composerDrafts: drafts,
          sel: removingCurrent ? (s.assistants.find((a) => a.primary)?.id ?? null) : s.sel,
          ...(removingCurrent ? { tsel: null, newTopic: null, newTopicBusy: false, newTopicError: null, sideHome: true } : {}),
        };
      });
      break;
    case "item": {
      if (ev.item.kind === "assistant" && !ev.item.streaming && !state.hasAssistantReply) set({ hasAssistantReply: true });
      const key = assistantSessionKey(ev.assistantId, ev.topicId);
      const list = state.items[key];
      if (!list || state.itemPages[key]?.hasMoreAfter) break;
      const outbox = state.pending[key] ?? [];
      const mine = outbox.find((p) => isSentAs(p, ev.item));
      if (!mine && !list.some((x) => x.id === ev.item.id)) markFresh([ev.item.id]);
      set((s) => ({
        items: { ...s.items, [key]: mergeItems(list, ev.item, Math.max(ITEM_LIMIT, list.length + 1)) },
        ...(mine ? { pending: { ...s.pending, [key]: outbox.filter((p) => p !== mine) } } : {}),
        ...(ev.item.kind === "assistant" && !ev.item.streaming ? { hasAssistantReply: true } : {}),
      }));
      break;
    }
    case "delta": {
      const key = assistantSessionKey(ev.assistantId, ev.topicId);
      const list = state.items[key];
      if (!list || state.itemPages[key]?.hasMoreAfter) break;
      const next = applyDelta(list, ev.itemId, ev.text);
      if (next !== list) set((s) => ({ items: { ...s.items, [key]: next } }));
      break;
    }
    case "job":
      set((s) => ({ jobs: { ...s.jobs, [ev.job.id]: ev.job } }));
      // 任务刚结束：重新拉一份过程，拿到落盘的完整输出（实时事件里的输出截到了 4KB）
      if (endedStatus(ev.job.status) && state.panelStack.some((page) => page.kind === "job" && page.id === ev.job.id) && state.steps[ev.job.id]) {
        void loadTranscript(ev.job.id);
      }
      break;
    case "delegation":
      set((s) => ({ delegations: { ...s.delegations, [ev.delegation.id]: ev.delegation } }));
      break;
    case "job_step": {
      const list = state.steps[ev.jobId];
      if (!list) break;
      set((s) => ({ steps: { ...s.steps, [ev.jobId]: mergeStep(list, ev.step) } }));
      break;
    }
    case "activity": {
      const job = state.jobs[ev.jobId];
      if (!job) break;
      set((s) => ({
        jobs: {
          ...s.jobs,
          [ev.jobId]: {
            ...job,
            stats: ev.stats,
            activity: [...job.activity, ev.line].slice(-200),
          },
        },
      }));
      break;
    }
    case "job-context": {
      set((s) => ({
        jobContext: {
          ...s.jobContext,
          [ev.jobId]: { ...(ev.contextPercent !== undefined ? { percent: ev.contextPercent } : {}), ...(ev.compacting ? { compacting: true } : {}) },
        },
      }));
      break;
    }
    case "approval":
      set((s) => ({ approvals: { ...s.approvals, [ev.approval.id]: ev.approval } }));
      break;
    case "draft":
      set((s) => ({ drafts: { ...s.drafts, [ev.draft.id]: ev.draft } }));
      break;
    case "card":
      set((s) => {
        const prev = s.cards[ev.card.id];
        const merged = mergeCardRecord(prev, ev.card);
        return merged === prev ? s : { cards: { ...s.cards, [ev.card.id]: merged } };
      });
      break;
    case "routine":
      set((s) => ({ routines: upsert(s.routines, ev.routine) }));
      break;
    case "app":
      // 地址、状态、谁能打开都会变；新启动的应用也靠这条进列表
      set((s) => ({ apps: upsert(s.apps, ev.app) }));
      break;
    case "app_removed": {
      const closing = state.openAppId === ev.id;
      const staleReturn = state.settingsReturn?.openAppId === ev.id;
      set((s) => ({
        apps: s.apps.filter((app) => app.id !== ev.id),
        ...(staleReturn ? { settingsReturn: { ...s.settingsReturn!, openAppId: null } } : {}),
      }));
      if (closing) closeApp();
      break;
    }
    case "routine_removed":
      set((s) => ({
        routines: s.routines.filter((r) => r.id !== ev.id),
        panelStack: s.panelStack.filter((page) => page.kind !== "routine" || page.id !== ev.id),
      }));
      break;
    case "skills":
      // 通用技能变了（改、删、新建、换进换出）对所有助手都成立：事件里的和已经拉过的清单全部重拉
      void loadAssistantSkills(ev.assistantId);
      for (const id of Object.keys(state.assistantSkills)) if (id !== ev.assistantId) void loadAssistantSkills(id);
      break;
    case "group": {
      // 正看着这个群：新消息直接算已读，不亮未读
      const read = ev.group.unread > 0 && viewingGroup(ev.group.id);
      if (read) void api.markGroupRead(ev.group.id).catch(() => {});
      const previous = state.groups.find((group) => group.id === ev.group.id);
      set((s) => ({ groups: upsert(s.groups, read ? { ...ev.group, unread: 0 } : ev.group) }));
      if (previous && JSON.stringify([previous.ownerId, previous.members, previous.models, previous.memberModels, previous.replyMode, previous.overrides]) !== JSON.stringify([ev.group.ownerId, ev.group.members, ev.group.models, ev.group.memberModels, ev.group.replyMode, ev.group.overrides])) {
        for (const group of state.groups) if ((group.id === ev.group.id || group.parentId === ev.group.id) && state.groupProfiles[group.id]) void loadGroupProfile(group.id);
      }
      break;
    }
    case "group_removed":
      set((s) => {
        const groups = s.groups.filter((g) => g.id !== ev.id);
        const composerDrafts = updatedDrafts(s, EMPTY_COMPOSER, `group:${ev.id}`);
        if (s.gsel !== ev.id) return { groups, composerDrafts };
        const primary = s.assistants.find((a) => a.primary)?.id ?? s.assistants[0]?.id ?? null;
        return { groups, composerDrafts, gsel: null, sel: primary ?? s.sel, mobile: "list" as const, panelStack: [] };
      });
      break;
    case "group-item": {
      if (ev.item.kind === "assistant" && !ev.item.streaming && !state.hasAssistantReply) set({ hasAssistantReply: true });
      const list = state.groupItems[ev.groupId];
      if (!list || state.groupPages[ev.groupId]?.hasMoreAfter) break;
      const key = `group:${ev.groupId}`;
      const outbox = state.pending[key] ?? [];
      const mine = outbox.find((p) => isSentAs(p, ev.item));
      if (!mine && !list.some((x) => x.id === ev.item.id)) markFresh([ev.item.id]);
      set((s) => ({
        groupItems: { ...s.groupItems, [ev.groupId]: mergeItems(list, ev.item, Math.max(ITEM_LIMIT, list.length + 1)) as GroupItem[] },
        ...(mine ? { pending: { ...s.pending, [key]: outbox.filter((p) => p !== mine) } } : {}),
        ...(ev.item.kind === "assistant" && !ev.item.streaming ? { hasAssistantReply: true } : {}),
      }));
      break;
    }
    case "group-delta": {
      const list = state.groupItems[ev.groupId];
      if (!list || state.groupPages[ev.groupId]?.hasMoreAfter) break;
      const next = applyDelta(list, ev.itemId, ev.text) as GroupItem[];
      if (next !== list) {
        // 文字开始输出了：这个人的「正在想」收起来
        const speaker = list.find((item) => item.id === ev.itemId)?.speaker;
        set((s) => ({
          groupItems: { ...s.groupItems, [ev.groupId]: next },
          ...(speaker ? { groupActivity: withoutActivity(s.groupActivity, ev.groupId, speaker) } : {}),
        }));
      }
      break;
    }
    case "group-activity": {
      set((s) => {
        const current = { ...(s.groupActivity[ev.groupId] ?? {}) };
        if (ev.activity) current[ev.speaker] = ev.activity;
        else delete current[ev.speaker];
        return { groupActivity: { ...s.groupActivity, [ev.groupId]: current } };
      });
      const openRunning = state.panelStack.some(
        (page) => page.kind === "turn" && page.groupId === ev.groupId && page.assistantId === ev.speaker && !page.itemId,
      );
      if (openRunning && state.turns[turnKey(ev.speaker, undefined, { groupId: ev.groupId })]?.running !== false) void loadTurnTranscript(ev.speaker, undefined, { groupId: ev.groupId });
      break;
    }
    case "knowledge":
      collectionsVersion++;
      set((s) => ({ knowledge: { ...s.knowledge, collectionsLoaded: false } }));
      if (state.page === "knowledge") void loadKnowledge(false, true);
      break;
    case "profile":
      void loadProfile(ev.assistantId);
      refreshAssistantTopicConfigs(ev.assistantId);
      break;
    case "plugin-install": {
      const { type: _type, ...progress } = ev;
      set((s) => ({ pluginInstall: { ...s.pluginInstall, [progress.pluginId]: progress } }));
      break;
    }
    case "plugin-providers":
      set((s) => ({
        pluginProviderTick: s.pluginProviderTick + 1,
        ...(ev.signIn
          ? { pluginSignIn: { ...s.pluginSignIn, [`${ev.signIn.pluginId}:${ev.signIn.providerId}`]: ev.signIn } }
          : {}),
      }));
      break;
    case "update":
      set({ update: ev.update });
      break;
    case "web-update":
      if (!initialWebVersion || ev.version !== initialWebVersion) markUpdateReady();
      break;
    case "plugin-updates":
      set({ pluginUpdates: ev.updates });
      break;
    case "backup":
      set((s) => ({ backupTick: s.backupTick + 1 }));
      break;
    case "settings": {
      const modelsChanged = JSON.stringify(state.settings.settings.models) !== JSON.stringify(ev.settings.settings.models);
      confirmSettings(ev.settings);
      set((s) => ({ settingsTick: s.settingsTick + 1 }));
      // 他能用什么变了也是发这个事件：能用哪些设置跟着换
      if (hasAccount(state.me)) void api.me().then(setMe, () => undefined);
      if (modelsChanged) refreshGroupProfiles();
      break;
    }
    case "webhooks":
      // 设置页的 Webhook 分栏开着就重拉：一页的数据不多，变了整份换
      if (state.section === "webhooks") set((s) => ({ webhookTick: s.webhookTick + 1 }));
      break;
    case "computers":
      void loadComputers().catch(() => undefined);
      break;
    case "channels":
      void loadChannels();
      break;
    case "app-updates":
      set({ appUpdates: ev.updates });
      break;
    case "faces":
      set({ faces: applyFaces(ev.faces) });
      break;
    case "avatar-gen":
      set((s) => ({
        avatarGen: {
          generated: ev.generated ?? s.avatarGen.generated,
          runs: ev.run ? [ev.run, ...s.avatarGen.runs.filter((run) => run.id !== ev.run!.id)] : s.avatarGen.runs,
          // 登记表变了就整份换（自己设计的、插件装的系列）；没带就沿用
          series: ev.series ?? s.avatarGen.series,
          seriesErrors: ev.seriesErrors ?? s.avatarGen.seriesErrors,
          notice: ev.notice !== undefined ? ev.notice : ev.series ? undefined : s.avatarGen.notice,
        },
      }));
      if (ev.generated) setGeneratedAvatarCharacters(ev.generated);
      if (ev.series) setExtraAvatarSeries(ev.series);
      break;
  }
}

/** 登记自己做的头像（AllFaces / faceById 会用到，渲染头像时按 sprite 里的 id 查）。 */
function applyFaces(faces: Face[]): Face[] {
  setCustomFaces(faces);
  return faces;
}

/** 登记本机生成的图（getAvatarSeries 会合并它们）和登记表里的系列，run 按开始时间新的在前。 */
function applyAvatarGenView(view: AvatarGenView): AvatarGenView {
  setGeneratedAvatarCharacters(view.generated);
  setExtraAvatarSeries(view.series ?? []);
  return { generated: view.generated, runs: [...view.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)), series: view.series ?? [], seriesErrors: view.seriesErrors ?? [], ...(view.notice ? { notice: view.notice } : {}) };
}

/** 画廊和详情页用的系列列表（并上了本机生成的角色）：自带的在前，后面是自己设计的、插件装的（含还在设计中的）。 */
export function avatarSeriesList(): AvatarSeries[] {
  return allAvatarSeries();
}

function endedStatus(status: JobStatus): boolean {
  return status === "done" || status === "stuck" || status === "failed" || status === "stopped";
}

/** 去掉群里某个成员的当前活动（他说起来了，或者已经说完）。 */
function withoutActivity(map: State["groupActivity"], groupId: string, speaker: string): State["groupActivity"] {
  if (!map[groupId]?.[speaker]) return map;
  const current = { ...map[groupId] };
  delete current[speaker];
  return { ...map, [groupId]: current };
}

function latestIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta >= tb ? a : b;
  return a >= b ? a : b;
}

function isoAtOrBefore(at: string | undefined, readAt: string): boolean {
  if (!at) return true;
  const ta = Date.parse(at);
  const tr = Date.parse(readAt);
  if (Number.isFinite(ta) && Number.isFinite(tr)) return ta <= tr;
  return at <= readAt;
}

function hasUnseenSessionEnd(assistantId: string, topicId: string | undefined, readAt: string | undefined): boolean {
  return sessionEndedMark(assistantId, topicId, readAt, Object.values(state.jobs), Object.values(state.delegations)) !== undefined;
}

/** 已读先在本地生效；服务端请求完成前到达的旧摘要仍按这个时间点合并。 */
function markAssistantRead(id: string): void {
  const readAt = new Date().toISOString();
  set((s) => ({
    assistants: s.assistants.map((a) => a.id === id ? { ...a, unread: 0, readAt: latestIso(a.readAt, readAt) } : a),
  }));
  void api.markRead(id).catch(() => {});
}

function mergeAssistantEvent(current: AssistantSummary | undefined, incoming: AssistantSummary, read: boolean): AssistantSummary {
  const merged = latestIso(current?.readAt, incoming.readAt);
  const readAt = read ? latestIso(merged, new Date().toISOString()) : merged;
  const oldMessage = Boolean(current?.readAt && isoAtOrBefore(incoming.last?.at, current.readAt));
  return {
    ...incoming,
    ...(readAt ? { readAt } : {}),
    ...(read || oldMessage ? { unread: 0 } : {}),
  };
}

function mergeAssistantSummaries(incoming: AssistantSummary[]): AssistantSummary[] {
  return incoming.map((assistant) => {
    const current = state.assistants.find((item) => item.id === assistant.id);
    if (!current?.readAt) return assistant;
    const oldMessage = isoAtOrBefore(assistant.last?.at, current.readAt);
    return {
      ...assistant,
      readAt: latestIso(current.readAt, assistant.readAt),
      ...(oldMessage ? { unread: 0 } : {}),
    };
  });
}

function mergeTopicEvent(current: AssistantTopicSummary | undefined, incoming: AssistantTopicSummary, read: boolean): AssistantTopicSummary {
  const merged = latestIso(current?.readAt, incoming.readAt);
  const readAt = read ? latestIso(merged, new Date().toISOString()) : merged;
  const oldMessage = Boolean(current?.readAt && isoAtOrBefore(incoming.last?.at, current.readAt));
  return {
    ...incoming,
    ...(readAt ? { readAt } : {}),
    ...(read || oldMessage ? { unread: 0 } : {}),
  };
}

function mergeAssistantTopicSummaries(incoming: AssistantTopicSummary[]): AssistantTopicSummary[] {
  return incoming.map((topic) => {
    const current = state.assistantTopics.find((item) => item.id === topic.id);
    if (!current?.readAt) return topic;
    const oldMessage = isoAtOrBefore(topic.last?.at, current.readAt);
    return {
      ...topic,
      readAt: latestIso(current.readAt, topic.readAt),
      ...(oldMessage ? { unread: 0 } : {}),
    };
  });
}

function markAssistantTopicRead(assistantId: string, topicId: string): void {
  const readAt = new Date().toISOString();
  set((s) => ({
    assistantTopics: s.assistantTopics.map((t) =>
      t.id === topicId && t.assistantId === assistantId ? { ...t, unread: 0, readAt: latestIso(t.readAt, readAt) } : t,
    ),
  }));
  void api.readAssistantTopic(assistantId, topicId).catch(() => {});
}

export function assistantSessionKey(assistantId: string, topicId?: string | null): string {
  return topicId ? `${assistantId}@${topicId}` : assistantId;
}

/** 当前正在查看的会话标识（与服务端 pushTarget 共用 shared/push-target.ts），未在看具体对话时为 null。 */
export function activeTarget(s: State, narrow = isNarrow()): string | null {
  if (s.page !== "main") return null;
  if (narrow && s.mobile !== "chat") return null;
  if (s.gsel) return conversationTarget("", { groupId: s.gsel });
  if (s.newTopic) return null;
  if (s.sel) return conversationTarget(s.sel, s.tsel ? { topicId: s.tsel } : undefined);
  return null;
}

function pageVisible(): boolean {
  const doc = globalThis.document;
  if (!doc || doc.visibilityState !== "visible") return false;
  return typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
}

let lastReportedVisibility: { visible: boolean; target: string | null } | null = null;

/** 这个对话还有没有没读的消息（页面回到前台时据此收掉已经读过的通知）；认不出来就先留着。 */
export function isTargetUnread(target: string): boolean {
  if (target.startsWith("group:")) {
    const group = state.groups.find((item) => item.id === target.slice("group:".length));
    return group ? group.unread > 0 : true;
  }
  if (!target.startsWith("assistant:")) return true;
  const [assistantId, topicId] = target.slice("assistant:".length).split("@");
  if (topicId) {
    const topic = state.assistantTopics.find((item) => item.id === topicId && item.assistantId === assistantId);
    return topic ? topic.unread > 0 : true;
  }
  const assistant = state.assistants.find((item) => item.id === assistantId);
  return assistant ? assistant.unread > 0 : true;
}

/** 页面在前台且聚焦正看着某个对话时才静默该对话推送（服务端根据这个决定）。状态未变不重复发；force 用于 SSE 重连补报。 */
export function reportVisibility(opts?: { force?: boolean; visible?: boolean; keepalive?: boolean }): void {
  const visible = opts?.visible ?? pageVisible();
  const target = activeTarget(state);
  // 换了对话（或刚打开页面）：通知中心里这个对话的通知收掉，用户已经在这儿看着了
  if (lastReportedVisibility?.target !== target && target) void closeShownNotificationsOf(target);
  const changed =
    !lastReportedVisibility ||
    lastReportedVisibility.visible !== visible ||
    lastReportedVisibility.target !== target;
  if (opts?.force || changed) {
    lastReportedVisibility = { visible, target };
    void api.visibility(CLIENT_ID, visible, target, opts?.keepalive ? { keepalive: true } : undefined).catch(() => undefined);
  }
}

function onVisibilityReturn(): void {
  reportVisibility();
  // 切回来时正开着的那个助手 / 群攒下的未读或新结束的任务算看过了
  if (state.sel && state.tsel) {
    const topic = state.assistantTopics.find((t) => t.id === state.tsel && t.assistantId === state.sel);
    if (topic && viewingTopic(topic.assistantId, topic.id) && (topic.unread > 0 || hasUnseenSessionEnd(topic.assistantId, topic.id, topic.readAt))) {
      markAssistantTopicRead(topic.assistantId, topic.id);
    }
  } else if (state.sel && !state.newTopic) {
    const a = state.assistants.find((x) => x.id === state.sel);
    if (a && viewing(a.id) && (a.unread > 0 || hasUnseenSessionEnd(a.id, undefined, a.readAt))) {
      markAssistantRead(a.id);
    }
  }
  const g = state.groups.find((x) => x.id === state.gsel);
  if (g && g.unread > 0 && viewingGroup(g.id)) {
    set((s) => ({ groups: s.groups.map((x) => (x.id === g.id ? { ...x, unread: 0 } : x)) }));
    void api.markGroupRead(g.id).catch(() => {});
  }
  // iOS 不让远程撤回已显示的通知：这台设备回到前台时，把已经读完的对话那几条收掉
  void closeReadShownNotifications(isTargetUnread);
}

/** 用户正看着这个助手的主对话/单聊：页面在前台、在主界面，手机上要进了对话页。 */
function viewing(id: string): boolean {
  return state.sel === id && !state.tsel && !state.newTopic && state.page === "main" && globalThis.document?.visibilityState === "visible" && (!isNarrow() || state.mobile === "chat");
}

function viewingTopic(assistantId: string, topicId: string): boolean {
  return state.sel === assistantId && state.tsel === topicId && !state.newTopic && state.page === "main" && globalThis.document?.visibilityState === "visible" && (!isNarrow() || state.mobile === "chat");
}

function viewingGroup(id: string): boolean {
  return state.gsel === id && state.page === "main" && globalThis.document?.visibilityState === "visible" && (!isNarrow() || state.mobile === "chat");
}

function watchVisibility(): void {
  if (watchingVisibility) return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", onVisibilityReturn);
  globalThis.window?.addEventListener?.("focus", onVisibilityReturn);
  globalThis.window?.addEventListener?.("blur", () => reportVisibility());
  globalThis.window?.addEventListener?.("pagehide", () => reportVisibility({ visible: false, keepalive: true }));
  subscribe(() => reportVisibility());
  onVisibilityReturn();
}

/* ---------------- 群 ---------------- */

export function groupById(s: State, id: string | null | undefined): GroupSummary | undefined {
  return id ? s.groups.find((g) => g.id === id) : undefined;
}

/** 正在这个群里说话的成员（有活动状态的那几个）。 */
export function groupSpeaking(s: State, g: GroupSummary): string[] {
  const active = s.groupActivity[g.id] ?? {};
  return g.members.filter((id) => Boolean(active[id]));
}

/** 建群：建好直接进这个群。 */
export async function createGroup(body: { name: string; purpose: string; ownerId: string; members: string[]; cwd?: string }): Promise<string | null> {
  try {
    const cwd = body.cwd?.trim();
    const group = await api.createGroup({
      name: body.name,
      purpose: body.purpose,
      ownerId: body.ownerId,
      members: body.members,
      ...(cwd ? { cwd } : {}),
    });
    set((s) => ({ groups: upsert(s.groups, { ...group, unread: 0, busy: [] }) }));
    await selectGroup(group.id);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 改群（名字、负责什么、成员、群主）；列表由 group 事件刷新。 */
export async function patchGroup(id: string, patch: Parameters<HobApi["patchGroup"]>[1]): Promise<string | null> {
  try {
    await api.patchGroup(id, patch);
    return null;
  } catch (e) {
    return errText(e);
  }
}

export async function patchGroupMemberModels(groupId: string, assistantId: string, patch: Parameters<HobApi["patchGroupMemberModels"]>[2]): Promise<string | null> {
  try {
    const group = await api.patchGroupMemberModels(groupId, assistantId, patch);
    set((s) => ({
      groups: s.groups.map((g) => {
        if (g.id === group.id) return { ...g, memberModels: group.memberModels, ...(group.overrides !== undefined ? { overrides: group.overrides } : {}) };
        if (g.parentId === group.id) return { ...g, memberModels: { ...group.memberModels, ...g.overrides?.memberModels } };
        return g;
      }),
    }));
    return null;
  } catch (e) { return errText(e); }
}

/** 开一个话题：建好直接进这个话题。 */
export async function openTopic(groupId: string, title: string, cwd?: string): Promise<string | null> {
  try {
    const trimmedCwd = cwd?.trim();
    const topic = await api.createTopic(groupId, { title, ...(trimmedCwd ? { cwd: trimmedCwd } : {}) });
    set((s) => ({ groups: upsert(s.groups, { ...topic, unread: 0, busy: [] }) }));
    await selectGroup(topic.id);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 置顶或取消置顶群、话题；失败回滚并提示。 */
export async function pinGroup(id: string, pinned: boolean): Promise<string | null> {
  const before = state.groups.find((g) => g.id === id);
  if (!before) return null;
  const optimistic = pinned ? (before.pinnedAt ?? new Date().toISOString()) : undefined;
  set((s) => ({
    groups: s.groups.map((g) => {
      if (g.id !== id) return g;
      if (optimistic) return { ...g, pinnedAt: optimistic };
      const { pinnedAt: _pinnedAt, ...rest } = g;
      return rest;
    }),
  }));
  try {
    const topic = await api.patchGroup(id, { pinned });
    set((s) => ({
      groups: s.groups.map((g) => {
        if (g.id !== id) return g;
        const { pinnedAt: _pinnedAt, ...rest } = g;
        return { ...rest, ...topic };
      }),
    }));
    return null;
  } catch (e) {
    const message = t("保存失败：{error}", { error: errText(e) });
    set((s) => ({
      groups: s.groups.map((g) => (g.id === id ? before : g)),
      notice: message,
    }));
    return message;
  }
}

/** 关闭话题：里面没做完的待办一起关，服务端会给原因。 */
export async function closeTopic(id: string, note?: string): Promise<string | null> {
  try {
    const topic = await api.closeTopic(id, note ? { note } : undefined);
    set((s) => ({
      groups: s.groups.map((g) => {
        if (g.id !== id) return g;
        const { pinnedAt: _pinnedAt, ...rest } = g;
        return { ...rest, ...topic };
      }),
    }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 重新打开关掉的话题。 */
export async function reopenTopic(id: string): Promise<string | null> {
  try {
    const topic = await api.reopenTopic(id);
    set((s) => ({
      groups: s.groups.map((g) => {
        if (g.id !== id) return g;
        const { closedAt: _closedAt, closeNote: _closeNote, pinnedAt: _pinnedAt, ...rest } = g;
        return { ...rest, ...topic };
      }),
    }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 结束这个群：归档后从列表里移除，正看着它的回到主助手。 */
export async function archiveGroup(id: string) {
  try {
    await api.archiveGroup(id);
  } catch (e) {
    set({ notice: t("结束群失败：{error}", { error: errText(e) }) });
  }
}

export async function stopGroup(id: string) {
  try {
    await api.stopGroup(id);
  } catch (e) {
    set({ notice: t("停止失败：{error}", { error: errText(e) }) });
  }
}

/** 群消息走自己的分页；发件箱和草稿按会话键分开存，群 id、助手主对话和助手话题不撞。 */
export function pendingKeyOf(s: State): string | null {
  if (s.gsel) return `group:${s.gsel}`;
  if (!s.sel) return null;
  if (s.newTopic) return `${s.sel}@new`;
  return assistantSessionKey(s.sel, s.tsel);
}

/**
 * 打开一个群或话题。桌面上左栏换成这个群的二级页（话题页进它所属的群）；
 * 手机上点群先进话题列表，点话题才进对话。
 */
export async function selectGroup(id: string, nav = true, keepStack = false, forceChat = false, skipLoad = false) {
  const previous = state.gsel ?? (state.sel ? assistantSessionKey(state.sel, state.tsel) : null);
  const group = state.groups.find((x) => x.id === id);
  const narrow = isNarrow();
  const opensTopics = !forceChat && narrow && Boolean(group && !group.parentId);
  set((s) => ({
    page: "main",
    gsel: id,
    sel: null,
    tsel: null,
    newTopic: null,
    newTopicBusy: false,
    newTopicError: null,
    sideHome: false,
    panelStack: selectPanelStack(s.panelStack, previous, id, keepStack),
    ...(s.scrollTarget && s.scrollTarget.key !== `group:${id}` ? { scrollTarget: null } : {}),
    ...(s.gsel !== id && !keepStack ? { worklog: null } : {}),
    ...(nav ? { mobile: (opensTopics ? "topics" : "chat") as MobilePage, ...(!keepStack ? { sheet: false } : {}) } : {}),
    focusComposerNonce: 0,
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
  }));
  if (group && group.unread > 0 && !opensTopics) {
    set((s) => ({ groups: s.groups.map((x) => (x.id === id ? { ...x, unread: 0 } : x)) }));
    void api.markGroupRead(id).catch(() => {});
  }
  if (!skipLoad && !opensTopics) await loadGroupItems(id);
}

/** 手机上从话题列表进综合：还是这个群，手机切到对话页。 */
export async function openGroupHome(id: string) {
  await selectGroup(id, true, false, true);
}

/** 从管理提示进入目标群综合或群话题；群列表可能尚未收到新群事件。 */
export async function openNoteGroup(id: string) {
  try {
    let group = state.groups.find((entry) => entry.id === id);
    if (!group) {
      const groups = await api.groups();
      set({ groups });
      group = groups.find((entry) => entry.id === id);
    }
    if (!group) {
      set({ notice: t("目标群不可用") });
      return;
    }
    await openGroupHome(id);
  } catch (e) {
    set({ notice: t("无法打开目标群：{error}", { error: errText(e) }) });
  }
}

/** 回首页：对话、右栏的页、弹层、设置和知识库一次全收起（左侧栏的返回、设置和知识库的返回、竖栏的首页键都走这里）。 */
export function goHome() {
  set({ page: "main", sel: null, gsel: null, tsel: null, newTopic: null, newTopicBusy: false, newTopicError: null, sideHome: true, panelStack: [], sheet: false, viewer: null, textReader: null, mobile: "list", scrollTarget: null, settingsAnchor: null, focusComposerNonce: 0, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null, settingsOrigin: null });
}

function loadRoutePanelData(panel: PanelPage | undefined, assistantId: string | null) {
  if (!panel) return;
  if (panel.kind === "job") void loadTranscript(panel.id);
  else if (panel.kind === "turn") void loadTurnTranscript(panel.assistantId, panel.itemId, { topicId: panel.topicId, groupId: panel.groupId });
  else if (panel.kind === "jobs" && (!state.worklog || state.worklog.assistantId !== assistantId)) void loadWorklog({ assistantId, status: null });
  else if (panel.kind === "member") void loadProfile(panel.id);
  else if (panel.kind === "watch") void loadFeedWatch();
}

/** 桌面浏览器后退 / 前进时按地址 hash 还原页面状态。 */
export function applyRoute(hash: string) {
  const route = parseRoute(hash);
  scrollNonce += 1;
  if (route.plugins) {
    set({
      page: "plugins",
      pluginId: route.pluginId ?? null,
      pluginPage: route.pluginId ? "installed" : (route.pluginPage ?? "installed"),
      panelStack: [],
      sheet: false,
      viewer: null,
      textReader: null,
      scrollTarget: null,
      newTopic: null,
      newTopicBusy: false,
      newTopicError: null,
      ...CLEAR_APP_STATE,
      ...CLEAR_FEED_STATE,
      settingsReturn: null,
    });
    return;
  }
  if (route.stars) {
    set({ viewer: null, textReader: null, newTopic: null, newTopicBusy: false, newTopicError: null });
    openStars();
    return;
  }
  if (route.knowledge) {
    set({ viewer: null, textReader: null, newTopic: null, newTopicBusy: false, newTopicError: null });
    openKnowledge();
    return;
  }
  if (route.apps) {
    set({ viewer: null, textReader: null, newTopic: null, newTopicBusy: false, newTopicError: null, settingsReturn: null });
    if (route.appId && (!appsLoaded || state.apps.some((entry) => entry.id === route.appId))) {
      openApp(route.appId);
    } else {
      set({ page: "apps", ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, panelStack: [], sheet: false, scrollTarget: null });
      void loadApps();
    }
    return;
  }
  if (route.feed) {
    if (route.feedWatch) openFeedWatch();
    else openFeed();
    return;
  }
  if (route.settings) {
    const panelStack = route.panel ? [route.panel] : [];
    set({ page: "settings", section: route.section, sub: settingsSubOf(route.avatarSeries, route.passwordSub), settingsAnchor: route.settingsAnchor ?? null, sheet: false, panelStack, viewer: null, textReader: null, scrollTarget: null, newTopic: null, newTopicBusy: false, newTopicError: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null });
    loadRoutePanelData(route.panel, null);
    return;
  }
  if (route.group) {
    const group = state.groups.find((g) => g.id === route.group);
    if (group) {
      const panelStack = route.panel ? [route.panel] : [];
      const alreadyHere = state.gsel === route.group && state.groupItems[route.group] !== undefined;
      if (alreadyHere) {
        set({ page: "main", mobile: "chat", viewer: null, textReader: null, sheet: false, panelStack, scrollTarget: null, sideHome: false, newTopic: null, newTopicBusy: false, newTopicError: null, ...CLEAR_APP_STATE, settingsReturn: null });
        if (group.unread > 0) {
          set((s) => ({ groups: s.groups.map((x) => (x.id === route.group ? { ...x, unread: 0 } : x)) }));
          void api.markGroupRead(route.group).catch(() => {});
        }
      } else {
        set({ page: "main", viewer: null, textReader: null, sheet: false, panelStack, scrollTarget: null, newTopic: null, newTopicBusy: false, newTopicError: null, ...CLEAR_APP_STATE, settingsReturn: null });
        void selectGroup(route.group, true, true, true);
      }
      loadRoutePanelData(route.panel, null);
      return;
    }
  }
  if (route.sel) {
    const assistant = state.assistants.find((a) => a.id === route.sel);
    if (assistant) {
      const topic = route.topic ? state.assistantTopics.find((item) => item.id === route.topic && item.assistantId === route.sel) : undefined;
      const topicId = topic?.id ?? null;
      const key = assistantSessionKey(route.sel, topicId);
      const panelStack = route.panel ? [route.panel] : [];
      const alreadyHere = state.gsel === null && state.sel === route.sel && (state.tsel ?? null) === topicId && !state.newTopic && state.items[key] !== undefined;
      if (alreadyHere) {
        set({ page: "main", mobile: "chat", viewer: null, textReader: null, sheet: false, panelStack, scrollTarget: null, sideHome: topicId ? false : !assistant.topics, ...CLEAR_APP_STATE, settingsReturn: null });
        if (topic && (topic.unread > 0 || hasUnseenSessionEnd(route.sel, topic.id, topic.readAt))) markAssistantTopicRead(route.sel, topic.id);
        else if (!topic && (assistant.unread > 0 || hasUnseenSessionEnd(route.sel, undefined, assistant.readAt))) markAssistantRead(route.sel);
      } else {
        set({ page: "main", viewer: null, textReader: null, sheet: false, panelStack, scrollTarget: null, newTopic: null, newTopicBusy: false, newTopicError: null, ...CLEAR_APP_STATE, settingsReturn: null });
        if (topic) void openAssistantTopic(route.sel, topic.id, true, true);
        else void select(route.sel, true, true, true);
      }
      loadRoutePanelData(route.panel, route.sel);
      return;
    }
  }
  if (!route.group && !route.sel && route.panel) {
    set({ page: "main", sel: null, gsel: null, tsel: null, newTopic: null, newTopicBusy: false, newTopicError: null, sideHome: true, panelStack: [route.panel], sheet: false, viewer: null, textReader: null, mobile: "list", scrollTarget: null, ...CLEAR_APP_STATE, settingsReturn: null });
    loadRoutePanelData(route.panel, null);
    return;
  }
  goHome();
}

/** 处理 service worker 发来的通知点击跳转，在已打开的窗口里直接切换视图而不整页刷新。 */
export function openNotificationUrl(rawUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(rawUrl, location.href);
  } catch {
    return false;
  }
  if (target.origin !== location.origin) return false;
  if (target.hash && target.hash !== "#" && target.hash !== "#/") {
    const route = parseRoute(target.hash);
    if (route.group && !state.groups.some((g) => g.id === route.group)) {
      void openNoteGroup(route.group);
      return true;
    }
    applyRoute(target.hash);
    return true;
  }
  const assistantId = target.searchParams.get("a");
  if (assistantId) {
    if (state.assistants.some((a) => a.id === assistantId)) {
      void select(assistantId, true, false, true);
      return true;
    }
    return false;
  }
  applyRoute("");
  return true;
}

export async function select(id: string, nav = true, keepStack = false, forceChat = false, skipLoad = false) {
  const a = state.assistants.find((x) => x.id === id);
  const multiTopic = Boolean(a?.topics);
  const narrow = isNarrow();
  const opensTopics = !forceChat && narrow && multiTopic;
  const previous = state.gsel ?? (state.sel ? assistantSessionKey(state.sel, state.tsel) : null);
  set((s) => ({
    page: "main",
    sel: id,
    gsel: null,
    tsel: null,
    newTopic: null,
    newTopicBusy: false,
    newTopicError: null,
    sideHome: !multiTopic,
    panelStack: selectPanelStack(s.panelStack, previous, id, keepStack),
    ...(s.scrollTarget && s.scrollTarget.key !== id ? { scrollTarget: null } : {}),
    ...(previous !== id && !keepStack ? { worklog: null } : {}),
    ...(nav ? { mobile: (opensTopics ? "topics" : "chat") as MobilePage, ...(!keepStack ? { sheet: false } : {}) } : {}),
    focusComposerNonce: 0,
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
  }));
  if (a && !opensTopics && (a.unread > 0 || hasUnseenSessionEnd(id, undefined, a.readAt))) {
    markAssistantRead(id);
  }
  if (!opensTopics) {
    await Promise.all([skipLoad ? Promise.resolve() : loadItems(id), loadProfile(id)]);
  }
}

/** 窄屏停在话题列表时跳过了对话消息预拉；切回宽屏直接露出对话区时补拉一次，避免空消息区。 */
export function ensureVisibleChatLoaded() {
  if (state.gsel) {
    if (state.groupItems[state.gsel] === undefined && !state.groupPages[state.gsel]?.initLoading) {
      void loadGroupItems(state.gsel);
    }
    return;
  }
  if (state.sel && !state.newTopic) {
    const key = assistantSessionKey(state.sel, state.tsel);
    if (state.items[key] === undefined && !state.itemPages[key]?.initLoading) {
      void loadItems(state.sel, state.tsel ?? undefined);
    }
    if (!state.profiles[state.sel]) void loadProfile(state.sel);
  }
}

/** 手机上从多话题助手二级页进主对话：同 openGroupHome。 */
export async function openAssistantMain(id: string) {
  await select(id, true, false, true);
}

/** 打开多话题助手的某个话题。 */
export async function openAssistantTopic(aid: string, tid: string, nav = true, keepStack = false, skipLoad = false) {
  const previous = state.gsel ?? (state.sel ? assistantSessionKey(state.sel, state.tsel) : null);
  const nextKey = assistantSessionKey(aid, tid);
  const topic = state.assistantTopics.find((t) => t.id === tid && t.assistantId === aid);
  set((s) => ({
    page: "main",
    sel: aid,
    gsel: null,
    tsel: tid,
    newTopic: null,
    newTopicBusy: false,
    newTopicError: null,
    sideHome: false,
    panelStack: selectPanelStack(s.panelStack, previous, nextKey, keepStack),
    ...(s.scrollTarget && s.scrollTarget.key !== nextKey ? { scrollTarget: null } : {}),
    ...(previous !== nextKey && !keepStack ? { worklog: null } : {}),
    ...(nav ? { mobile: "chat" as const, ...(!keepStack ? { sheet: false } : {}) } : {}),
    focusComposerNonce: 0,
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
  }));
  if (topic && (topic.unread > 0 || hasUnseenSessionEnd(aid, tid, topic.readAt))) {
    markAssistantTopicRead(aid, tid);
  }
  await Promise.all([skipLoad ? Promise.resolve() : loadItems(aid, tid), loadProfile(aid)]);
}

/** 点「创建新话题」进入空白新话题页（此时不发创建请求；未发送离开不留空话题）。 */
let newTopicSeq = 0;

export function openNewAssistantTopic(aid: string) {
  newTopicSeq += 1;
  const previous = state.gsel ?? (state.sel ? assistantSessionKey(state.sel, state.tsel) : null);
  const nextKey = `${aid}@new`;
  set((s) => ({
    page: "main",
    sel: aid,
    gsel: null,
    tsel: null,
    newTopic: { title: "", cwd: "" },
    newTopicBusy: false,
    newTopicError: null,
    sideHome: false,
    panelStack: selectPanelStack(s.panelStack, previous, nextKey, false),
    ...(previous !== nextKey ? { worklog: null } : {}),
    mobile: "chat" as const,
    sheet: false,
    scrollTarget: null,
    focusComposerNonce: 0,
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
  }));
  void loadProfile(aid);
}

export function setNewTopicTitle(title: string) {
  set((s) => (s.newTopic ? { newTopic: { ...s.newTopic, title }, newTopicError: null } : {}));
}

export function setNewTopicCwd(cwd: string) {
  set((s) => (s.newTopic ? { newTopic: { ...s.newTopic, cwd }, newTopicError: null } : {}));
}

export async function renameAssistantTopic(aid: string, tid: string, title: string): Promise<string | null> {
  try {
    const topic = await api.renameAssistantTopic(aid, tid, title);
    set((s) => ({ assistantTopics: upsert(s.assistantTopics, topic) }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

export async function closeAssistantTopic(aid: string, tid: string, note?: string): Promise<string | null> {
  try {
    const topic = await api.closeAssistantTopic(aid, tid, note ? { note } : undefined);
    set((s) => ({ assistantTopics: upsert(s.assistantTopics, topic) }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

export async function reopenAssistantTopic(aid: string, tid: string): Promise<string | null> {
  try {
    const topic = await api.reopenAssistantTopic(aid, tid);
    set((s) => ({ assistantTopics: upsert(s.assistantTopics, topic) }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

export async function stopAssistantTopic(aid: string, tid: string) {
  try {
    await api.stopAssistantTopic(aid, tid);
  } catch (e) {
    set({ notice: t("停止失败：{error}", { error: errText(e) }) });
  }
}

const itemRequests = new Map<string, number>();
const olderRequests = new Map<string, Promise<void>>();
const newerRequests = new Map<string, Promise<void>>();
const itemEvents = new Map<string, HobEvent[]>();
/** 拉时间线期间到的新条目/增量：拉完再按顺序合上，不然这一段就丢了。 */
const groupEvents = new Map<string, HobEvent[]>();

async function loadItems(id: string, topicId?: string | null, around?: string) {
  const key = assistantSessionKey(id, topicId);
  const request = (itemRequests.get(key) ?? 0) + 1;
  itemRequests.set(key, request);
  olderRequests.delete(key);
  newerRequests.delete(key);
  itemEvents.set(key, []);
  set((s) => ({
    itemPages: {
      ...s.itemPages,
      [key]: {
        hasMore: s.items[key] !== undefined ? (s.itemPages[key]?.hasMore ?? false) : false,
        hasMoreAfter: around ? (s.itemPages[key]?.hasMoreAfter ?? false) : false,
        loading: false,
        loadingAfter: false,
        error: null,
        afterError: null,
        initLoading: s.items[key] === undefined,
        initError: null,
      },
    },
  }));
  try {
    const query = around ? { around, limit: 60 } : undefined;
    const page = topicId ? await api.assistantTopicItems(id, topicId, query) : await api.items(id, query);
    if (itemRequests.get(key) !== request) return;
    const events = itemEvents.get(key) ?? [];
    itemEvents.delete(key);
    clearFresh(); // 这一批是历史，不播入场
    const hasMoreAfter = Boolean(around && page.hasMoreAfter);
    const starKey = conversationStarKey({ kind: topicId ? "topic" : "assistant", id: topicId ?? id });
    set((s) => ({
      items: { ...s.items, [key]: page.items },
      itemGen: { ...s.itemGen, [key]: (s.itemGen[key] ?? 0) + 1 },
      itemPages: { ...s.itemPages, [key]: { hasMore: page.hasMore, hasMoreAfter, loading: false, loadingAfter: false, error: null, afterError: null, initLoading: false, initError: null } },
      conversationStars: { ...s.conversationStars, [starKey]: page.starredIds ?? [] },
      jobs: mergePage(s.jobs, page.jobs),
      approvals: mergePage(s.approvals, page.approvals),
      drafts: mergePage(s.drafts, page.drafts),
      cards: mergeCardList(s.cards, page.cards),
      delegations: mergePage(s.delegations, page.delegations ?? []),
      ...(page.items.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
    }));
    for (const event of events) applyEvent(event);
  } catch (e) {
    if (itemRequests.get(key) !== request) return;
    itemEvents.delete(key);
    if (around) throw e;
    const msg = errText(e);
    if (state.items[key] === undefined) {
      set((s) => ({ itemPages: { ...s.itemPages, [key]: { ...(s.itemPages[key] ?? { hasMore: false, loading: false, error: null }), initLoading: false, initError: msg } } }));
    } else {
      set({ notice: t("无法加载对话：{error}", { error: msg }) });
    }
  }
}

export function retryLoadItems(id: string, topicId?: string | null) {
  return loadItems(id, topicId);
}

export function jumpToLatestItems(id: string, topicId?: string | null) {
  clearScrollTarget();
  return loadItems(id, topicId);
}

export function loadOlderItems(id: string, retry = false, topicId?: string | null): Promise<void> {
  const key = assistantSessionKey(id, topicId);
  const existing = olderRequests.get(key);
  if (existing) return existing;
  const paging = state.itemPages[key];
  const before = state.items[key]?.[0]?.id;
  if (!paging?.hasMore || !before || (paging.error && !retry)) return Promise.resolve();
  const request = itemRequests.get(key);
  set((s) => ({ itemPages: { ...s.itemPages, [key]: { ...paging, loading: true, error: null } } }));
  const work = (async () => {
    try {
      const page = topicId ? await api.assistantTopicItems(id, topicId, before) : await api.items(id, before);
      if (itemRequests.get(key) !== request || state.sel !== id || (state.tsel ?? null) !== (topicId ?? null)) return;
      set((s) => {
        const current = s.items[key] ?? [];
        const known = new Set(current.map((item) => item.id));
        const prevPage = s.itemPages[key];
        const starKey = conversationStarKey({ kind: topicId ? "topic" : "assistant", id: topicId ?? id });
        return {
          items: { ...s.items, [key]: [...page.items.filter((item) => !known.has(item.id)), ...current] },
          itemPages: { ...s.itemPages, [key]: { ...prevPage, hasMore: page.hasMore, loading: false, error: null } },
          ...(page.starredIds?.length ? { conversationStars: { ...s.conversationStars, [starKey]: mergeStarIds(s.conversationStars[starKey], page.starredIds) } } : {}),
          jobs: { ...index(page.jobs), ...s.jobs }, approvals: { ...index(page.approvals), ...s.approvals },
          cards: mergeCardList(s.cards, page.cards),
          drafts: { ...index(page.drafts), ...s.drafts }, delegations: { ...index(page.delegations ?? []), ...s.delegations },
          ...(page.items.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
        };
      });
    } catch (e) {
      if (itemRequests.get(key) === request && state.sel === id && (state.tsel ?? null) === (topicId ?? null)) {
        set((s) => ({ itemPages: { ...s.itemPages, [key]: { ...s.itemPages[key], loading: false, error: errText(e) } } }));
      }
    }
  })();
  olderRequests.set(key, work);
  void work.finally(() => { if (olderRequests.get(key) === work) olderRequests.delete(key); });
  return work;
}

export function loadNewerItems(id: string, retry = false, topicId?: string | null): Promise<void> {
  const key = assistantSessionKey(id, topicId);
  const existing = newerRequests.get(key);
  if (existing) return existing;
  const paging = state.itemPages[key];
  const lastId = state.items[key]?.at(-1)?.id;
  if (!paging?.hasMoreAfter || !lastId || (paging.afterError && !retry)) return Promise.resolve();
  const request = itemRequests.get(key);
  set((s) => ({ itemPages: { ...s.itemPages, [key]: { ...paging, loadingAfter: true, afterError: null } } }));
  const work = (async () => {
    try {
      const page = topicId
        ? await api.assistantTopicItems(id, topicId, { around: lastId, limit: 100 })
        : await api.items(id, { around: lastId, limit: 100 });
      if (itemRequests.get(key) !== request || state.sel !== id || (state.tsel ?? null) !== (topicId ?? null)) return;
      const idx = page.items.findIndex((item) => item.id === lastId);
      if (idx === -1) {
        await loadItems(id, topicId);
        return;
      }
      const afterSlice = page.items.slice(idx + 1);
      set((s) => {
        const current = s.items[key] ?? [];
        const known = new Set(current.map((item) => item.id));
        const appended = afterSlice.filter((item) => !known.has(item.id));
        const prevPage = s.itemPages[key];
        const starKey = conversationStarKey({ kind: topicId ? "topic" : "assistant", id: topicId ?? id });
        return {
          items: { ...s.items, [key]: appended.length ? [...current, ...appended] : current },
          itemPages: { ...s.itemPages, [key]: { ...prevPage, hasMoreAfter: Boolean(page.hasMoreAfter), loadingAfter: false, afterError: null } },
          ...(page.starredIds?.length ? { conversationStars: { ...s.conversationStars, [starKey]: mergeStarIds(s.conversationStars[starKey], page.starredIds) } } : {}),
          jobs: mergePage(s.jobs, page.jobs), approvals: mergePage(s.approvals, page.approvals),
          cards: mergeCardList(s.cards, page.cards),
          drafts: mergePage(s.drafts, page.drafts), delegations: mergePage(s.delegations, page.delegations ?? []),
          ...(appended.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
        };
      });
    } catch (e) {
      if (itemRequests.get(key) === request && state.sel === id && (state.tsel ?? null) === (topicId ?? null)) {
        set((s) => ({ itemPages: { ...s.itemPages, [key]: { ...s.itemPages[key], loadingAfter: false, afterError: errText(e) } } }));
      }
    }
  })();
  newerRequests.set(key, work);
  void work.finally(() => { if (newerRequests.get(key) === work) newerRequests.delete(key); });
  return work;
}

const groupRequests = new Map<string, number>();
const olderGroupRequests = new Map<string, Promise<void>>();
const newerGroupRequests = new Map<string, Promise<void>>();

/** 打开一个群：拉最新一页时间线，卡片要用的任务、提问一起收下来。 */
async function loadGroupItems(id: string, around?: string) {
  const request = (groupRequests.get(id) ?? 0) + 1;
  groupRequests.set(id, request);
  olderGroupRequests.delete(id);
  newerGroupRequests.delete(id);
  groupEvents.set(id, []);
  set((s) => ({
    groupPages: {
      ...s.groupPages,
      [id]: {
        hasMore: s.groupItems[id] !== undefined ? (s.groupPages[id]?.hasMore ?? false) : false,
        hasMoreAfter: around ? (s.groupPages[id]?.hasMoreAfter ?? false) : false,
        loading: false,
        loadingAfter: false,
        error: null,
        afterError: null,
        initLoading: s.groupItems[id] === undefined,
        initError: null,
      },
    },
  }));
  try {
    const page = await api.groupItems(id, around ? { around, limit: 60 } : undefined);
    if (groupRequests.get(id) !== request) return;
    const events = groupEvents.get(id) ?? [];
    groupEvents.delete(id);
    clearFresh(); // 这一批是历史，不播入场
    const hasMoreAfter = Boolean(around && page.hasMoreAfter);
    const starKey = conversationStarKey({ kind: "group", id });
    set((s) => ({
      groupItems: { ...s.groupItems, [id]: page.items },
      groupGen: { ...s.groupGen, [id]: (s.groupGen[id] ?? 0) + 1 },
      groupPages: { ...s.groupPages, [id]: { hasMore: page.hasMore, hasMoreAfter, loading: false, loadingAfter: false, error: null, afterError: null, initLoading: false, initError: null } },
      conversationStars: { ...s.conversationStars, [starKey]: page.starredIds ?? [] },
      jobs: mergePage(s.jobs, page.jobs),
      approvals: mergePage(s.approvals, page.approvals),
      cards: mergeCardList(s.cards, page.cards),
      ...(page.delegations?.length ? { delegations: mergePage(s.delegations, page.delegations) } : {}),
      ...(page.items.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
    }));
    for (const event of events) applyEvent(event);
  } catch (e) {
    if (groupRequests.get(id) !== request) return;
    groupEvents.delete(id);
    if (around) throw e;
    const msg = errText(e);
    if (state.groupItems[id] === undefined) {
      set((s) => ({ groupPages: { ...s.groupPages, [id]: { ...(s.groupPages[id] ?? { hasMore: false, loading: false, error: null }), initLoading: false, initError: msg } } }));
    } else {
      set({ notice: t("无法加载群消息：{error}", { error: msg }) });
    }
  }
}

export function retryLoadGroupItems(id: string) {
  return loadGroupItems(id);
}

export function jumpToLatestGroupItems(id: string) {
  clearScrollTarget();
  return loadGroupItems(id);
}

export function loadOlderGroupItems(id: string, retry = false): Promise<void> {
  const existing = olderGroupRequests.get(id);
  if (existing) return existing;
  const paging = state.groupPages[id];
  const before = state.groupItems[id]?.[0]?.id;
  if (!paging?.hasMore || !before || (paging.error && !retry)) return Promise.resolve();
  const request = groupRequests.get(id);
  set((s) => ({ groupPages: { ...s.groupPages, [id]: { ...paging, loading: true, error: null } } }));
  const work = (async () => {
    try {
      const page = await api.groupItems(id, before);
      if (groupRequests.get(id) !== request || state.gsel !== id) return;
      set((s) => {
        const current = s.groupItems[id] ?? [];
        const known = new Set(current.map((item) => item.id));
        const prevPage = s.groupPages[id];
        const starKey = conversationStarKey({ kind: "group", id });
        return {
          groupItems: { ...s.groupItems, [id]: [...page.items.filter((item) => !known.has(item.id)), ...current] },
          groupPages: { ...s.groupPages, [id]: { ...prevPage, hasMore: page.hasMore, loading: false, error: null } },
          ...(page.starredIds?.length ? { conversationStars: { ...s.conversationStars, [starKey]: mergeStarIds(s.conversationStars[starKey], page.starredIds) } } : {}),
          jobs: { ...index(page.jobs), ...s.jobs },
          approvals: { ...index(page.approvals), ...s.approvals },
          cards: mergeCardList(s.cards, page.cards),
          ...(page.delegations?.length ? { delegations: { ...index(page.delegations), ...s.delegations } } : {}),
          ...(page.items.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
        };
      });
    } catch (e) {
      if (groupRequests.get(id) === request && state.gsel === id) set((s) => ({ groupPages: { ...s.groupPages, [id]: { ...s.groupPages[id], loading: false, error: errText(e) } } }));
    }
  })();
  olderGroupRequests.set(id, work);
  void work.finally(() => { if (olderGroupRequests.get(id) === work) olderGroupRequests.delete(id); });
  return work;
}

export function loadNewerGroupItems(id: string, retry = false): Promise<void> {
  const existing = newerGroupRequests.get(id);
  if (existing) return existing;
  const paging = state.groupPages[id];
  const lastId = state.groupItems[id]?.at(-1)?.id;
  if (!paging?.hasMoreAfter || !lastId || (paging.afterError && !retry)) return Promise.resolve();
  const request = groupRequests.get(id);
  set((s) => ({ groupPages: { ...s.groupPages, [id]: { ...paging, loadingAfter: true, afterError: null } } }));
  const work = (async () => {
    try {
      const page = await api.groupItems(id, { around: lastId, limit: 100 });
      if (groupRequests.get(id) !== request || state.gsel !== id) return;
      const idx = page.items.findIndex((item) => item.id === lastId);
      if (idx === -1) {
        await loadGroupItems(id);
        return;
      }
      const afterSlice = page.items.slice(idx + 1);
      set((s) => {
        const current = s.groupItems[id] ?? [];
        const known = new Set(current.map((item) => item.id));
        const appended = afterSlice.filter((item) => !known.has(item.id));
        const prevPage = s.groupPages[id];
        const starKey = conversationStarKey({ kind: "group", id });
        return {
          groupItems: { ...s.groupItems, [id]: appended.length ? [...current, ...appended] : current },
          groupPages: { ...s.groupPages, [id]: { ...prevPage, hasMoreAfter: Boolean(page.hasMoreAfter), loadingAfter: false, afterError: null } },
          ...(page.starredIds?.length ? { conversationStars: { ...s.conversationStars, [starKey]: mergeStarIds(s.conversationStars[starKey], page.starredIds) } } : {}),
          jobs: mergePage(s.jobs, page.jobs),
          approvals: mergePage(s.approvals, page.approvals),
          cards: mergeCardList(s.cards, page.cards),
          ...(page.delegations?.length ? { delegations: mergePage(s.delegations, page.delegations) } : {}),
          ...(appended.some((item) => item.kind === "assistant" && !item.streaming) ? { hasAssistantReply: true } : {}),
        };
      });
    } catch (e) {
      if (groupRequests.get(id) === request && state.gsel === id) set((s) => ({ groupPages: { ...s.groupPages, [id]: { ...s.groupPages[id], loadingAfter: false, afterError: errText(e) } } }));
    }
  })();
  newerGroupRequests.set(id, work);
  void work.finally(() => { if (newerGroupRequests.get(id) === work) newerGroupRequests.delete(id); });
  return work;
}

export async function loadProfile(id: string) {
  try {
    const p = await api.profile(id);
    set((s) => ({ profiles: { ...s.profiles, [id]: p } }));
  } catch (e) {
    set({ notice: t("无法加载档案：{error}", { error: errText(e) }) });
  }
}

/* ---------------- 发消息 ---------------- */

export function composerDraft(s: State, key = pendingKeyOf(s)): ComposerDraft {
  if (!key) return EMPTY_COMPOSER;
  return s.composerDrafts.get(key) ?? EMPTY_COMPOSER;
}

function updatedDrafts(s: State, patch: Partial<ComposerDraft>, key = pendingKeyOf(s)) {
  if (!key) return s.composerDrafts;
  const draft = { ...composerDraft(s, key), ...patch };
  const drafts = new Map(s.composerDrafts);
  if (draft.text || draft.quote || draft.attachments.length) drafts.set(key, draft);
  else drafts.delete(key);
  return drafts;
}

/** 推荐提问不跟着打字清：发出去时（send）才清，服务端也在新一轮开始时清。 */
export function setText(text: string) {
  set((s) => ({ composerDrafts: updatedDrafts(s, { text }) }));
}

export function setQuote(quote: ComposerDraft["quote"]) {
  set((s) => ({ composerDrafts: updatedDrafts(s, { quote }), nonce: s.nonce + 1 }));
}

/* ---------------- 附件和发件箱 ---------------- */

const uploadFiles = new Map<string, File>(); // 附件 id → 选中的文件（失败了重传用）
const uploads = new Map<string, Promise<string>>(); // 附件 id → 正在传 / 传好的服务器路径
const previews = new Map<string, string>(); // 图片的本地地址：占位路径和传好后的真路径都指向它，换过去不闪

/** 图片显示用的地址：自己刚发的图用本地那份（不等下载），别的走服务器。 */
export function photoUrl(path: string): string {
  return previews.get(path) ?? api.fileUrl(path, { thumb: true });
}

/** 输入框里刚选的图：本机原图的地址，还没传完也能看。 */
export function localImage(path: string): string | undefined {
  return previews.get(path);
}

function patchAttachment(key: string, id: string, patch: Partial<Attachment>) {
  const fix = (list: Attachment[]) => (list.some((a) => a.id === id) ? list.map((a) => (a.id === id ? { ...a, ...patch } : a)) : list);
  set((s) => {
    const draft = composerDraft(s, key);
    const attachments = fix(draft.attachments);
    const queued = s.pending[key];
    return {
      composerDrafts: attachments === draft.attachments ? s.composerDrafts : updatedDrafts(s, { attachments }, key),
      pending: queued?.length ? {
        ...s.pending,
        [key]: queued.map((message) => ({ ...message, attachments: fix(message.attachments) })),
      } : s.pending,
    };
  });
}

function startUpload(att: Attachment, target: { assistantId: string } | { groupId: string }, draftKey?: string): Promise<string> {
  const key = draftKey ?? ("groupId" in target ? `group:${target.groupId}` : target.assistantId);
  const file = uploadFiles.get(att.id)!;
  const job = api.upload(file, target).then(
    (path) => {
      const preview = previews.get(localPath(att));
      if (preview) previews.set(path, preview);
      patchAttachment(key, att.id, { status: "done", path });
      return path;
    },
    (e: unknown) => {
      uploads.delete(att.id);
      patchAttachment(key, att.id, { status: "failed" });
      throw e;
    },
  );
  job.catch(() => {}); // 失败在发送时再报，这里只防未处理的 rejection
  uploads.set(att.id, job);
  return job;
}

/** 选了文件：立刻出现在输入框里（图片用本地缩略图），后台开始传。传进当前会话的目录（助手或群）。 */
export function attach(files: FileList | File[]) {
  const target = state.gsel ? { groupId: state.gsel } : state.sel ? { assistantId: state.sel } : null;
  const key = pendingKeyOf(state);
  if (!target || !key) return;
  const added: Attachment[] = Array.from(files).map((file) => {
    const att: Attachment = { id: `att-${Math.random().toString(36).slice(2, 10)}`, name: file.name, status: "uploading" };
    uploadFiles.set(att.id, file);
    if (isImagePath(file.name)) previews.set(localPath(att), URL.createObjectURL(file));
    return att;
  });
  set((s) => ({ composerDrafts: updatedDrafts(s, { attachments: [...composerDraft(s).attachments, ...added] }) }));
  added.forEach((att) => void startUpload(att, target, key));
}

export function removeAttachment(id: string) {
  set((s) => ({ composerDrafts: updatedDrafts(s, { attachments: composerDraft(s).attachments.filter((a) => a.id !== id) }) }));
}

/** 等这条消息的附件都传好（失败过的重传），拿到服务器路径。 */
async function uploadedPaths(p: PendingMessage): Promise<string[]> {
  const target = p.group ? { groupId: p.to } : { assistantId: p.to };
  const key = p.group ? `group:${p.to}` : assistantSessionKey(p.to, p.topicId);
  return Promise.all(p.attachments.map((a) => uploads.get(a.id) ?? startUpload(a, target, key)));
}

function setPending(key: string, localId: string, patch: Partial<PendingMessage> | null) {
  set((s) => {
    const list = s.pending[key] ?? [];
    const next = patch ? list.map((p) => (p.localId === localId ? { ...p, ...patch } : p)) : list.filter((p) => p.localId !== localId);
    return { pending: { ...s.pending, [key]: next } };
  });
}

async function deliver(p: PendingMessage) {
  const key = p.group ? `group:${p.to}` : assistantSessionKey(p.to, p.topicId);
  setPending(key, p.localId, { status: "sending", error: undefined });
  try {
    const files = await uploadedPaths(p);
    const body = { text: p.text, quote: p.quote, files: files.length ? files : undefined };
    // 服务端那条顶替待发的这条：不再播入场动画（已经在屏幕上了）
    if (p.group) {
      const sent = await api.sendGroupMessage(p.to, body);
      set((s) => ({
        pending: { ...s.pending, [key]: (s.pending[key] ?? []).filter((x) => x.localId !== p.localId) },
        ...(s.groupPages[p.to]?.hasMoreAfter
          ? {}
          : { groupItems: { ...s.groupItems, [p.to]: mergeItems(s.groupItems[p.to] ?? [], sent.item, Math.max(ITEM_LIMIT, (s.groupItems[p.to]?.length ?? 0) + 1)) as GroupItem[] } }),
      }));
      return;
    }
    const sent = p.topicId
      ? await api.sendAssistantTopicMessage(p.to, p.topicId, body)
      : await api.sendMessage(p.to, body);
    set((s) => ({
      pending: { ...s.pending, [key]: (s.pending[key] ?? []).filter((x) => x.localId !== p.localId) },
      ...(s.itemPages[key]?.hasMoreAfter
        ? {}
        : { items: { ...s.items, [key]: mergeItems(s.items[key] ?? [], sent.item, Math.max(ITEM_LIMIT, (s.items[key]?.length ?? 0) + 1)) } }),
    }));
  } catch (e) {
    setPending(key, p.localId, { status: "failed", error: errText(e) });
  }
}

/** 空白新话题页发送第一条消息：调用 POST /api/assistants/:id/topics 建好并切进话题。 */
async function sendNewAssistantTopic(aid: string, meta: { title: string; cwd: string }, text: string, draft: ComposerDraft) {
  if (state.newTopicBusy) return;
  const startedSeq = newTopicSeq;
  const draftKey = `${aid}@new`;
  set({ newTopicBusy: true, newTopicError: null });
  try {
    const files = draft.attachments.length
      ? await Promise.all(draft.attachments.map((a) => uploads.get(a.id) ?? startUpload(a, { assistantId: aid }, draftKey)))
      : [];
    const title = meta.title.trim();
    const cwd = meta.cwd.trim();
    const created = await api.createAssistantTopic(aid, {
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
      ...(text ? { text } : {}),
      ...(draft.quote ? { quote: draft.quote } : {}),
      ...(files.length ? { files } : {}),
    });
    const tid = created.topic.id;
    const key = assistantSessionKey(aid, tid);
    set((s) => {
      const stillOnDraft = s.sel === aid && s.gsel === null && s.newTopic !== null && newTopicSeq === startedSeq;
      return {
        assistantTopics: upsert(s.assistantTopics, created.topic),
        ...(stillOnDraft
          ? { tsel: tid, newTopic: null, newTopicBusy: false, newTopicError: null, sideHome: false, nonce: s.nonce + 1 }
          : newTopicSeq === startedSeq
            ? { newTopicBusy: false, newTopicError: null }
            : {}),
        composerDrafts: updatedDrafts(s, EMPTY_COMPOSER, draftKey),
        items: { ...s.items, [key]: created.item ? mergeItems(s.items[key] ?? [], created.item) : (s.items[key] ?? []) },
        itemGen: { ...s.itemGen, [key]: (s.itemGen[key] ?? 0) + 1 },
        itemPages: { ...s.itemPages, [key]: s.itemPages[key] ?? { hasMore: false, loading: false, error: null } },
      };
    });
  } catch (e) {
    const msg = errText(e);
    set((s) => {
      const sameDraft = s.sel === aid && s.gsel === null && s.newTopic !== null && newTopicSeq === startedSeq;
      return {
        ...(sameDraft ? { newTopicBusy: false, newTopicError: msg } : newTopicSeq === startedSeq ? { newTopicBusy: false } : {}),
        notice: msg,
      };
    });
  }
}

/** 首页输入框传自己的文字；对话输入框发送并清空当前会话的整份草稿。 */
export async function send(standaloneText?: string) {
  const groupId = state.gsel;
  const id = state.sel;
  const topicId = !groupId && !state.newTopic ? state.tsel : null;
  const draft = standaloneText === undefined ? composerDraft(state) : EMPTY_COMPOSER;
  const text = (standaloneText ?? draft.text).trim();
  // 只发图片 / 文件不写字也行（和 Telegram 一样）
  if ((!groupId && !id) || (!text && !draft.attachments.length)) return;
  if (!groupId && id && state.newTopic && standaloneText === undefined) {
    await sendNewAssistantTopic(id, state.newTopic, text, draft);
    return;
  }
  const key = groupId ? `group:${groupId}` : assistantSessionKey(id!, topicId);
  const p: PendingMessage = {
    localId: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    to: (groupId ?? id)!,
    ...(topicId ? { topicId } : {}),
    ...(groupId ? { group: true as const } : {}),
    at: new Date().toISOString(),
    text,
    ...(draft.quote ? { quote: draft.quote } : {}),
    attachments: draft.attachments,
    status: "sending",
  };
  markFresh([p.localId]);
  const detached = groupId ? Boolean(state.groupPages[groupId]?.hasMoreAfter) : Boolean(state.itemPages[key]?.hasMoreAfter);
  set((s) => ({
    ...(standaloneText === undefined ? { composerDrafts: updatedDrafts(s, EMPTY_COMPOSER, key) } : {}),
    nonce: s.nonce + 1,
    pending: { ...s.pending, [key]: [...(s.pending[key] ?? []), p] },
    assistants: !groupId && !topicId ? s.assistants.map((assistant) => assistant.id === id ? { ...assistant, suggestions: undefined } : assistant) : s.assistants,
    assistantTopics: !groupId && topicId ? s.assistantTopics.map((topic) => topic.id === topicId ? { ...topic, suggestions: undefined } : topic) : s.assistantTopics,
    groups: groupId ? s.groups.map((group) => group.id === groupId ? { ...group, suggestions: undefined } : group) : s.groups,
  }));
  if (detached) {
    if (groupId) void loadGroupItems(groupId);
    else void loadItems(id!, topicId);
  }
  await deliver(p);
}

/** 点了「未送达」的重试。 */export function retryPending(p: PendingMessage) {
  void deliver(p);
}

export function discardPending(p: PendingMessage) {
  setPending(p.group ? `group:${p.to}` : assistantSessionKey(p.to, p.topicId), p.localId, null);
}

export const EMPTY_ITEMS: Item[] = [];
const EMPTY_GROUP_ITEMS: GroupItem[] = [];

/** 对话里要画的条目：服务端的列表 + 还没顶替掉的待发消息。 */
export function chatItems(s: State, assistantId: string | null, topicId?: string | null): Item[] {
  if (!assistantId) return EMPTY_ITEMS;
  const key = assistantSessionKey(assistantId, topicId);
  const pending = s.pending[key];
  const items = s.items[key] ?? EMPTY_ITEMS;
  return pending?.length ? [...items, ...pending.map(pendingItem)] : items;
}

/** 群里的条目同理；发言人是你自己。 */
export function groupChatItems(s: State, groupId: string | null): GroupItem[] {
  if (!groupId) return EMPTY_GROUP_ITEMS;
  const pending = s.pending[`group:${groupId}`];
  const items = s.groupItems[groupId] ?? EMPTY_GROUP_ITEMS;
  return pending?.length ? [...items, ...pending.map((p) => ({ ...pendingItem(p), speaker: "user" }) as GroupItem)] : items;
}

export function pendingOf(s: State, key: string | null, localId: string): PendingMessage | undefined {
  return key ? s.pending[key]?.find((p) => p.localId === localId) : undefined;
}

export async function stopAssistant(id: string) {
  try {
    await api.stopAssistant(id);
  } catch (e) {
    set({ notice: t("停止失败：{error}", { error: errText(e) }) });
  }
}

/** 当前助手 / 话题是否正在回复或还有本地排队的消息。 */
export function sessionBusy(s: State, assistantId: string, place?: { topicId?: string; groupId?: string }): boolean {
  const key = place?.groupId
    ? `group:${place.groupId}`
    : assistantSessionKey(assistantId, place?.topicId);
  if (s.pending[key]?.length) return true;
  if (place?.groupId) return Boolean(s.groups.find((g) => g.id === place.groupId)?.busy.length);
  if (place?.topicId) {
    return Boolean(s.assistantTopics.find((topic) => topic.assistantId === assistantId && topic.id === place.topicId)?.busy);
  }
  return Boolean(s.assistants.find((a) => a.id === assistantId)?.busy);
}

/** 主动压缩上下文：成功后刷新当前对话和打开的执行过程；失败原因只在这里提示一次。 */
export async function compactAssistant(id: string, place?: { topicId?: string }) {
  try {
    const res = place?.topicId ? await api.compactAssistantTopic(id, place.topicId) : await api.compactAssistant(id);
    set((s) => {
      let changed = false;
      const turns = { ...s.turns };
      for (const [key, turn] of Object.entries(s.turns)) {
        if (turn.assistantId !== id || turn.groupId) continue;
        if ((turn.topicId ?? undefined) !== (place?.topicId ?? undefined)) continue;
        // 压缩后没有新回复时用量拿不到百分比，要把旧值清掉，避免面板继续显示压缩前的占比。
        turns[key] = { ...turn, contextPercent: res.contextPercent };
        changed = true;
      }
      return changed ? { turns } : {};
    });
    await loadItems(id, place?.topicId);
    if (!res.compacted) set({ notice: t("当前没有可压缩的较早对话。") });
  } catch (e) {
    set({ notice: t("压缩上下文失败：{error}", { error: errText(e) }) });
  }
}

/* ---------------- 审批 / 草稿 ---------------- */

export async function answer(approvalId: string, answer: AnswerApprovalBody) {
  const ap = state.approvals[approvalId];
  if (!ap) return false;
  // 点下去就先亮起来：选了选项报选项，自己写的报那段话；多问题卡按题显示答案
  set((s) => ({
    approvals: {
      ...s.approvals,
      [approvalId]: {
        ...ap,
        status: "answered",
        ...(answer.answers
          ? { answers: answer.answers, ...(answer.text?.trim() ? { answerText: answer.text.trim() } : {}) }
          : answer.key
            ? { chosen: answer.key }
            : { answerText: (answer.text ?? "").trim() }),
      },
    },
  }));
  try {
    const res = await api.answerApproval(approvalId, answer);
    if (res && typeof res === "object") {
      if (res.approval) set((s) => ({ approvals: { ...s.approvals, [approvalId]: res.approval! } }));
      if (res.message) set({ notice: res.message });
    }
    return true;
  } catch (e) {
    set({ approvals: { ...state.approvals, [approvalId]: ap }, notice: t("提交失败：{error}", { error: errText(e) }) });
    return false;
  }
}

/**
 * 卡片上的一次请求（存值、按按钮）结果。失败不弹全局提示：错误交回卡片自己，
 * 在卡片底部出一行给用户看的话，还能重试（票 420）。
 */
export type CardRequestResult = { ok: true } | { ok: false; error: unknown };

export async function answerCard(cardId: string, action: import("../../shared/cards.ts").CardActionRequest): Promise<CardRequestResult> {
  const card = state.cards[cardId];
  if (!card) return { ok: false, error: new ApiError(404, t("卡片不存在")) };
  try {
    const payload = action.clientId ? action : { ...action, clientId: CLIENT_ID };
    const result = await api.answerCard(cardId, payload);
    if (result.card) applyEvent({ type: "card", card: result.card });
    return { ok: true };
  } catch (e) {
    if (e instanceof ApiError && e.body?.card && typeof e.body.card === "object") {
      applyEvent({ type: "card", card: e.body.card as CardRecord });
    }
    return { ok: false, error: e };
  }
}

export async function saveCardValues(
  cardId: string,
  values: Record<string, unknown>,
  options?: { keepalive?: boolean },
): Promise<CardRequestResult> {
  const card = state.cards[cardId];
  if (!card || card.status !== "open") return { ok: false, error: new ApiError(409, t("这张卡片已操作")) };
  try {
    const result = await api.saveCardValues(cardId, values, { clientId: CLIENT_ID, ...(options?.keepalive ? { keepalive: true } : {}) });
    if (result.card) applyEvent({ type: "card", card: result.card });
    return { ok: true };
  } catch (e) {
    if (e instanceof ApiError && e.body?.card && typeof e.body.card === "object") {
      applyEvent({ type: "card", card: e.body.card as CardRecord });
    }
    return { ok: false, error: e };
  }
}

/** 登录卡上点「我自己登录」：同一张卡换成自己登录卡的样子，不先把它标成已答（卡还挂着等用户登完） */
export async function switchLoginSelf(approvalId: string) {
  try {
    await api.answerApproval(approvalId, { self: true });
    return true;
  } catch (e) {
    set({ notice: t("提交失败：{error}", { error: errText(e) }) });
    return false;
  }
}

/** 录入卡「保存并登录」：密码只在这次请求里经过；没存上时服务端回原因，卡不动，表单保持可填 */
export async function saveLoginEntry(approvalId: string, input: { username: string; password: string; provider: string; notes?: string }) {
  try {
    await api.answerApproval(approvalId, { key: "B", ...input });
    return true;
  } catch (e) {
    set({ notice: errText(e) });
    return false;
  }
}

/** 自己登录卡上抓到登录以后那块：存进密码管理器或不用。密码不在请求里（服务端内存里那份），结果写回卡上，不回助手。 */
export async function saveLoginCapture(approvalId: string, input: import("../../shared/types.ts").LoginCaptureAnswer) {
  try {
    const result = await api.answerLoginCapture(approvalId, input);
    if (result.approval) applyEvent({ type: "approval", approval: result.approval });
    return true;
  } catch (e) {
    set({ notice: errText(e) });
    return false;
  }
}

/**
 * 「在浏览器打开」交接卡（含自己登录卡）：电脑上把右栏展开成这块屏幕就地接管，左边对话还在；手机上全屏。
 * 同时把这个屏幕的浏览器拉起来、提到最前（若带网址则打开该页），用户一进去看到的就是要处理的页面。
 */
export function openLoginDesktop(approvalId: string, assistantId: string, screenId?: string, url?: string) {
  if (!isNarrow()) { closePanelPages(); showNowWide(); }
  set({ desktopLogin: { approvalId, assistantId, ...(screenId ? { screenId } : {}) } });
  api.openDesktopBrowser({
    ...(screenId ? { screen: screenId } : { assistantId }),
    ...(url ? { url } : {}),
  }).catch((e) => set({ notice: t("打开云桌面浏览器失败：{error}", { error: errText(e) }) }));
}

const finishingLoginApprovals = new Set<string>();

export type LoginDesktopFinishResult = { ok: true } | { ok: false; error?: string };

/** 核对登录视图当前仍绑定在指定的待答登录卡上（未被关闭、过期或替换为新卡）。 */
export function isLoginDesktopPending(
  s: Pick<State, "desktopLogin" | "approvals">,
  approvalId: string,
  expectedScreenId?: string,
): boolean {
  const login = s.desktopLogin;
  if (!login || login.approvalId !== approvalId) return false;
  if (expectedScreenId && login.screenId && login.screenId !== expectedScreenId) return false;
  return s.approvals[approvalId]?.status === "pending";
}

/**
 * 登录视图确认交还并完成浏览器同步后调用：
 * 仅在当前仍绑定原待答卡时答该卡一次；不提前标记已答、不误答新卡，成功后再关闭原登录视图。
 */
export async function finishLoginDesktop(
  expectedApprovalId?: string,
  expectedScreenId?: string,
): Promise<LoginDesktopFinishResult> {
  const login = state.desktopLogin;
  const targetId = expectedApprovalId ?? login?.approvalId;
  if (!targetId || !isLoginDesktopPending(state, targetId, expectedScreenId)) {
    if (targetId && state.desktopLogin?.approvalId === targetId && state.approvals[targetId]?.status !== "pending") {
      closeLoginDesktop(targetId);
    }
    return { ok: false };
  }
  if (finishingLoginApprovals.has(targetId)) return { ok: false };
  finishingLoginApprovals.add(targetId);
  try {
    const res = await api.answerApproval(targetId, { key: "A" });
    if (res && typeof res === "object") {
      if (res.approval) set((s) => ({ approvals: { ...s.approvals, [targetId]: res.approval! } }));
      if (res.message) set({ notice: res.message });
    } else if (state.approvals[targetId]?.status === "pending") {
      set((s) => {
        const current = s.approvals[targetId];
        if (!current || current.status !== "pending") return {};
        return {
          approvals: {
            ...s.approvals,
            [targetId]: { ...current, status: "answered", chosen: "A" },
          },
        };
      });
    }
    closeLoginDesktop(targetId);
    return { ok: true };
  } catch (e) {
    const message = t("提交失败：{error}", { error: errText(e) });
    set({ notice: message });
    return { ok: false, error: message };
  } finally {
    finishingLoginApprovals.delete(targetId);
  }
}

/** 电脑上点过「去登录」、卡还挂着、右栏展开着：右栏放这块屏幕的登录视图。 */
export function panelLogin(s: Pick<State, "desktopLogin" | "approvals" | "nowWide" | "collapsed">): { approvalId: string; assistantId: string; screenId?: string } | null {
  const login = s.desktopLogin;
  return login && s.nowWide && !s.collapsed && s.approvals[login.approvalId]?.status === "pending" ? login : null;
}

export function closeLoginDesktop(expectedApprovalId?: string) {
  if (expectedApprovalId !== undefined && state.desktopLogin?.approvalId !== expectedApprovalId) return;
  if (!state.desktopLogin) return;
  set({ desktopLogin: null });
}

/** 右栏小屏点「接管」：电脑上把右栏展开成这块屏幕原地接管，左边对话还在。 */
export function takeDesktopInPanel(screen: string) {
  closePanelPages();
  showNowWide();
  set({ deskTake: screen });
}

export function closeDesktopTake() {
  set({ deskTake: null });
}

export async function createDraft(id: string, options?: { topics?: boolean }) {
  try {
    await api.createDraft(id, options);
  } catch (e) {
    set({ notice: t("创建助手失败：{error}", { error: errText(e) }) });
  }
}

/** 归档助手：列表由 assistant_removed 事件更新，正看着它的切到主助手。 */
export async function archiveAssistant(id: string) {
  try {
    await api.archiveAssistant(id);
    const primary = state.assistants.find((a) => a.primary);
    if (state.sel === id && primary) await select(primary.id);
  } catch (e) {
    set({ notice: t("归档失败：{error}", { error: errText(e) }) });
  }
}

/* ---------------- 任务 ---------------- */

export async function retryDelegation(id: string) {
  try { await api.retryDelegation(id); }
  catch (e) { set({ notice: t("重新转交失败：{error}", { error: errText(e) }) }); }
}

async function findGroupItem(groupId: string, matches: (item: GroupItem) => boolean): Promise<boolean> {
  while (state.gsel === groupId && !(state.groupItems[groupId] ?? []).some(matches) && state.groupPages[groupId]?.hasMore) {
    const first = state.groupItems[groupId]?.[0]?.id;
    await loadOlderGroupItems(groupId);
    if (state.groupPages[groupId]?.error) throw new Error(state.groupPages[groupId].error!);
    if (!first || state.groupItems[groupId]?.[0]?.id === first) break;
  }
  return (state.groupItems[groupId] ?? []).some(matches);
}

let scrollNonce = 0;

export function clearScrollTarget(nonce?: number) {
  set((s) => (!s.scrollTarget || (nonce !== undefined && s.scrollTarget.nonce !== nonce) ? {} : { scrollTarget: null }));
}

type JumpTargetConversation =
  | { kind: "group"; groupId: string; matches: (item: GroupItem) => boolean }
  | { kind: "assistant"; assistantId: string; topicId?: string | null; matches: (item: Item) => boolean };

/** 跳到任意对话（单聊、助手话题、群、群话题）里的指定条目：先置未贴底定位标记再打开并按需加载分页，由 Chat 居中并高亮。 */
async function jumpToConversationTarget(options: {
  conversation: JumpTargetConversation;
  itemId?: string;
  domId?: string;
  notFound: string;
  errorPrefix: (message: string) => string;
  clearPanels?: boolean;
  ignoreNotFound?: boolean;
}) {
  const { conversation, itemId, domId, notFound, errorPrefix, clearPanels = true, ignoreNotFound = false } = options;
  const key = conversation.kind === "group"
    ? `group:${conversation.groupId}`
    : assistantSessionKey(conversation.assistantId, conversation.topicId);
  const nonce = ++scrollNonce;
  const sameConv = conversation.kind === "group"
    ? state.gsel === conversation.groupId
    : state.sel === conversation.assistantId && (state.tsel ?? null) === (conversation.topicId ?? null) && !state.newTopic;
  const loaded = conversation.kind === "group"
    ? state.groupItems[conversation.groupId] !== undefined
    : state.items[key] !== undefined;

  set((s) => ({
    scrollTarget: { key, ...(itemId ? { itemId } : {}), ...(domId ? { domId } : {}), ready: false, nonce },
    page: "main",
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
    ...(clearPanels ? { panelStack: [] } : {}),
    ...(sameConv && loaded ? { mobile: "chat" as MobilePage, ...(clearPanels ? { sheet: false } : {}) } : {}),
    ...(sameConv && loaded && s.gsel && s.groups.find((g) => g.id === s.gsel)?.unread ? {} : {}),
  }));

  try {
    const alreadyHere = conversation.kind === "group"
      ? Boolean(state.groupItems[conversation.groupId]?.some(conversation.matches))
      : Boolean(state.items[key]?.some(conversation.matches));
    const hasMoreAfter = conversation.kind === "group" ? Boolean(state.groupPages[conversation.groupId]?.hasMoreAfter) : Boolean(state.itemPages[key]?.hasMoreAfter);

    if (itemId) {
      // 目标 id 已知：命中已加载窗口时零请求直达，未命中时用 ?around= 一次请求取该段，不再逐页 while 拉取
      if (!sameConv) {
        if (conversation.kind === "group") await selectGroup(conversation.groupId, true, !clearPanels, true, true);
        else if (conversation.topicId) await openAssistantTopic(conversation.assistantId, conversation.topicId, true, !clearPanels, true);
        else await select(conversation.assistantId, true, !clearPanels, true, true);
        if (scrollNonce !== nonce) return;
      }
      if (!alreadyHere) {
        if (conversation.kind === "group") await loadGroupItems(conversation.groupId, itemId);
        else await loadItems(conversation.assistantId, conversation.topicId, itemId);
        if (scrollNonce !== nonce) return;
      }
      const found = conversation.kind === "group"
        ? (state.groupItems[conversation.groupId] ?? []).some(conversation.matches)
        : (state.items[key] ?? []).some(conversation.matches);
      if (!found) {
        clearScrollTarget(nonce);
        set({ notice: notFound });
        return;
      }
      set({ scrollTarget: { key, itemId, ...(domId ? { domId } : {}), ready: true, nonce } });
      return;
    }

    if (!sameConv || !loaded || hasMoreAfter) {
      if (conversation.kind === "group") await selectGroup(conversation.groupId, true, !clearPanels, true);
      else if (conversation.topicId) await openAssistantTopic(conversation.assistantId, conversation.topicId, true, !clearPanels);
      else await select(conversation.assistantId, true, !clearPanels, true);
    }
    if (scrollNonce !== nonce) return;

    const found = conversation.kind === "group"
      ? await findGroupItem(conversation.groupId, conversation.matches)
      : await findConversationItem(conversation.assistantId, conversation.matches, conversation.topicId);
    if (scrollNonce !== nonce) return;
    if (!found) {
      clearScrollTarget(nonce);
      if (!ignoreNotFound) set({ notice: notFound });
      return;
    }
    set({ scrollTarget: { key, ...(itemId ? { itemId } : {}), ...(domId ? { domId } : {}), ready: true, nonce } });
  } catch (error) {
    if (scrollNonce === nonce) {
      clearScrollTarget(nonce);
      set({ notice: errorPrefix(errText(error)) });
    }
  }
}

export async function jumpToApproval(approvalId: string) {
  const approval = state.approvals[approvalId];
  if (!approval) return;
  if (approval.source === "job" && approval.jobId) {
    await jumpToJob(approval.jobId);
    return;
  }
  const conversation: JumpTargetConversation = approval.groupId
    ? { kind: "group", groupId: approval.groupId, matches: (item) => item.kind === "question" && item.approvalId === approvalId }
    : { kind: "assistant", assistantId: approval.assistantId, topicId: approval.topicId, matches: (item) => item.kind === "question" && item.approvalId === approvalId };
  await jumpToConversationTarget({
    conversation,
    domId: `approval-${approvalId}`,
    notFound: t("未找到对应的问题"),
    errorPrefix: (error) => t("无法定位问题：{error}", { error }),
  });
}

export function openAssistant(id: string) {
  const approval = Object.values(state.approvals)
    .filter((item) => item.status === "pending" && item.assistantId === id && !item.groupId && item.source !== "job")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  // 点助手进的是它的对话：有等用户回答的问题卡就停在卡上。任务在等（多半是等助手回复）不算，任务从「任务」那一行进
  if (approval) return void jumpToApproval(approval.id);
  const topic = activeTopic(id);
  if (topic) void openAssistantTopic(id, topic);
  else void select(id);
}

/**
 * 多话题助手：点它时该进哪个话题。等你回答的、正在进行的、有新回复的在哪个话题就进哪个；
 * 主对话自己在回复，或者哪儿都没事，就进主对话（返回 null）。
 */
function activeTopic(id: string): string | null {
  if (!state.assistants.find((a) => a.id === id)?.topics) return null;
  const topics = state.assistantTopics.filter((topic) => topic.assistantId === id);
  const known = (tid?: string | null) => (tid && topics.some((topic) => topic.id === tid) ? tid : null);
  const waiting = Object.values(state.approvals).filter((item) => item.status === "pending" && item.assistantId === id && !item.groupId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of waiting) if (known(item.topicId)) return item.topicId!;
  if (state.assistants.find((a) => a.id === id)?.busy) return null;
  const busy = topics.find((topic) => topic.busy);
  if (busy) return busy.id;
  const job = Object.values(state.jobs).filter((job) => job.assistantId === id && !job.groupId && known(job.topicId) && (job.status === "running" || job.status === "queued" || job.status === "waiting")).sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt))[0];
  if (job) return job.topicId!;
  const unread = topics.filter((topic) => topic.unread > 0).sort((a, b) => (b.last?.at ?? "").localeCompare(a.last?.at ?? ""))[0];
  return unread?.id ?? null;
}

export function openGroup(id: string) {
  const topics = state.groups.filter((group) => group.parentId === id).map((group) => group.id);
  const approval = Object.values(state.approvals)
    .filter((item) => item.status === "pending" && item.groupId && (item.groupId === id || topics.includes(item.groupId)) && item.source !== "job")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (approval) void jumpToApproval(approval.id);
  else void selectGroup(id);
}

export async function jumpToHandback(assistantId: string, id: string, forwarded: boolean) {
  await jumpToLink(assistantId, id, forwarded ? "forward" : "handback");
}

export async function jumpToDelegation(assistantId: string, id: string, forwarded: boolean) {
  const record = state.delegations[id];
  if (!forwarded && record?.fromGroupId) {
    const matches = (item: Item) => item.kind === "delegation" && item.delegationId === id;
    await jumpToConversationTarget({
      conversation: { kind: "group", groupId: record.fromGroupId, matches },
      domId: `delegation-${id}`,
      notFound: t("未找到对应的转交消息"),
      errorPrefix: (error) => t("无法定位转交消息：{error}", { error }),
    });
    return;
  }
  const targetTopicId = forwarded ? record?.toTopicId : record?.fromTopicId;
  await jumpToLink(
    assistantId,
    id,
    forwarded ? "forward" : "delegation",
    targetTopicId,
    Boolean(forwarded && targetTopicId),
  );
}

async function findConversationItem(assistantId: string, matches: (item: Item) => boolean, topicId?: string | null): Promise<boolean> {
  const key = assistantSessionKey(assistantId, topicId);
  while (state.sel === assistantId && (state.tsel ?? null) === (topicId ?? null) && !(state.items[key] ?? []).some(matches) && state.itemPages[key]?.hasMore) {
    const first = state.items[key]?.[0]?.id;
    await loadOlderItems(assistantId, false, topicId);
    if (state.itemPages[key]?.error) throw new Error(state.itemPages[key].error!);
    if (!first || state.items[key]?.[0]?.id === first) break;
  }
  return (state.items[key] ?? []).some(matches);
}

async function jumpToLink(
  assistantId: string,
  id: string,
  kind: "forward" | "delegation" | "handback",
  topicId?: string,
  ignoreNotFound = false,
) {
  const matches = (item: Item) => kind === "forward" ? item.kind === "user" && item.from?.delegationId === id : kind === "handback" ? item.kind === "note" && item.handbackId === id : item.kind === "delegation" && item.delegationId === id;
  await jumpToConversationTarget({
    conversation: { kind: "assistant", assistantId, topicId, matches },
    domId: `${kind}-${id}`,
    notFound: t("未找到对应的转交消息"),
    errorPrefix: (error) => t("无法定位转交消息：{error}", { error }),
    ignoreNotFound,
  });
}

export async function replyJob(jobId: string, text: string): Promise<boolean> {
  try {
    await api.replyJob(jobId, text);
    return true;
  } catch (e) {
    set({ notice: t("发送失败：{error}", { error: errText(e) }) });
    return false;
  }
}

export async function stopJob(jobId: string) {
  try {
    await api.stopJob(jobId);
  } catch (e) {
    set({ notice: t("停止失败：{error}", { error: errText(e) }) });
  }
}

export async function setJobKeepWork(jobId: string, keepWork: boolean): Promise<boolean> {
  try {
    const { job } = await api.setJobKeepWork(jobId, keepWork);
    set((s) => ({
      jobs: { ...s.jobs, [job.id]: job },
      worklog: s.worklog
        ? { ...s.worklog, jobs: s.worklog.jobs.map((item) => (item.id === job.id ? job : item)) }
        : s.worklog,
    }));
    return true;
  } catch (e) {
    set({ notice: t("设置失败：{error}", { error: errText(e) }) });
    return false;
  }
}

const groupProfileRequests = new Map<string, number>();
function refreshGroupProfiles(assistantId?: string) {
  for (const group of state.groups) if (state.groupProfiles[group.id] && (!assistantId || group.members.includes(assistantId))) void loadGroupProfile(group.id);
}

export async function loadGroupProfile(id: string) {
  const request = (groupProfileRequests.get(id) ?? 0) + 1;
  groupProfileRequests.set(id, request);
  try { const value = await api.groupProfile(id); if (groupProfileRequests.get(id) === request) set((s) => ({ groupProfiles: { ...s.groupProfiles, [id]: { value } } })); }
  catch (e) { if (groupProfileRequests.get(id) === request) set((s) => ({ groupProfiles: { ...s.groupProfiles, [id]: { error: errText(e) } } })); }
}

const assistantTopicConfigRequests = new Map<string, number>();
function refreshAssistantTopicConfigs(assistantId: string) {
  for (const key of Object.keys(state.assistantTopicConfigs)) {
    const [aid, tid] = key.split("@");
    if (aid === assistantId && tid) void loadAssistantTopicConfig(aid, tid);
  }
}

export async function loadAssistantTopicConfig(assistantId: string, topicId: string) {
  const key = assistantSessionKey(assistantId, topicId);
  const request = (assistantTopicConfigRequests.get(key) ?? 0) + 1;
  assistantTopicConfigRequests.set(key, request);
  try {
    const value = await api.assistantTopicConfig(assistantId, topicId);
    if (assistantTopicConfigRequests.get(key) === request) {
      set((s) => ({ assistantTopicConfigs: { ...s.assistantTopicConfigs, [key]: { value } } }));
    }
  } catch (e) {
    if (assistantTopicConfigRequests.get(key) === request) {
      set((s) => ({ assistantTopicConfigs: { ...s.assistantTopicConfigs, [key]: { error: errText(e) } } }));
    }
  }
}

export async function patchAssistantTopicConfig(
  assistantId: string,
  topicId: string,
  patch: { models?: { conversation?: ModelPick | null; work?: ModelPick | null } },
): Promise<string | null> {
  const key = assistantSessionKey(assistantId, topicId);
  const request = (assistantTopicConfigRequests.get(key) ?? 0) + 1;
  assistantTopicConfigRequests.set(key, request);
  try {
    const value = await api.patchAssistantTopicConfig(assistantId, topicId, patch);
    if (assistantTopicConfigRequests.get(key) === request) {
      set((s) => ({ assistantTopicConfigs: { ...s.assistantTopicConfigs, [key]: { value } } }));
    }
    return null;
  } catch (e) {
    return errText(e);
  }
}

const skillLoads: Record<string, number> = {};
export async function loadAssistantSkills(id: string) {
  const generation = skillLoads[id] = (skillLoads[id] ?? 0) + 1;
  set((s) => ({ assistantSkills: { ...s.assistantSkills, [id]: { skills: s.assistantSkills[id]?.skills ?? [], loaded: s.assistantSkills[id]?.loaded ?? false, loading: true, error: null } } }));
  try {
    const skills = state.groups.some((group) => group.id === id) ? await api.groupSkills(id) : await api.assistantSkills(id);
    if (skillLoads[id] === generation) set((s) => ({ assistantSkills: { ...s.assistantSkills, [id]: { skills, loaded: true, loading: false, error: null } } }));
  } catch (e) {
    if (skillLoads[id] === generation) set((s) => ({ assistantSkills: { ...s.assistantSkills, [id]: { skills: s.assistantSkills[id]?.skills ?? [], loaded: s.assistantSkills[id]?.loaded ?? false, loading: false, error: errText(e) } } }));
  }
}

export async function changeAssistantSkill(id: string, name: string, action: "enable" | "disable" | "rollback" | "delete") {
  try {
    const group = state.groups.some((item) => item.id === id);
    if (action === "rollback") await (group ? api.rollbackGroupSkill(id, name) : api.rollbackAssistantSkill(id, name));
    else if (action === "delete") await (group ? api.deleteGroupSkill(id, name) : api.deleteAssistantSkill(id, name));
    else await (group ? api.patchGroupSkill(id, name, action === "enable") : api.patchAssistantSkill(id, name, action === "enable"));
    await loadAssistantSkills(id);
  } catch (e) { set({ notice: t("操作失败：{error}", { error: errText(e) }) }); }
}

export async function sedimentJob(id: string) {
  try { await api.sedimentJob(id); return true; }
  catch (e) {
    set({ notice: t("沉淀失败：{error}", { error: errText(e) }) });
    return false;
  }
}

/* ---------------- 定时任务 ---------------- */

export async function saveRoutine(id: string, patch: Partial<Routine>) {
  const before = state.routines.find((r) => r.id === id);
  if (!before) return;
  set((s) => ({ routines: s.routines.map((r) => r.id === id ? { ...r, ...patch } : r) }));
  try {
    await api.patchRoutine(id, patch);
  } catch (e) {
    set({ routines: state.routines.map((r) => (r.id === id ? before : r)), notice: t("保存失败：{error}", { error: errText(e) }) });
  }
}

export async function createRoutine(body: Omit<Routine, "id" | "createdAt" | "runs">) {
  try {
    const { routine } = await api.createRoutine(body);
    set((s) => ({ routines: upsert(s.routines, routine), panelStack: replacePage(s.panelStack, { kind: "routine", id: routine.id }) }));
  } catch (e) {
    set({ notice: t("创建失败：{error}", { error: errText(e) }) });
  }
}

export async function deleteRoutine(id: string) {
  try {
    await api.deleteRoutine(id);
  } catch (e) {
    set({ notice: t("删除失败：{error}", { error: errText(e) }) });
  }
}

export async function runRoutine(id: string) {
  try {
    const result = await api.runRoutine(id);
    if (result?.outcome === "quiet") set({ notice: t("已检查，没有变化") });
    else if (result?.outcome === "failed") set({ notice: t("检查失败：{error}", { error: result.reason ?? t("原因未知") }) });
    else if (result?.outcome === "notify") set({ notice: t("检查发现新内容，已发送到对话") });
  } catch (e) {
    set({ notice: t("运行失败：{error}", { error: errText(e) }) });
  }
}

/* ---------------- 助手档案 ---------------- */

export async function patchAssistant(id: string, patch: Partial<Assistant> & { look?: LookPatch }) {
  const before = state.assistants.find((a) => a.id === id);
  const beforeProfile = state.profiles[id];
  if (!before) return t("助手不存在。");
  // 标志物写在头像上：不进助手档案的本地合并
  const { look: _look, ...mergedPatch } = patch;
  set((s) => ({
    assistants: s.assistants.map((a) => (a.id === id ? { ...a, ...mergedPatch } : a)),
    profiles: s.profiles[id]
      ? {
          ...s.profiles,
          [id]: { ...s.profiles[id], assistant: { ...s.profiles[id].assistant, ...mergedPatch } },
        }
      : s.profiles,
  }));
  try {
    await api.patchAssistant(id, patch);
    if (patch.models) {
      refreshGroupProfiles(id);
      refreshAssistantTopicConfigs(id);
    }
    return null;
  } catch (e) {
    const message = t("保存失败：{error}", { error: errText(e) });
    set((s) => ({
      assistants: s.assistants.map((a) => (a.id === id ? before : a)),
      profiles: beforeProfile ? { ...s.profiles, [id]: beforeProfile } : s.profiles,
      notice: message,
    }));
    return message;
  }
}

/** 让模型写形象定义：写完的结果（含写失败时记在 look.error 的原因）并进助手；请求本身失败返回原因。 */
export async function writeAssistantLook(id: string, rewrite = false): Promise<string | null> {
  try {
    const { assistant } = await api.writeAssistantLook(id, rewrite);
    set((s) => ({
      assistants: upsert(s.assistants, assistant),
      profiles: s.profiles[id] ? { ...s.profiles, [id]: { ...s.profiles[id], assistant: { ...s.profiles[id].assistant, ...assistant } } } : s.profiles,
    }));
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 删掉一个自己做的头像：还有助手在用时返回接口给的原因。 */
export async function deleteAssistantFace(faceId: string): Promise<string | null> {
  try {
    const { faces } = await api.deleteFace(faceId);
    set({ faces: applyFaces(faces) });
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 挑头像的面板最后一格「＋」：新建一个自定义头像、指过去、开始画。返回原因（画图没开始也算），成功返回 null。 */
export async function createAssistantFace(assistantId: string): Promise<{ error: string | null; faceId?: string }> {
  try {
    const { faces, assistant, error } = await api.createAvatarFace(assistantId);
    set((s) => ({ faces: applyFaces(faces), assistants: s.assistants.map((a) => (a.id === assistant.id ? assistant : a)) }));
    return { error: error ?? null, faceId: parseSprite(assistant.sprite)?.face };
  } catch (e) {
    return { error: errText(e) };
  }
}

/** 头像生成的重试：失败返回原因（接口原话），成功返回 null；进度靠 avatar-gen 事件推进。 */
export async function retryAvatarGen(runId: string): Promise<string | null> {
  try {
    await api.avatarGenRetry(runId);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 设计一套系列、删掉一套系列：接口都返回整份头像视图（登记表和 run 一起换）。失败给原因。 */
async function avatarViewCall(call: () => Promise<AvatarGenView>): Promise<{ error: string | null; view?: AvatarGenView }> {
  try {
    const view = await call();
    set({ avatarGen: applyAvatarGenView(view) });
    return { error: null, view };
  } catch (e) {
    return { error: errText(e) };
  }
}

export const designAvatarSeries = {
  start: (input: AvatarDesignInput) => avatarViewCall(() => api.avatarDesignStart(input)),
  saveRoles: (id: string, roles: AvatarDesignRole[]) => avatarViewCall(() => api.avatarDesignRoles(id, roles)),
  cast: (id: string) => avatarViewCall(() => api.avatarDesignCast(id)),
  recast: (id: string) => avatarViewCall(() => api.avatarDesignRecast(id)),
  drawBase: (id: string) => avatarViewCall(() => api.avatarDesignBase(id)),
  confirmBase: (id: string) => avatarViewCall(() => api.avatarDesignConfirmBase(id)),
  redraw: (id: string, target: { face: string; role?: Partial<AvatarDesignRole> }) => avatarViewCall(() => api.avatarDesignRedraw(id, target)),
  generate: (id: string, face: string, regenerate?: boolean) => avatarViewCall(() => api.avatarDesignGenerate(id, face, regenerate)),
  generateAll: (id: string) => avatarViewCall(() => api.avatarDesignGenerateAll(id)),
  finish: (id: string) => avatarViewCall(() => api.avatarDesignFinish(id)),
  remove: (id: string) => avatarViewCall(() => api.deleteAvatarSeries(id)),
  /** 参考图走现有上传（放在主助手名下），返回服务端的路径 */
  uploadRef: (file: File) => api.upload(file, { assistantId: "hob" }),
};

/** 自己设计的系列导出成插件 zip，浏览器直接下载。失败返回原因。 */
export async function exportAvatarSeries(id: string): Promise<string | null> {
  try {
    const { filename, blob } = await api.exportAvatarSeries(id);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 上传一个插件或应用 zip：插件照旧装（返回插件 id），应用返回预览（等用户确认后 installLocalApp）。
 * 两者都不是或校验失败时返回原因。 */
export async function uploadPluginZip(file: File): Promise<{ id?: string; appUpload?: AppUploadPreview; error?: string }> {
  try {
    const view = await api.installPluginZip(file);
    if ("appUpload" in view) return { appUpload: view.appUpload };
    return { id: view.plugin.id };
  } catch (e) {
    return { error: errText(e) };
  }
}

/** 把一个应用导出成 zip，浏览器直接下载。失败返回原因。 */
export async function exportAppZip(id: string): Promise<string | null> {
  try {
    const { filename, blob } = await api.exportApp(id);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 确认安装本地上传的应用；成功返回应用，失败抛错。 */
export async function installLocalApp(body: { id: string; assistantId: string; values?: Record<string, unknown>; start?: boolean; expectedSnapshot?: string }): Promise<{ app: AppSummary; error?: string }> {
  const res = await api.installLocalApp(body);
  await loadApps().catch(() => undefined);
  return res;
}

/** 取消上传：清掉暂存。 */
export async function cancelAppUpload(id: string): Promise<void> {
  await api.cancelAppUpload(id).catch(() => undefined);
}

export async function enableAssistantTopics(id: string): Promise<string | null> {
  try {
    const assistant = await api.enableAssistantTopics(id);
    set((s) => ({
      assistants: upsert(s.assistants, assistant),
      profiles: s.profiles[id] ? { ...s.profiles, [id]: { ...s.profiles[id], assistant: { ...s.profiles[id].assistant, ...assistant } } } : s.profiles,
      sel: id,
      gsel: null,
      tsel: null,
      newTopic: null,
      newTopicBusy: false,
      newTopicError: null,
      sideHome: false,
      panelStack: [],
      sheet: false,
      mobile: (isNarrow() ? "topics" : "chat") as MobilePage,
    }));
    await loadItems(id);
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** 把会话行拖进置顶区。 */
export async function pinConversation(id: string): Promise<string | null> {
  if (state.groups.some((g) => g.id === id)) return pinGroup(id, true);
  const a = state.assistants.find((x) => x.id === id);
  if (!a) return null;
  return patchAssistant(id, a.hidden ? { pinned: true, hidden: false } : { pinned: true });
}

/**
 * 会话列表换了先后：按新先后把位置写成 0、1、2…。助手和群用同一条数轴，才能混在一起排。
 * 置顶区存 pinOrder，下面的固定顺序存 listOrder。只发变了的几条；保存失败的恢复原先顺序并提示。
 */
export const savePinOrder = (ids: string[]) => saveOrder(ids, "pinOrder");
export const saveListOrder = (ids: string[]) => saveOrder(ids, "listOrder");
async function saveOrder(ids: string[], key: "pinOrder" | "listOrder"): Promise<string | null> {
  const isGroup = (id: string) => state.groups.some((group) => group.id === id);
  const changedAssistants = ids
    .map((id, order) => ({ id, order }))
    .filter(({ id }) => !isGroup(id))
    .filter(({ id, order }) => state.assistants.find((assistant) => assistant.id === id)?.[key] !== order);
  const changedGroups = ids
    .map((id, order) => ({ id, order }))
    .filter(({ id }) => isGroup(id))
    .filter(({ id, order }) => state.groups.find((group) => group.id === id)?.[key] !== order);
  if (!changedAssistants.length && !changedGroups.length) return null;
  const beforeAssistants = state.assistants;
  const beforeGroups = state.groups;
  set((s) => ({
    assistants: s.assistants.map((assistant) => {
      const index = ids.indexOf(assistant.id);
      return index < 0 ? assistant : { ...assistant, [key]: index };
    }),
    groups: s.groups.map((group) => {
      const index = ids.indexOf(group.id);
      return index < 0 ? group : { ...group, [key]: index };
    }),
  }));
  const results = await Promise.all([
    ...changedAssistants.map(({ id, order }) => api.patchAssistant(id, { [key]: order })),
    ...changedGroups.map(({ id, order }) => api.patchGroup(id, { [key]: order })),
  ].map((request) => request.then(() => ({ ok: true as const }), (error) => ({ ok: false as const, error }))));
  const failedAssistantIds = changedAssistants.filter((_, index) => !results[index]?.ok).map((entry) => entry.id);
  const failedGroupIds = changedGroups.filter((_, index) => !results[changedAssistants.length + index]?.ok).map((entry) => entry.id);
  if (!failedAssistantIds.length && !failedGroupIds.length) return null;
  const first = results.find((result) => !result.ok);
  const message = t("保存失败：{error}", { error: errText(first && !first.ok ? first.error : t("未知错误")) });
  set((s) => ({
    assistants: s.assistants.map((assistant) => failedAssistantIds.includes(assistant.id) ? beforeAssistants.find((old) => old.id === assistant.id) ?? assistant : assistant),
    groups: s.groups.map((group) => failedGroupIds.includes(group.id) ? beforeGroups.find((old) => old.id === group.id) ?? group : group),
    notice: message,
  }));
  return message;
}

export async function addRule(assistantId: string, text: string): Promise<string | null> {
  if (state.groups.some((group) => group.id === assistantId)) {
    try { await api.patchGroup(assistantId, { rule: { text } }); await loadGroupProfile(assistantId); return null; }
    catch (e) { return t("保存失败：{error}", { error: errText(e) }); }
  }
  try {
    const result = await api.patchAssistant(assistantId, { rule: { text } });
    if (!result?.rule) throw new Error(t("保存响应缺少规则。"));
    const rule = result.rule;
    set((s) => {
      const profile = s.profiles[assistantId];
      if (!profile || profile.rules.some((item) => item.id === rule.id)) return {};
      return { profiles: { ...s.profiles, [assistantId]: { ...profile, rules: [...profile.rules, rule] } } };
    });
    return null;
  } catch (e) {
    return t("保存失败：{error}", { error: errText(e) });
  }
}

export async function updateRule(assistantId: string, rule: { id: string; text: string }): Promise<string | null> {
  if (state.groups.some((group) => group.id === assistantId)) {
    try { await api.patchGroup(assistantId, { rule }); await loadGroupProfile(assistantId); return null; }
    catch (e) { return t("保存失败：{error}", { error: errText(e) }); }
  }
  try {
    await api.patchAssistant(assistantId, { rule });
    set((s) => {
      const profile = s.profiles[assistantId];
      if (!profile) return {};
      return { profiles: { ...s.profiles, [assistantId]: { ...profile, rules: profile.rules.map((item) => item.id === rule.id ? { ...item, ...rule, changedAt: new Date().toISOString() } : item) } } };
    });
    return null;
  } catch (e) {
    return t("保存失败：{error}", { error: errText(e) });
  }
}

export async function deleteRule(assistantId: string, ruleId: string) {
  if (state.groups.some((group) => group.id === assistantId)) {
    try { await api.deleteGroupRule(assistantId, ruleId); await loadGroupProfile(assistantId); }
    catch (e) { set({ notice: t("删除失败：{error}", { error: errText(e) }) }); }
    return;
  }
  const p = state.profiles[assistantId];
  if (!p) return;
  set((s) => ({
    profiles: { ...s.profiles, [assistantId]: { ...p, rules: p.rules.filter((r) => r.id !== ruleId) } },
  }));
  try {
    await api.deleteRule(assistantId, ruleId);
  } catch (e) {
    set({ profiles: { ...state.profiles, [assistantId]: p }, notice: t("删除失败：{error}", { error: errText(e) }) });
  }
}

export async function resetGroupRule(groupId: string, ruleId: string): Promise<string | null> {
  try {
    await api.resetGroupRule(groupId, ruleId);
    await loadGroupProfile(groupId);
    return null;
  } catch (e) {
    const message = t("保存失败：{error}", { error: errText(e) });
    set({ notice: message });
    return message;
  }
}

export async function addAssistantTopicRule(assistantId: string, topicId: string, text: string): Promise<string | null> {
  try {
    await api.addAssistantTopicRule(assistantId, topicId, { text });
    await loadAssistantTopicConfig(assistantId, topicId);
    return null;
  } catch (e) {
    return t("保存失败：{error}", { error: errText(e) });
  }
}

export async function updateAssistantTopicRule(assistantId: string, topicId: string, rule: { id: string; text: string }): Promise<string | null> {
  try {
    await api.updateAssistantTopicRule(assistantId, topicId, rule.id, { text: rule.text });
    await loadAssistantTopicConfig(assistantId, topicId);
    return null;
  } catch (e) {
    return t("保存失败：{error}", { error: errText(e) });
  }
}

export async function deleteAssistantTopicRule(assistantId: string, topicId: string, ruleId: string) {
  try {
    await api.deleteAssistantTopicRule(assistantId, topicId, ruleId);
    await loadAssistantTopicConfig(assistantId, topicId);
  } catch (e) {
    set({ notice: t("删除失败：{error}", { error: errText(e) }) });
  }
}

export async function resetAssistantTopicRule(assistantId: string, topicId: string, ruleId: string): Promise<string | null> {
  try {
    await api.resetAssistantTopicRule(assistantId, topicId, ruleId);
    await loadAssistantTopicConfig(assistantId, topicId);
    return null;
  } catch (e) {
    const message = t("保存失败：{error}", { error: errText(e) });
    set({ notice: message });
    return message;
  }
}

/* ---------------- 界面状态 ---------------- */

/* ---------------- 任务详情 / 任务记录 ---------------- */

/** 详情页要全文时拉 transcript（从任务会话推导，长输出已落盘）。minWaitMs 用于避开抽屉滑入动画帧，防止回包恰好撞在动画中段。 */
export function turnKey(assistantId: string, itemId?: string, place?: { topicId?: string; groupId?: string }): string {
  if (place?.groupId) return `group:${place.groupId}:${assistantId}:${itemId ?? "current"}`;
  return `${assistantId}:${place?.topicId ?? ""}:${itemId ?? "current"}`;
}

export async function loadTurnTranscript(assistantId: string, itemId?: string, place?: { topicId?: string; groupId?: string }, minWaitMs = 0) {
  const key = turnKey(assistantId, itemId, place);
  const started = minWaitMs > 0 ? performance.now() : 0;
  set((s) => ({
    turnLoading: { ...s.turnLoading, [key]: true },
    turnErrors: { ...s.turnErrors, [key]: null },
  }));
  // 从状态行点开的「当前这一轮」：认准已经在看的那一轮，它答完了面板就停在它上面，不跟到下一轮
  const since = itemId ? undefined : state.turns[key]?.startedAt;
  try {
    const turn = await api.turnTranscript(assistantId, itemId ?? "current", place, since);
    if (minWaitMs > 0) {
      const remain = minWaitMs - (performance.now() - started);
      if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
    }
    set((s) => ({
      turns: { ...s.turns, [key]: turn },
      turnLoading: { ...s.turnLoading, [key]: false },
      turnErrors: { ...s.turnErrors, [key]: null },
    }));
  } catch (e) {
    set((s) => ({
      turnLoading: { ...s.turnLoading, [key]: false },
      turnErrors: { ...s.turnErrors, [key]: errText(e) },
    }));
  }
}

export function openTurn(assistantId: string, itemId?: string, place?: { topicId?: string; groupId?: string }) {
  const key = turnKey(assistantId, itemId, place);
  set((s) => ({
    // 重新点开「当前这一轮」：从现在在跑的那轮看起，不沿用上次看过的
    ...(itemId ? {} : { turns: Object.fromEntries(Object.entries(s.turns).filter(([k]) => k !== key)) }),
    panelStack: pushPage(s.panelStack, {
      kind: "turn",
      assistantId,
      ...(place?.groupId ? { groupId: place.groupId } : {}),
      ...(place?.topicId ? { topicId: place.topicId } : {}),
      ...(itemId ? { itemId } : {}),
    }),
  }));
  const animate = typeof window !== "undefined" && typeof window.matchMedia === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  void loadTurnTranscript(assistantId, itemId, place, animate ? 250 : 0);
}

export async function loadTranscript(jobId: string, minWaitMs = 0) {
  const started = minWaitMs > 0 ? performance.now() : 0;
  try {
    const { job, steps, contextPercent, compacting } = await api.transcript(jobId);
    if (minWaitMs > 0) {
      const remain = minWaitMs - (performance.now() - started);
      if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
    }
    set((s) => ({
      jobs: { ...s.jobs, [job.id]: job },
      steps: { ...s.steps, [job.id]: s.steps[job.id] ? mergeSteps(s.steps[job.id], steps) : steps },
      jobContext: { ...s.jobContext, [job.id]: { ...(contextPercent !== undefined ? { percent: contextPercent } : {}), ...(compacting ? { compacting: true } : {}) } },
    }));
  } catch (e) {
    set({ notice: t("无法加载任务过程：{error}", { error: errText(e) }) });
  }
}

/** instant：和换对话一起打开，跟着对话直接出现，不再滑入 */
export function openJob(id: string, round?: number, instant = false, jumpApprovalId?: string) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "job", id, round, ...(instant ? { instant } : {}), ...(jumpApprovalId ? { jumpApprovalId } : {}) }) }));
  const animate = !instant && typeof window !== "undefined" && typeof window.matchMedia === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  void loadTranscript(id, animate ? 250 : 0);
}

/** 任务记录：从右栏进来时只看这个助手的，从首页「全部」进来看所有助手的。 */
export function openJobs(assistantId: string | null = null) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "jobs" }) }));
  void loadWorklog({ assistantId, status: null });
}

export function backPanel() {
  set((s) => ({ panelStack: popPage(s.panelStack) }));
}

export function closePanelPages() {
  set({ panelStack: [] });
}

let worklogRequest = 0;

export async function loadWorklog(filter: { assistantId?: string | null; status?: JobStatus | null } = {}) {
  const request = ++worklogRequest;
  const assistantId = filter.assistantId ?? null;
  const status = filter.status ?? null;
  set({ worklog: { jobs: [], assistantId, status, hasMore: false, loading: true } });
  try {
    const page = await api.jobs({
      ...(assistantId ? { assistantId } : {}),
      ...(status ? { status } : {}),
      limit: 30,
    });
    if (request === worklogRequest) applyJobsPage(page, assistantId, status);
  } catch (e) {
    if (request === worklogRequest) set({ worklog: { jobs: [], assistantId, status, hasMore: false, loading: false, error: errText(e) } });
  }
}

/** 往下滚时接一页。 */
export async function moreWorklog() {
  const log = state.worklog;
  if (!log || !log.hasMore || log.loading) return;
  const request = worklogRequest;
  const last = log.jobs[log.jobs.length - 1];
  set({ worklog: { ...log, loading: true } });
  try {
    const page = await api.jobs({
      ...(log.assistantId ? { assistantId: log.assistantId } : {}),
      ...(log.status ? { status: log.status } : {}),
      ...(last ? { before: last.id } : {}),
      limit: 30,
    });
    if (request === worklogRequest) applyJobsPage(page, log.assistantId, log.status);
  } catch (e) {
    if (request === worklogRequest) set((s) => ({ worklog: s.worklog ? { ...s.worklog, loading: false } : null, notice: t("无法加载更多：{error}", { error: errText(e) }) }));
  }
}

/** 翻页结果接到列表后面（第一页直接替换），并把任务合并进 jobs 里好吃实时更新。 */
function applyJobsPage(page: JobsPage, assistantId: string | null, status: JobStatus | null) {
  set((s) => {
    const known = new Set((s.worklog?.jobs ?? []).map((job) => job.id));
    const jobs = s.worklog && s.worklog.assistantId === assistantId && s.worklog.status === status ? [...s.worklog.jobs, ...page.jobs.filter((job) => !known.has(job.id))] : page.jobs;
    return {
      worklog: { jobs, assistantId, status, hasMore: page.hasMore, loading: false },
      jobs: { ...s.jobs, ...index(page.jobs) },
    };
  });
}

export function focusComposer() {
  const next = state.nonce + 1;
  set({ nonce: next, focusComposerNonce: next, mobile: "chat", sheet: false });
}

/** 新建助手：进主助手的对话，输入框写好开头（助手由主助手按对话创建）。 */
export function newAssistant() {
  const primary = state.assistants.find((a) => a.primary);
  if (!primary) return;
  void select(primary.id);
  setText(t("我想创建一个专属助手，负责："));
  focusComposer();
}

/** 从设置页直达主助手一对一主对话，预填引导语并聚焦输入框（不自动发送）。 */
export function askPrimaryToAdjustSettings(options?: { section?: SettingsSection | null; query?: string }) {
  const primary = state.assistants.find((a) => a.primary);
  if (!primary) return;
  const prompt = settingsAskPrompt(options);
  set({
    section: null,
    sub: null,
    settingsAnchor: null,
    settingsReturn: null,
    settingsOrigin: null,
    panelStack: [],
    viewer: null,
    textReader: null,
  });
  void openAssistantMain(primary.id);
  setText(prompt);
  focusComposer();
}

export async function jumpToJob(assistantOrJobId: string, requestedJobId?: string) {
  const jobId = requestedJobId ?? assistantOrJobId;
  if (!state.jobs[jobId]) await loadTranscript(jobId);
  const job = state.jobs[jobId];
  if (!job) return;
  const approval = Object.values(state.approvals).find((item) => item.status === "pending" && item.jobId === jobId);
  if (!requestedJobId) {
    openJob(jobId, undefined, false, approval?.id);
    return;
  }
  if (job.groupId && state.groups.some((group) => group.id === job.groupId)) await selectGroup(job.groupId, true, true, true);
  else if (state.assistants.some((assistant) => assistant.id === assistantOrJobId)) await select(assistantOrJobId, true, true);
  openJob(jobId, undefined, false, approval?.id);
}

export function openRoutine(id: string) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "routine", id }) }));
}

export function openNewRoutine() {
  const page = state.panelStack.at(-1);
  const groupId = page?.kind === "routines" ? page.groupId : undefined;
  const topicId = page?.kind === "routines" ? page.topicId : undefined;
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "newRoutine", groupId, ...(topicId ? { topicId } : {}) }) }));
}

export function openMemberPanel(id: string) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "member", id }) }));
  void loadProfile(id);
}

export function openGroupSettings(id: string) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "groupSettings", id }) }));
}

export function openAssistantPanel() {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "assistant" }) }));
}

/** 助手设置里点开某个属性：长文本推入编辑页，选择推入选项列表。 */
export function openAssistantField(field: AssistantField) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "assistantField", field }) }));
}

export function openAssistantPick(field: AssistantPick) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "assistantPick", field }) }));
}

export function openSidebarPage(kind: "routines" | "skills" | "knowledge" | "rules" | "topicRules" | "topicModels" | "watch", groupId?: string, topicId?: string) {
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind, groupId, ...(topicId ? { topicId } : {}) }) }));
  if (kind === "watch") void loadFeedWatch();
}

async function loadSidebarPage(kind: "sidebarJobs" | "sidebarFiles", assistantId: string, more: boolean, topicId?: string) {
  const key = topicId ? assistantSessionKey(assistantId, topicId) : assistantId;
  const empty = { items: [], loaded: false, loading: false, loadingMore: false, hasMore: false, error: null };
  const previous = state[kind][key] ?? empty;
  if (previous.loading || (more && (!previous.loaded || !previous.hasMore))) return;
  set((s) => ({ [kind]: { ...s[kind], [key]: { ...previous, loading: true, loadingMore: more, error: null } } }));
  try {
    const before = more ? previous.cursor : undefined;
    const group = state.groups.find((item) => item.id === assistantId);
    const scope = group
      ? { groupId: assistantId, ...(group.parentId ? { exact: true } : {}) }
      : { assistantId, groupId: "none", ...(topicId ? { topicId } : {}) };
    const page = kind === "sidebarJobs"
      ? await api.jobs({ ...scope, before, limit: 20 }).then((p) => ({ items: p.jobs, hasMore: p.hasMore }))
      : await api.knowledge({ origin: "output", ...scope, before, limit: 30 }).then((p) => ({ items: p.entries, hasMore: p.hasMore }));
    const combined = more ? [...previous.items, ...page.items] : [...page.items, ...previous.items];
    const seen = new Set<string>();
    const items = combined.filter((item) => !seen.has(item.id) && !!seen.add(item.id));
    const last = page.items.at(-1);
    const cursor = more || !previous.loaded ? (last && ("createdAt" in last && kind === "sidebarJobs" ? last.id : (last as KnowledgeEntry).updatedAt)) : previous.cursor;
    const hasMore = more || !previous.loaded ? page.hasMore : previous.hasMore || page.hasMore;
    set((s) => ({ [kind]: { ...s[kind], [key]: { items, loaded: true, loading: false, loadingMore: false, hasMore, error: null, cursor } } }));
  } catch (e) {
    set((s) => ({ [kind]: { ...s[kind], [key]: { ...previous, loading: false, loadingMore: false, failedMore: more, error: errText(e) } } }));
  }
}

export function loadSidebarJobs(assistantId: string, more = false, topicId?: string) { return loadSidebarPage("sidebarJobs", assistantId, more, topicId); }
export function loadSidebarFiles(assistantId: string, more = false, topicId?: string) { return loadSidebarPage("sidebarFiles", assistantId, more, topicId); }

let collectionsVersion = 0;
let collectionsRequest: Promise<void> | undefined;
export async function loadSidebarCollections(): Promise<void> {
  if (state.knowledge.collectionsLoaded) return;
  if (collectionsRequest) {
    await collectionsRequest;
    if (!state.knowledge.collectionsLoaded) return loadSidebarCollections();
    return;
  }
  const version = collectionsVersion;
  collectionsRequest = (async () => {
    const page = await api.knowledge({ limit: 1 });
    if (version === collectionsVersion) set((s) => ({ knowledge: { ...s.knowledge, collections: page.collections, collectionsLoaded: true } }));
  })();
  try { await collectionsRequest; } finally { collectionsRequest = undefined; }
  if (!state.knowledge.collectionsLoaded) await loadSidebarCollections();
}

/** 助手头像 / 助手行上的右键（桌面）或长按（手机）菜单。 */
export function openAssistantMenu(id: string, x: number, y: number) {
  set({ menu: { id, x, y } });
}

export function closeAssistantMenu() {
  if (state.menu) set({ menu: null });
}

let knowledgeRequest = 0;
export async function loadKnowledge(more = false, refresh = false) {
  if (more && (state.knowledge.loading || !state.knowledge.hasMore)) return;
  const k = state.knowledge;
  const request = ++knowledgeRequest;
  set({ knowledge: { ...k, loading: more || k.entries.length === 0, error: null } });
  try {
    const page = await api.knowledge({ ...(k.category === "output" || k.category === "chat" ? { origin: k.category } : k.category !== "all" ? { collection: k.category } : {}), q: k.q, kind: k.kind || undefined, assistantId: k.assistantId, before: more ? k.entries.at(-1)?.updatedAt : undefined, limit: refresh ? Math.min(200, Math.max(50, k.entries.length)) : 50 });
    if (request !== knowledgeRequest) return;
    set({ knowledge: { ...state.knowledge, entries: more ? [...k.entries, ...page.entries] : page.entries, collections: page.collections, collectionsLoaded: true, hasMore: page.hasMore, loading: false } });
  } catch (e) {
    if (request === knowledgeRequest) set({ knowledge: { ...state.knowledge, loading: false, error: errText(e) } });
  }
}
export function setKnowledgeFilter(patch: Partial<Pick<State["knowledge"], "category" | "q" | "kind" | "assistantId">>) {
  // 旧结果的 hasMore 不适用于新条件：新的一页回来前不许接着往下翻，免得新旧条目拼在一起
  set({ knowledge: { ...state.knowledge, ...patch, hasMore: false } });
  void loadKnowledge();
}
export async function createKnowledgeCollection(name: string, select = true) {
  try {
    const collection = await api.createKnowledgeCollection(name.trim());
    if (select) setKnowledgeFilter({ category: collection.id });
    else await loadKnowledge(false, true);
    return collection;
  } catch (e) { set({ notice: t("新建失败：{error}", { error: errText(e) }) }); return null; }
}
export async function renameKnowledgeCollection(id: string, name: string) {
  try { await api.renameKnowledgeCollection(id, name.trim()); await loadKnowledge(false, true); return true; }
  catch (e) { set({ notice: t("改名失败：{error}", { error: errText(e) }) }); return false; }
}
export async function deleteKnowledgeCollection(id: string) {
  try {
    const { deleted } = await api.deleteKnowledgeCollection(id);
    if (state.knowledge.category === id) setKnowledgeFilter({ category: "all" });
    else await loadKnowledge(false, true);
    set({ notice: deleted ? t("已删除知识库，同时删除 {n} 个文件", { n: deleted }) : t("已删除知识库") });
  } catch (e) { set({ notice: t("删除失败：{error}", { error: errText(e) }) }); }
}
export async function patchKnowledgeEntry(id: string, patch: { name?: string; collections?: string[] }) {
  try { await api.patchKnowledgeEntry(id, patch); await loadKnowledge(false, true); return true; }
  catch (e) { set({ notice: t("保存失败：{error}", { error: errText(e) }) }); return false; }
}
export async function deleteKnowledgeEntry(id: string) {
  try { await api.deleteKnowledgeEntry(id); await loadKnowledge(false, true); }
  catch (e) { set({ notice: t("删除失败：{error}", { error: errText(e) }) }); }
}
export async function uploadKnowledge(collection: string, files: File[]) {
  try { await api.uploadKnowledge(collection, files); await loadKnowledge(false, true); }
  catch (e) { set({ notice: t("上传失败：{error}", { error: errText(e) }) }); }
}
export function conversationStarKey(conversation: ConversationRef): string {
  return `${conversation.kind}:${conversation.id}`;
}

export function isItemStarred(s: Pick<State, "conversationStars" | "stars">, conversation: ConversationRef, itemId: string): boolean {
  const ids = s.conversationStars?.[conversationStarKey(conversation)];
  if (ids) return ids.includes(itemId);
  return s.stars.some((star) => star.conversation.kind === conversation.kind && star.conversation.id === conversation.id && star.itemId === itemId);
}

function mergeStarIds(current: string[] | undefined, incoming: string[] | undefined): string[] {
  if (!incoming?.length) return current ?? [];
  if (!current?.length) return [...new Set(incoming)];
  const known = new Set(current);
  const extra = incoming.filter((id) => !known.has(id));
  return extra.length ? [...current, ...extra] : current;
}

function activeStarConversation(s: Pick<State, "gsel" | "sel" | "tsel" | "newTopic">): ConversationRef | null {
  if (s.gsel) return { kind: "group", id: s.gsel };
  if (s.sel && !s.newTopic) return s.tsel ? { kind: "topic", id: s.tsel } : { kind: "assistant", id: s.sel };
  return null;
}

function isViewingFeed(s = state): boolean {
  return s.page === "feed" || (isNarrow() && s.mtab === "feed");
}

function isViewingHome(s = state): boolean {
  if (s.page !== "main") return false;
  if (isNarrow()) return s.mobile === "list" && s.mtab === "home";
  return !s.sel && !s.gsel;
}

async function loadConversationStars(conversation: ConversationRef) {
  try {
    const { stars } = await api.stars(conversation);
    const key = conversationStarKey(conversation);
    const ids = [...new Set(stars.map((star) => star.itemId))];
    set((s) => ({ conversationStars: { ...s.conversationStars, [key]: ids } }));
  } catch { /* 对话星标会在下次加载列表时重算 */ }
}

export async function loadStars() {
  set((s) => ({ starsLoading: !s.starsLoaded, starsError: null }));
  try { const { stars } = await api.stars(); set({ stars, starsLoaded: true, starsLoading: false, starsError: null }); }
  catch (error) { set({ starsLoading: false, starsError: errText(error) }); }
}

function sameStar(star: StarredMessage, conversation: ConversationRef, itemId: string): boolean {
  return star.conversation.kind === conversation.kind && star.conversation.id === conversation.id && star.itemId === itemId;
}

export async function toggleStar(conversation: ConversationRef, itemId: string, knownStarred?: boolean) {
  const exists = knownStarred ?? isItemStarred(state, conversation, itemId);
  const key = conversationStarKey(conversation);
  const hadConvKey = Object.prototype.hasOwnProperty.call(state.conversationStars, key);
  const prevConvIds = state.conversationStars[key];
  const removedIndex = exists ? state.stars.findIndex((star) => sameStar(star, conversation, itemId)) : -1;
  const removedStar = removedIndex >= 0 ? state.stars[removedIndex] : undefined;
  const prevFeedStarred = conversation.kind === "feed" ? state.feed.find((post) => post.id === itemId)?.starred : undefined;

  if (exists) {
    set((s) => ({
      stars: s.stars.filter((star) => !sameStar(star, conversation, itemId)),
      ...(s.conversationStars[key]
        ? { conversationStars: { ...s.conversationStars, [key]: s.conversationStars[key].filter((id) => id !== itemId) } }
        : {}),
      ...(conversation.kind === "feed"
        ? { feed: s.feed.map((post) => (post.id === itemId ? { ...post, starred: false } : post)) }
        : {}),
    }));
    try {
      await api.deleteStar({ conversation, itemId });
    } catch (error) {
      set((s) => {
        const nextStars = removedStar && !s.stars.some((star) => sameStar(star, conversation, itemId))
          ? [...s.stars.slice(0, removedIndex), removedStar, ...s.stars.slice(removedIndex)]
          : s.stars;
        const nextConv = prevConvIds
          ? { ...s.conversationStars, [key]: mergeStarIds(s.conversationStars[key], prevConvIds.includes(itemId) ? [itemId] : []) }
          : s.conversationStars;
        return {
          stars: nextStars,
          ...(prevConvIds ? { conversationStars: nextConv } : {}),
          ...(conversation.kind === "feed"
            ? { feed: s.feed.map((post) => (post.id === itemId ? { ...post, starred: prevFeedStarred } : post)) }
            : {}),
          notice: t("收藏操作失败：{error}", { error: errText(error) }),
        };
      });
    }
    return;
  }

  set((s) => {
    const baseIds = s.conversationStars[key] ?? s.stars.filter((star) => star.conversation.kind === conversation.kind && star.conversation.id === conversation.id).map((star) => star.itemId);
    return {
      conversationStars: { ...s.conversationStars, [key]: mergeStarIds(baseIds, [itemId]) },
      ...(conversation.kind === "feed"
        ? { feed: s.feed.map((post) => (post.id === itemId ? { ...post, starred: true } : post)) }
        : {}),
    };
  });
  try {
    const res = await api.addStar({ conversation, itemId });
    const created = res?.star;
    set((s) => ({
      ...(s.starsLoaded && created?.itemId
        ? { stars: [created, ...s.stars.filter((star) => !sameStar(star, conversation, itemId))] }
        : {}),
    }));
    if (state.page === "stars" && !created?.itemId) await loadStars();
  } catch (error) {
    set((s) => {
      const nextConv = { ...s.conversationStars };
      if (!hadConvKey && !(prevConvIds?.length)) {
        const current = nextConv[key]?.filter((id) => id !== itemId);
        if (current?.length) nextConv[key] = current;
        else delete nextConv[key];
      } else if (nextConv[key] && !prevConvIds?.includes(itemId)) {
        nextConv[key] = nextConv[key].filter((id) => id !== itemId);
      }
      return {
        conversationStars: nextConv,
        ...(conversation.kind === "feed"
          ? { feed: s.feed.map((post) => (post.id === itemId ? { ...post, starred: prevFeedStarred } : post)) }
          : {}),
        notice: t("收藏操作失败：{error}", { error: errText(error) }),
      };
    });
  }
}

export function searchHistory(query: string) { return api.searchHistory(query); }

export function openStars() { set({ page: "stars", panelStack: [], sheet: false, scrollTarget: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null }); void loadStars(); }

/* ---------------- 应用 ---------------- */

/** 最近一次探测：ok 是应用地址能不能连上，error 是探不通的原因（照实写，不猜）。 */
export type AppsProbe = { ok: boolean; at: string; error?: string };
/** 一个应用的访问密钥和带密钥的链接（GET /api/apps/:id/key）：只存在 store 里给应用页用，不进别的地方。 */
export type AppKeyInfo = { id: string; key: string; url?: string };

let feedSeq = 0;
let feedInFlight: Promise<void> | null = null;

/** 首页的动态。拉不到不藏起来：把原因放在动态页那一块，不用空列表冒充没有内容。带序号防乱序覆盖。 */
export async function loadFeed() {
  const seq = ++feedSeq;
  set((s) => ({ feedLoading: !s.feedLoaded, feedError: null }));
  const work = (async () => {
    try {
      const { posts } = await api.feed();
      if (seq !== feedSeq) return;
      set({
        feed: posts,
        feedLoaded: true,
        feedLoading: false,
        feedError: null,
        feedUnreadCount: posts.filter((post) => post.unread).length,
      });
    } catch (error) {
      if (seq !== feedSeq) return;
      set({ feedLoading: false, feedError: errText(error) });
    }
  })();
  feedInFlight = work;
  void work.finally(() => { if (feedInFlight === work) feedInFlight = null; });
  return work;
}

/** 闲时首页按需轻量拉一次动态：复用 state.feed，冷启动没开过动态页也能看到；不轮询、不重复拉、出错后不死循环。 */
export function ensureHomeFeed(): void {
  if (state.phase !== "ready") return;
  if (state.feedLoaded || state.feedLoading || state.feedError || feedInFlight) return;
  if (!feedSettings(state.settings?.settings?.general ?? {}).enabled) return;
  void loadFeed();
}

/** 动态页和右栏共用的只读关注清单。 */
/** 关注清单进页才拉（票 386）；助手信息、关注页、后台功能设置也要用，没拉过就拉一次。 */
export function ensureFeedWatch(): void {
  if (!state.feedWatch && !state.feedWatchLoading) void loadFeedWatch();
}

let feedWatchSeq = 0;
let feedWatchWrite: Promise<void> = Promise.resolve();

function queueFeedWatchWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = feedWatchWrite.then(fn, fn);
  feedWatchWrite = run.then(() => undefined, () => undefined);
  return run;
}

function removeWatchItemFromView(view: FeedWatchView, assistantId: string, itemId: string): FeedWatchView {
  return {
    groups: view.groups
      .map((group) => group.assistantId === assistantId ? { ...group, items: group.items.filter((entry) => entry.id !== itemId) } : group)
      .filter((group) => group.items.length > 0),
  };
}

function insertWatchItemAt(
  view: FeedWatchView,
  assistantId: string,
  assistantName: string,
  groupIndex: number,
  itemIndex: number,
  item: FeedWatchItem,
): FeedWatchView {
  const groups = view.groups.map((group) => ({ ...group, items: [...group.items] }));
  const existingIndex = groups.findIndex((group) => group.assistantId === assistantId);
  if (existingIndex >= 0) {
    const group = groups[existingIndex]!;
    if (!group.items.some((entry) => entry.id === item.id)) {
      group.items = insertAt(group.items, itemIndex, item);
    }
    return { groups };
  }
  return {
    groups: insertAt(groups, groupIndex, { assistantId, assistantName, items: [item] }),
  };
}

export async function loadFeedWatch(): Promise<{ ok: true; view: FeedWatchView } | { ok: false; error: string }> {
  const seq = ++feedWatchSeq;
  set((s) => ({ feedWatchLoading: s.feedWatch === null, feedWatchError: null }));
  try {
    const view = await api.feedWatch();
    if (seq === feedWatchSeq) set({ feedWatch: view, feedWatchLoading: false, feedWatchError: null });
    return { ok: true, view };
  } catch (error) {
    const message = errText(error);
    if (seq === feedWatchSeq) set({ feedWatchLoading: false, feedWatchError: message });
    return { ok: false, error: message };
  }
}

function mergeWatchOrder(existing: string[] | undefined, activeIds: string[]): string[] {
  const order = existing ? [...existing] : [];
  for (const id of activeIds) {
    if (!order.includes(id)) order.push(id);
  }
  return order;
}

function activeInsertIndex(activeIds: string[], order: string[], targetId: string, fallbackIndex: number): number {
  const targetPos = order.indexOf(targetId);
  if (targetPos < 0) return fallbackIndex;
  const before = new Set(order.slice(0, targetPos));
  let idx = 0;
  for (const id of activeIds) {
    if (before.has(id)) idx += 1;
  }
  return idx;
}

function pruneWatchOrder(
  orderMap: Record<string, string[]>,
  unwatched: UnwatchedFeedEntry[],
  assistantId: string,
): Record<string, string[]> {
  if (unwatched.some((entry) => entry.assistantId === assistantId)) return orderMap;
  if (!(assistantId in orderMap)) return orderMap;
  const next = { ...orderMap };
  delete next[assistantId];
  return next;
}

export function dismissUnwatchedFeed(assistantId: string, itemId: string): void {
  const key = `${assistantId}:${itemId}`;
  set((s) => {
    const unwatchedFeedItems = s.unwatchedFeedItems.filter((entry) => entry.key !== key);
    return {
      unwatchedFeedItems,
      feedWatchOrder: pruneWatchOrder(s.feedWatchOrder, unwatchedFeedItems, assistantId),
    };
  });
}

export async function restoreUnwatchedFeedEntry(assistantId: string, itemId: string): Promise<boolean> {
  const key = `${assistantId}:${itemId}`;
  const entry = state.unwatchedFeedItems.find((x) => x.key === key);
  if (!entry) return false;
  const seq = ++feedWatchSeq;
  const order = state.feedWatchOrder[assistantId] ?? [...entry.beforeIds, entry.item.id];
  const currentGroup = state.feedWatch?.groups.find((g) => g.assistantId === assistantId);
  const insertIdx = currentGroup
    ? activeInsertIndex(currentGroup.items.map((x) => x.id), order, entry.item.id, entry.itemIndex)
    : entry.itemIndex;
  set((s) => {
    const unwatchedFeedItems = s.unwatchedFeedItems.filter((x) => x.key !== key);
    return {
      unwatchedFeedItems,
      feedWatchOrder: pruneWatchOrder(s.feedWatchOrder, unwatchedFeedItems, assistantId),
      ...(s.feedWatch
        ? { feedWatch: insertWatchItemAt(s.feedWatch, assistantId, entry.assistantName, entry.groupIndex, insertIdx, entry.item), feedWatchError: null }
        : {}),
    };
  });
  try {
    const view = await queueFeedWatchWrite(() => api.restoreWatchFeed(assistantId, entry.item.id));
    if (seq === feedWatchSeq) set({ feedWatch: view, feedWatchError: null });
    return true;
  } catch (error) {
    set((s) => ({
      unwatchedFeedItems: s.unwatchedFeedItems.some((x) => x.key === key) ? s.unwatchedFeedItems : [...s.unwatchedFeedItems, entry],
      feedWatchOrder: { ...s.feedWatchOrder, [assistantId]: order },
      ...(s.feedWatch ? { feedWatch: removeWatchItemFromView(s.feedWatch, assistantId, entry.item.id) } : {}),
    }));
    setNotice(t("恢复失败：{error}", { error: errText(error) }));
    return false;
  }
}

/** 恢复暂停的关注项，以服务端返回的清单更新界面。 */
export async function resumeWatchFeed(assistantId: string, itemId: string): Promise<void> {
  const seq = ++feedWatchSeq;
  try {
    const view = await queueFeedWatchWrite(() => api.resumeWatchFeed(assistantId, itemId));
    if (seq === feedWatchSeq) set({ feedWatch: view, feedWatchError: null });
  } catch (error) {
    setNotice(t("恢复关注失败：{error}", { error: errText(error) }));
  }
}

/** 立刻取消关注某一项，并在原位持久保留恢复入口（含目标名与原巡查状态，可显式收起），不自动超时消失。 */
export async function unwatchFeed(assistantId: string, itemId: string): Promise<boolean> {
  const current = state.feedWatch;
  if (!current) return false;
  const groupIndex = current.groups.findIndex((group) => group.assistantId === assistantId);
  if (groupIndex < 0) return false;
  const group = current.groups[groupIndex]!;
  const itemIndex = group.items.findIndex((item) => item.id === itemId);
  if (itemIndex < 0) return false;
  const removed = group.items[itemIndex]!;
  const key = `${assistantId}:${itemId}`;
  const order = mergeWatchOrder(state.feedWatchOrder[assistantId], group.items.map((x) => x.id));
  const orderIndex = order.indexOf(itemId);
  const entry: UnwatchedFeedEntry = {
    key,
    assistantId,
    assistantName: group.assistantName,
    groupIndex,
    itemIndex: orderIndex >= 0 ? orderIndex : itemIndex,
    beforeIds: orderIndex >= 0 ? order.slice(0, orderIndex) : group.items.slice(0, itemIndex).map((x) => x.id),
    item: removed,
  };
  const seq = ++feedWatchSeq;
  set((s) => ({
    feedWatch: removeWatchItemFromView(current, assistantId, itemId),
    feedWatchError: null,
    unwatchedFeedItems: [...s.unwatchedFeedItems.filter((x) => x.key !== key), entry],
    feedWatchOrder: { ...s.feedWatchOrder, [assistantId]: order },
  }));
  try {
    const view = await queueFeedWatchWrite(() => api.unwatchFeed(assistantId, itemId));
    if (seq === feedWatchSeq) set({ feedWatch: view, feedWatchError: null });
    return true;
  } catch (error) {
    set((s) => {
      const stillPending = s.unwatchedFeedItems.some((x) => x.key === key);
      if (!stillPending) return {};
      const unwatchedFeedItems = s.unwatchedFeedItems.filter((x) => x.key !== key);
      const grp = s.feedWatch?.groups.find((g) => g.assistantId === assistantId);
      const idx = grp ? activeInsertIndex(grp.items.map((x) => x.id), order, itemId, itemIndex) : itemIndex;
      return {
        unwatchedFeedItems,
        feedWatchOrder: pruneWatchOrder(s.feedWatchOrder, unwatchedFeedItems, assistantId),
        ...(s.feedWatch ? { feedWatch: insertWatchItemAt(s.feedWatch, assistantId, group.assistantName, groupIndex, idx, removed) } : {}),
      };
    });
    setNotice(t("取消关注失败：{error}", { error: errText(error) }));
    return false;
  }
}

/** 标「不感兴趣」或撤销：先改本地，服务端回什么再对齐。 */
export async function reactFeed(id: string, reaction: NonNullable<FeedPost["reaction"]> | null) {
  set((s) => ({ feed: s.feed.map((post) => post.id === id ? { ...post, ...(reaction ? { reaction } : { reaction: undefined }) } : post) }));
  try { const { post } = await api.feedReaction(id, reaction); set((s) => ({ feed: s.feed.map((item) => item.id === id ? post : item) })); }
  catch (error) { set({ notice: t("动态操作失败：{error}", { error: errText(error) }) }); void loadFeed(); }
}

/** 看过这条：去掉未读点。点「聊聊」时也记一笔，下一轮知道这条被拿去聊过。 */
export async function seenFeed(id: string, chat = false) {
  set((s) => {
    const wasUnread = s.feed.some((post) => post.id === id && post.unread);
    return {
      feed: s.feed.map((post) => post.id === id ? { ...post, unread: false } : post),
      ...(wasUnread ? { feedUnreadCount: Math.max(0, s.feedUnreadCount - 1) } : {}),
    };
  });
  try { await api.feedSeen(id, chat); }
  catch { /* 看过没记上不影响看，下次滚动还会再试 */ }
}

/** 收藏一条动态：复用收藏，会话 kind 是 feed、id 是发这条的助手，只改本地这一条不重拉整页。 */
export async function starFeed(post: FeedPost) {
  await toggleStar({ kind: "feed", id: post.assistantId }, post.id, Boolean(post.starred));
}

/** 聊聊：打开发这条的助手的对话，把动态作为引用放进输入框，不直接发。 */
export async function chatFeed(post: FeedPost) {
  await select(post.assistantId);
  setQuote({ itemId: post.id, text: post.text.replace(/\s+/g, " ").slice(0, 60) });
  focusComposer();
  void seenFeed(post.id, true);
}

const CLEAR_APP_STATE = {
  openAppId: null,
  appReturn: null,
  appReturnSheet: false,
  appFromTab: false,
  appLog: null,
  appStats: null,
  appConfig: null,
  appConfigError: null,
  appKey: null,
} as const;

const CLEAR_FEED_STATE = {
  feedWatchOpen: false,
  feedFromTab: false,
  feedFocusId: null,
} as const;

let appsLoaded = false;
let appsListScroll = 0;
export function getAppsListScroll(): number { return appsListScroll; }
export function setAppsListScroll(top: number) { appsListScroll = top; }

export async function loadApps() {
  set((s) => ({ appsLoading: !s.appsLoaded, appsError: null }));
  try {
    const { apps } = await api.apps();
    appsLoaded = true;
    set({ apps, appsLoaded: true, appsLoading: false, appsError: null });
    if (state.page === "apps" && state.openAppId && !apps.some((entry) => entry.id === state.openAppId)) {
      closeApp();
    }
  }
  catch (error) { set({ appsLoading: false, appsError: errText(error) }); }
}

/** 设置 → 应用：现在的方式、端口、对外地址。改在启动配置里改，这里只读。 */
// ---------- 入站 Webhook：设置页上的读取、新建、改、删、换密钥、试跑都走这里 ----------

export async function loadWebhooks(): Promise<WebhooksView> {
  return api.webhooks();
}

export async function createWebhook(body: WebhookInput): Promise<WebhookCredential> {
  return api.createWebhook(body);
}

export async function patchWebhook(id: string, patch: WebhookPatch): Promise<{ webhook: WebhookView; credential?: WebhookCredential }> {
  return api.patchWebhook(id, patch);
}

export async function deleteWebhook(id: string): Promise<void> {
  await api.deleteWebhook(id);
}

export async function rotateWebhookSecret(id: string): Promise<WebhookCredential> {
  return api.rotateWebhookSecret(id);
}

export async function testWebhook(id: string): Promise<{ receipt?: WebhookReceipt; runId?: string }> {
  return api.testWebhook(id);
}

export async function patchWebhookAssistantLimit(assistantId: string, maxPendingRuns: number | null): Promise<AssistantWebhookLimitResult> {
  return api.patchWebhookAssistantLimit(assistantId, maxPendingRuns);
}

// ---------- 聊天渠道：设置页与各对话右栏共用同一份 channels 视图 ----------

export async function loadComputers(): Promise<void> {
  const { computers, missingFolders } = await api.computers();
  set({ computers, missingFolders });
}
export const pairComputer = (address?: string) => api.pairComputer(address);
export const patchComputer = (id: string, body: { name?: string; assistants?: string[] | null }) => api.patchComputer(id, body).then(loadComputers);
/** 工作目录变了，助手、群、话题要重新拉 */
export const adoptFolders = async (id: string): Promise<AdoptedFolders> => { const result = await api.adoptFolders(id); await Promise.all([loadComputers(), loadBootstrap()]); return result; };
export const deleteComputer = (id: string) => api.deleteComputer(id).then(loadComputers);
export const loadRemoteAccess = (): Promise<RemoteAccessView> => api.remoteAccess();
export const setRemoteAccess = (mode: RemoteAccessMode): Promise<RemoteAccessView> => api.setRemoteAccess(mode);

export async function loadChannels(): Promise<void> {
  try {
    set({ channels: await api.channels(), channelsError: null });
  } catch (error) {
    set({ channelsError: errText(error) });
  }
}

/** 改了线路以后重拉整份：接管、改绑会连带别的线路。 */
async function afterChannelChange<T>(request: Promise<T>): Promise<T> {
  const result = await request;
  await loadChannels();
  return result;
}

export const createChannel = (platform: string, values: Record<string, string>, botName?: string, card?: string) =>
  afterChannelChange(api.createChannel({ platform, values, ...(botName ? { botName } : {}), ...(card ? { card } : {}) }));
export const patchChannel = (id: string, body: { values?: Record<string, string>; disabled?: boolean; name?: string }) => afterChannelChange(api.patchChannel(id, body));
export const deleteChannel = (id: string) => afterChannelChange(api.deleteChannel(id));
export const pairChannelAgain = (id: string, reset = false) => afterChannelChange(reset ? api.clearChannelOwner(id) : api.regenerateChannelPairing(id));
export const bindChannel = (id: string, node: OwnerNodeRef | null, takeover = false) => afterChannelChange(api.bindChannel(id, { node, ...(takeover ? { takeover: true } : {}) }));

export const testChannel = (platform: string, values: Record<string, string>) => api.testChannel({ platform, values });

/** 登录走一步；登好了线路就有了。 */
async function loginStep(request: Promise<ChannelLoginResult>): Promise<ChannelLoginResult> {
  const result = await request;
  if (result.line) await loadChannels();
  return result;
}
export type ChannelLoginStart = Parameters<HobApi["startChannelLogin"]>[0];
export const startChannelLogin = (start: ChannelLoginStart) => loginStep(api.startChannelLogin(start));
export const pollChannelLogin = (sessionId: string) => loginStep(api.pollChannelLogin(sessionId));
export const submitChannelLogin = (sessionId: string, values: Record<string, string>) => loginStep(api.submitChannelLogin(sessionId, values));
export const cancelChannelLogin = (sessionId: string) => api.cancelChannelLogin(sessionId);

export async function setChannelPublicUrl(url: string): Promise<void> {
  set({ channels: await api.setChannelPublicUrl(url) });
}

export async function loadAppsSettings() {
  set((s) => ({ appsSettingsLoading: s.appsSettings === null, appsSettingsError: null }));
  try { const settings = await api.appsSettings(); set({ appsSettings: settings, appsSettingsLoading: false, appsSettingsError: null }); }
  catch (error) { set({ appsSettingsLoading: false, appsSettingsError: errText(error) }); }
}

/** 设置 → 存储空间：读取缓存的占用统计（不阻塞页面）；若尚未统计过则后台开始计算。 */
export async function loadStorage() {
  try {
    const view = await api.storage();
    set((s) => ({
      storage: {
        ...s.storage,
        stats: view.stats,
        refreshing: view.refreshing,
        cleaning: Boolean(view.stats?.cleaning),
        error: null,
      },
    }));
    if (!view.stats) void refreshStorage();
  } catch (error) {
    set((s) => ({ storage: { ...s.storage, error: errText(error) } }));
  }
}

export async function refreshStorage(): Promise<boolean> {
  set((s) => ({ storage: { ...s.storage, refreshing: true, error: null } }));
  try {
    const { stats } = await api.refreshStorage();
    set((s) => ({ storage: { ...s.storage, stats, refreshing: false, error: null } }));
    return true;
  } catch (error) {
    set((s) => ({ storage: { ...s.storage, refreshing: false, error: errText(error) } }));
    return false;
  }
}

export async function runStorageCleanup(): Promise<CleanupRunResult | null> {
  set((s) => ({ storage: { ...s.storage, cleaning: true, error: null } }));
  try {
    const { result, stats } = await api.runCleanup();
    set((s) => ({
      storage: {
        ...s.storage,
        ...(stats !== undefined ? { stats } : {}),
        cleaning: false,
        lastResult: result,
        error: null,
      },
    }));
    return result;
  } catch (error) {
    set((s) => ({ storage: { ...s.storage, cleaning: false, error: errText(error) } }));
    return null;
  }
}

const PROBE_TIMEOUT_MS = 6_000;

/**
 * 去应用地址的 /.hob/ping 探一下：探得通说明浏览器到得了应用（端口映射、反代、证书都对）。
 * 结果放进 store，应用的「打开」按钮据此换成「地址打不开」。
 */
export async function probeApps() {
  await loadAppsSettings();
  const info = state.appsSettings;
  if (!info?.probe) { set({ appsProbe: null }); return; }
  if (MOCK) {
    // 演示里 ?mock=1&appsProbe=bad 看探不通的样子
    set({ appsProbe: params.get("appsProbe") === "bad"
      ? { ok: false, at: new Date().toISOString(), error: t("连接超时（6 秒）") }
      : { ok: true, at: new Date().toISOString() } });
    return;
  }
  try {
    const response = await fetch(info.probe, { mode: "cors", cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const body = (await response.json().catch(() => null)) as { hob?: unknown } | null;
    set({ appsProbe: response.ok && body?.hob === true ? { ok: true, at: new Date().toISOString() } : { ok: false, at: new Date().toISOString(), error: t("地址回了 {status}，不是 Hob 的应用地址。", { status: response.status }) } });
  } catch (error) {
    // 浏览器只给一句 Failed to fetch：网络不通、连接被拒、跨源被拦都是这句，原因留给设置页上的那几条
    const timeout = error instanceof DOMException && error.name === "TimeoutError";
    set({ appsProbe: { ok: false, at: new Date().toISOString(), error: timeout ? t("6 秒内没有回应。") : t("请求没有成功。") } });
  }
}

export function openApps() {
  appsListScroll = 0;
  set({ page: "apps", ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null, appsFilter: null, panelStack: [], sheet: false, scrollTarget: null });
  void loadApps();
}

/** fromChat：从对话里的应用卡或右栏点进来的，返回时回到对话。 */
export function openApp(id: string, fromChat = false) {
  const fromMainChat = fromChat && state.page === "main";
  const appReturn = fromMainChat ? state.panelStack : null;
  const appReturnSheet = fromMainChat ? state.sheet : false;
  const appFromTab = !fromChat && state.page === "main" && state.mobile === "list" && isNarrow() && state.mtab === "apps";
  set({ page: "apps", openAppId: id, appReturn, appReturnSheet, appFromTab, ...CLEAR_FEED_STATE, settingsReturn: null, appLog: null, appStats: null, appConfig: null, appConfigError: null, appKey: null, panelStack: [], sheet: false, scrollTarget: null });
  if (!state.apps.length) void loadApps();
  void loadAppLog(id);
  void loadAppStats(id);
  void loadAppConfig(id);
}

/** 从打开的应用返回：从对话里进来的回到对话（右栏照原样），从手机底部应用标签进来的回标签页，否则回到列表。 */
export function closeApp() {
  const back = state.appReturn;
  if (back) {
    set({ page: "main", panelStack: back, sheet: state.appReturnSheet, ...CLEAR_APP_STATE, settingsReturn: null });
    return;
  }
  if (state.appFromTab) {
    set({ page: "main", ...CLEAR_APP_STATE, settingsReturn: null });
    return;
  }
  set({ openAppId: null, appLog: null, appStats: null, appConfig: null, appConfigError: null, appKey: null });
}

export function setAppsFilter(assistantId: string | null) {
  appsListScroll = 0;
  set({ appsFilter: assistantId });
}

export async function loadAppLog(id: string) {
  try {
    const { lines } = await api.appLog(id);
    if (state.openAppId === id) set({ appLog: lines });
  } catch (error) { set({ notice: t("获取输出失败：{error}", { error: errText(error) }) }); }
}

/** 打开的应用的访问数据：今天、7 天、30 天，最近一次访问，14 天曲线。 */
export async function loadAppStats(id: string) {
  try {
    const stats = await api.appStats(id);
    if (state.openAppId === id) set({ appStats: stats });
  } catch (error) { set({ notice: t("获取访问数据失败：{error}", { error: errText(error) }) }); }
}

/** 打开的应用的配置与自定义环境变量（不含敏感明文）。 */
export async function loadAppConfig(id: string) {
  try {
    const config = await api.appConfig(id);
    if (state.openAppId === id) set({ appConfig: config, appConfigError: null });
  } catch (error) {
    if (state.openAppId === id) set({ appConfigError: errText(error) });
  }
}

/** 保存应用声明配置与自定义环境变量；运行中默认重启并同步刷新应用状态与日志。 */
export async function saveAppConfig(id: string, body: AppConfigUpdateRequest): Promise<AppConfigUpdateResponse> {
  const res = await api.saveAppConfig(id, body);
  putApp(res.app);
  if (state.openAppId === id) set({ appConfig: res.config, appConfigError: null });
  void loadAppLog(id);
  void loadAppStats(id);
  return res;
}

function putApp(app: AppSummary) { set((s) => ({ apps: s.apps.map((entry) => (entry.id === app.id ? app : entry)) })); }

export async function controlApp(id: string, action: "start" | "stop" | "restart"): Promise<{ ok: true } | { ok: false; error: string; missing?: string[] }> {
  try {
    putApp((await api.controlApp(id, action)).app);
    void loadAppLog(id);
    void loadAppStats(id);
    return { ok: true };
  } catch (error) {
    const msg = errText(error);
    const missing = error instanceof ApiError && Array.isArray(error.body?.missing)
      ? error.body.missing.filter((k): k is string => typeof k === "string")
      : undefined;
    set({ notice: t("操作失败：{error}", { error: msg }) });
    return { ok: false, error: msg, ...(missing?.length ? { missing } : {}) };
  }
}

export async function setAppAccess(id: string, access: AppAccess) {
  try {
    putApp((await api.setAppAccess(id, access)).app);
    if (access === "key") void loadAppKey(id);
    else set({ appKey: null });
  } catch (error) { set({ notice: t("修改访问权限失败：{error}", { error: errText(error) }) }); }
}

export async function loadAppKey(id: string) {
  try { const info = await api.appKey(id); if (state.openAppId === id) set({ appKey: { id, ...info } }); }
  catch (error) { set({ notice: t("获取访问密钥失败：{error}", { error: errText(error) }) }); }
}

/** 换一个访问密钥：旧链接和凭旧密钥进来的人全部失效，调用前先问过用户。 */
export async function resetAppKey(id: string) {
  try { const info = await api.resetAppKey(id); if (state.openAppId === id) set({ appKey: { id, ...info } }); }
  catch (error) { set({ notice: t("更换访问密钥失败：{error}", { error: errText(error) }) }); }
}

export async function setAppAutostart(id: string, on: boolean) {
  try { putApp((await api.setAppAutostart(id, on)).app); }
  catch (error) { set({ notice: t("修改自动运行失败：{error}", { error: errText(error) }) }); }
}

/** 换图标（应用详情里的「换图标」）：form 里 kind 是 emoji / image / default。失败时返回原因，对话框里写出来。 */
export async function setAppIcon(id: string, form: FormData): Promise<string | null> {
  try {
    putApp((await api.setAppIcon(id, form)).app);
    return null;
  } catch (error) { return errText(error); }
}

export async function deleteApp(id: string) {
  try {
    await api.deleteApp(id);
    const closing = state.openAppId === id;
    set((s) => ({ apps: s.apps.filter((entry) => entry.id !== id), appUpdates: s.appUpdates.filter((u) => u.id !== id) }));
    if (closing) closeApp();
  } catch (error) { set({ notice: t("删除应用失败：{error}", { error: errText(error) }) }); }
}

export async function installMarketApp(body: { appId: string; source?: string; assistantId: string; values?: Record<string, unknown>; start?: boolean; expectedVersion?: string; expectedSnapshot?: string }) {
  const res = await api.installMarketApp(body);
  set((s) => ({
    apps: [...s.apps.filter((entry) => entry.id !== res.app.id), res.app],
  }));
  return res;
}

export async function updateMarketApp(id: string, body?: { confirmOverwrite?: boolean; values?: Record<string, unknown>; expectedVersion?: string; expectedSnapshot?: string }) {
  const res = await api.updateMarketApp(id, body);
  putApp(res.app);
  set((s) => ({ appUpdates: s.appUpdates.filter((u) => u.id !== id) }));
  void loadAppLog(id);
  void loadAppStats(id);
  void loadAppConfig(id);
  return res.app;
}

export async function rollbackMarketApp(id: string) {
  const res = await api.rollbackMarketApp(id);
  putApp(res.app);
  void loadAppLog(id);
  void loadAppStats(id);
  void loadAppConfig(id);
  return res.app;
}

export async function publishApp(id: string, body: { sourceId: string; note?: string }) {
  const { job } = await api.publishApp(id, body);
  set((s) => ({
    jobs: { ...s.jobs, [job.id]: job },
    page: "main",
    openAppId: null,
    appLog: null,
    appStats: null,
    appConfig: null,
    appConfigError: null,
    appKey: null,
  }));
  if (job.groupId && state.groups.some((group) => group.id === job.groupId)) {
    await selectGroup(job.groupId, true, true, true);
  } else if (job.topicId && state.assistantTopics.some((topic) => topic.id === job.topicId)) {
    await openAssistantTopic(job.assistantId, job.topicId, true, true);
  } else if (state.assistants.some((assistant) => assistant.id === job.assistantId)) {
    await select(job.assistantId, true, true, true);
  }
  openJob(job.id);
  return job;
}

/** 「在对话里查看」：回到创建它的那个会话里启动它的那条消息（群里的去群，话题里的去话题）；没有那条就打开负责的助手。 */
export async function showAppInChat(app: AppSummary) {
  set({ page: "main", ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null });
  const where: ConversationRef = app.place?.groupId
    ? { kind: "group", id: app.place.groupId }
    : app.place?.topicId ? { kind: "topic", id: app.place.topicId } : { kind: "assistant", id: app.assistantId };
  if (app.itemId) await jumpToHistory(where, app.itemId);
  else openAssistant(app.assistantId);
}

export async function jumpToHistory(conversation: ConversationRef, itemId: string) {
  const topic = conversation.kind === "topic"
    ? state.assistantTopics.find((item) => item.id === conversation.id)
    : undefined;
  if (
    (conversation.kind === "assistant" && !state.assistants.some((a) => a.id === conversation.id)) ||
    (conversation.kind === "group" && !state.groups.some((g) => g.id === conversation.id)) ||
    (conversation.kind === "topic" && (!topic || !state.assistants.some((a) => a.id === topic.assistantId)))
  ) {
    set({ notice: t("原消息已不在") });
    return;
  }
  const target: JumpTargetConversation = conversation.kind === "group"
    ? { kind: "group", groupId: conversation.id, matches: (item) => item.id === itemId }
    : conversation.kind === "topic"
      ? { kind: "assistant", assistantId: topic!.assistantId, topicId: topic!.id, matches: (item) => item.id === itemId }
      : { kind: "assistant", assistantId: conversation.id, matches: (item) => item.id === itemId };
  await jumpToConversationTarget({
    conversation: target,
    itemId,
    notFound: t("原消息已不在"),
    errorPrefix: (error) => t("无法定位对话消息：{error}", { error }),
  });
}

export async function jumpToCurrentItem(itemId: string) {
  const conversation: JumpTargetConversation | null = state.gsel
    ? { kind: "group", groupId: state.gsel, matches: (item) => item.id === itemId }
    : state.sel
      ? { kind: "assistant", assistantId: state.sel, topicId: state.tsel, matches: (item) => item.id === itemId }
      : null;
  if (!conversation) return;
  await jumpToConversationTarget({
    conversation,
    itemId,
    notFound: t("未找到对应的对话消息"),
    errorPrefix: (error) => t("无法定位对话消息：{error}", { error }),
    clearPanels: false,
  });
}

export function openPlugins(pluginId: string | null = null, pluginPage: PluginPage = "installed") {
  // 自带密码库已移到「设置 → 密码」，旧入口直接跳转过去
  if (pluginId === "vault") {
    openSettingsSection("passwords");
    return;
  }
  set({ page: "plugins", pluginId, pluginPage: pluginId ? "installed" : pluginPage, panelStack: [], sheet: false, scrollTarget: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null });
}
export function closePlugins() { goHome(); }
export function openKnowledge() {
  set({ page: "knowledge", panelStack: [], sheet: false, scrollTarget: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null });
  void loadKnowledge();
}
export function closeKnowledge() { goHome(); }
export async function jumpToItem(assistantId: string, itemId: string) {
  await jumpToConversationTarget({
    conversation: { kind: "assistant", assistantId, matches: (item) => item.id === itemId },
    itemId,
    notFound: t("未找到对应的对话消息"),
    errorPrefix: (error) => t("无法定位对话消息：{error}", { error }),
  });
}

function captureSettingsOrigin(): State["settingsOrigin"] {
  if (state.page === "settings") return state.settingsOrigin;
  if (state.page === "main") {
    if (state.sel || state.gsel) return { kind: "chat" };
    return { kind: "home" };
  }
  return { kind: "page", page: state.page };
}

export function openSettings() {
  const settingsOrigin = captureSettingsOrigin();
  set({ page: "settings", section: null, sub: null, settingsAnchor: null, sheet: false, panelStack: [], scrollTarget: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null, settingsOrigin });
}

/** 从首页或对话报错直接打开「添加服务商」表单。 */
export function openAddProvider() {
  const settingsOrigin = captureSettingsOrigin();
  set({
    page: "settings",
    section: "providers",
    sub: { kind: "addProvider", title: t("添加服务商") },
    settingsAnchor: null,
    sheet: false,
    panelStack: [],
    scrollTarget: null,
    ...CLEAR_APP_STATE,
    ...CLEAR_FEED_STATE,
    settingsReturn: null,
    settingsOrigin,
  });
}

/** 配好第一个可用模型后直接回到来之前的页面（首页或对话）。 */
export function finishFirstModelSetup() {
  const origin = state.settingsOrigin;
  if (origin?.kind === "chat" && (state.sel || state.gsel)) {
    set({ page: "main", section: null, sub: null, settingsAnchor: null, settingsReturn: null, settingsOrigin: null });
    return;
  }
  if (origin?.kind === "page") {
    set({ page: origin.page, section: null, sub: null, settingsAnchor: null, settingsReturn: null, settingsOrigin: null });
    return;
  }
  goHome();
  if (isNarrow()) set({ mtab: "home" });
}

/** 从别的页跳到设置里的某一页（比如应用地址打不开时去设置 → 应用）。 */
export function openSettingsSection(section: SettingsSection) {
  const settingsOrigin = captureSettingsOrigin();
  const settingsReturn = state.page === "apps"
    ? { openAppId: state.openAppId, appReturn: state.appReturn, appReturnSheet: state.appReturnSheet, appFromTab: state.appFromTab }
    : null;
  set({ page: "settings", section, sub: null, settingsAnchor: null, sheet: false, panelStack: [], scrollTarget: null, ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn, settingsOrigin });
}

export function closeSettings() {
  goHome();
}

/** 桌面点了左导航 / 手机点了列表里的一项；若是从应用页跳进来的子页，点返回或侧滑回到应用页。 */
export function setSection(section: SettingsSection | null) {
  if (section === null && state.settingsReturn) {
    const back = state.settingsReturn;
    if (!back.openAppId && back.appReturn) {
      set({ page: "main", section: null, sub: null, settingsReturn: null, panelStack: back.appReturn, sheet: back.appReturnSheet, ...CLEAR_APP_STATE });
    } else if (!back.openAppId && back.appFromTab) {
      set({ page: "main", section: null, sub: null, settingsReturn: null, ...CLEAR_APP_STATE });
    } else {
      set({
        page: "apps",
        section: null,
        sub: null,
        settingsReturn: null,
        openAppId: back.openAppId,
        appReturn: back.appReturn,
        appReturnSheet: back.appReturnSheet,
        appFromTab: back.appFromTab,
      });
      if (back.openAppId) {
        void loadAppLog(back.openAppId);
        void loadAppStats(back.openAppId);
        void loadAppConfig(back.openAppId);
      }
    }
    return;
  }
  set({ section, sub: null, settingsAnchor: null, settingsReturn: null });
}

export function clearSettingsAnchor() {
  if (state.settingsAnchor !== null) set({ settingsAnchor: null });
}

export function openSub(sub: SettingsSub) {
  set({ sub });
}

/** 从画廊进某个系列的详情页：外观分栏下的子页，地址也跟着变（前进后退能回来）。 */
export function openAvatarSeries(id: string) {
  const sub = settingsSubOf(id);
  if (sub) set({ page: "settings", section: "appearance", sub, sheet: false, panelStack: [], ...CLEAR_APP_STATE, ...CLEAR_FEED_STATE, settingsReturn: null });
}

export function closeSub() {
  set({ sub: null });
}

/** 「退回火苗」的那句说明看过了：本地先清，服务端也记一下（刷新后不再出）。 */
export function dismissAvatarNotice() {
  set((s) => {
    const { notice: _notice, ...rest } = s.avatarGen;
    return { avatarGen: rest };
  });
  return api.avatarNoticeDismiss().catch(() => undefined);
}

export function toggleNowWide() {
  set((s) => ({ nowWide: !s.nowWide, deskTake: null }));
}

/**
 * 用户切换左栏（按钮、快捷键、命令面板）：按现在看到的切。
 * 收起记进偏好；展开时用户收起过的放开，因为摆不下才让出去的，这一阵按他的意思开着（不改偏好）。
 */
export function toggleSideCollapsed() {
  if (sideHiddenOf(state)) {
    if (state.sideCollapsed) saveUi({ sideCollapsed: false });
    set({ sideCollapsed: false, sideOverride: state.sideCrowded });
  } else {
    saveUi({ sideCollapsed: true });
    set({ sideCollapsed: true, sideOverride: false });
  }
}

/** App 照窗口大小和右栏算好的「三栏摆不下」。情况一变，用户上一次「挤着也要开」只管上一次。 */
export function setSideCrowded(crowded: boolean) {
  if (crowded === state.sideCrowded) return;
  set({ sideCrowded: crowded, sideOverride: false });
}

export function setNowWide(nowWide: boolean) {
  set({ nowWide, deskTake: null });
}

export function showNowWide() {
  set({ collapsed: false, nowWide: true, sheet: false });
}

export function collapsePanel() {
  closePanelPages();
  set({ collapsed: true, nowWide: false, sheet: false });
}

export function expandPanel() {
  set({ collapsed: false, panelStack: [] });
}

export function togglePanel() {
  if (state.collapsed) expandPanel();
  else collapsePanel();
}

export function setHomeFilter(homeFilter: State["homeFilter"]) {
  localStorage.setItem(HOME_FILTER_KEY, homeFilter);
  set({ homeFilter });
}

export function setHomeOrder(homeOrder: State["homeOrder"]) {
  localStorage.setItem(HOME_ORDER_KEY, homeOrder);
  set({ homeOrder });
}

export function setMobile(page: MobilePage) {
  set({ mobile: page, sheet: false });
}

/** 手机上从对话返回：群和开启多话题的助手先回话题列表，单聊回首页。 */
export function leaveChat() {
  const multi = Boolean(state.sel && state.assistants.find((a) => a.id === state.sel)?.topics);
  set({ mobile: state.gsel || multi ? "topics" : "list", newTopic: null, newTopicBusy: false, newTopicError: null, focusComposerNonce: 0 });
}

/** 手机上从话题列表返回首页。 */
export function leaveTopicList() {
  set({ mobile: "list", gsel: null, sel: null, tsel: null, newTopic: null, newTopicBusy: false, newTopicError: null, sideHome: true, focusComposerNonce: 0 });
}

/** 电脑竖栏「动态」：整页（像应用页那样不带对话列表）。手机上动态是底部标签里的一页，不进 page。传 focusId 时滚到对应那一条。 */
export function openFeed(focusId?: string) {
  goHome();
  const nextFocus = focusId ?? null;
  if (isNarrow()) set({ mtab: "feed", feedFocusId: nextFocus });
  else set({ page: "feed", ...CLEAR_FEED_STATE, feedFocusId: nextFocus });
  void loadFeed();
  void loadFeedWatch();
}

export function clearFeedFocus() {
  if (state.feedFocusId !== null) set({ feedFocusId: null });
}

/** 打开动态页下面的关注清单层；手机上从底部动态标签或设置进来时都标上 feedFromTab，返回回到手机动态标签页。 */
export function openFeedWatch() {
  const fromTab = isNarrow();
  goHome();
  set({
    ...(fromTab ? { mtab: "feed" as const } : {}),
    page: "feed",
    feedWatchOpen: true,
    feedFromTab: fromTab,
  });
  void loadFeed();
  void loadFeedWatch();
}

/** 从关注清单层返回动态页。 */
export function closeFeedWatch() {
  if (state.feedFromTab) {
    set({ page: "main", ...CLEAR_FEED_STATE });
    return;
  }
  set({ feedWatchOpen: false });
}

/** 手机底部标签栏切到哪一页。 */
export function setMobileTab(mtab: MobileTab) {
  set({ mtab });
  if (mtab === "apps") void loadApps();
  if (mtab === "feed") {
    void loadFeed();
    void loadFeedWatch();
  }
}

export function openSheet() {
  set({ sheet: true });
}

/**
 * 手机上从话题列表右上角的「…」打开信息：列表这一层讲的是这个群或这个助手，不是上次看过的话题。
 * 群话题退回它所属的群、清掉话题 id；右栏从根页开始。
 */
export function openGroupSheet(id: string) {
  const group = state.groups.find((g) => g.id === id);
  set({ gsel: group?.parentId ?? id, tsel: null, sheet: true, panelStack: [] });
}

export function openAssistantSheet(id: string) {
  set({ sel: id, tsel: null, sheet: true, panelStack: [] });
  if (!state.profiles[id]) void loadProfile(id);
}

export function closeSheet() {
  set({ sheet: false });
}

export function dismissNotice(id?: number) {
  if (id === undefined) {
    for (const item of state.notices) cancelNoticeTimer(item.id);
    set({ notice: null, notices: [] });
    return;
  }
  cancelNoticeTimer(id);
  const next = state.notices.filter((item) => item.id !== id);
  set({ notices: next, notice: next.at(-1)?.text ?? null });
}

export const clearNotice = dismissNotice;

/** 一次性提示（操作失败的原因等），由底部浮层显示；支持带一个操作按钮。 */
export function setNotice(text: string, action?: NoticeAction): number {
  const { notices, id } = appendNoticeEntry(state.notices, text, action);
  set({ notice: text, notices });
  return id;
}

/** 新版本已就绪：只提示，等用户点更新。 */
export function markUpdateReady() {
  set({ updateReady: true });
}

export function tick() {
  set({ tick: state.tick + 1 });
}

export function fileUrl(path: string, opts?: { inline?: boolean; truncate?: boolean; thumb?: boolean }): string {
  return api.fileUrl(path, opts);
}

export async function exportAssistantMarkdown(
  assistantId: string,
  topicId?: string,
): Promise<{ ok: true; data: ExportedMarkdown } | { ok: false; error: string }> {
  try {
    return { ok: true, data: await api.exportAssistant(assistantId, topicId) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export async function exportGroupMarkdown(
  groupId: string,
): Promise<{ ok: true; data: ExportedMarkdown } | { ok: false; error: string }> {
  try {
    return { ok: true, data: await api.exportGroup(groupId) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/* ---------------- 文件预览 ---------------- */

/** 拿一个文件的预览元数据（类型、是否文本），失败时抛 ApiError。 */
export function fetchFileMeta(path: string): Promise<FileMeta> {
  return api.fileMeta(path);
}

/** 读取工作目录的一层；错误交给目录视图就地显示。 */
export function loadJobFiles(jobId: string, path?: string): Promise<JobFilesView> {
  return api.jobFiles(jobId, path);
}

/** 打开文件预览（盖在最上层；点 esc 或背景关闭）。 */
export function openFilePreview(path: string, title?: string, location?: { find?: string; page?: number; origin?: HTMLElement }) {
  const { origin, ...position } = location ?? {};
  if (isPreviewImage(path)) return set({ viewer: collectImages(fileImage(path, title), origin, state.cards) });
  set((s) => ({ panelStack: pushPage(s.panelStack, { kind: "file", path, full: false, ...(title ? { title } : {}), ...position }) }));
}

export function openEmbeddedImage(img: HTMLImageElement) {
  const path = img.getAttribute("src");
  if (path) set({ viewer: collectImages({ path, name: img.alt || t("图片"), external: true }, img, state.cards) });
}

export function closeImageViewer() {
  set({ viewer: null });
}

export interface TextReaderState {
  kind: "user" | "assistant";
  text: string;
  mentions?: string[];
}

export function openTextReader(reader: TextReaderState) {
  set({ textReader: reader });
}

export function closeTextReader() {
  set({ textReader: null });
}

/** 桌面右栏和全宽之间切换（文件预览、任务详情）。 */
export function togglePreviewFull() {
  set((s) => {
    const top = s.panelStack.at(-1);
    return top?.kind === "file" || top?.kind === "job" || top?.kind === "turn" ? { panelStack: replacePage(s.panelStack, { ...top, full: !top.full }) } : {};
  });
}
