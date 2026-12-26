// 浏览器内的假后端：只有 URL 带 ?mock=1 时才会用它。数据照 docs/design/v2 的 6 张效果图。
import { appUrl } from "./base-url.ts";
import { mockChannels } from "./mock-channels.ts";
import { demoAddresses, demoCommandsFor, mockComputers } from "./mock-computers.ts";
import { setupCardsDemo } from "./mock-setup.ts";
import { mockMultiUser } from "./mock-multi-user.ts";
import { addRunScene, isRunScene, RUN_SCENE_UI, type RunSceneId } from "./mock-run.ts";
import { configuredBackgroundModels, mergeBackgroundModels } from "../../shared/background.ts";
import { parseComputerPlace } from "../../shared/computers.ts";
import { feedSettings } from "../../shared/feed.ts";
import { proactiveSettings } from "../../shared/proactive.ts";
import type {
  Approval,
  ApprovalQuestion,
  AppSummary,
  AppUploadPreview,
  Assistant,
  AssistantSummary,
  AssistantTopicSummary,
  AppsSettings,
  BackupArchiveInfo,
  BackupView,
  Bootstrap,
  CleanupRunResult,
  RemoteAccessMode,
  RemoteAccessView,
  StorageStats,
  AvatarGenAttempt,
  AvatarGenCheck,
  AvatarGenRun,
  AvatarGenView,
  PixelAvatarResult,
  Delegation,
  DesktopAgentActivity,
  DesktopProxyPresetView,
  DesktopScreensView,
  DesktopView,
  Draft,
  EffectiveRule,
  Face,
  Group,
  GroupDefaultModel,
  GroupItem,
  GroupItemsPage,
  GroupMemberModel,
  GroupSummary,
  HobEvent,
  HomeSuggestion,
  ImageKeyView,
  ImageSettings,
  ImageTestResult,
  InheritedGroupModel,
  Item,
  Job,
  JobFilesView,
  JobsPage,
  JobStep,
  FileMeta,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportView,
  KiokuTestResult,
  LocalMemoryMigrateResult,
  LoreTestResult,
  MemoryConfig,
  MemoryProvider,
  ModelPick,
  Profile,
  RosterEntry,
  Routine,
  RoutineRun,
  Rule,
  RuleOverrides,
  TopicConfigView,
  TopicOverrides,
  ThinkingLevelMapSetting,
  ModelsView,
  ModelThinkingView,
  ProviderImportItem,
  ProviderSettings,
  ProvidersView,
  PushSubscriptionJson,
  PushView,
  TokenPrice,
  TurnTranscript,
  UpdateCheck,
  UsageAssistant,
  UsageModelPrice,
  UsagePrices,
  UsageRange,
  UsageRow,
  UsageView,
  WorklogEntry,
  CardRecord,
} from "../../shared/types.ts";
import { sliceUsageView } from "./usage-view.ts";
import { DEFAULT_BACKUP_SETTINGS, missingBackupFields } from "../../shared/backup.ts";
import githubIcon from "./mock-plugins/github.svg?url";
import gmailIcon from "./mock-plugins/gmail.svg?url";
import emailIcon from "./mock-plugins/email.svg?url";
import cloudflareIcon from "./mock-plugins/cloudflare.svg?url";
import bitwardenIcon from "./mock-plugins/bitwarden.svg?url";
import copilotIcon from "./mock-plugins/copilot.svg?url";
import chatgptIcon from "./mock-plugins/chatgpt.svg?url";
import zcodeIcon from "./mock-plugins/zcode.svg?url";
import agyCliIcon from "./mock-plugins/agy-cli.svg?url";
import emailManifest from "./mock-plugins/email.json";
import { defaultSearch } from "../../shared/search.ts";
import { knowledgeGroup, type KnowledgeCollection, type KnowledgeEntry } from "../../shared/knowledge.ts";
import type { PasswordInput, PasswordSecret, PasswordView, PluginLoginView, PluginUpdate, PluginView } from "../../shared/types.ts";
import type { AssistantSkill } from "../../shared/skills.ts";
import { ApiError, type DesktopScreenFileEntry, type FeedPost, type HobApi, type ItemsQuery } from "./api.ts";
import type { WebhookAttempt, WebhookCredential, WebhookView } from "../../shared/webhooks.ts";

function mockSlice<T extends { id: string }>(all: T[], query?: ItemsQuery, defaultLimit = 50) {
  const opts = typeof query === "string" ? { before: query } : (query ?? {});
  const limit = opts.limit ?? defaultLimit;
  if (opts.around) {
    const idx = all.findIndex((item) => item.id === opts.around);
    if (idx !== -1) {
      const halfBefore = Math.floor((limit - 1) / 2);
      let start = Math.max(0, idx - halfBefore);
      const end = Math.min(all.length, start + limit);
      start = Math.max(0, end - limit);
      return { slice: all.slice(start, end), hasMore: start > 0, hasMoreAfter: end < all.length };
    }
    const start = Math.max(0, all.length - limit);
    return { slice: all.slice(start), hasMore: start > 0, hasMoreAfter: false };
  }
  const found = opts.before ? all.findIndex((item) => item.id === opts.before) : all.length;
  const end = found === -1 ? all.length : found;
  const start = Math.max(0, end - limit);
  return { slice: all.slice(start, end), hasMore: start > 0, hasMoreAfter: undefined as boolean | undefined };
}
import { currentLocale } from "../../shared/i18n.ts";
import { cardIsQuickChoice, cardNeedsRecord, parseReply } from "simple-intelligent-ui";
import { readGroupDefaultModel, readGroupMemberModel } from "../../shared/group-models.ts";
import { allowAlwaysRuleText, matchesRememberRule } from "../../shared/rules.ts";
import { formatConversationMarkdown, itemsToExportMessages, safeExportFilename } from "../../shared/export-markdown.ts";
import { guessModelScores } from "../../shared/model-note.ts";
import { normalizeThinkingMap, thinkingPlan } from "../../shared/thinking.ts";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import { ANIMALS_PIXEL_SERIES, contrastRatio, eyeBackgroundOf, eyeReach, isAvatarSeriesId, type AvatarCastDesign, type AvatarSeries, type GeneratedAvatarCharacter, type PixelAvatarCharacter } from "../../shared/avatar-series.ts";
import { MOCK_GEN_ART } from "./mock-avatar-gen-art.ts";
import { MOCK_MONSTER_CHARACTERS, MOCK_MONSTER_SERIES, MOCK_ROBOT_CHARACTERS, MOCK_ROBOT_SERIES } from "./mock-design-297.ts";
import { ANIMALS_CAST } from "../../shared/avatar-cast.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { DEFAULT_APP_ICON, appIconTint, isAppIconPreset, isAppIconTint } from "../../shared/app-icons.ts";
import { faceById } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import { sharedName } from "../../shared/service.ts";
import { demoMe } from "./account.ts";
import { DOC_REPORT_CARD, GALLERY, galleryRecords } from "./mock-cards-gallery.ts";
import { CARDS_V2_ENTRIES, cardsV2Records } from "./mock-cards-v2.ts";
import { CHARTS_SCENES } from "./mock-cards-charts.ts";
import { CARD_SHOWCASE_DATA, SHOWCASE_MODEL_LABELS, type ShowcaseModelKey } from "./mock-card-showcase.ts";
import { demoAppConfigs, demoAppLog, demoApps, demoComputerApps, demoAppStats, demoAppUpdates, MOCK_APPS_BASE, MOCK_APPS_PORT, MOCK_HOST, mockSubdomainUrl } from "./mock-apps.ts";

const mockUpdate: UpdateCheck = { status: "available", latest: "2.1.0" };

/** 演示里「让模型写」会给每个助手选的标志物（现编，换不同领域）；主助手没有标志物，不走这里。 */
const MOCK_LOOKS: Record<string, string> = {
  default: "小徽章",
  page: "一页纸",
  house: "小相框",
  server: "小螺丝刀",
  bird: "小望远镜",
  coin: "小算盘",
};

/**
 * 自己做的演示头像（现编）：一个举着小望远镜的（两个助手共用一个），一个手里拿着小照片的。
 * 预设头像是火苗里那三十个，在前端代码里（shared/faces.ts），不在演示数据里。
 */
const MOCK_FACES: Face[] = [
  { id: "f-scope1", name: "小望远镜", preset: false, emblem: "小望远镜", emblemBy: "user", flame: "bird", createdBy: "bird" },
  {
    id: "f-photo1",
    name: "小照片",
    preset: false,
    createdBy: "house",
    flame: {
      art: [
        "................", "................", "................", "................", "................",
        "................", "................", "................", "................",
        "..........kkkkk.", "..........kwwwk.", "..........kwrwk.", "..........kwrwk.", "..........kwwwk.", "..........kkkkk.",
        "................",
      ],
      pal: { w: "#fff3d6", r: "#ff8a00" },
      dx: 0,
    },
  },
  // 没人在用的一个：演示头像格子上的删除入口
  { id: "f-flag01", name: "小旗子", preset: false, flame: "rocket", createdBy: "hob" },
];

/**
 * 302 演示用的一套选角：原创世界「旧收音机里的小机器人」，角色、动作都是现编的，不写用户自己的环境。
 * 图用 297 那套真实生成的小机器人（像素），和这句描述、画风对得上，页面上标「演示」。
 */
const CAST_WORLD = "一群住在旧收音机里的小机器人，各有各的岗位";
const CAST_ROLES: AvatarRole[] = [
  { face: "hob", name: "铁皮队长", subject: "a rounded tin robot captain with a dented chest plate and one antenna", action: "standing straight with both hands behind its back", emblem: false },
  { face: "page", name: "纸卷打字机", subject: "a cream typewriter robot with a paper roll curling out of its back", action: "typing on tiny brass keys with a paper roll in its mouth", emblem: true },
  { face: "server", name: "机柜看门人", subject: "a tall slate server-rack robot with blinking status lights", action: "dragging a wrench that is far too big for it", emblem: true },
  { face: "f-scope1", name: "天线小哨兵", subject: "a small teal robot with a dish antenna for a head", action: "turning its dish toward a tiny floating radio wave", emblem: true },
];

/** 302 选角角色的英文名（README 英文版的全家福截图用）。 */
const CAST_ROLE_NAMES_EN = ["Tin Captain", "Paper-roll Typewriter", "Rack Keeper", "Antenna Scout"];

export type SceneId = "cards-demo" | "cards-gallery" | "cards-gallery-dark" | "cards-doc" | "cards-doc-dark" | "ask-cards-single" | "ask-cards-multi" | "ask-cards-multi-answered" | "ask-cards-job" | "ask-cards-mobile" | "ask-cards-dark" | "login-cards" | "login-cards-screens" | "desktop-delete-card" | "plugin-demo" | "tool-login-signed-out" | "tool-login-device" | "tool-login-signed-in" | "tool-login-optional" | "provider-demo" | "provider-install-progress" | "provider-install-done" | "provider-errors" | "provider-login-device" | "provider-login-web" | "provider-login-paste" | "provider-login-apikey" | "provider-login-cli" | "provider-update-confirm" | "vault" | "vault-empty" | "g-owns" | "g-owns-dark" | "topic-panel" | "readme-chat" | "readme-cards" | "readme-interactive-cards" | "readme-plugins" | "readme-desktop" | "readme-assistant" | "readme-apps" | "readme-knowledge" | "readme-profile" | "readme-group-now" | "readme-mobile-list" | "readme-mobile-chat" | "readme-mobile-todos" | "image" | "image-viewer" | "act-demo" | "act-think" | "act-tool" | "act-dark" | "act-home" | "boot" | "bubbles" | "bubbles-dark" | "code-highlight" | "code-highlight-dark" | "card-130" | "card-130-dark" | "job-after" | "job-after-dark" | "routine-check-dark" | "routine-once" | "routine-once-dark" | "routine-once-list" | "ask-rounds" | "ask-rounds-answered" | "ask-rounds-group" | "ask-rounds-dark" | "ask-rounds-mobile" | "s1" | "home-attention" | "s2" | "s3" | "s4" | "s6" | "mlist" | "mchat" | "d-running" | "d-waiting" | "d-done" | "d-dark" | "d-source" | "d-mobile" | "h-hob" | "h-dark" | "h-source" | "h-settings" | "h-mobile" | "g-chat" | "g-mention" | "g-mobile" | "g-dark" | "g-team" | "todo-chat" | "todo-topic" | "todo-job" | "topics" | "topics-plain" | "read-receipt" | "read-receipt-hub" | "read-receipt-chat" | "workspace-cwd" | "workspace-cwd-dark" | "group-reply-all" | "group-reply-all-dark" | "assistant-topics" | "assistant-topics-dark" | "assistant-topics-main" | "assistant-topics-new" | "assistant-topics-closed" | "assistant-topics-home" | "assistant-topics-rules" | "assistant-topics-models" | "assistant-topics-settings" | "assistant-topics-single-settings" | "assistant-topics-draft" | "avatar-gallery" | "avatar-gallery-dark" | "avatar-home" | "avatar-home-dark" | "avatar-group" | "avatar-group-dark" | "avatar-mobile" | "avatar-clay" | "avatar-pixel" | "avatar-nogen" | RunSceneId
  // 302：新的头像设计流程，停在第一步、看选角、定基准、全家福
  // 321：主动联系（主对话里一条主动消息、定时列表里的跟进标记）
  | "cast-new" | "cast-review" | "cast-base" | "cast-lineup"
  | "proactive" | "proactive-mobile" | "proactive-routines" | "proactive-act"
  // 337：电脑首页（输入框下面的四块），一个空状态、一个问题多到要折起来的；另补日常空闲、跨天有日程、仅动态和从忙到闲场景
  | "home-empty" | "home-asks" | "home-idle" | "home-idle-day" | "home-feed-only" | "home-one-ask"
  // 380：卡片答完、结束以后保留内容的三种状态对照（单问题卡、多问题卡、助手表单卡）
  | "cards-380-single-pending" | "cards-380-single-answered" | "cards-380-single-expired"
  | "cards-380-multi-pending" | "cards-380-multi-answered" | "cards-380-multi-expired"
  | "cards-380-form-pending" | "cards-380-form-answered" | "cards-380-form-expired"
  // 407：新语义组件卡片演示（浅色、深色、群聊头像对齐）
  | "cards-v2" | "cards-v2-dark" | "cards-v2-group" | "cards-v2-group-dark"
  // 412：回复正文里写的卡片（气泡 → 卡片 → 气泡，最后一张要用户选）；-streaming 停在写到一半
  | "inline-cards" | "inline-cards-dark" | "inline-cards-streaming"
  // 414：占比组件演示（环形、分段横条、边界情况：9+ 项、长名字、一项占 95%）
  | "share-ring" | "share-ring-dark" | "share-bar" | "share-bar-dark"
  | "share-edge-many" | "share-edge-long" | "share-edge-dominant"
  // 417：趋势、条形、时间线、关键数字的小走势线（浅色、深色、边界情况）
  | "charts-calc" | "charts-survey" | "charts-pack" | "charts-review" | "charts-ranges"
  | "charts-trend" | "charts-trend-dark" | "charts-trend-columns" | "charts-trend-columns-dark"
  | "charts-bars" | "charts-bars-dark" | "charts-timeline" | "charts-timeline-dark"
  | "charts-stat" | "charts-stat-dark" | "charts-stat-mixed"
  | "charts-edge-trend" | "charts-edge-bars" | "charts-edge-timeline"
  // 宽内容：表格、图示按内容撑开，普通卡片和文字对齐
  | "wide-cards" | "wide-cards-small"
  // 416：卡片三种状态演示（问题卡、快捷提问、活卡片）
  | "card-states" | "card-states-dark"
  | "choice-kinds" | "choice-kinds-dark"
  // 418：真实模型卡片展示集（每个模型一个对话，浅色/深色各一）
  | "card-showcase-glm" | "card-showcase-glm-dark"
  | "card-showcase-deepseek" | "card-showcase-deepseek-dark"
  | "card-showcase-gemini" | "card-showcase-gemini-dark"
  | "card-showcase-qwen" | "card-showcase-qwen-dark"
  | "app-env-demo"
  | "app-market-env-cards" | "app-market-env-cards-dark"
  // 任务卡、转交卡的各种状态放在一起
  | "job-cards"
  // 主助手帮忙接电脑（&card=user / waiting / expired / done / confirm / remove）
  | "setup-cards"
  // 466：Mermaid 图示卡片与查看器演示（浅色、深色）
  | "mermaid" | "mermaid-dark"
  | "group-delegation" | "group-delegation-dark"
  // 469：手机长按长消息（浮起滚动与全屏阅读页）
  | "long-message"
  // 468：每轮执行过程入口效果图（进行中正常、进行中无新动作、跑完对比，浅色/深色）
  | "turn-run" | "turn-run-dark" | "turn-stuck" | "turn-stuck-dark" | "turn-done" | "turn-done-dark" | "turn-think"
  // 489：上下文进度条和正在压缩的样子（主会话、任务；浅色/深色）
  | "turn-compact" | "turn-compact-dark" | "job-compact" | "job-compact-dark"
  // 473：SIU 0.4.3 混合图标名条目卡（已知、新增、别名、未知圆点占位）
  | "card-icons"
  | "channels-list" | "channels-bound" | "channels-follow" | "channels-unbound" | "channels-group" | "channels-via";

/** 每个截图场景对应的界面状态（选中哪个助手或群、右栏开什么）。 */
export const SCENE_UI: Record<
  SceneId,
  { sel: string | null; gsel?: string | null; tsel?: string | null; newTopic?: boolean; sideHome?: boolean; panel: string; collapsed: boolean; dark: boolean; mobile: "list" | "topics" | "chat"; text?: string }
> = {
  "cards-demo": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "cards-gallery": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-gallery-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "cards-v2": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-v2-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "cards-v2-group": { sel: null, gsel: "g-home", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-v2-group-dark": { sel: null, gsel: "g-home", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "inline-cards": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "inline-cards-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "inline-cards-streaming": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "share-ring": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "share-ring-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "share-bar": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "share-bar-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "share-edge-many": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "share-edge-long": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "share-edge-dominant": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "wide-cards": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "wide-cards-small": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-calc": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-survey": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-pack": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-review": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-ranges": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-trend": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-trend-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "charts-trend-columns": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-trend-columns-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "charts-bars": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-bars-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "charts-timeline": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-timeline-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "charts-stat": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-stat-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "charts-stat-mixed": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-edge-trend": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-edge-bars": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "charts-edge-timeline": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "card-states": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "choice-kinds": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "choice-kinds-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "card-states-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "card-showcase-glm": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "card-showcase-glm-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "card-showcase-deepseek": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "card-showcase-deepseek-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "card-showcase-gemini": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "card-showcase-gemini-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "card-showcase-qwen": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "card-showcase-qwen-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "cards-doc": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-doc-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "ask-cards-single": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-cards-multi": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-cards-multi-answered": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-cards-job": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-cards-mobile": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-cards-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "login-cards": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "login-cards-screens": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "desktop-delete-card": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "plugin-demo": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "tool-login-signed-out": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "tool-login-device": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "tool-login-signed-in": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "tool-login-optional": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-demo": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-install-progress": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-install-done": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-errors": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-login-device": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-login-web": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-login-paste": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-login-apikey": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-login-cli": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "provider-update-confirm": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  vault: { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "vault-empty": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "readme-chat": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-cards": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-interactive-cards": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-plugins": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "readme-desktop": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-assistant": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-apps": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "app-env-demo": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  "job-cards": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "setup-cards": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "app-market-env-cards": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "app-market-env-cards-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  mermaid: { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "mermaid-dark": { sel: "hob", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "readme-knowledge": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-profile": { sel: "page", panel: "assistant", collapsed: false, dark: false, mobile: "chat" },
  "readme-group-now": { sel: null, gsel: "t-readme", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-mobile-list": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "readme-mobile-chat": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "readme-mobile-todos": { sel: null, gsel: "t-readme", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  image: { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "image-viewer": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "act-demo": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "act-think": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "act-tool": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "act-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "act-home": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  boot: { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  bubbles: { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "bubbles-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "code-highlight": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "code-highlight-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "card-130": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "card-130-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "job-after": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "job-after-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "routine-check-dark": { sel: "hob", panel: "routine:r-pr-watch", collapsed: false, dark: true, mobile: "chat" },
  "routine-once": { sel: "hob", panel: "routine:r-pay-rent", collapsed: false, dark: false, mobile: "chat" },
  "routine-once-dark": { sel: "hob", panel: "routine:r-watch-files", collapsed: false, dark: true, mobile: "chat" },
  "routine-once-list": { sel: "hob", panel: "routines", collapsed: false, dark: false, mobile: "chat" },
  "proactive": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "proactive-mobile": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "proactive-act": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "proactive-routines": { sel: "hob", panel: "routines", collapsed: false, dark: false, mobile: "chat" },
  "ask-rounds": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-rounds-answered": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-rounds-group": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "ask-rounds-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "ask-rounds-mobile": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "home-attention": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "home-empty": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  "home-asks": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  "home-idle": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  "home-idle-day": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  "home-feed-only": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  "home-one-ask": { sel: null, sideHome: true, panel: "now", collapsed: true, dark: false, mobile: "list" },
  s1: { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "list" },
  s2: { sel: "bird", panel: "routine:r-daily", collapsed: false, dark: false, mobile: "list" },
  s3: { sel: "page", panel: "assistant", collapsed: false, dark: false, mobile: "list" },
  s4: { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "list" },
  s6: { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "list" },
  mlist: { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  mchat: { sel: "page", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "d-running": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "d-waiting": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "d-done": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "d-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "d-source": { sel: "server", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "d-mobile": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "h-hob": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "h-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "h-source": { sel: "server", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "h-settings": { sel: "server", panel: "assistant", collapsed: false, dark: false, mobile: "chat" },
  "h-mobile": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  // 群：桌面群聊、@ 点名、手机、深色、左栏展开（敏捷团队）
  "g-chat": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "g-mention": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat", text: "@" },
  "g-mobile": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "g-dark": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "g-owns-dark": { sel: null, gsel: "g-dev", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "g-owns": { sel: null, gsel: "g-dev", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "topic-panel": { sel: null, gsel: "t-p3-a", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "group-delegation": { sel: null, gsel: "t-gd-review", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "group-delegation-dark": { sel: null, gsel: "t-gd-review", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "g-team": { sel: null, gsel: "g-dev", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  // 待办：单聊里一份在做、话题里一份在做、一张带进度的任务卡
  "todo-chat": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "todo-topic": { sel: null, gsel: "t-remember", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "todo-job": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  // 话题（票 152）：一个敏捷团队群、一个家用群
  topics: { sel: null, gsel: "g-topics", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "read-receipt": { sel: null, gsel: "t-export", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "read-receipt-hub": { sel: null, gsel: "g-topics", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "read-receipt-chat": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "topics-plain": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  // 工作目录绑定演示：群绑定 / 话题跟随 / 独立话题绑定 / 助手绑定
  "workspace-cwd": { sel: null, gsel: "t-dev-cwd", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "workspace-cwd-dark": { sel: null, gsel: "t-dev-cwd", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  // 全员回应群演示（票 266）：用户没点名提问，群主回了，一个成员补充，另一个成员只挂 👀
  "group-reply-all": { sel: null, gsel: "g-advisors", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "group-reply-all-dark": { sel: null, gsel: "g-advisors", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  // 助手多话题（票 G / 票 H）：二级页 + 话题对话 / 主对话 / 新话题空白页 / 已关闭话题 / 首页汇总 / 右栏规则与模型 / 设置与草稿卡
  "assistant-topics": { sel: "planner", tsel: "tp-move", sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-dark": { sel: "planner", tsel: "tp-move", sideHome: false, panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "assistant-topics-main": { sel: "planner", tsel: null, sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-new": { sel: "planner", tsel: null, newTopic: true, sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-closed": { sel: "planner", tsel: "tp-reno", sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-home": { sel: null, sideHome: true, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "assistant-topics-rules": { sel: "planner", tsel: "tp-move", sideHome: false, panel: "topicRules", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-models": { sel: "planner", tsel: "tp-move", sideHome: false, panel: "topicModels", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-settings": { sel: "planner", tsel: null, sideHome: false, panel: "assistant", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-single-settings": { sel: "house", tsel: null, sideHome: true, panel: "assistant", collapsed: false, dark: false, mobile: "chat" },
  "assistant-topics-draft": { sel: "hob", tsel: null, sideHome: true, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  // 聊天渠道：设置页、右栏三种状态、左栏和消息上的图标（设置页再加 channelLine=<线路 id> 或 channelAdd=<平台 id>）
  "channels-list": { sel: "planner", tsel: null, sideHome: true, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "channels-bound": { sel: "planner", tsel: null, sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "channels-follow": { sel: "planner", tsel: "tp-move", sideHome: false, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "channels-unbound": { sel: "house", tsel: null, sideHome: true, panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "channels-group": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "channels-via": { sel: "planner", tsel: null, sideHome: false, panel: "now", collapsed: true, dark: false, mobile: "chat" },
  // 票 293：动物系列下的画廊、首页、群对话和手机首页
  "avatar-gallery": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "avatar-gallery-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "avatar-home": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "avatar-home-dark": { sel: null, panel: "now", collapsed: false, dark: true, mobile: "list" },
  "avatar-group": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "avatar-group-dark": { sel: null, gsel: "g-home", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "avatar-mobile": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  // 同一个主题的另外两种画风，用来看切换后的效果
  "avatar-clay": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "avatar-pixel": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  // 头像系列详情页：图像生成没配置时按钮换成说明
  "avatar-nogen": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  // 302：新的头像设计流程（表单、看选角、定基准、全家福）；手机版另截第一步和看选角
  "cast-new": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "cast-review": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "cast-base": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "cast-lineup": { sel: null, panel: "now", collapsed: false, dark: false, mobile: "list" },
  "cards-380-single-pending": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-single-answered": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-single-expired": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-multi-pending": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-multi-answered": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-multi-expired": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-form-pending": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-form-answered": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "cards-380-form-expired": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "long-message": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-run": { sel: "server", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-run-dark": { sel: "server", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "turn-stuck": { sel: "server", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-stuck-dark": { sel: "server", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "turn-done": { sel: "server", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-done-dark": { sel: "server", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "turn-think": { sel: "server", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-compact": { sel: "server", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  "turn-compact-dark": { sel: "server", panel: "now", collapsed: true, dark: true, mobile: "chat" },
  "job-compact": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "job-compact-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "card-icons": { sel: "hob", panel: "now", collapsed: true, dark: false, mobile: "chat" },
  ...RUN_SCENE_UI,
};

/** 演示模式里入站 Webhook 的样例：多个助手下的多条 Webhook + 助手总并发上限 + 最近的投递记录。 */
const mockWebhooks: WebhookView[] = [
  {
    id: "wb-demo",
    endpointId: "wh_demoShuabao",
    name: "手机脚本结束",
    assistantId: "hob",
    instruction: "读到脚本结束事件，看日志判断结果，推一条 Bark 给用户。",
    delivery: "job",
    auth: "bearer",
    enabled: true,
    eventTypes: ["script.done"],
    maxPendingRuns: 3,
    createdAt: new Date(Date.now() - 6 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
    lastReceivedAt: new Date(Date.now() - 3600_000).toISOString(),
    lastRunId: "t-demo",
    deliveryCount: 12,
    secretMasked: "whsec_••••9f21",
    endpointPath: "/api/webhooks/in/wh_demoShuabao",
    pendingRuns: 1,
  },
  {
    id: "wb-demo-router",
    endpointId: "wh_demoRouter",
    name: "路由器断线告警",
    assistantId: "hob",
    instruction: "收到断线或重连事件时在对话里记一条摘要，连续 5 分钟未恢复则提醒我。",
    delivery: "message",
    auth: "hmac",
    enabled: false,
    eventTypes: ["wan.down", "wan.up"],
    maxPendingRuns: 2,
    createdAt: new Date(Date.now() - 10 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 4 * 86400_000).toISOString(),
    lastReceivedAt: new Date(Date.now() - 18 * 3600_000).toISOString(),
    deliveryCount: 5,
    secretMasked: "whsec_••••4c80",
    endpointPath: "/api/webhooks/in/wh_demoRouter",
    pendingRuns: 0,
  },
  {
    id: "wb-demo-ci",
    endpointId: "wh_demoDeploy",
    name: "GitHub 发布构建",
    assistantId: "server",
    instruction: "检查 workflow_run 结论，失败时拉取日志定位原因并汇总。",
    delivery: "job",
    auth: "hmac",
    enabled: true,
    eventTypes: ["workflow_run"],
    payloadFilter: { action: "completed", "workflow_run.conclusion": "failure" },
    maxPendingRuns: 4,
    createdAt: new Date(Date.now() - 14 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 86400_000).toISOString(),
    lastReceivedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    lastRunId: "t-deploy-9",
    deliveryCount: 28,
    secretMasked: "whsec_••••7a13",
    endpointPath: "/api/webhooks/in/wh_demoDeploy",
    pendingRuns: 1,
  },
  {
    id: "wb-demo-disk",
    endpointId: "wh_demoDisk",
    name: "磁盘空间告警",
    assistantId: "server",
    instruction: "收到超过 85% 告警时检查大日志文件，给出清理建议。",
    delivery: "job",
    auth: "bearer",
    enabled: true,
    eventTypes: ["disk.warn"],
    maxPendingRuns: 2,
    createdAt: new Date(Date.now() - 9 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
    lastReceivedAt: new Date(Date.now() - 9 * 3600_000).toISOString(),
    deliveryCount: 7,
    secretMasked: "whsec_••••b205",
    endpointPath: "/api/webhooks/in/wh_demoDisk",
    pendingRuns: 0,
  },
  {
    id: "wb-demo-nas",
    endpointId: "wh_demoNas",
    name: "NAS 备份完成通知",
    assistantId: "house",
    instruction: "核对备份文件数与耗时，有失败文件时重点标出。",
    delivery: "message",
    auth: "bearer",
    enabled: true,
    eventTypes: ["backup.finished"],
    maxPendingRuns: 3,
    createdAt: new Date(Date.now() - 12 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 86400_000).toISOString(),
    lastReceivedAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
    deliveryCount: 19,
    secretMasked: "whsec_••••d61e",
    endpointPath: "/api/webhooks/in/wh_demoNas",
    pendingRuns: 0,
  },
];

const mockWebhookAssistantLimits: Record<string, number> = {
  server: 5,
};

const mockWebhookAttempts: WebhookAttempt[] = [
  { id: "wa-4", webhookId: "wb-demo-ci", at: new Date(Date.now() - 45 * 60_000).toISOString(), outcome: "accepted", status: 202, eventName: "workflow_run", deliveryId: "gh-8842", runId: "t-deploy-9", preview: '{"action":"completed","conclusion":"failure"}' },
  { id: "wa-3", webhookId: "wb-demo", at: new Date(Date.now() - 3600_000).toISOString(), outcome: "accepted", status: 202, eventName: "script.done", deliveryId: "run-0912", runId: "t-demo", preview: '{"script":"shuabao","status":"done","rows":38}' },
  { id: "wa-2", webhookId: "wb-demo-nas", at: new Date(Date.now() - 6 * 3600_000).toISOString(), outcome: "accepted", status: 202, eventName: "backup.finished", deliveryId: "nas-0412", preview: '{"added":312,"failed":0}' },
  { id: "wa-1", webhookId: "wb-demo", at: new Date(Date.now() - 26 * 3600_000).toISOString(), outcome: "ignored", status: 202, eventName: "script.started", deliveryId: "run-0911", reason: "事件类型「script.started」不在收的列表里。" },
];

/** 演示模式里新建 / 换密钥 / 切鉴权方式后的那份返回：密钥明文只在这里出现。 */
function demoCredential(webhook: WebhookView, secret: string): WebhookCredential {
  const url = `http://127.0.0.1:30148${webhook.endpointPath}`;
  const header = webhook.auth === "hmac"
    ? `-H "X-Webhook-Signature: sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac '${secret}' -r | cut -d' ' -f1)"`
    : `-H "Authorization: Bearer ${secret}"`;
  return {
    webhook: clone(webhook),
    secret,
    url,
    curl: [
      `BODY='{"event":"test","message":"hob webhook"}'`,
      `curl -X POST '${url}' \\`,
      `  ${header} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "X-Webhook-Event: test" \\`,
      `  -d "$BODY"`,
    ].join("\n"),
  };
}

const uid = (() => {
  let n = 0;
  return (p: string) => `${p}${++n}`;
})();

/** 效果图里的时间都是相对“今天”的，按天回推，截图时看到的日期才自然。 */
function at(daysAgo: number, h: number, m = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
}

function minsAgo(n: number): string {
  return new Date(Date.now() - n * 60000).toISOString();
}

function secsAgo(n: number): string {
  return new Date(Date.now() - n * 1000).toISOString();
}

/** 具体时间点的写法（设置时区里的钟点）：相对今天的那一天几点几分，形如 2026-11-08T09:00。 */
function point(daysAgo: number, h: number, m = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * 演示页把卡片上改的值存进浏览器本地（按场景和卡片分开），刷新后还在（票 420）。
 * 只给 ?mock=1 用：真后端的值存在 HOB_HOME 里。
 */
const CARD_VALUES_KEY = "hob.mock.card-values.";

function storedCardValues(scene: SceneId): Record<string, Record<string, unknown>> {
  try {
    const raw = JSON.parse(localStorage.getItem(`${CARD_VALUES_KEY}${scene}`) ?? "{}") as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, Record<string, unknown>> : {};
  } catch {
    return {};
  }
}

function storeCardValues(scene: SceneId, cardId: string, values: Record<string, unknown>) {
  const all = storedCardValues(scene);
  all[cardId] = { ...(all[cardId] ?? {}), ...clone(values) };
  try {
    localStorage.setItem(`${CARD_VALUES_KEY}${scene}`, JSON.stringify(all));
  } catch {
    // 存不下（隐私模式、配额满了）就当没存：演示页不报错
  }
}

/** 消耗页的假数据：四个模型、三个助手（一个有归档），一年的用量；工作日多、周末少，最近几个月用得更多。 */
/** 多用户里的普通用户：自己什么都没配，模型是管理员给的 */
const GIVEN = demoMe.role === "member";
/** &models=none：服务方的模型一个都用不了 */
const NO_MODELS = typeof location !== "undefined" && new URLSearchParams(location.search).get("models") === "none";
const givenModels = () => (NO_MODELS ? [] : MOCK_MODELS.models);
const given = (ref: string): string => (GIVEN ? `hob-shared/shared/${ref.split("/").at(-1)}` : ref);

const USAGE_MODELS: { id: string; provider: string; input: number; output: number; cache: number; weight: number; price: TokenPrice }[] = [
  { id: "claude-sonnet-4-5", provider: "anthropic", input: 3200, output: 350, cache: 0.68, weight: 1, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { id: "gpt-5", provider: "openai", input: 2900, output: 320, cache: 0.55, weight: 0.62, price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 } },
  { id: "deepseek-chat", provider: "deepseek", input: 2100, output: 260, cache: 0.71, weight: 0.3, price: { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 } },
  { id: "glm-4.6", provider: "zhipuai", input: 1300, output: 150, cache: 0.4, weight: 0.12, price: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 } },
];

if (GIVEN) for (const model of USAGE_MODELS) Object.assign(model, { id: `shared/${model.id}`, provider: "hob-shared" });

const USAGE_ASSISTANTS: (UsageAssistant & { weight: number; chat: number })[] = [
  { id: "hob", name: "Hob", archived: false, weight: 0.55, chat: 0.61 },
  { id: "page", name: "写稿搭子", archived: false, weight: 0.3, chat: 0.22 },
  { id: "ledger", name: "记账管家", archived: true, weight: 0.15, chat: 0.35 },
];

function mockUsageRows(timezone: string): { rows: UsageRow[]; assistants: UsageAssistant[] } {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const base = Date.parse(`${today}T00:00:00Z`);
  const days = Array.from({ length: 365 }, (_, index) => new Date(base - (364 - index) * 86_400_000).toISOString().slice(0, 10));
  let seed = 7;
  const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  const weightSum = USAGE_MODELS.reduce((sum, model) => sum + model.weight, 0);
  const rows: UsageRow[] = [];
  days.forEach((day, index) => {
    const age = days.length - 1 - index;
    const ramp = age > 300 ? 0 : age > 200 ? 0.35 : age > 90 ? 0.7 : 1;
    const weekend = ((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) >= 5;
    let total = ramp * (weekend ? 0.35 : 1) * (0.3 + rnd() * 1.1) * 520;
    if (rnd() < 0.12) total = 0;
    for (const model of USAGE_MODELS) {
      for (const assistant of USAGE_ASSISTANTS) {
        for (const source of ["chat", "job"] as const) {
          const requests = Math.round((total * model.weight * assistant.weight * (source === "chat" ? assistant.chat : 1 - assistant.chat)) / weightSum);
          if (requests <= 0) continue;
          const input = requests * model.input;
          const cacheRead = Math.round(input * model.cache);
          rows.push({
            day,
            assistantId: assistant.id,
            source,
            provider: model.provider,
            model: model.id,
            requests,
            input: input - cacheRead,
            output: Math.round(requests * model.output),
            cacheRead,
            cacheWrite: Math.round((input - cacheRead) * 0.15),
          });
        }
      }
    }
  });
  // 后台功能：最近 7 天各有几次调用，量比对话小；设置 → 后台功能每行写最近 7 天的花费，消耗页按来源分开
  const background: { source: UsageRow["source"]; assistantId: string; model: number; base: number }[] = [
    { source: "sediment", assistantId: "page", model: 0, base: 1 },
    { source: "routine", assistantId: "hob", model: 1, base: 2 },
    { source: "compaction", assistantId: "hob", model: 2, base: 1 },
    { source: "feed", assistantId: "hob", model: 0, base: 2 },
    { source: "proactive", assistantId: "hob", model: 1, base: 1 },
    { source: "follow-up", assistantId: "hob", model: 2, base: 6 },
    { source: "home", assistantId: "hob", model: 2, base: 4 },
    { source: "topic-name", assistantId: "page", model: 2, base: 1 },
    { source: "look", assistantId: "page", model: 2, base: 1 },
    { source: "avatar-cast", assistantId: "hob", model: 0, base: 1 },
  ];
  days.slice(-7).forEach((day, index) => {
    for (const item of background) {
      const model = USAGE_MODELS[item.model]!;
      const requests = item.base + (index % 3 === 0 ? 1 : 0);
      const input = requests * model.input;
      const cacheRead = Math.round(input * model.cache);
      rows.push({
        day,
        assistantId: item.assistantId,
        source: item.source,
        provider: model.provider,
        model: model.id,
        requests,
        input: input - cacheRead,
        output: Math.round(requests * model.output),
        cacheRead,
        cacheWrite: Math.round((input - cacheRead) * 0.15),
      });
    }
  });
  return { rows, assistants: USAGE_ASSISTANTS.map(({ id, name, archived }) => ({ id, name, archived })) };
}

/** 演示模式里的云桌面状态，地址栏 ?desktop=none（缺省）/ ready / deployed / failed / managed（服务器给开的，再加 desktop_state=off/open/full/full-disk），或 ?mock_desktop=multi/keep/keep-legacy/env/legacy/locale-only/proxy-only。 */
type DesktopScene = "none" | "ready" | "deployed" | "failed" | "managed";
type DesktopMockMode = "" | "multi" | "keep" | "keep-legacy" | "env" | "legacy" | "locale-only" | "proxy-only";

export function desktopMockMode(): DesktopMockMode {
  const value = new URLSearchParams(globalThis.location?.search ?? "").get("mock_desktop");
  if (value === "multi" || value === "keep" || value === "keep-legacy" || value === "env" || value === "legacy" || value === "locale-only" || value === "proxy-only") return value;
  return "";
}

export function desktopMockMulti(): boolean {
  return desktopMockMode() === "multi";
}

function desktopMockLoginScreens(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? "").get("scene") === "login-cards-screens";
}

export function desktopMockScene(): DesktopScene {
  const value = new URLSearchParams(globalThis.location?.search ?? "").get("desktop");
  if (value === "ready" || value === "deployed" || value === "failed" || value === "managed") return value;
  if (desktopMockMode() !== "" || desktopMockLoginScreens()) return "ready";
  return "none";
}

/** A shared 20-second mock operation, in desktop coordinates; no real browser input. */
export function desktopDemoFrame(elapsed: number): { step: number; typed: number; scrolled: boolean; activity: DesktopAgentActivity } {
  const ms = Math.max(0, elapsed) % 20_000;
  const starts = [0, 1_200, 4_000, 5_000, 7_000, 9_000, 10_200, 12_000, 13_000, 15_000, 16_000, 17_000, 19_000];
  const step = starts.findLastIndex((start) => ms >= start);
  const points = [{ x: 320, y: 61, action: "navigate" }, { action: "read" },
    { x: 400, y: 329, action: "click" }, { x: 680, y: 329, action: "type" },
    { x: 1110, y: 580, action: "scroll" }, { x: 100, y: 61, action: "reload" }, { action: "read" },
    { x: 930, y: 620, action: "click" }, { action: "read" },
    { x: 24, y: 61, action: "back" }, { x: 62, y: 61, action: "forward" }, { action: "read" }, {}] as const;
  return { step, typed: step < 3 ? 0 : step === 3 ? Math.min(1, (ms - 5_000) / 1_500) : 1, scrolled: step >= 4,
    activity: { active: step !== 12, at: Math.floor(elapsed / 20_000) * starts.length + step,
      screenWidth: 1280, screenHeight: 800, content: { x: 248, y: 122, width: 784, height: 580 }, ...points[step] } };
}

function desktopMockUpdate(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? "").get("mock_desktop_update") !== "0";
}
export function desktopMockKeepError(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? "").get("mock_desktop_keep_error") === "1";
}

export function desktopMockKeepDelayMs(): number {
  const raw = Number(new URLSearchParams(globalThis.location?.search ?? "").get("mock_desktop_keep_delay") ?? "0");
  return Number.isFinite(raw) && raw > 0 ? Math.min(5000, Math.floor(raw)) : 0;
}

const DESKTOP_HEALTH = {
  version: "2.0.0",
  display: { width: 1280, height: 800 },
  screens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
  maxScreens: 6,
  capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral"],
};

const MOCK_ENV_PROXY_PRESETS: DesktopProxyPresetView[] = [
  {
    id: "jp-tokyo",
    name: "日本东京节点",
    protocol: "socks5",
    host: "tokyo-gw.example.test",
    port: 1080,
    hasAuth: true,
    credentialsConfigured: true,
    defaultTimezone: "Asia/Tokyo",
    defaultLang: "ja-JP",
  },
  {
    id: "us-west-long",
    name: "美国西部俄勒冈多区域跨境验收专用出口代理网关预设节点",
    protocol: "http",
    host: "oregon-edge.example.test",
    port: 8080,
    hasAuth: true,
    credentialsConfigured: false,
  },
  {
    id: "eu-frankfurt",
    name: "法兰克福中转节点",
    protocol: "https",
    host: "fra-relay.example.test",
    port: 8443,
    hasAuth: false,
    credentialsConfigured: false,
    defaultTimezone: "Europe/Berlin",
    defaultLang: "de-DE",
  },
];

export function initialMockDesktopScreens(): DesktopScreensView {
  const scene = desktopMockScene();
  const mode = desktopMockMode();
  if (mode === "env" || mode === "legacy" || mode === "locale-only" || mode === "proxy-only") {
    const capabilities = mode === "legacy"
      ? ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files"]
      : mode === "locale-only"
        ? ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-locale"]
        : mode === "proxy-only"
          ? ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-proxy"]
          : ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-promote", "screen-files", "screen-proxy", "screen-default-proxy", "screen-locale", "screen-keep-running"];
    return {
      screens: [
        { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
        { id: "sc-eu-run", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: false, timezone: "Europe/Berlin", lang: "de-DE", proxy: { protocol: "https", host: "fra-relay.example.test", port: 8443, hasAuth: false } },
        { id: "sc-us-busy", running: true, browserRunning: true, viewers: 1, lastActiveAt: null, isolated: true, ephemeral: false, timezone: "America/New_York", lang: "en-US", proxy: { protocol: "socks5", host: "tokyo-gw.example.test", port: 1080, hasAuth: true } },
        { id: "ep-check01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: true, timezone: "America/Los_Angeles", lang: "en-US" },
      ],
      profiles: { hob: "hob", page: "page" },
      catalog: [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", proxySource: "default", proxy: { protocol: "socks5", host: "tokyo-gw.example.test", port: 1080, hasAuth: true, presetId: "jp-tokyo", presetName: "日本东京节点" } },
        {
          id: "sc-jp-idle",
          assistantId: "hob",
          kind: "named",
          name: "东京站点验收台",
          purpose: "核查日本区演示站点价格与语言展示",
          loginIsolation: "isolated",
          proxy: {
            protocol: "socks5",
            host: "tokyo-gw.example.test",
            port: 1080,
            hasAuth: true,
            presetId: "jp-tokyo",
            presetName: "日本东京节点",
          },
          timezone: "Asia/Tokyo",
          lang: "ja-JP",
          createdAt: minsAgo(180),
        },
        {
          id: "sc-eu-run",
          assistantId: "hob",
          kind: "named",
          name: "欧洲多语言超长名称测试验收长期独立工作台屏幕示例",
          purpose: "德语与欧区时区页面回归核验",
          loginIsolation: "isolated",
          proxy: {
            protocol: "https",
            host: "fra-relay.example.test",
            port: 8443,
            hasAuth: false,
            presetId: "eu-frankfurt",
            presetName: "法兰克福中转节点",
          },
          timezone: "Europe/Berlin",
          lang: "de-DE",
          createdAt: minsAgo(90),
        },
        {
          id: "sc-shared-idle",
          assistantId: "hob",
          kind: "named",
          name: "共享登录文档校验屏",
          loginIsolation: "shared",
          proxySource: "default",
          timezone: "Asia/Singapore",
          lang: "en-US",
          createdAt: minsAgo(60),
        },
        {
          id: "sc-us-busy",
          assistantId: "hob",
          kind: "named",
          name: "美东后台巡检屏",
          loginIsolation: "isolated",
          proxy: {
            protocol: "socks5",
            host: "tokyo-gw.example.test",
            port: 1080,
            hasAuth: true,
            presetId: "jp-tokyo",
            presetName: "日本东京节点",
          },
          timezone: "America/New_York",
          lang: "en-US",
          createdAt: minsAgo(45),
        },
        {
          id: "ep-check01",
          assistantId: "hob",
          kind: "ephemeral",
          name: "临时比价核验任务",
          loginIsolation: "isolated",
          proxySource: "direct",
          timezone: "America/Los_Angeles",
          lang: "en-US",
          owner: { kind: "job", jobId: "job-env-ephemeral", title: "比价页面核验" },
          createdAt: minsAgo(5),
        },
        { id: "page", assistantId: "page", kind: "primary", loginIsolation: "shared", proxySource: "default", proxy: { protocol: "socks5", host: "tokyo-gw.example.test", port: 1080, hasAuth: true, presetId: "jp-tokyo", presetName: "日本东京节点" } },
      ],
      users: {
        "sc-us-busy": [{ assistantId: "hob", place: {} }],
        "ep-check01": [{ assistantId: "hob", jobId: "job-env-ephemeral", place: {} }],
      },
      connected: scene !== "failed",
      maxScreens: 6,
      capabilities,
    };
  }
  const en = currentLocale() === "en";
  if (mode === "keep") {
    return {
      screens: [
        { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: minsAgo(2), keepRunning: false },
        { id: "sc-demo01", running: true, browserRunning: true, viewers: 0, lastActiveAt: minsAgo(1), isolated: true, ephemeral: false, keepRunning: true },
        { id: "ep-task01", running: true, browserRunning: true, viewers: 0, lastActiveAt: minsAgo(1), isolated: false, ephemeral: true, keepRunning: false },
      ],
      profiles: { hob: "hob", page: "page" },
      catalog: [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
        {
          id: "sc-demo01",
          assistantId: "hob",
          kind: "named",
          name: en ? "Staging Console" : "项目演示后台",
          purpose: en ? "Long-lived console screen with isolated sign-in" : "维护开源项目演示站点的独立后台账号",
          loginIsolation: "isolated",
          keepRunning: true,
          createdAt: minsAgo(120),
        },
        {
          id: "ep-task01",
          assistantId: "hob",
          kind: "ephemeral",
          name: en ? "Docs Audit" : "文档站核查",
          loginIsolation: "shared",
          owner: { kind: "job", jobId: "job-multi-ephemeral", title: en ? "Audit docs site" : "核查开源文档站演示页" },
          createdAt: minsAgo(3),
        },
        { id: "page", assistantId: "page", kind: "primary", loginIsolation: "shared" },
      ],
      users: {
        "ep-task01": [{ assistantId: "hob", jobId: "job-multi-ephemeral", place: {} }],
      },
      connected: scene !== "failed",
      maxScreens: 6,
      capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-promote", "screen-files", "screen-keep-running"],
    };
  }
  if (mode === "keep-legacy") {
    return {
      screens: [
        { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: minsAgo(2) },
        { id: "sc-legacy01", running: true, browserRunning: true, viewers: 0, lastActiveAt: minsAgo(5), isolated: false, ephemeral: false },
      ],
      profiles: { hob: "hob" },
      catalog: [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
        {
          id: "sc-legacy01",
          assistantId: "hob",
          kind: "named",
          name: en ? "Legacy Screen" : "旧版演示屏",
          loginIsolation: "shared",
          createdAt: minsAgo(60),
        },
      ],
      users: {},
      connected: scene !== "failed",
      maxScreens: 6,
      capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral"],
    };
  }
  if (desktopMockMulti() || desktopMockLoginScreens()) {
    return {
      screens: [
        { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
        { id: "sc-demo01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: false },
        { id: "ep-task01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: false, ephemeral: true },
      ],
      profiles: { hob: "hob", page: "page" },
      catalog: [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
        {
          id: "sc-demo01",
          assistantId: "hob",
          kind: "named",
          name: "项目演示后台",
          purpose: "维护开源项目演示站点的独立后台账号",
          loginIsolation: "isolated",
          createdAt: minsAgo(120),
        },
        {
          id: "ep-task01",
          assistantId: "hob",
          kind: "ephemeral",
          name: "文档站核查",
          loginIsolation: "shared",
          owner: { kind: "job", jobId: "job-multi-ephemeral", title: "核查开源文档站演示页" },
          createdAt: minsAgo(3),
        },
        { id: "page", assistantId: "page", kind: "primary", loginIsolation: "shared" },
      ],
      users: {
        "sc-demo01": [{ assistantId: "hob", place: {} }],
        "ep-task01": [{ assistantId: "hob", jobId: "job-multi-ephemeral", place: {} }],
      },
      connected: scene !== "failed",
      maxScreens: 6,
      capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files"],
    };
  }
  const connected = scene === "ready" || scene === "deployed";
  return {
    screens: scene === "failed" ? [] : [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
    profiles: { hob: "hob" },
    catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
    users: connected ? { hob: [{ assistantId: "hob", place: {} }] } : {},
    connected,
    maxScreens: 6,
    capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral"],
  };
}

const DESKTOP_VIEWS: Record<DesktopScene, DesktopView> = {
  none: { revision: 1, url: "", enabled: false, deployed: false, tokenConfigured: false },
  ready: { revision: 1, url: "http://127.0.0.1:30196", enabled: true, deployed: false, tokenConfigured: true, version: "1.29.0", needsUpdate: true },
  deployed: { revision: 1, url: "http://desktop:6080", enabled: true, deployed: true, tokenConfigured: true, version: "1.29.0", needsUpdate: true },
  failed: { revision: 1, url: "http://127.0.0.1:30196", enabled: true, deployed: false, tokenConfigured: true, version: "1.29.0", needsUpdate: true },
  managed: { revision: 1, url: "", enabled: true, deployed: false, tokenConfigured: true, managed: { allowed: true, open: false, starting: false, used: 0, max: 3 } },
};
const DESKTOP_STATES: Record<string, Partial<DesktopView>> = {
  off: { enabled: false },
  open: { managed: { allowed: true, open: true, used: 1, max: 3 } },
  full: { managed: { allowed: true, open: false, used: 3, max: 3 } },
  "full-disk": { managed: { allowed: true, open: false, used: 0, max: 3, reason: "服务器磁盘空间不足，写入量最大的云桌面已停止。请删除不需要的文件后继续。" } },
};

interface Db {
  assistants: AssistantSummary[];
  assistantTopics: AssistantTopicSummary[];
  groups: GroupSummary[];
  groupItems: Record<string, GroupItem[]>;
  items: Record<string, Item[]>;
  jobs: Record<string, Job>;
  /** 任务会话的上下文比例和压缩态：在跑的演示任务才有（和服务端一样，拿不到就不带） */
  jobContext: Record<string, { contextPercent?: number; compacting?: boolean }>;
  turns: Record<string, TurnTranscript>;
  /** 执行过程演示：有的任务直接给步骤（带参数、输出），没有就从活动推出来 */
  runSteps?: Record<string, JobStep[]>;
  delegations: Record<string, Delegation>;
  approvals: Record<string, Approval>;
  drafts: Record<string, Draft>;
  routines: Routine[];
  assistantSkills: Record<string, AssistantSkill[]>;
  rules: Record<string, Rule[]>;
  worklog: Record<string, WorklogEntry[]>;
  settings: Bootstrap["settings"];
  cards: Record<string, CardRecord>;
  /** 头像系列详情页的演示数据：一个生成的角色，三张进度卡（正在检查、重画一次后完成、三次都失败） */
  avatars: AvatarGenView;
  /** 自己做的头像（预设头像在前端代码里）；演示里有一个两个助手共用 */
  faces: Face[];
}

/**
 * 演示数据按界面语言出两份。只有 README 截图用到的场景有英文版：界面英文时这些场景的数据
 * 也换成英文，免得截图里一半英文一半中文。别的场景照旧只有中文数据。
 */
const ENGLISH_DEMO_SCENES: SceneId[] = ["s1", "s6", "home-empty", "home-idle", "home-idle-day", "home-feed-only", "home-one-ask", "desktop-delete-card", "readme-interactive-cards", "readme-plugins", "readme-group-now", "readme-mobile-list", "readme-mobile-chat", "readme-mobile-todos", "readme-assistant", "readme-apps", "readme-desktop", "cast-lineup", "avatar-pixel"];

function englishDemo(scene: SceneId): boolean {
  return currentLocale() === "en" && ENGLISH_DEMO_SCENES.includes(scene);
}

type Say = (zh: string, en: string) => string;

function hobTaskActivity(L: Say): Job["activity"] {
  return [
    { at: minsAgo(6), verb: "$", text: "npm run typecheck" },
    { at: minsAgo(5), verb: "读", text: "protocol/src/projection.ts" },
    { at: minsAgo(4), verb: "读", text: "client/src/runtime/store.ts" },
    { at: minsAgo(3), verb: "跑", text: L("浏览器 打开 http://localhost:3000/pricing", "open http://localhost:3000/pricing in the browser") },
    { at: minsAgo(3), verb: "跑", text: "npm test -w protocol" },
    { at: minsAgo(2), verb: "读", text: "client/src/chat/Transcript.tsx" },
    { at: minsAgo(1), verb: "读", text: "client/src/chat/ToolRow.tsx" },
  ];
}

/**
 * 头像系列详情页的演示数据：像素动物系列下两个生成好的角色和四张进度卡。
 * 原图是真实评测出的图（web/public/mock/avatar-gen/，透明背景），主体和短名照那时的写；
 * 规整后的网格在 mock-avatar-gen-art.ts（用同一套规整脚本从这些图算出来的）。
 */
function mockAvatarGen(current: string, scene: SceneId, assistants: AssistantSummary[]): AvatarGenView {
  const img = (file: string) => ({ path: `mock/avatar-gen/${file}.png`, width: 1024, height: 1024 });
  /** 一个助手在这一套里指向的头像：演示数据里的生成图都按它带上 face。 */
  const faceOf = (assistantId: string) => parseSprite(assistants.find((entry) => entry.id === assistantId)?.sprite ?? "")?.face ?? assistantId;
  /** 演示用的选角行：长什么样、动作、带不带标志物。 */
  const roleOf = (face: string, name: string, subject: string): AvatarRole => ({ face, name, subject, action: "", emblem: false });
  const passChecks = (eyeRows: string, reach: string, colors: number, box: string, ratio: string): AvatarGenCheck[] => [
    { key: "eyes", ok: true, text: `找到一对 2×2 眼睛（第 ${eyeRows} 行，深色眼睛）` },
    { key: "eyeReach", ok: true, text: `眼睛四个方向能动：${reach}` },
    { key: "colors", ok: true, text: `颜色 ${colors} 种（含描边，上限 9）` },
    { key: "frame", ok: true, text: `头的外框 ${box} 格，在圆框里` },
    { key: "contrast", ok: true, text: `浅色底、深色底上都看得清，眼睛和眼睛底色对比 ${ratio}:1` },
    { key: "format", ok: true, text: "通过系列格式校验" },
  ];
  const eyeBlocked = (dirs: string): AvatarGenCheck[] => [
    { key: "eyes", ok: true, text: "找到一对 2×2 眼睛（第 18、19 行，深色眼睛）" },
    { key: "eyeReach", ok: false, text: `眼睛能动的地方太少：${dirs}。眼睛四周要留出空白的脸，鼻子、嘴离眼睛下面至少 3 行，眼睛离描边至少 3 格` },
    { key: "colors", ok: true, text: "颜色 7 种（含描边，上限 9）" },
    { key: "frame", ok: true, text: "头的外框 33×33 格，在圆框里" },
    { key: "contrast", ok: true, text: "浅色底、深色底上都看得清，眼睛和眼睛底色对比 7.2:1" },
    { key: "format", ok: false, text: "系列格式校验不通过：眼睛能动的地方太少：只有 1 个方向能挪（至少 2 个），往左、往右、往下都不行，眼睛动画会贴到鼻子、嘴或描边；把眼睛挪到脸中间的空地，或给眼睛四周多留几格" },
  ];
  const passed = (n: number, file: string, art: PixelAvatarResult, eyeRows: string, reach: string, colors: number, box: string, ratio: string): AvatarGenAttempt => ({ n, image: img(file), result: art, checks: passChecks(eyeRows, reach, colors, box, ratio) });
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const BULL = "A muscular brown bull in a tiny whistle, pixel animal avatar";
  const BEAVER = "A small brown beaver with a tiny tool belt and wrench";
  const OWL = "A small brown owl wearing tiny round glasses, holding a little open book";
  const runs: AvatarGenRun[] = [
    // 正在生成：停在检查这一步
    {
      id: "gen-runing",
      seriesId: "animals-pixel",
      face: faceOf("house"),
      assistantId: "house",
      assistantName: "存储",
      status: "running",
      step: "check",
      role: roleOf(faceOf("house"), "灰雀", "A small gray songbird wearing tiny headphones, pixel animal avatar"),
      attempts: [{ n: 1, image: img("music-1-pass"), result: MOCK_GEN_ART.songbird }],
      startedAt: at(1),
    },
    // 第一次头贴边，第二次通过
    {
      id: "gen-done01",
      seriesId: "animals-pixel",
      face: faceOf("leaf"),
      assistantId: "leaf",
      assistantName: "健身",
      status: "done",
      role: roleOf(faceOf("leaf"), "壮牛", BULL),
      attempts: [
        { n: 1, image: img("fitness-2-pass"), result: MOCK_GEN_ART.bull, checks: passChecks("18、19", "左右 2.1/2.1 格，上下 1.24/1.24 格", 5, "32×35", "7.2").map((check) => check.key === "frame" ? { key: "frame", ok: false, text: "头贴到了图片边缘，可能被裁掉了：主体四周要留出空白的背景，头只占格子宽度的 85% 左右" } : check) },
        passed(2, "fitness-2-pass", MOCK_GEN_ART.bull, "18、19", "左右 2.1/2.1 格，上下 1.24/1.24 格", 5, "32×35", "7.2"),
      ],
      characterId: "gen-done01",
      startedAt: at(9),
      endedAt: at(6),
    },
    // 前两次眼睛被帽檐围住，第三次换了这个外观
    {
      id: "gen-switch1",
      seriesId: "animals-pixel",
      face: faceOf("coin"),
      assistantId: "coin",
      assistantName: "记账",
      status: "done",
      role: roleOf(faceOf("coin"), "工具海狸", BEAVER),
      attempts: [
        { n: 1, image: img("taxes-1-fail"), result: MOCK_GEN_ART.visorBeaver, checks: eyeBlocked("往左只能挪 0 格，往右只能挪 0 格，往下只能挪 0 格") },
        { n: 2, image: img("taxes-1-fail"), result: MOCK_GEN_ART.visorBeaver, checks: eyeBlocked("往左只能挪 0 格，往右只能挪 0 格，往下只能挪 0 格") },
        passed(3, "repair-2-pass", MOCK_GEN_ART.beaver, "18、19", "左右 1.9/1.9 格，上下 1.1/1.1 格", 6, "31×30", "6.8"),
      ],
      characterId: "gen-switch1",
      startedAt: at(22),
      endedAt: at(15),
    },
    // 前两次眼镜挡住眼睛，第三次还是戴眼镜、还画得太满
    {
      id: "gen-fail01",
      seriesId: "animals-pixel",
      face: faceOf("book"),
      assistantId: "book",
      assistantName: "读书",
      status: "failed",
      role: roleOf(faceOf("book"), "眼镜鸮", OWL),
      attempts: [
        { n: 1, image: img("translator-1-fail"), result: MOCK_GEN_ART.glassesParrot, checks: eyeBlocked("往左只能挪 0 格，往右只能挪 0 格，往上只能挪 0 格") },
        { n: 2, image: img("translator-1-fail"), result: MOCK_GEN_ART.glassesParrot, checks: eyeBlocked("往左只能挪 0 格，往右只能挪 0 格，往上只能挪 0 格") },
        { n: 3, image: img("reading-1-fail"), error: "规整后的网格 36×37 超过了 36×36：格子量错了，或者主体画得太满", checks: [{ key: "eyes", ok: false, text: "规整后的网格 36×37 超过了 36×36：格子量错了，或者主体画得太满" }] },
      ],
      error: "3 次都没通过检查：规整后的网格 36×37 超过了 36×36：格子量错了，或者主体画得太满",
      startedAt: at(40),
      endedAt: at(31),
    },
  ];
  const character = (id: string, name: string, art: PixelAvatarResult, defaultColor: PixelAvatarCharacter["defaultColor"]): PixelAvatarCharacter => ({ id, name, keywords: [], defaultColor, art: art.art, pal: art.pal, eyeBg: art.eyeBg, ...(art.eyeColor ? { eyeColor: art.eyeColor } : {}) });

  // 297：真实模型 + 真实生图跑出来的两套「自己设计」的系列（数据在 mock-design-297.ts），加一套插件装的。
  // 像素「圆脸机器人」是设计中的那套：Hob 第三次才过（前两次网格超出 36×36），健身第一次贴边、第二次通过；
  // 读书点了一次重画（正在检查），旅行重画三次没过（失败）——四个角色都是真图，名字、过程照当时的写。
  const ROBOTS: AvatarSeries = { ...MOCK_ROBOT_SERIES, characters: [] };
  const MONSTERS: AvatarSeries = { ...MOCK_MONSTER_SERIES, characters: [] };
  const forest: AvatarSeries = { ...ANIMALS_PIXEL_SERIES, id: "forest-pack/forest", name: "森林小队", style: undefined, characters: ANIMALS_PIXEL_SERIES.characters.filter((c) => ["lion", "cat", "owl", "fox", "rabbit", "bear"].includes(c.id)), origin: { source: "plugin", pluginId: "forest-pack", pluginName: "森林头像包" } };
  // 评测时是四个临时建的助手（hob / fitness / reading / travel），演示数据里对应 Hob、健身、读书、旅行助手
  const OWNER: Record<string, string> = { hob: "hob", fitness: "leaf", reading: "book", travel: "travel" };
  const robotCharacters = MOCK_ROBOT_CHARACTERS.map((entry) => ({ ...entry, face: faceOf(OWNER[(entry as { owner?: string }).owner ?? ""] ?? (entry as { owner?: string }).owner ?? "") }));
  const monsterCharacters = MOCK_MONSTER_CHARACTERS.map((entry) => ({ ...entry, face: faceOf(OWNER[(entry as { owner?: string }).owner ?? ""] ?? (entry as { owner?: string }).owner ?? "") }));
  const robotById = (owner: string) => robotCharacters.find((entry) => entry.face === faceOf(owner))!;

  /** 像素角色的出图预览（放大 12 倍的 png，演示目录里就是真实跑出来的那张）。 */
  const robotImage = (id: string) => ({ path: `mock/design-297/robot/${id}.png`, width: 432, height: 432 });
  /** 规整后的结果：直接从真实网格数据算。 */
  const robotResult = (entry: GeneratedAvatarCharacter): PixelAvatarResult => {
    const c = entry.character as PixelAvatarCharacter;
    return { kind: "pixel", art: c.art, pal: c.pal, ...(c.eyeBg ? { eyeBg: c.eyeBg } : {}), ...(c.eyeColor ? { eyeColor: c.eyeColor } : {}), ink: (ROBOTS as { ink: string }).ink };
  };
  /** 通过的检查：眼睛、四个方向能挪多少、颜色数、外框、对比度、系列校验，都从真实网格算。 */
  const robotChecks = (entry: GeneratedAvatarCharacter): AvatarGenCheck[] => {
    const c = entry.character as PixelAvatarCharacter;
    const eyeBg = eyeBackgroundOf(c.art, c.eyeBg);
    const reach = eyeReach(c.art, eyeBg, c.art.length / 16);
    const eyeRows = c.art.map((row, y) => (row.includes("e") ? y + 1 : 0)).filter((y) => y > 0);
    const fmt = (v: number) => (Math.round(v * 100) / 100).toString();
    let x0 = c.art.length, y0 = c.art.length, x1 = 0, y1 = 0;
    c.art.forEach((row, y) => [...row].forEach((ch, x) => { if (ch !== ".") { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1); } }));
    const ink = (ROBOTS as { ink: string }).ink;
    const ratio = contrastRatio(c.eyeColor ?? ink, c.pal[eyeBg] ?? ink);
    return [
      { key: "eyes", ok: true, text: `找到一对 2×2 眼睛（第 ${eyeRows.join("、")} 行，深色眼睛）` },
      { key: "eyeReach", ok: true, text: `眼睛四个方向能动：左右 ${fmt(reach.l)}/${fmt(reach.r)} 格，上下 ${fmt(reach.u)}/${fmt(reach.d)} 格` },
      { key: "colors", ok: true, text: `颜色 ${Object.keys(c.pal).length + 1} 种（含描边，上限 9）` },
      { key: "frame", ok: true, text: `头的外框 ${x1 - x0}×${y1 - y0} 格，在圆框里` },
      { key: "contrast", ok: true, text: `浅色底、深色底上都看得清，眼睛和眼睛底色对比 ${ratio.toFixed(1)}:1` },
      { key: "format", ok: true, text: "通过系列格式校验" },
    ];
  };
  const gridFail = (n: number, entry: GeneratedAvatarCharacter, grid: string): AvatarGenAttempt => ({
    n,
    image: robotImage(entry.id),
    error: `规整后的网格 ${grid} 超过了 36×36：格子量错了，或者主体画得太满`,
    checks: [{ key: "eyes", ok: false, text: `规整后的网格 ${grid} 超过了 36×36：格子量错了，或者主体画得太满` }],
  });
  const robotPassed = (n: number, entry: GeneratedAvatarCharacter): AvatarGenAttempt => ({ n, image: robotImage(entry.id), result: robotResult(entry), checks: robotChecks(entry) });
  /** 规整出来了，但头贴到了图片边缘（真实跑的时候健身第一次就是这样）：结果有，检查里 frame 没过。 */
  const frameFail = (n: number, entry: GeneratedAvatarCharacter): AvatarGenAttempt => ({
    n,
    image: robotImage(entry.id),
    result: robotResult(entry),
    checks: robotChecks(entry).map((check) => check.key === "frame" ? { key: "frame", ok: false, text: "头贴到了图片边缘，可能被裁掉了：主体四周要留出空白的背景，头只占格子宽度的 85% 左右" } : check),
  });
  const hobRobot = robotById("hob");
  const fitnessRobot = robotById("leaf");
  const readingRobot = robotById("book");
  const travelRobot = robotById("travel");
  const designRuns: AvatarGenRun[] = [
    // Hob：前两次网格超出 36×36，第三次才过
    { id: hobRobot.id, seriesId: ROBOTS.id, face: hobRobot.face, assistantId: "hob", assistantName: "Hob", status: "done", role: roleOf(hobRobot.face, hobRobot.character.name, hobRobot.subject), attempts: [gridFail(1, hobRobot, "34×37"), gridFail(2, hobRobot, "38×41"), robotPassed(3, hobRobot)], characterId: hobRobot.id, auto: true, startedAt: at(26), endedAt: at(22) },
    // 健身：第一次头贴边，第二次通过
    { id: fitnessRobot.id, seriesId: ROBOTS.id, face: fitnessRobot.face, assistantId: "leaf", assistantName: "健身", status: "done", role: roleOf(fitnessRobot.face, fitnessRobot.character.name, fitnessRobot.subject), attempts: [frameFail(1, fitnessRobot), robotPassed(2, fitnessRobot)], characterId: fitnessRobot.id, auto: true, startedAt: at(20), endedAt: at(16) },
    // 读书：第一次网格超出，第二次通过（图已经生成）
    { id: readingRobot.id, seriesId: ROBOTS.id, face: readingRobot.face, assistantId: "book", assistantName: "读书", status: "done", role: roleOf(readingRobot.face, readingRobot.character.name, readingRobot.subject), attempts: [gridFail(1, readingRobot, "37×39"), robotPassed(2, readingRobot)], characterId: readingRobot.id, auto: true, startedAt: at(14), endedAt: at(11) },
    // 旅行：一次就过了
    { id: travelRobot.id, seriesId: ROBOTS.id, face: travelRobot.face, assistantId: "travel", assistantName: "旅行助手", status: "done", role: roleOf(travelRobot.face, travelRobot.character.name, travelRobot.subject), attempts: [robotPassed(1, travelRobot)], characterId: travelRobot.id, auto: true, startedAt: at(9), endedAt: at(7) },
    // 读书点了一次重画：停在检查这一步（上一次的图还在）
    { id: "gen-redraw1", seriesId: ROBOTS.id, face: readingRobot.face, assistantId: "book", assistantName: "读书", status: "running", step: "check", role: roleOf(readingRobot.face, readingRobot.character.name, readingRobot.subject), attempts: [{ n: 1, image: robotImage(readingRobot.id), result: robotResult(readingRobot) }], auto: true, startedAt: at(2) },
    // 旅行重画了三次都没过（第一次网格超出，第三次头贴边）
    { id: "gen-redraw2", seriesId: ROBOTS.id, face: travelRobot.face, assistantId: "travel", assistantName: "旅行助手", status: "failed", role: roleOf(travelRobot.face, travelRobot.character.name, travelRobot.subject), attempts: [gridFail(1, travelRobot, "34×37"), gridFail(2, travelRobot, "38×41"), frameFail(3, travelRobot)], error: "3 次都没通过检查：头贴到了图片边缘，可能被裁掉了：主体四周要留出空白的背景，头只占格子宽度的 85% 左右", auto: true, startedAt: at(1), endedAt: at(0) },
  ];

  // 298：用「沿用动物」做出来的两套（演示：图先用扁平插画那套的，不是真的水彩 / 水墨）。
  // 「水彩动物（演示）」已经画完整套进了画廊；「水墨动物」停在看样图：狮子、猫画好，狗在画，狐狸三次没过。
  const castCharacter = (id: string, src: string) => {
    const c = ANIMALS_CAST.characters.find((entry) => entry.id === id)!;
    return { id: c.id, name: c.name, nameEn: c.nameEn, keywords: c.keywords, src };
  };
  const flat = (id: string) => `avatars/animals-flat/${id}.webp`;
  const WATERCOLOR: AvatarSeries = {
    id: "user-wca012", name: "水彩动物（演示）", kind: "image", hob: ANIMALS_CAST.hob, supportsProps: false, cast: ANIMALS_CAST.id, origin: { source: "user" },
    design: { status: "ready", description: "水彩绘本的感觉，柔和一点，纸张纹理", refs: [], createdAt: at(60 * 24 * 3) },
    characters: ANIMALS_CAST.characters.map((c) => castCharacter(c.id, flat(c.id))),
    background: "#ff00ff",
    castDesign: { world: "一群可爱的动物，每个助手是其中一种动物，按职责挑一种最贴切的。", style: "Soft watercolor washes, faint pencil outlines, paper texture, gentle warm light.", base: ANIMALS_CAST.hob, emblem: true },
  };
  const INK: AvatarSeries = {
    ...WATERCOLOR,
    id: "user-ink034",
    name: "水墨动物",
    design: { status: "draft", description: "水墨淡彩，留白多一点，淡淡的", refs: [], createdAt: at(40) },
    characters: ["lion", "cat"].map((c) => castCharacter(c, flat(c))),
    castDesign: { ...(WATERCOLOR.castDesign as AvatarCastDesign), style: "Light ink outlines, lots of white space, a touch of pale color." },
  };
  const castOfRun = (id: string) => ANIMALS_CAST.characters.find((c) => c.id === id)!;
  /** 角色表里这个角色对应哪个预设头像（顺序和职责位一致：主助手的狮子是 hob，猫是 page，狗是 calendar，狐狸是 rocket）。 */
  const castFaceOfRun = (id: string) => ({ lion: "hob", cat: "page", dog: "calendar", fox: "rocket" })[id] as string;
  const inkImage = (id: string) => ({ path: flat(id), width: 1024, height: 1024 });
  const inkChecks: AvatarGenCheck[] = [{ key: "frame", ok: true, text: "主体居中缩放进 256×256 的圆" }, { key: "format", ok: true, text: "通过系列格式校验" }];
  const inkRun = (characterId: string, status: "done" | "running" | "failed", attempts: AvatarGenAttempt[], extra: Partial<AvatarGenRun> = {}): AvatarGenRun => ({
    id: `gen-ink${characterId}`, seriesId: INK.id, face: castFaceOfRun(characterId), assistantId: "", assistantName: castOfRun(characterId).name, role: roleOf(castFaceOfRun(characterId), castOfRun(characterId).name, castOfRun(characterId).subject),
    status, attempts, auto: true, startedAt: at(0), ...extra,
  });
  const castRuns: AvatarGenRun[] = [
    inkRun("lion", "done", [{ n: 1, image: inkImage("lion"), result: { kind: "image", src: flat("lion") }, checks: inkChecks }], { characterId: "lion", step: undefined, startedAt: at(38), endedAt: at(37) }),
    inkRun("cat", "done", [{ n: 1, image: inkImage("cat"), result: { kind: "image", src: flat("cat") }, checks: inkChecks }], { characterId: "cat", step: undefined, startedAt: at(36), endedAt: at(35) }),
    // 狗：正在出图
    inkRun("dog", "running", [{ n: 1 }], { step: "image", startedAt: at(1) }),
    // 狐狸：三次主体都太小
    inkRun("fox", "failed", [1, 2, 3].map((n) => ({ n, image: inkImage("fox"), result: { kind: "image", src: flat("fox") }, checks: [{ key: "frame", ok: false, text: "主体太小（原图里只占 312 像素）：头画大一点，占满画面的 80% 左右" }, inkChecks[1]!] })), { error: "3 次都没通过检查：主体太小（原图里只占 312 像素）：头画大一点，占满画面的 80% 左右", startedAt: at(34), endedAt: at(30) }),
  ];
  // 302：新的设计流程演示（300 行）——角色、动作现编，图用现有的扁平动物图标代替（演示）。
  // 三个场景分别停在看选角、定基准、全家福。
  const castScene = scene === "cast-new" || scene === "cast-review" || scene === "cast-base" || scene === "cast-lineup";
  // README 英文版截全家福这一页（票 335）：角色名和那句描述跟界面语言走
  const say: Say = (zh, english) => (englishDemo(scene) ? english : zh);
  const castRoles = CAST_ROLES.map((role, index) => ({ ...role, name: say(role.name, CAST_ROLE_NAMES_EN[index]!) }));
  // 每个角色一张演示图：297 那套真实生成的圆脸机器人（像素网格），和描述、画风、全家福是同一套东西
  const CAST_ROBOT_IMAGES = ["mock/design-297/robot/gen-w17r1o.png", "mock/design-297/robot/gen-aslr1i.png", "mock/design-297/robot/gen-26ikcy.png", "mock/design-297/robot/gen-nhlk9b.png"];
  const castStyle = avatarStyleById("pixel")!;
  const castSeriesId = "user-cast302";
  const castEntries = castRoles.map((role, index) => ({
    id: `gen-cast${index + 1}`,
    seriesId: castSeriesId,
    face: role.face,
    createdAt: at(20),
    subject: role.subject,
    character: { ...(MOCK_ROBOT_CHARACTERS[index]!.character as PixelAvatarCharacter), id: `gen-cast${index + 1}`, name: role.name, keywords: [] },
  }));
  const castEntryImage = (characterId: string) => CAST_ROBOT_IMAGES[castEntries.findIndex((entry) => entry.id === characterId)] ?? CAST_ROBOT_IMAGES[0]!;
  const castEntry = (characterId: string) => castEntries.find((entry) => entry.id === characterId);
  const castRunFor = (role: AvatarRole, characterId: string, status: AvatarGenRun["status"], startedAgo: number): AvatarGenRun => ({
    id: `gen-cast-${role.face}`,
    seriesId: castSeriesId,
    face: role.face,
    assistantId: assistants.find((assistant) => parseSprite(assistant.sprite)?.face === role.face)?.id ?? "",
    assistantName: role.name,
    status,
    step: status === "running" ? "image" : undefined,
    role,
    attempts: [{ n: 1, image: { path: "mock/avatar-gen/fitness-2-pass.png", width: 1024, height: 1024 }, result: { kind: "image", src: castEntryImage(characterId) } }],
    ...(status === "done" ? { characterId } : {}),
    auto: true,
    startedAt: at(startedAgo),
    ...(status === "done" ? { endedAt: at(Math.max(0, startedAgo - 1)) } : {}),
  });
  const CAST_LINEUP: AvatarSeries = {
    id: castSeriesId,
    name: say("旧收音机", "Old radio"),
    kind: "pixel",
    size: 36,
    ink: "#3a1300",
    colorSlots: {},
    style: castStyle.id,
    hob: castEntries[0]!.id,
    supportsProps: false,
    origin: { source: "user" },
    background: "#ff00ff",
    characters: [],
    design: {
      status: "draft",
      description: say(CAST_WORLD, "A crew of tiny robots living in an old radio, each with its own job"),
      refs: [],
      style: castStyle.id,
      styleText: castStyle.prompt,
      roles: castRoles,
      step: "cast",
      createdAt: at(40),
    },
  };
  const CAST_SERIES: AvatarSeries[] = !castScene || scene === "cast-new"
    ? []
    : scene === "cast-review"
      ? [CAST_LINEUP]
      : scene === "cast-base"
        ? [{ ...CAST_LINEUP, design: { ...CAST_LINEUP.design!, step: "base" } }]
        : [{ ...CAST_LINEUP, design: { ...CAST_LINEUP.design!, step: "drawing", base: castEntries[0]!.id } }];
  const CAST_CHARACTERS = scene === "cast-lineup" ? castEntries : scene === "cast-base" ? [castEntries[0]!] : [];
  const castRuns302: AvatarGenRun[] = scene === "cast-lineup"
    ? castRoles.map((role, index) => castRunFor(role, castEntries[index]!.id, "done", 18 - index * 2))
    : scene === "cast-base"
      ? [castRunFor(castRoles[0]!, castEntries[0]!.id, "done", 6)]
      : [];
  const CAST_GENERATED: GeneratedAvatarCharacter[] = CAST_CHARACTERS;
  const seriesList = [
    ...(scene === "cast-new" ? [] : [INK]),
    WATERCOLOR, MONSTERS, forest,
    ...(scene === "cast-new" ? [] : [ROBOTS]),
    ...CAST_SERIES,
  ];
  return {
    generated: [
      { id: "gen-done01", seriesId: "animals-pixel", face: faceOf("leaf"), createdAt: at(6), subject: BULL, character: character("gen-done01", "壮牛", MOCK_GEN_ART.bull, "green") },
      { id: "gen-switch1", seriesId: "animals-pixel", face: faceOf("coin"), createdAt: at(15), subject: BEAVER, character: character("gen-switch1", "工具海狸", MOCK_GEN_ART.beaver, "orange") },
      ...robotCharacters,
      ...monsterCharacters,
      ...CAST_GENERATED,
    ],
    // 一个新建的助手正在自动生成（当前系列下，auto）
    runs: [{ id: "gen-auto01", seriesId: current, face: faceOf("bird"), assistantId: "bird", assistantName: "资讯", status: "running", step: "image", role: roleOf(faceOf("bird"), "灰雀", "A small gray songbird wearing tiny headphones"), attempts: [{ n: 1 }], auto: true, startedAt: at(1) }, ...castRuns, ...runs, ...designRuns, ...castRuns302],
    series: seriesList,
    seriesErrors: [],
  };
}

function buildDb(scene: SceneId): Db {
  const s1 = scene === "s1" || scene === "s6";
  const en = englishDemo(scene);
  const L: Say = (zh, english) => (en ? english : zh);
  const draftPending = scene === "s4";
  // 演示时可以用 ?series=<系列 id> 直接看某一套头像，不用为每种组合单开一个场景
  const seriesParam = typeof location !== "undefined" ? new URLSearchParams(location.search).get("series") : null;
  const avatarSeries = seriesParam && isAvatarSeriesId(seriesParam)
    ? seriesParam
    : scene === "avatar-clay" ? "animals-clay" : scene === "avatar-pixel" ? "animals-pixel" : scene.startsWith("avatar-") ? "animals-flat" : "flame";
  // 需要演示“待确认”的场景：桌面的 s1 和手机列表的 mlist（两边截图看同一套内容），
  // 以及首页问题多到要折起来的 home-asks
  const pending = s1 || scene === "mlist" || scene === "home-asks";
  const publishAnswered = !pending && scene !== "mchat";

  const assistants: AssistantSummary[] = [
    {
      id: "hob",
      name: "Hob",
      duty: L("主助手", "Main assistant"),
      sprite: "hob",
      primary: true,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: at(30, 9, 0),
      last: { text: L("已交给任务处理，完成后通知你。", "Handed it to a job. I'll tell you when it's done."), at: at(0, 10, 5) },
      unread: 0,
      busy: scene !== "cards-demo",
      ...(scene === "h-hob" || scene === "h-dark" || scene === "mchat" || scene === "todo-chat" ? { suggestions: [L("把结果里的关键数字列给我", "List the key numbers from the result"), L("再做一份适合发给同事的版本", "Make a version I can send to my colleagues")] } : {}),
    },
    {
      id: "page",
      name: L("写作", "Writing"),
      duty: L("周报和文章", "Weekly reports and articles"),
      sprite: "page",
      primary: false,
      pinned: true,
      hidden: false,
      notify: true,
      models: {
        work: { ref: "faux/smart", thinking: "high" },
        allowed: ["faux/smart", "faux/vision"],
      },
      abilities: { exec: false, write: true, image: true },
      createdAt: at(30, 9, 0),
      last: { text: L("好的。每周五 17:00 撰写初稿，存入草稿箱，完成后通知你。", "Sure. Every Friday at 17:00 I'll write the draft, save it to the drafts folder, and tell you when it's done."), at: at(0, 10, 20) },
      unread: 2,
      busy: false,
      // 首页「推荐」：几位助手最近一轮生成的推荐提问
      ...(s1 ? { suggestions: [L("这周的初稿先给我看看提纲", "Show me the outline of this week's draft first")] } : {}),
    },
    {
      id: "server",
      name: L("服务器", "Ops"),
      duty: L("线上和机器", "Servers and machines"),
      sprite: "server",
      // 形象定义没写：标志物从火苗的道具推（小机箱）
      primary: false,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: at(28, 9, 0),
      last: { text: L("凌晨 3 点清理 2.1GB 旧日志", "Cleaned 2.1 GB of old logs at 3 am"), at: at(1, 3, 5) },
      unread: 0,
      busy: false,
    },
    {
      id: "bird",
      name: L("行业动态", "Industry news"),
      duty: L("每天 6 条行业动态", "Six industry updates a day"),
      sprite: "f-scope1:blue",
      primary: false,
      pinned: false,
      hidden: false,
      notify: true,
      createdAt: at(7, 9, 0),
      splitFrom: { from: "hob", at: at(7, 9, 0), conversations: 8 },
      last: { text: L("今天 6 条，挑选了 2 条重点", "Six items today, two worth your time"), at: at(0, 9, 0) },
      unread: 0,
      busy: false,
    },
    {
      id: "house",
      name: L("存储", "Storage"),
      duty: L("相册和备份", "Photos and backups"),
      // 手上的小照片是自己做的头像（相册和备份），还没写标志物
      sprite: "f-photo1:orange",
      primary: false,
      pinned: false,
      hidden: false,
      notify: false,
      createdAt: at(25, 9, 0),
      last: { text: L("相册备份完成，新增 312 张", "Photo backup done: 312 new photos"), at: at(0, 7, 30) },
      unread: 0,
      busy: false,
      ...(s1 ? { suggestions: [L("把新增的照片按拍摄地点分好相册", "Sort the new photos into albums by place")] } : {}),
    },
    {
      id: "coin",
      name: L("记账", "Budget"),
      duty: L("账单和预算", "Bills and budgets"),
      sprite: "f-scope1:green",
      // 像素动物系列里用的是生成出来的图（第 3 次换了主体才过的那个）
      primary: false,
      pinned: false,
      hidden: false,
      notify: false,
      createdAt: at(24, 9, 0),
      last: { text: L("10 月账单已整理完成，比上月减少 12%", "October bills are done, 12% less than last month"), at: at(1, 21, 10) },
      unread: 0,
      busy: false,
      ...(s1 ? { suggestions: [L("哪几类开销降得最多？", "Which categories dropped the most?")] } : {}),
    },
    {
      id: "book",
      name: L("读书", "Reading"),
      duty: L("读书笔记", "Reading notes"),
      sprite: "book",
      // 自己设计的「圆脸机器人」和「水彩小怪兽」里都有它自己的图
      primary: false,
      pinned: false,
      hidden: true,
      notify: false,
      createdAt: at(20, 9, 0),
      last: { text: L("本周读书笔记已整理完成", "This week's reading notes are done"), at: at(3, 20, 0) },
      unread: 0,
      busy: false,
    },
    {
      id: "leaf",
      name: L("健身", "Fitness"),
      duty: L("每周训练", "Weekly training"),
      sprite: "leaf",
      primary: false,
      pinned: false,
      hidden: true,
      notify: false,
      createdAt: at(18, 9, 0),
      last: { text: L("本周三次训练已记录", "Three sessions recorded this week"), at: at(2, 19, 0) },
      unread: 0,
      busy: false,
    },
    {
      id: "travel",
      name: L("旅行助手", "Travel"),
      duty: L("行程和订票", "Trips and bookings"),
      sprite: "bag",
      // 自己设计的「圆脸机器人」和「水彩小怪兽」里都有它自己的图
      primary: false,
      pinned: false,
      hidden: true,
      notify: false,
      createdAt: at(16, 9, 0),
      last: { text: L("下周三的行程已排好，酒店确认函在文件里", "Next week's trip is planned; the hotel confirmation is attached"), at: at(1, 18, 20) },
      unread: 0,
      busy: false,
    },
    // 自带的敏捷团队（收起的助手）：g6、g7 里的五个人
    {
      id: "po",
      name: L("产品负责人", "Product owner"),
      duty: L("统筹和优先级", "Coordination and priorities"),
      dutyLong: L("接住用户和定时任务带来的事，按分量安排：一个任务能完成的，自己分派任务或者请合适的成员执行，结果回来核对后再告诉用户；要几个人接力的，创建一个话题，在里面安排，完成后给用户一个结论。", "Take on what the user and the schedules bring and size it up: if one job can finish it, assign that job yourself or ask the right member to execute it, then check the result before telling the user; if it needs several people handing off, create a topic, coordinate it there, and give the user a conclusion when it is complete."),
      sprite: "sticky:purple",
      primary: false,
      pinned: false,
      hidden: true,
      notify: true,
      createdAt: at(5, 10, 0),
      last: { text: L("列了 4 项待办，第 4 项要你在手机上试一下", "4 to-dos listed; item 4 is yours to try on a phone"), at: at(0, 9, 41) },
      unread: 0,
      busy: false,
    },
    {
      id: "arch",
      name: L("架构师", "Architect"),
      duty: L("方案和设计", "Design and boundaries"),
      dutyLong: L("定方案、拆边界，写清接口和数据结构，让动手的人不用猜。", "Settle the approach, draw the boundaries, and write down the interfaces and data structures so whoever builds it doesn't have to guess."),
      sprite: "blocks:slate",
      primary: false,
      pinned: false,
      hidden: true,
      notify: true,
      createdAt: at(5, 10, 0),
      last: { text: L("30 天的长效 token 放 httpOnly cookie", "The 30-day token goes in an httpOnly cookie"), at: at(0, 9, 44) },
      unread: 0,
      busy: false,
    },
    {
      id: "dev",
      name: L("开发", "Developer"),
      duty: L("写代码", "Code"),
      dutyLong: L("按待办实现，先写一个会失败的测试，做完自审。", "Build what the to-dos ask for, start with a test that fails, and review your own work."),
      sprite: "code:green",
      primary: false,
      pinned: false,
      hidden: true,
      notify: true,
      createdAt: at(5, 10, 0),
      last: { text: L("开工", "Started"), at: at(0, 9, 45) },
      unread: 0,
      busy: true,
    },
    {
      id: "qa",
      name: L("测试", "Tester"),
      duty: L("测试和回归", "Testing and regression"),
      dutyLong: L("没参与做的时候，对照要做成什么样逐条查，附上证据。", "When you didn't build it, go through what was asked, item by item, and attach evidence."),
      sprite: "bug:red",
      primary: false,
      pinned: false,
      hidden: true,
      notify: true,
      createdAt: at(5, 10, 0),
      unread: 0,
      busy: false,
    },
    {
      id: "release",
      name: L("发布", "Release"),
      duty: L("上线和回滚", "Deploy and roll back"),
      dutyLong: L("发版、上线和回滚，写清这次上了什么、怎么退回去。", "Ship, deploy and roll back; say what went out and how to undo it."),
      sprite: "rocket:orange",
      primary: false,
      pinned: false,
      hidden: true,
      notify: true,
      createdAt: at(5, 10, 0),
      unread: 0,
      busy: false,
    },
  ];

  // 头像截图（README「Avatars」）要的是整套换成一种画风：每个助手（含群里的成员）都用像素动物里的角色，
  // 不再混着旧火苗和生成的老头像。其他场景里这些助手照旧用自己的头像。
  if (scene === "avatar-pixel") {
    const pixelFaces: Record<string, string> = {
      bird: "database:blue", house: "house:orange", coin: "coin:green", leaf: "gym:green", travel: "house:teal",
      po: "kanban:purple", arch: "palette:slate",
    };
    for (const assistant of assistants) {
      const sprite = pixelFaces[assistant.id];
      if (sprite) assistant.sprite = sprite;
    }
  }

  const approval = (
    id: string,
    assistantId: string,
    title: string,
    detail: string | undefined,
    options: Approval["options"],
    answered: boolean,
    chosen: Approval["chosen"],
    createdAt: string,
    ruleText?: string,
  ): Approval => ({
    id,
    assistantId,
    title,
    detail,
    options,
    status: answered ? "answered" : "pending",
    chosen: answered ? chosen : undefined,
    source: "router",
    ruleText,
    createdAt,
    answeredAt: answered ? createdAt : undefined,
  });

  const publishOptions: Approval["options"] = [
    { key: "A", label: L("发布", "Publish") },
    { key: "B", label: L("暂不发布", "Not now") },
    { key: "C", label: L("以后同类内容直接发布，无需确认", "Always publish this kind of content without asking"), always: true },
  ];

  const approvals: Record<string, Approval> = {
    "ap-publish": approval(
      "ap-publish",
      "page",
      L("发到公众号吗？", "Publish it to the blog?"),
      undefined,
      clone(publishOptions),
      publishAnswered,
      "C",
      at(0, 7, 42),
      L("发公众号", "Publish to the blog"),
    ),
    "ap-split": approval(
      "ap-split",
      "hob",
      L("是否创建一个专属助手「行业动态」？", "Create a dedicated \"Industry news\" assistant?"),
      s1
        ? L("这两周你让我查询了 8 次模型和 agent 产品的动态。创建后它会记住你关注的内容，每天早上 9 点提供一份简报。", "You asked me for model and agent news 8 times in the last two weeks. Once it exists, it remembers what you follow and sends a brief at 9 every morning.")
        : L("这两周你让我查询了 8 次模型和 agent 产品的动态。", "You asked me for model and agent news 8 times in the last two weeks."),
      [
        { key: "A", label: L("创建专属助手", "Create the assistant") },
        { key: "B", label: L("暂不创建", "Not now") },
      ],
      !pending,
      "A",
      at(0, 10, 15),
    ),
  };

  const draft: Draft = {
    id: "d-bird",
    assistantId: "hob",
    status: draftPending ? "pending" : "created",
    name: "行业动态",
    sprite: "bird",
    duty: "跟踪模型发布、agent 产品和开源项目",
    dutyLong: "跟踪模型发布、agent 产品和开源项目",
    routines: [{ name: "每日简报", instruction: "挑最值得看的几条，最多 6 条", schedule: "0 9 * * *" }],
    routinesText: "每天 09:00 简报，最多 6 条；重要发布随时提醒",
    askFirst: ["花钱订阅", "替你对外发消息"],
    carry: { conversations: 8 },
    createdAssistantId: draftPending ? undefined : "bird",
    createdAt: at(0, 10, 17),
  };

  const jobRunning: Job = {
    id: "t-0931",
    assistantId: "hob",
    title: L("排查页面卡顿", "Why the page is slow"),
    instruction: L("排查页面卡顿的原因，不要修改代码。", "Find out why the page is slow. Don't change any code."),
    status: "running",
    createdAt: minsAgo(6),
    startedAt: minsAgo(6),
    stats: { reads: 14, commands: 3, edits: 0 },
    cwd: "/srv/example/site",
    activity: hobTaskActivity(L),
  };

  const jobRounds: Job = {
    id: "t-rounds", assistantId: "hob", title: L("整理项目资料", "Tidy project files"), instruction: L("整理项目资料并列出缺失项。", "Tidy the project files and list what's missing."),
    status: "running", createdAt: minsAgo(40), startedAt: minsAgo(5),
    stats: { reads: 5, commands: 2, edits: 0 },
    rounds: [
      { status: "done", startedAt: minsAgo(40), endedAt: minsAgo(30), durationMs: 600000, summary: L("已整理资料清单。", "Filed a list of the materials."), files: ["/srv/example/list.md"], followUp: L("核对缺失的文档。", "Check the missing documents.") },
      { status: "stuck", startedAt: minsAgo(25), endedAt: minsAgo(15), durationMs: 600000, summary: L("缺少接口文档，暂时无法核对。", "No API docs, so I can't check them yet."), followUp: L("先根据现有资料继续。", "Carry on with what we have.") },
    ],
    activity: [
      { at: minsAgo(35), verb: "读", text: L("/srv/example/资料", "/srv/example/docs") },
      { at: minsAgo(20), verb: "搜", text: L("接口文档", "API docs") },
      { at: minsAgo(3), verb: "读", text: L("/srv/example/项目资料", "/srv/example/project-docs") },
    ],
  };

  const jobDone: Job = {
    id: "t-0927",
    assistantId: "server",
    title: L("清理旧日志", "Clean old logs"),
    instruction: L("清理三天前的旧日志，不要影响正在运行的服务。", "Delete logs older than three days without disturbing running services."),
    status: "done",
    createdAt: at(1, 3, 0),
    startedAt: at(1, 3, 0),
    endedAt: at(1, 3, 5),
    stats: { reads: 4, commands: 2, edits: 0 },
    summary: L("已清理 2.1GB 旧日志，服务均正常运行。", "Cleaned 2.1 GB of old logs; services are running normally."),
    cwd: "/srv/example/reports",
    files: ["/srv/example/reports/log-cleanup-1031.md", "/srv/example/reports/stats.csv"],
    activity: [
      { at: at(1, 3, 0), verb: "$", text: "du -sh /var/log/*" },
      { at: at(1, 3, 1), verb: "读", text: "/var/log/nginx" },
      { at: at(1, 3, 3), verb: "跑", text: "find /var/log -mtime +3 -delete" },
      ...Array.from({ length: 9 }, (_, i) => ({ at: at(1, 3, 4), verb: "读" as const, text: `/srv/example/reports/src/check-${i}.ts` })),
      { at: at(1, 3, 5), verb: "说", text: "已清理 2.1GB，服务均正常运行。" },
    ],
  };

  const jobBackup: Job = {
    id: "t-0929",
    assistantId: "house",
    title: L("整理相册备份", "Photo backup"),
    instruction: L("把手机里这个月的照片备份到 NAS，重复的跳过。", "Back up this month's photos from my phone; skip duplicates."),
    status: "done",
    createdAt: minsAgo(58),
    startedAt: minsAgo(58),
    endedAt: minsAgo(51),
    stats: { reads: 6, commands: 2, edits: 0 },
    summary: L("新增 312 张，重复跳过 87 张，占用 4.2GB。", "312 new photos, 87 duplicates skipped, 4.2 GB."),
    activity: [
      { at: minsAgo(57), verb: "读", text: L("/mnt/nas/photos", "/srv/photos") },
      { at: minsAgo(55), verb: "跑", text: L("rsync -a --ignore-existing /sdcard/DCIM /mnt/nas/photos/", "rsync -a --ignore-existing /sdcard/DCIM /srv/photos/") },
      { at: minsAgo(51), verb: "说", text: L("新增 312 张，占用 4.2GB。", "312 new photos, 4.2 GB.") },
    ],
  };

  const routines: Routine[] = [
    {
      id: "r-morning",
      assistantId: "hob",
      name: L("早报", "Morning brief"),
      instruction: L("汇总昨天交代的事和今天要紧的事，早上汇报一次。", "Summarize what you asked for yesterday and what matters today, once in the morning."),
      schedules: ["0 8 * * *"],
      active: true,
      createdAt: at(20, 21, 0),
      runs: [{ jobId: "t-0901", at: at(0, 8, 0), status: "done" }],
    },
    {
      id: "r-weekly-reminder",
      assistantId: "hob",
      name: L("周报提醒", "Weekly report reminder"),
      instruction: L("周五下午提醒查看本周周报。", "On Friday afternoon, remind me to check this week's report."),
      schedules: ["0 17 * * 5"],
      active: true,
      createdAt: at(20, 21, 2),
      runs: [],
    },
    {
      id: "r-reconcile",
      assistantId: "hob",
      name: L("月底对账", "Month-end check"),
      instruction: L("月末核对账单，列出不一致的项目。", "At month end, check the bills and list anything that doesn't match."),
      schedules: ["0 9 28 * *"],
      active: false,
      createdAt: at(19, 10, 0),
      runs: [{ jobId: "t-0820", at: at(4, 9, 0), status: "done" }],
    },
    {
      id: "r-daily",
      assistantId: "bird",
      name: L("每日简报", "Daily brief"),
      instruction: L(
        "挑模型发布、agent 产品和开源项目里最值得看的几条，每条一句话说清为什么重要。最多 6 条，不看融资新闻。",
        "Pick the few most useful items from model releases, agent products and open-source projects, one line each on why it matters. Six items at most; skip funding news.",
      ),
      schedules: ["0 9 * * *"],
      active: true,
      createdAt: at(7, 9, 0),
      runs: [
        { jobId: "t-0926", at: at(0, 9, 0), status: "done", durationMs: 372000, tools: 95, tokens: 198000 },
        { jobId: "t-0925", at: at(1, 9, 0), status: "done" },
        { jobId: "t-0924", at: at(2, 9, 1), status: "done" },
        { jobId: "t-0923", at: at(3, 9, 0), status: "done" },
      ],
    },
    {
      id: "r-weekly-draft",
      assistantId: "page",
      name: L("周报初稿", "Weekly report draft"),
      instruction: L("每周五 17:00 撰写周报初稿，存入草稿箱，完成后通知我。", "Every Friday at 17:00 write the weekly report draft, save it to the drafts folder, and tell me when it's done."),
      schedules: ["0 17 * * 5"],
      active: true,
      createdAt: at(0, 10, 21),
      runs: [],
    },
    {
      id: "r-pr-watch",
      assistantId: "hob",
      name: L("盯新 PR", "Watch new pull requests"),
      instruction: L("有新的 PR 就看改了哪些文件、值不值得细看，告诉我要不要评审。", "When a new pull request opens, see which files changed and whether it's worth a close read, then tell me whether to review it."),
      schedules: ["*/10 * * * *"],
      active: true,
      createdAt: at(3, 14, 20),
      runs: [{ jobId: "t-0901", at: at(1, 11, 20), status: "done" }],
      check: {
        then: "notify",
        script: String.raw`#!/bin/bash
# 只报上次之后新开的 PR
seen=.seen
touch "$seen"
curl -s "https://api.github.com/repos/FFatTiger/hob/pulls?state=open&sort=created&direction=desc" |
  jq -r '.[] | "#\(.number) \(.title) · \(.user.login)"' > now.txt
grep -Fxv -f "$seen" now.txt
cat now.txt >> "$seen"`,
      },
      checks: { total: 288, hits: 3, lastAt: minsAgo(4) },
    },
    {
      id: "r-issue-watch",
      assistantId: "hob",
      name: L("盯 issue 回复", "Watch issue replies"),
      instruction: L("有新回复的 issue 看一下，要我回的就拟一份回复草稿。", "Read issues with new replies, and draft a reply when it's mine to answer."),
      schedules: ["*/30 * * * *"],
      active: true,
      createdAt: at(6, 9, 40),
      runs: [],
      check: { then: "job", script: "gh api repos/FFatTiger/hob/issues --jq '.[] | select(.comments | length > 0)'" },
      checks: { total: 96, hits: 1, lastAt: minsAgo(6), failing: "退出码 128：fatal: could not read Username for 'https://github.com': terminal prompts disabled" },
    },
    {
      id: "r-pay-rent",
      assistantId: "hob",
      name: L("交房租", "Pay rent"),
      instruction: L("提醒我这个月交房租，别忘了把转账截图存下来。", "Remind me to pay rent this month, and keep the transfer screenshot."),
      schedules: [point(1, 9)],
      active: false,
      createdAt: at(5, 20, 12),
      runs: [{ jobId: "t-0902", at: at(1, 9, 0), status: "done", durationMs: 96000, tools: 12, tokens: 24000 }],
      stoppedAt: at(1, 9, 1),
      stopReason: "finished",
    },
    {
      id: "r-watch-files",
      assistantId: "hob",
      name: L("盯下载目录", "Watch the downloads folder"),
      instruction: L("下载目录里出现新的报销单就告诉我一声。", "Tell me when a new expense form shows up in the downloads folder."),
      schedules: ["*/15 * * * *"],
      active: false,
      createdAt: at(2, 10, 5),
      runs: [],
      once: true,
      stoppedAt: minsAgo(31),
      stopReason: "hit",
      check: {
        then: "notify",
        script: String.raw`#!/bin/bash
# 只报上次之后新放进来的报销单
seen=.seen
mkdir -p ~/Downloads
ls ~/Downloads | grep 报销单 > now.txt
comm -13 <(sort "$seen" 2>/dev/null) <(sort now.txt)
cp now.txt "$seen"`,
      },
      checks: { total: 42, hits: 1, lastAt: minsAgo(31) },
    },
  ];

  if (new URLSearchParams(globalThis.location?.search).has("computers")) {
    routines.unshift({
      id: "r-new-chapter",
      assistantId: "hob",
      name: L("今天写了没有", "Written anything today"),
      instruction: L("今天没有新写的章节就提醒我一句。", "Remind me when no chapter was written today."),
      schedules: ["0 22 * * *"],
      active: true,
      createdAt: at(4, 20, 10),
      runs: [],
      check: { then: "notify", computer: "macbook", script: "find ~/Documents/draft -name '*.md' -newermt 'today 0:00' | grep -q . || echo '今天还没有新写的章节'" },
      checks: { total: 4, hits: 1, lastAt: at(1, 22, 0), away: L("电脑「MacBook」离线，本次没有检查。", "MacBook is offline, so this check was skipped.") },
    });
  }

  if (scene === "proactive-routines") {
    routines.push({
      id: "r-followup",
      assistantId: "hob",
      name: L("面签结果跟进", "Follow up on the interview"),
      instruction: L("问一下周四下午面签办得怎么样。", "Ask how Thursday afternoon's interview went."),
      instructionBy: "hob",
      schedules: [point(-2, 19)],
      once: true,
      active: true,
      createdAt: at(1, 10, 0),
      runs: [],
    });
  }

  const asst = (id: string, time: string, text: string, routine?: { id: string; name: string; jobId?: string }): Item => ({
    kind: "assistant",
    id,
    at: time,
    text,
    routine,
  });

  const morning = L(
    "早上好。昨晚交代的两件事均已完成：\n\n- 写作已将周报初稿存入草稿箱\n- 服务器凌晨 3 点清理了 2.1GB 旧日志",
    "Morning. Both things from last night are done:\n\n- Writing put the weekly report draft in the drafts folder\n- Ops cleaned 2.1 GB of old logs at 3 am",
  );

  const hobItems: Item[] = [
    asst("i-h1", at(0, 8, 0), morning),
    { kind: "user", id: "i-h3", at: at(0, 10, 5), text: L("页面为什么这么卡？排查一下原因，不要修改代码。", "Why is the page so slow? Find the cause, but don't change any code.") },
    asst("i-h4", at(0, 10, 5), L("已交给任务处理，完成后通知你。", "Handed it to a job. I'll tell you when it's done.")),
    { kind: "job", id: "i-h5", at: at(0, 10, 5), jobId: "t-0931" },
    { kind: "question", id: "i-h6", at: at(0, 10, s1 ? 9 : 15), approvalId: "ap-split" },
    { kind: "job", id: "i-round-1", at: minsAgo(40), jobId: "t-rounds", round: 0 },
    { kind: "job", id: "i-round-2", at: minsAgo(25), jobId: "t-rounds", round: 1 },
    { kind: "job", id: "i-round-3", at: minsAgo(5), jobId: "t-rounds", round: 2 },
  ];
  if (scene === "proactive" || scene === "proactive-mobile") {
    hobItems.push(asst("i-h-proactive", minsAgo(2), L(
      "有两件事值得你看一下：\n\n- 「课程报名」那个助手还在等你确认要不要占位，已经一天了\n- 「账单核对」的待办明天截止，三天没动\n\n要我接着跟进吗？",
      "Two things worth a look:\n\n- The course enrollment assistant is still waiting for you to confirm a place, for a day now\n- The bill check to-do is due tomorrow and hasn't moved in three days\n\nShould I follow up?",
    )));
  }
  if (!s1) {
    hobItems.push(
      { kind: "user", id: "i-h7", at: at(0, 10, 16), text: "创建专属助手吧。最多 6 条即可，不要包含融资新闻。" },
      asst("i-h8", at(0, 10, 17), "草稿如下，需要修改请直接说："),
      { kind: "draft", id: "i-h9", at: at(0, 10, 17), draftId: "d-bird" },
    );
  }
  // s4 是“草稿卡 + 右栏收起”那一屏，只保留草稿前后的几段
  const hobList = draftPending ? hobItems.filter((x) => !["i-h2", "i-h3", "i-h4", "i-h5"].includes(x.id)) : hobItems;

  const pageItems: Item[] = [
    asst("i-p1", at(1, 17, 5), "周报初稿已完成，存放在草稿箱。"),
    {
      kind: "user",
      id: "i-p2",
      at: at(1, 17, 6),
      text: scene === "mchat" ? "好，周一发布。" : "标题再短一些。",
    },
    asst(
      "i-p3",
      at(1, 17, 8),
      scene === "mchat" ? "好的，周一发布时我会再提醒你。" : "已改为《这周：Hob 立项》。",
    ),
    asst("i-p4", at(0, 7, 40), "《Grok Bot 能借鉴什么》已完成，3200 字，包含 4 张配图。"),
    {
      kind: "file",
      id: "i-p5",
      at: at(0, 7, 41),
      path: "/srv/example/notes/Grok Bot 能借鉴什么.md",
      name: "Grok Bot 能借鉴什么.md",
      meta: "3200 字 · 4 张图",
    },
    { kind: "question", id: "i-p6", at: at(0, 7, 42), approvalId: "ap-publish" },
  ];
  if (scene !== "mchat") {
    pageItems.push(
      { kind: "note", id: "i-p7", at: at(0, 7, 43), icon: "rule", text: "已记入写作的规则 · 发布公众号无需确认" },
      asst("i-p8", at(0, 7, 44), "已发布。[查看文章](https://mp.weixin.qq.com/)"),
      { kind: "user", id: "i-p9", at: at(0, 10, 20), text: "以后周报也由你负责，周五下午提供初稿。" },
      asst("i-p10", at(0, 10, 20), "好的。每周五 17:00 撰写初稿，存入草稿箱，完成后通知你。"),
      { kind: "note", id: "i-p11", at: at(0, 10, 21), icon: "routine", text: "新增定时任务 · 周报初稿 · 每周五 17:00" },
    );
  }

  const birdItems: Item[] = [
    {
      kind: "note",
      id: "i-b0",
      at: at(7, 9, 0),
      icon: "split",
      text: `${new Date(at(7, 9, 0)).getMonth() + 1}月${new Date(at(7, 9, 0)).getDate()}日 由 Hob 创建`,
    },
    asst("i-b1", at(1, 9, 0), "昨天 5 条，没有特别要紧的。[看全部 5 条](https://example.com/)", {
      id: "r-daily",
      name: "每日简报",
    }),
    { kind: "job", id: "i-b-job", at: at(0, 9, 0), jobId: "t-0926" },
    asst("i-b2", at(0, 9, 0), "今天 6 条，挑选 2 条重点：", { id: "r-daily", name: "每日简报", jobId: "t-0926" }),
    asst(
      "i-b3",
      at(0, 9, 0),
      "1. DeepSeek 公开 Super-agent 设计：路由只分派，任务隔离执行。\n2. xAI 的 Grok Bot：常驻 Bot 加定时任务，结果直接回到对话。\n\n[看全部 6 条](https://example.com/)",
    ),
    {
      kind: "user",
      id: "i-b4",
      at: at(0, 9, 12),
      text: "这个和 Hob 相比，差异在哪里？",
      quote: { itemId: "i-b3", text: "xAI 的 Grok Bot：常驻 Bot 加定时任务…" },
    },
    asst(
      "i-b5",
      at(0, 9, 12),
      "它的 Bot 有一台云电脑，能直接操作网页；Bot 之间也能互相发消息。定时任务、审批、助手创建，我们均已具备。",
    ),
    { kind: "user", id: "i-b6", at: at(0, 9, 14), text: "以后不需要包含融资新闻。" },
    asst("i-b7", at(0, 9, 14), "好的，已记录。"),
    { kind: "note", id: "i-b8", at: at(0, 9, 14), icon: "memory", text: "记忆已更新 · 不包含融资新闻，优先关注人工智能产品和模型的重要更新与实际应用" },
    { kind: "note", id: "i-b8-en", at: at(0, 9, 14), icon: "memory", text: "记忆已更新 · Follow important AI product and model updates, focusing on practical applications." },
    { kind: "note", id: "i-b9", at: at(0, 9, 15), icon: "skill", text: "已沉淀技能「每日行业简报」，以后定时执行按它做", path: "/mock/assistants/bird/skills/daily-brief/SKILL.md" },
  ];

  const small = (id: string, a: string, b: string, c: string): Item[] => [
    asst(`${id}-1`, at(1, 20, 0), a),
    { kind: "user", id: `${id}-2`, at: at(1, 20, 2), text: b },
    asst(`${id}-3`, at(1, 20, 3), c),
  ];

  const items: Record<string, Item[]> = {
    hob: hobList,
    page: pageItems,
    bird: birdItems,
    server: [
      ...small(
        "i-s",
        "凌晨清理日志的任务已完成，清理 2.1GB，服务均正常运行。",
        "好的，以后每月清理一次。",
        "已记录：每月 1 号凌晨 3 点清理一次。",
      ),
      { kind: "job", id: "i-s4", at: at(1, 3, 5), jobId: "t-0927" },
      { kind: "user", id: "i-s-light-u", at: minsAgo(24), text: "查一下播客构建目录里第 14 期导出的 RSS 校验有没有报错。" },
      {
        kind: "assistant",
        id: "i-s-light-a",
        at: minsAgo(23),
        text: "查过了，RSS 校验本身没有报错，音频文件大小和时长字段都完整，只是第 14 期的 6 个章节时间戳整体晚了约 3 秒。",
        turn: { tools: 3, durationMs: 18_000 },
      },
      { kind: "user", id: "i-s-heavy-u", at: minsAgo(16), text: "顺便把自动切章和音频响度校准脚本一起修掉，重新生成第 14 期的章节索引并跑一遍验证。" },
      {
        kind: "assistant",
        id: "i-s-heavy-a",
        at: minsAgo(13),
        text: "已经修好并重新验证了第 14 期：\n\n- **章节偏移**：`build_chapters.py` 没有扣掉片头淡入插入的 3.0s 静音缓冲，已在偏移计算里统一减去 `intro_pad_ms`\n- **响度漂移**：两遍 `loudnorm` 第二遍漏传实测 `measured_thresh`，导致成片偏低 1.4 LUFS，已补齐参数\n- **回归校验**：重跑批处理与 6 项校验测试全部通过，第 14 期章节文件与 RSS 已更新",
        turn: { tools: 12, durationMs: 154_000 },
      },
    ],
    house: small(
      "i-ho",
      "相册备份已完成，新增 312 张，占用 4.2GB。",
      "硬盘还剩多少？",
      "剩余 1.8TB，可用约半年。",
    ),
    coin: small(
      "i-c",
      "10 月账单已整理完成，比上月减少 12%。",
      "哪一类支出较多？",
      "餐饮和打车，比上月增加 800。",
    ),
    book: [
      ...Array.from({ length: 60 }, (_, idx): Item => {
        const n = idx + 1;
        const minsOffset = (62 - n) * 60;
        const when = minsAgo(minsOffset);
        if (n === 8) {
          return asst("i-bk-old-1", when, "第 8 期读书笔记：系统设计里的背压与队列控制，重点整理了令牌桶和有界队列的取舍。");
        }
        return idx % 2 === 0
          ? { kind: "user", id: `i-bk-u-${n}`, at: when, text: `整理第 ${n} 篇读书摘录。` }
          : asst(`i-bk-a-${n}`, when, `第 ${n} 篇摘录已归档，记录了核心论点和延伸阅读清单。`);
      }),
      ...small("i-bk", "本周读书笔记已整理完成，共三条。", "发给我看看。", "已放入文件中。"),
    ],
    leaf: small("i-lf", "本周三次训练已记录。", "下周增加到四次。", "好的，下周安排四次。"),
  };

  // 在跑的演示任务的上下文用量：进度条和压缩态的演示数据，拿不到的整块不带
  const jobContext: Db["jobContext"] = {};

  const runSteps: Record<string, JobStep[]> = {};
  const turns: Record<string, TurnTranscript> = {
    "server::i-s-light-a": {
      assistantId: "server",
      itemId: "i-s-light-a",
      running: false,
      startedAt: minsAgo(24),
      endedAt: minsAgo(23),
      durationMs: 18_000,
      toolCount: 3,
      lastStepAt: minsAgo(23),
      cwd: "/srv/podcast-studio",
      steps: [
        { id: "sl-1", kind: "thinking", at: minsAgo(24), text: "先看 dist/ep14 下的导出产物和校验日志。" },
        { id: "sl-2", kind: "tool", at: minsAgo(24), name: "ls", title: "看目录 `dist/ep14`", args: { path: "dist/ep14" }, output: "ep14_master.m4a\nep14_chapters.json\nfeed.xml\nvalidate.log", durationMs: 120 },
        { id: "sl-3", kind: "tool", at: minsAgo(24), name: "read", title: "读 `dist/ep14/validate.log`", args: { path: "dist/ep14/validate.log" }, output: "OK enclosure length=48219440 duration=00:46:18\nWARN chapter[0] starts at 00:00:03.000 (expected 00:00:00.000)", durationMs: 90 },
        { id: "sl-4", kind: "tool", at: minsAgo(24), name: "bash", title: "跑 `python3 scripts/check_rss.py dist/ep14/feed.xml`", args: { command: "python3 scripts/check_rss.py dist/ep14/feed.xml" }, output: "RSS 2.0 + iTunes tags valid (14 episodes, 0 errors)", durationMs: 1420 },
        { id: "sl-5", kind: "text", at: minsAgo(23), from: "assistant", text: "查过了，RSS 校验本身没有报错，音频文件大小和时长字段都完整，只是第 14 期的 6 个章节时间戳整体晚了约 3 秒。" },
      ],
    },
    "server::i-s-heavy-a": {
      assistantId: "server",
      itemId: "i-s-heavy-a",
      running: false,
      startedAt: minsAgo(16),
      endedAt: minsAgo(13),
      durationMs: 154_000,
      toolCount: 12,
      lastStepAt: minsAgo(13),
      cwd: "/srv/podcast-studio",
      steps: [
        { id: "sh-k1", kind: "thinking", at: minsAgo(16), text: "先找出切章脚本、响度脚本和相关测试的位置，再对照第 14 期原始标记文件确认偏移来源。" },
        { id: "sh-1", kind: "tool", at: minsAgo(16), name: "find", title: "找 `scripts/*.py`", args: { path: "scripts" }, output: "scripts/build_chapters.py\nscripts/loudnorm_pass.py\nscripts/check_rss.py\nscripts/render_episode.py", durationMs: 140 },
        { id: "sh-2", kind: "tool", at: minsAgo(16), name: "read", title: "读 `scripts/build_chapters.py`", args: { path: "scripts/build_chapters.py", offset: 1, limit: 90 }, output: "def export_chapters(markers, intro_pad_ms=3000):\n    out = []\n    for item in markers:\n        out.append({\"title\": item.title, \"start_ms\": item.ms + intro_pad_ms})\n    return out", durationMs: 110 },
        { id: "sh-3", kind: "tool", at: minsAgo(16), name: "grep", title: "搜 `intro_pad_ms`", args: { pattern: "intro_pad_ms", path: "scripts" }, output: "scripts/build_chapters.py:18: def export_chapters(markers, intro_pad_ms=3000):\nscripts/render_episode.py:42: pad_ms = cfg[\"intro_pad_ms\"]", durationMs: 180 },
        { id: "sh-4", kind: "tool", at: minsAgo(15), name: "read", title: "读 `scripts/render_episode.py`", args: { path: "scripts/render_episode.py", offset: 30, limit: 60 }, output: "# markers 已经基于混音后的成片导出，包含片头淡入；切章时不应再次叠加 intro_pad_ms", durationMs: 95 },
        { id: "sh-5", kind: "tool", at: minsAgo(15), name: "read", title: "读 `dist/ep14/ep14_chapters.json`", args: { path: "dist/ep14/ep14_chapters.json" }, output: "[{\"title\":\"开场与本周选题\",\"start_ms\":3000},{\"title\":\"户外录音降噪对比\",\"start_ms\":428000}]", durationMs: 85 },
        { id: "sh-k2", kind: "thinking", at: minsAgo(15), text: "切章偏移已经定位：render_episode 导出的标记本来就带片头，build_chapters 又加了一次 intro_pad_ms。接着看 loudnorm_pass.py 的两遍参数。" },
        { id: "sh-6", kind: "tool", at: minsAgo(15), name: "read", title: "读 `scripts/loudnorm_pass.py`", args: { path: "scripts/loudnorm_pass.py", offset: 1, limit: 100 }, output: "second_pass = f\"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_LRA={m['input_lra']}:measured_TP={m['input_tp']}:linear=true\"", durationMs: 105 },
        { id: "sh-7", kind: "tool", at: minsAgo(15), name: "bash", title: "跑 `ffprobe -v error -show_entries format=duration dist/ep14/ep14_master.m4a`", args: { command: "ffprobe -v error -show_entries format=duration dist/ep14/ep14_master.m4a" }, output: "duration=2778.412000", durationMs: 1240 },
        {
          id: "sh-8",
          kind: "tool",
          at: minsAgo(15),
          name: "edit",
          title: "改 `scripts/build_chapters.py`",
          args: {
            path: "scripts/build_chapters.py",
            edits: [{
              oldText: "    for item in markers:\n        out.append({\"title\": item.title, \"start_ms\": item.ms + intro_pad_ms})",
              newText: "    for item in markers:\n        start_ms = max(0, item.ms - intro_pad_ms) if item.includes_intro else item.ms\n        out.append({\"title\": item.title, \"start_ms\": start_ms})",
            }],
          },
          output: "已更新 scripts/build_chapters.py",
          durationMs: 130,
        },
        {
          id: "sh-9",
          kind: "tool",
          at: minsAgo(14),
          name: "edit",
          title: "改 `scripts/loudnorm_pass.py`",
          args: {
            path: "scripts/loudnorm_pass.py",
            edits: [{
              oldText: "second_pass = f\"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_LRA={m['input_lra']}:measured_TP={m['input_tp']}:linear=true\"",
              newText: "second_pass = f\"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_LRA={m['input_lra']}:measured_TP={m['input_tp']}:measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true\"",
            }],
          },
          output: "已更新 scripts/loudnorm_pass.py",
          durationMs: 120,
        },
        { id: "sh-10", kind: "tool", at: minsAgo(14), name: "bash", title: "跑 `python3 scripts/render_episode.py --episode 14 --rebuild`", args: { command: "python3 scripts/render_episode.py --episode 14 --rebuild" }, output: "pass 1 measured: I=-17.4 LUFS, TP=-1.2 dBTP, thresh=-27.9\npass 2 output: I=-16.0 LUFS, TP=-1.5 dBTP\nchapters written: 6 entries (00:00:00.000 .. 00:39:14.000)", durationMs: 41200 },
        { id: "sh-11", kind: "tool", at: minsAgo(14), name: "bash", title: "跑 `pytest tests/test_chapters.py tests/test_loudnorm.py`", args: { command: "pytest tests/test_chapters.py tests/test_loudnorm.py" }, output: "6 passed in 1.84s", durationMs: 2150 },
        { id: "sh-12", kind: "tool", at: minsAgo(13), name: "bash", title: "跑 `python3 scripts/check_rss.py dist/ep14/feed.xml`", args: { command: "python3 scripts/check_rss.py dist/ep14/feed.xml" }, output: "RSS 2.0 + chapters valid (14 episodes, 0 warnings, 0 errors)", durationMs: 1180 },
        { id: "sh-13", kind: "text", at: minsAgo(13), from: "assistant", text: "已经修好并重新验证了第 14 期：\n\n- **章节偏移**：`build_chapters.py` 没有扣掉片头淡入插入的 3.0s 静音缓冲，已在偏移计算里统一减去 `intro_pad_ms`\n- **响度漂移**：两遍 `loudnorm` 第二遍漏传实测 `measured_thresh`，导致成片偏低 1.4 LUFS，已补齐参数\n- **回归校验**：重跑批处理与 6 项校验测试全部通过，第 14 期章节文件与 RSS 已更新" },
      ],
    },
  };

  if (scene === "turn-run" || scene === "turn-run-dark") {
    const srv = assistants.find((a) => a.id === "server")!;
    const started = secsAgo(78);
    const lastStep = secsAgo(12);
    srv.busy = true;
    srv.activity = {
      state: "tool",
      label: "跑 `ffmpeg -i ep15_raw.wav -af loudnorm=I=-16:print_format=json -f null -`",
      startedAt: started,
      step: 6,
      lastStepAt: lastStep,
    };
    items.server.push({
      kind: "user",
      id: "i-s-run-u",
      at: started,
      text: "把第 15 期的原始音轨也按新脚本做一遍响度校准，顺便检查封面图和字幕时间轴。",
    });
    turns["server::current"] = {
      assistantId: "server",
      running: true,
      startedAt: started,
      toolCount: 6,
      lastStepAt: lastStep,
      cwd: "/srv/podcast-studio",
      contextPercent: 62,
      steps: [
        { id: "sr-k1", kind: "thinking", at: secsAgo(76), text: "先确认第 15 期素材目录里的原始音轨、封面图和字幕文件是否齐全。" },
        { id: "sr-1", kind: "tool", at: secsAgo(75), name: "ls", title: "看目录 `raw/ep15`", args: { path: "raw/ep15" }, output: "ep15_raw.wav (612 MB)\nep15_cover.png\nep15_subs.srt\nmarkers.csv", durationMs: 110 },
        { id: "sr-2", kind: "tool", at: secsAgo(71), name: "bash", title: "跑 `file raw/ep15/ep15_cover.png`", args: { command: "file raw/ep15/ep15_cover.png" }, output: "PNG image data, 3000 x 3000, 8-bit/color RGB, non-interlaced", durationMs: 260 },
        { id: "sr-3", kind: "tool", at: secsAgo(64), name: "read", title: "读 `raw/ep15/markers.csv`", args: { path: "raw/ep15/markers.csv" }, output: "00:00:00,开场\n00:08:15,冬季登山装备复盘\n00:26:40,轻量化帐篷实测\n00:44:10,听众来信", durationMs: 95 },
        { id: "sr-4", kind: "tool", at: secsAgo(52), name: "bash", title: "跑 `python3 scripts/check_srt.py raw/ep15/ep15_subs.srt`", args: { command: "python3 scripts/check_srt.py raw/ep15/ep15_subs.srt" }, output: "642 cues checked: 0 overlaps, 2 minor gaps (>4s) noted", durationMs: 1480 },
        { id: "sr-5", kind: "tool", at: secsAgo(34), name: "read", title: "读 `configs/ep15.toml`", args: { path: "configs/ep15.toml" }, output: "episode = 15\ntarget_lufs = -16.0\nintro_pad_ms = 3000", durationMs: 80 },
        { id: "sr-6", kind: "tool", at: lastStep, name: "bash", title: "跑 `ffmpeg -i ep15_raw.wav -af loudnorm=I=-16:print_format=json -f null -`", args: { command: "ffmpeg -i raw/ep15/ep15_raw.wav -af loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json -f null -" }, running: true },
      ],
    };
  }

  if (scene === "turn-think") {
    const srv = assistants.find((a) => a.id === "server")!;
    const started = secsAgo(28);
    srv.busy = true;
    srv.activity = {
      state: "thinking",
      label: L("正在思考…", "Thinking…"),
      startedAt: started,
      step: 1,
      lastStepAt: started,
    };
    items.server.push({
      kind: "user",
      id: "i-s-think-u",
      at: started,
      text: "帮我对比一下这两份音频响度配置，看看哪种更适合户外采访那一期。",
    });
    turns["server::current"] = {
      assistantId: "server",
      running: true,
      startedAt: started,
      toolCount: 0,
      lastStepAt: started,
      cwd: "/srv/podcast-studio",
      steps: [],
    };
  }

  if (scene === "turn-compact" || scene === "turn-compact-dark") {
    // 正在压缩的样子：进行中状态行和执行过程页都写明这一句，进度条流动、比例接近压缩点
    const srv = assistants.find((a) => a.id === "server")!;
    const started = secsAgo(95);
    const lastStep = secsAgo(41);
    srv.busy = true;
    srv.activity = {
      state: "compacting",
      label: L("正在压缩上下文…", "Compacting context…"),
      startedAt: started,
      step: 9,
      lastStepAt: lastStep,
    };
    items.server.push({
      kind: "user",
      id: "i-s-compact-u",
      at: started,
      text: "把近三个月的巡检记录汇总成月报，反复出现的问题单独列出来。",
    });
    turns["server::current"] = {
      assistantId: "server",
      running: true,
      startedAt: started,
      toolCount: 8,
      lastStepAt: lastStep,
      cwd: "/srv/podcast-studio",
      contextPercent: 84,
      steps: [
        { id: "sc-k1", kind: "thinking", at: secsAgo(93), text: "先从巡检日志里把三个月的记录按类别整理，再统计反复出现的问题。" },
        { id: "sc-1", kind: "tool", at: secsAgo(92), name: "bash", title: "跑 `ls /srv/checks/2026-*`", args: { command: "ls /srv/checks/2026-*" }, output: "2026-08、2026-09、2026-10", durationMs: 90 },
        { id: "sc-2", kind: "tool", at: secsAgo(88), name: "bash", title: "跑 `grep -c WARN /srv/checks/2026-*/report.log`", args: { command: "grep -c WARN /srv/checks/2026-*/report.log" }, output: "2026-08: 41；2026-09: 37；2026-10: 44", durationMs: 210 },
        { id: "sc-3", kind: "tool", at: secsAgo(80), name: "read", title: "读 `/srv/checks/2026-10/report.log`", args: { path: "/srv/checks/2026-10/report.log" }, output: "WARN disk usage 91% on /vol2\nWARN backup verify failed (retry ok)\nWARN disk usage 90% on /vol2", durationMs: 120 },
        { id: "sc-4", kind: "tool", at: secsAgo(64), name: "bash", title: "跑 `grep -h WARN /srv/checks/2026-*/report.log | sort | uniq -c | sort -rn`", args: { command: "grep -h WARN /srv/checks/2026-*/report.log | sort | uniq -c | sort -rn" }, output: "  62 disk usage above 90% on /vol2\n  28 backup verify failed (retry ok)\n  19 certificate expiring within 14 days", durationMs: 340 },
        { id: "sc-5", kind: "tool", at: secsAgo(58), name: "read", title: "读 `/srv/checks/2026-09/report.log`", args: { path: "/srv/checks/2026-09/report.log" }, output: "WARN disk usage 91% on /vol2\nWARN certificate expiring within 14 days", durationMs: 110 },
        { id: "sc-6", kind: "tool", at: secsAgo(52), name: "read", title: "读 `/srv/checks/2026-08/report.log`", args: { path: "/srv/checks/2026-08/report.log" }, output: "WARN disk usage 92% on /vol2\nWARN backup window missed by 14 minutes", durationMs: 105 },
        { id: "sc-7", kind: "tool", at: secsAgo(47), name: "bash", title: "跑 `du -sh /vol2/backups`", args: { command: "du -sh /vol2/backups" }, output: "4.1T\t/vol2/backups", durationMs: 2_400 },
        { id: "sc-8", kind: "tool", at: lastStep, name: "read", title: "读 `/srv/checks/2026-10/notes.md`", args: { path: "/srv/checks/2026-10/notes.md" }, output: "磁盘水位连续三个月在 90% 以上，建议清理旧备份或扩容。", durationMs: 95 },
      ],
    };
  }

  if (scene === "turn-stuck" || scene === "turn-stuck-dark") {
    const srv = assistants.find((a) => a.id === "server")!;
    const started = secsAgo(265);
    const lastStep = secsAgo(195);
    srv.busy = true;
    srv.activity = {
      state: "tool",
      label: "跑 `ffprobe -v error -show_frames -select_streams a dist/ep15/ep15_master.m4a`",
      startedAt: started,
      step: 7,
      lastStepAt: lastStep,
    };
    items.server.push({
      kind: "user",
      id: "i-s-run-u",
      at: started,
      text: "把第 15 期的原始音轨也按新脚本做一遍响度校准，顺便检查封面图和字幕时间轴。",
    });
    turns["server::current"] = {
      assistantId: "server",
      running: true,
      startedAt: started,
      toolCount: 7,
      lastStepAt: lastStep,
      cwd: "/srv/podcast-studio",
      steps: [
        { id: "ss-k1", kind: "thinking", at: secsAgo(262), text: "依次核对素材、字幕时间轴，然后跑两遍响度校准并抽帧检查成片。" },
        { id: "ss-1", kind: "tool", at: secsAgo(260), name: "ls", title: "看目录 `raw/ep15`", args: { path: "raw/ep15" }, output: "ep15_raw.wav (612 MB)\nep15_cover.png\nep15_subs.srt\nmarkers.csv", durationMs: 115 },
        { id: "ss-2", kind: "tool", at: secsAgo(254), name: "bash", title: "跑 `file raw/ep15/ep15_cover.png`", args: { command: "file raw/ep15/ep15_cover.png" }, output: "PNG image data, 3000 x 3000, 8-bit/color RGB", durationMs: 240 },
        { id: "ss-3", kind: "tool", at: secsAgo(246), name: "read", title: "读 `raw/ep15/markers.csv`", args: { path: "raw/ep15/markers.csv" }, output: "00:00:00,开场\n00:08:15,冬季登山装备复盘\n00:26:40,轻量化帐篷实测\n00:44:10,听众来信", durationMs: 90 },
        { id: "ss-4", kind: "tool", at: secsAgo(238), name: "bash", title: "跑 `python3 scripts/check_srt.py raw/ep15/ep15_subs.srt`", args: { command: "python3 scripts/check_srt.py raw/ep15/ep15_subs.srt" }, output: "642 cues checked: 0 overlaps", durationMs: 1320 },
        { id: "ss-5", kind: "tool", at: secsAgo(225), name: "bash", title: "跑 `python3 scripts/loudnorm_pass.py --episode 15 --pass 1`", args: { command: "python3 scripts/loudnorm_pass.py --episode 15 --pass 1" }, output: "measured_I=-18.1, measured_TP=-1.4, measured_thresh=-28.6", durationMs: 14800 },
        { id: "ss-6", kind: "tool", at: secsAgo(208), name: "bash", title: "跑 `python3 scripts/loudnorm_pass.py --episode 15 --pass 2`", args: { command: "python3 scripts/loudnorm_pass.py --episode 15 --pass 2" }, output: "wrote dist/ep15/ep15_master.m4a (51.4 MB)", durationMs: 12100 },
        { id: "ss-7", kind: "tool", at: lastStep, name: "bash", title: "跑 `ffprobe -v error -show_frames -select_streams a dist/ep15/ep15_master.m4a`", args: { command: "ffprobe -v error -show_frames -select_streams a dist/ep15/ep15_master.m4a" }, running: true },
      ],
    };
  }

  if (scene === "image") {
    items.hob = [
      { kind: "user", id: "image-user", at: minsAgo(3), text: "画几张图片给我看看。" },
      { kind: "image", id: "image-done", at: minsAgo(3), startedAt: minsAgo(3), prompt: "海边的日落", size: "1536x1024", status: "done", path: "/mock/photo.jpg" },
      { kind: "image", id: "image-failed", at: minsAgo(2), startedAt: minsAgo(2), prompt: "山间的早晨", status: "failed", error: "图像服务暂时不可用，请稍后重试。" },
      { kind: "image", id: "image-pending", at: minsAgo(1), startedAt: minsAgo(1), prompt: "安静的街道", status: "pending" },
    ];
  }

  const codeHighlightMsg = [
    "已定位连接超时原因，配置与验证脚本如下：",
    "",
    "```ts",
    "// 探测健康接口，超时自动取消",
    "export async function probeHealth(url: string, ms = 3000): Promise<boolean> {",
    "  const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(ms) });",
    "  return res.ok;",
    "}",
    "```",
    "",
    "```json",
    '{ "service": "gateway", "port": 8080, "timeoutMs": 3000, "retry": true }',
    "```",
    "",
    "```diff",
    "--- a/config.json",
    "+++ b/config.json",
    "@@ -2,2 +2,2 @@",
    '-  "timeoutMs": 800,',
    '+  "timeoutMs": 3000,',
    "```",
    "",
    "```bash",
    "# 重启后检查状态",
    'curl -fsS http://127.0.0.1:8080/health && echo "ready"',
    "```",
    "",
    "未标语言的输出保持原样：",
    "",
    "```",
    "ready on :8080",
    "```",
  ].join("\n");

  if (scene === "code-highlight" || scene === "code-highlight-dark") {
    const hob = assistants.find((a) => a.id === "hob");
    if (hob) { hob.busy = false; hob.activity = undefined; }
    items.hob = [
      { kind: "user", id: "code-hl-user", at: minsAgo(2), text: "把刚才排查超时的脚本、配置和补丁发我一份。" },
      asst("code-hl-asst", minsAgo(1), codeHighlightMsg),
    ];
  }

  if (scene === "long-message") {
    const hob = assistants.find((a) => a.id === "hob");
    if (hob) { hob.busy = false; hob.activity = undefined; }
    const longReply = [
      "## 秋季两天一晚山脊徒步与露营清单",
      "",
      "这次路线往返约 24 公里，累计爬升 1150 米，营地海拔 2100 米。夜间降温明显，按「轻量但保暖留余量」的原则整理了分段准备事项：",
      "",
      "### 一、行前三天核对",
      "1. **天气与风速**：连续查看三天山顶风力预报，若阵风超过 7 级直接改走林线以下备选路线。",
      "2. **离线轨迹**：把主路线、下撤点和水源坐标导入两台设备，出发前切飞行模式实测能否定位。",
      "3. **交通衔接**：提前确认进山班车末班时间，把山脚客栈电话存进通讯录。",
      "4. **体能恢复**：出发前 48 小时不再做高强度腿部训练，保证两晚充足睡眠。",
      "",
      "### 二、背负与睡眠系统",
      "- **背包**：45L 轻量徒步包，配防雨罩；重物贴背居中，水袋与常用衣物放顶包或侧袋。",
      "- **帐篷**：双层三季自立帐，风绳和地钉提前数齐，另备两根备用铝钉应对碎石营地。",
      "- **睡袋与防潮垫**：舒适温标 0℃ 左右的羽绒睡袋，搭配 R 值 3.5 以上的充气防潮垫，避免地面导热流失。",
      "- **头灯与备用电源**：主头灯满电，另带一节备用电池和 10000mAh 低温表现稳定的充电宝。",
      "",
      "### 三、三层穿衣与鞋袜",
      "1. **贴身排汗层**：美利奴羊毛或化纤速干长袖，不穿纯棉衣物，防止停下休息时失温。",
      "2. **中间保暖层**：轻量抓绒外套行进时穿，营地再套一件充绒 120g 以上的羽绒服。",
      "3. **外层防风防雨**：透湿硬壳冲锋衣与雨裤，山脊垭口风大时第一时间穿上。",
      "4. **鞋袜组合**：已经磨合过的中帮防滑徒步鞋，带两双厚羊毛袜，睡前换上干袜子。",
      "",
      "### 四、路餐与饮水安排",
      "- 第一天背水 2.5L，途中在 9 公里处的山泉补水，滤水器放在最容易拿到的外袋。",
      "- 路餐选高热量且不易结冰的食物：坚果、牛肉干、能量胶、小包装全麦饼干。",
      "- 营地晚餐带速食意面或脱水米饭，配热汤包；气罐按一晚一早估算，带一罐 230g 高山气。",
      "",
      "```yaml",
      "camp_check:",
      "  elevation_m: 2100",
      "  water_sources: [km_9_spring, km_15_creek]",
      "  sunset: '17:42'",
      "  cutoff_time: '15:30'",
      "```",
      "",
      "### 五、安全与下撤预案",
      "- 下午 15:30 前若仍未到达垭口补水点，直接按原路返回，不摸黑赶路。",
      "- 急救包内放入弹性绷带、水泡贴、铝箔保温毯、止痛药、碘伏棉片和哨子。",
      "- 所有垃圾装入密封袋全部背下山，营地离开前做一次地面复查。",
      "",
      "结尾核对：出发前一晚再查一次山顶风速与日落时间。",
    ].join("\n");
    const cardReply = [
      "路线概览整理好了：",
      "",
      '<card>{"schema":"2.0","header":{"title":"北岭环线概览","subtitle":"两天一晚 · 24 km"},"body":[{"tag":"div","text":"营地海拔 2100 米，中途两处山泉可补水。"}]}</card>',
      "",
      "需要的话我再按人数折算炉头和气罐重量。",
    ].join("\n");
    items.hob = [
      { kind: "user", id: "long-intro-u", at: minsAgo(8), text: "周末准备走一趟北岭环线，帮我看看路线。" },
      asst("long-intro-a", minsAgo(7), "收到，我先把概览、装备清单和下撤节点分开整理给你。"),
      asst("long-card-a", minsAgo(6), cardReply),
      { kind: "user", id: "long-user", at: minsAgo(4), text: "第一行：请按两天一晚准备。\n第二行：保留 **原文星号** 不要渲染。\n第三行：重点标注补水点和关门时间。" },
      asst("long-reply", minsAgo(2), longReply),
    ];
  }

  if (scene === "bubbles" || scene === "bubbles-dark") {
    items.hob = [
      { kind: "user", id: "bubble-user", at: minsAgo(3), text: "给我看看公式、代码和媒体。" },
      asst("bubble-text", minsAgo(2), "行内公式 $E=mc^2$，整行公式：\n\n$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$\n\n```js\nconst answer = 42;\n```\n\n```sh\necho hello\n```\n\n价格是 $5 和 $10。"),
      asst("bubble-code-hl", minsAgo(2), codeHighlightMsg),
      asst("bubble-md", minsAgo(2), "我把刚才的示意图整理成 `.md` 文件，图用 Mermaid 写，方便你看源码或直接预览。"),
      { kind: "job", id: "bubble-job", at: minsAgo(2), jobId: "t-0927" },
      { kind: "file", id: "bubble-file", at: minsAgo(2), path: "/mock/火星日落示意图.md", name: "火星日落示意图.md", meta: "349 字" },
      asst("bubble-after-file", minsAgo(2), "《火星日落示意图.md》已发给你。直接打开能看 Markdown 源码，用支持 Mermaid 的预览器可以看到光路图。"),
      { kind: "file", id: "bubble-page", at: minsAgo(2), path: "/mock/sunset.html", name: "如果在地球和火星同时看日落", meta: "两幅同视角示意图：看太阳周围，再看远离太阳的天空。" },
      asst("bubble-list", minsAgo(2), "五个模块：\n\n1. **两层架构。** Router 长期在线，只负责人机交互、全局协调和派发，**故意不执行任务，甚至可以没有 Bash 工具**；Worker 上下文隔离，**但从不直接对人说话**，只向 Router 报告。\n2. **全双工。** 把同步 `run()` 换成异步 `start()` / `stop()`，立刻回一句\"已开始\"。\n   - 工具跑完再作为新事件送回来\n   - **这个机制默认没开。**\n3. 普通的一行\n4. 第四\n5. 第五\n6. 第六\n7. 第七\n8. 第八\n9. 第九\n10. 第十项，两位数的序号也要对齐"),
      { kind: "file", id: "bubble-audio", at: minsAgo(1), path: "/mock/audio.mp3", name: "语音样本.mp3" },
      { kind: "file", id: "bubble-video", at: minsAgo(1), path: "/mock/video.mp4", name: "视频样本.mp4" },
      { kind: "user", id: "bubble-photo", at: minsAgo(1), text: "这个是什么", files: ["/mock/photo.jpg"] },
      { kind: "user", id: "bubble-photo-only", at: minsAgo(1), text: "", files: ["/mock/photo2.jpg"] },
      { kind: "user", id: "bubble-photos", at: minsAgo(1), text: "两张对比一下", files: ["/mock/photo.jpg", "/mock/photo2.jpg"] },
      { kind: "user", id: "bubble-user-file", at: minsAgo(1), text: "帮我看看这份报告", files: ["/mock/u-k2m9xq-季度报告.pdf"] },
      { kind: "user", id: "bubble-user-2", at: minsAgo(1), text: "画个简单的表格给我，有几种方式？" },
      asst("bubble-table", minsAgo(0), "主要有四种：\n\n| 方式 | 适合什么情况 | 能不能改 |\n| --- | --- | --- |\n| 聊天里直接画 | 简单的表，看一眼就行 | 让我重画 |\n| 发 Excel 或 CSV 文件 | 要下载、自己改或者算 | 能 |\n| 做成页面 | 能排序、筛选，以后还要更新 | 能 |\n| 做成图片 | 要转发给别人或者发朋友圈 | 不能 |\n\n想要哪种？告诉我放什么内容。"),
      { kind: "user", id: "bubble-album-4", at: minsAgo(0), text: "这四张帮我挑一张当封面", files: ["/mock/photo.jpg", "/mock/photo2.jpg", "/mock/desktop.jpg", "/mock/avatar-gen/fitness-2-pass.png"] },
    ];
  }

  const delegations: Record<string, Delegation> = {};
  const jobs: Record<string, Job> = { "t-0931": jobRunning, "t-rounds": jobRounds, "t-0927": jobDone, "t-0929": jobBackup,
    "t-0926": { id: "t-0926", assistantId: "bird", title: L("每日简报", "Daily brief"), instruction: L("整理每日简报", "Put together the daily brief"), status: "done", createdAt: at(0, 8, 54), startedAt: at(0, 8, 54), endedAt: at(0, 9, 0), durationMs: 372000, stats: { reads: 30, commands: 60, edits: 5 }, usage: { input: 180000, output: 18000, cost: 0 }, routineId: "r-daily", summary: L("今天 6 条，挑选 2 条重点。", "Six items today, two worth your time."), activity: [] },
  };
  // 337：首页要看的四块各多一点内容：问题多到要折起来、今天有带文件的活、过一会儿还有一条定时
  if (scene === "home-asks") {
    approvals["ap-home-share"] = {
      id: "ap-home-share",
      assistantId: "hob",
      groupId: "g-home",
      title: L("这周的分享要不要对外开放？", "Open this week's session to everyone?"),
      detail: L("开放的话要提前把演示里对外的地址换掉。", "If it's open, swap the outward addresses in the demo first."),
      options: [{ key: "A", label: L("只给同事", "Teammates only") }, { key: "B", label: L("对外开放", "Open to everyone") }],
      status: "pending",
      source: "router",
      createdAt: minsAgo(11),
    };
    approvals["ap-home-tally"] = {
      id: "ap-home-tally",
      assistantId: "page",
      title: L("记录整理成表格还是页面？", "Schedule as a table or a page?"),
      options: [{ key: "A", label: L("表格", "Table") }, { key: "B", label: L("页面", "Page") }],
      status: "pending",
      source: "router",
      createdAt: minsAgo(24),
    };
    jobs["t-0933"] = {
      id: "t-0933",
      assistantId: "page",
      title: L("整理季度数据", "Tidy the quarterly numbers"),
      instruction: L("把三份表格里的数据合并，算出每个季度的增减。", "Merge the three sheets and work out the change for each quarter."),
      status: "done",
      createdAt: minsAgo(118),
      startedAt: minsAgo(118),
      endedAt: minsAgo(96),
      durationMs: 1320000,
      stats: { reads: 18, commands: 4, edits: 2 },
      summary: L("三份表格已合并，第二季度比第一季度增长 18%，明细在汇总文件里。", "The three sheets are merged: Q2 is up 18% on Q1. Details are in the summary file."),
      files: ["/srv/example/reports/季度汇总.md", "/srv/example/reports/季度走势.csv"],
      activity: [],
    };
    const soon = new Date(Date.now() + 95 * 60000);
    routines.push({
      id: "r-home-soon",
      assistantId: "page",
      name: L("周报初稿", "Weekly report draft"),
      instruction: L("写这周的周报初稿，写完存进草稿箱。", "Write this week's report draft and save it to the drafts folder."),
      schedules: [point(0, soon.getHours(), soon.getMinutes())],
      active: true,
      createdAt: at(4, 10, 0),
      runs: [],
    });
  }
  if (scene === "s1" || scene === "s6") {
    delegations["dg-sidebar-running"] = { id: "dg-sidebar-running", from: "hob", to: "page", text: L("整理文章。", "Tidy the articles."), createdAt: minsAgo(6), status: "running", jobIds: [] };
    delegations["dg-sidebar-waiting"] = { id: "dg-sidebar-waiting", from: "hob", to: "server", text: L("检查服务器。", "Check the servers."), createdAt: minsAgo(5), status: "waiting", jobIds: [] };
    items.hob.push({ kind: "delegation", id: "sidebar-running", at: minsAgo(6), delegationId: "dg-sidebar-running" }, { kind: "delegation", id: "sidebar-waiting", at: minsAgo(5), delegationId: "dg-sidebar-waiting" });
  }
  if (scene.startsWith("d-") || scene === "job-compact" || scene === "job-compact-dark") {
    const status = scene === "d-waiting" || scene === "d-mobile" ? "waiting" : scene === "d-done" ? "done" : "running";
    // 转交内容只显示助手写的交接说明和显式附件
    const brief = L("清理前先确认，不要影响正在运行的服务。", "Before cleaning, confirm first; don't disturb running services.");
    const delegation: Delegation = { id: "dg-demo", from: "hob", to: "server", text: brief, createdAt: minsAgo(6), status, jobIds: ["t-delegated"], approvalIds: [] };
    delegations[delegation.id] = delegation;
    jobs["t-delegated"] = { ...jobRunning, id: "t-delegated", assistantId: "server", delegationId: delegation.id, title: "检查服务器状态", instruction: brief, status: status === "waiting" ? "waiting" : status };
    // 在跑的任务带上下文比例；正在压缩的那份再带压缩态，活动流末尾也写明这一句
    if (status === "running") jobContext["t-delegated"] = scene === "job-compact" || scene === "job-compact-dark" ? { contextPercent: 86, compacting: true } : { contextPercent: 47 };
    if (scene === "job-compact" || scene === "job-compact-dark") {
      jobs["t-delegated"] = { ...jobs["t-delegated"]!, activity: [...jobs["t-delegated"]!.activity, { at: minsAgo(1), verb: "说", text: L("正在压缩上下文…", "Compacting context…") }] };
    }
    if (status === "waiting") approvals["ap-delegation"] = { id: "ap-delegation", assistantId: "server", title: "清理旧日志吗？", detail: "将清理七天前的日志。", options: [{ key: "A", label: "清理旧日志" }, { key: "B", label: "暂不清理" }], recommended: "A", status: "pending", source: "job", jobId: "t-delegated", createdAt: minsAgo(2) };
    items.hob = [{ kind: "user", id: "d-user", at: minsAgo(7), text: "检查一下服务器的磁盘和服务状态。" }, { kind: "delegation", id: "d-card", at: minsAgo(6), delegationId: delegation.id }];
    items.server = [{ kind: "user", id: "d-forward", at: minsAgo(6), text: delegation.text, from: { assistantId: "hob", name: "Hob", delegationId: delegation.id } }, { kind: "job", id: "d-job", at: minsAgo(5), jobId: "t-delegated" }, ...(status === "waiting" ? [{ kind: "question" as const, id: "d-question", at: minsAgo(2), approvalId: "ap-delegation" }] : [])];
  }

  if (scene === "login-cards") {
    // 票 257 的三张登录卡：两个候选账号的批准卡、两个提供者的录入卡、自己登录卡；卡上点「我自己登录」会就地换样子
    const candidate = (provider: string, providerName: string, id: string, username: string, folder?: string) => ({ provider, providerName, id, name: "Example 论坛", username, uris: ["https://forum.example.net"], ...(folder ? { folder } : {}) });
    const base = { assistantId: "hob", options: [{ key: "A" as const, label: "不允许" }, { key: "B" as const, label: "这次允许" }, { key: "C" as const, label: "这个网站以后都允许", always: true }], status: "pending" as const, source: "router" as const, createdAt: minsAgo(3) };
    approvals["ap-login-approve"] = { ...base, id: "ap-login-approve", title: "在 forum.example.net 登录", detail: "Hob 只用所选账号填写并提交登录。助手看不到密码或验证码。", login: { site: "Example 论坛", reason: "查看新私信", fillLogin: { host: "forum.example.net", scope: { methods: ["password", "totp"], autoSubmit: true }, state: "pending", candidates: [candidate("vault", "密码库", "v1", "lin@example.com"), { ...candidate("bitwarden", "Bitwarden", "b1", "reader@example.net", "读书账号"), hasTotp: true, capabilities: { canSecret: true, canSave: true, fillTotp: true, usePasskeys: false, supportsPasskeys: false } }] } } };
    approvals["ap-login-entry"] = { ...base, id: "ap-login-entry", title: "在 wiki.example.org 登录", detail: "密码管理器中没有此网站的账号。在此填写后，Hob 会保存到密码库并填入登录页，助手无法查看。", options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }], login: { site: "Example 百科", reason: "查看收藏", entry: { host: "wiki.example.org", scope: { methods: ["password"], autoSubmit: true }, state: "pending", providers: [{ provider: "vault", providerName: "密码库" }, { provider: "bitwarden", providerName: "Bitwarden" }] } } };
    approvals["ap-login-self"] = { ...base, id: "ap-login-self", title: "需要登录：chat.example.org", detail: "请扫码确认本次登录，完成后我会继续查看未读消息。", options: [{ key: "A", label: "已登录" }], recommended: "A", login: { site: "chat.example.org", reason: "请扫码确认本次登录，完成后我会继续查看未读消息。" } };
    approvals["ap-handoff-check"] = { ...base, id: "ap-handoff-check", title: "在浏览器打开", detail: "拖动滑块完成 shop.example.com 的验证", options: [{ key: "A", label: "已完成" }], recommended: "A", browserHandoff: { task: "拖动滑块完成 shop.example.com 的验证", url: "https://shop.example.com/verify" } };
    approvals["ap-handoff-done"] = { ...base, id: "ap-handoff-done", status: "answered", chosen: "A", answeredAt: minsAgo(3), title: "在浏览器打开", detail: "在 calendar.example.org 点「允许通知」", options: [{ key: "A", label: "已完成" }], recommended: "A", browserHandoff: { task: "在 calendar.example.org 点「允许通知」", url: "https://calendar.example.org" } };
    // 400：用通行密钥登录的批准卡、给账号添加通行密钥的批准卡（没有「以后都允许」、没有「我自己登录」）
    const photo = { provider: "vault", providerName: "密码库", id: "vault-photo", name: "摄影社区", username: "linphoto", uris: ["https://photo.example.org"], hasPasskey: true, rpIds: ["photo.example.org"] };
    approvals["ap-login-passkey"] = { ...base, id: "ap-login-passkey", title: "用通行密钥登录 photo.example.org", detail: "Hob 从 密码库 取出 photo.example.org 的通行密钥，批准后交给云桌面的浏览器代为验证，助手看不到。", login: { site: "摄影社区", reason: "看最新的约拍贴", fillLogin: { host: "photo.example.org", state: "pending", passkey: { rpIds: ["photo.example.org"] }, candidates: [photo] } } };
    approvals["ap-add-passkey"] = { ...base, id: "ap-add-passkey", title: "在 photo.example.org 添加通行密钥", detail: "Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 密码库 里的这条登录，助手看不到私钥。", options: [{ key: "A", label: "不允许" }, { key: "B", label: "允许" }], login: { site: "摄影社区", reason: "给账号加一个通行密钥", fillLogin: { host: "photo.example.org", state: "pending", passkey: { rpIds: [], register: true }, candidates: [photo] } } };
    // 428：同一个用户名对应两条不同条目（待答）、以及答完「这个网站以后都允许」以后的登录批准卡
    approvals["ap-login-same-account"] = {
      ...base,
      id: "ap-login-same-account",
      title: "在 cloud.example.org 登录",
      detail: "Hob 从 Bitwarden 取出密码，直接填进登录页，助手看不到。",
      login: {
        site: "Example 云盘",
        reason: "同步本周资料",
        fillLogin: {
          host: "cloud.example.org",
          state: "pending",
          candidates: [
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org"] },
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-2", name: "云盘（备用）", username: "13800138000", uris: ["https://cloud.example.org"] },
          ],
        },
      },
    };
    approvals["ap-login-answered"] = {
      ...base,
      id: "ap-login-answered",
      status: "answered",
      chosen: "C",
      answeredAt: minsAgo(0),
      title: "在 portal.example.org 登录",
      detail: "Hob 从 Bitwarden、密码库 取出密码，直接填进登录页，助手看不到。",
      login: {
        site: "Example 门户",
        reason: "查看公告栏",
        fillLogin: {
          host: "portal.example.org",
          state: "filled",
          chosenId: "bitwarden:bw-a1",
          result: "已登录 · 以后都允许",
          candidates: [
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-a1", name: "门户（个人）", username: "13900139000@example.org", uris: ["https://portal.example.org"] },
            { provider: "vault", providerName: "密码库", id: "v-a1", name: "门户（团队）", username: "13900139000@example.org", uris: ["https://portal.example.org"] },
          ],
        },
      },
    };
    items.hob = [
      { kind: "user", id: "lc-1", at: minsAgo(5), text: "去 Example 论坛看看有没有新私信" },
      { kind: "question", id: "lc-2", at: minsAgo(4), approvalId: "ap-login-approve" },
      { kind: "question", id: "lc-3", at: minsAgo(3), approvalId: "ap-login-entry" },
      { kind: "question", id: "lc-4d", at: minsAgo(3), approvalId: "ap-handoff-done" },
      { kind: "question", id: "lc-4", at: minsAgo(2), approvalId: "ap-login-self" },
      { kind: "question", id: "lc-4c", at: minsAgo(2), approvalId: "ap-handoff-check" },
      { kind: "user", id: "lc-5u", at: minsAgo(1), text: "登录摄影社区看看最新的约拍贴" },
      { kind: "question", id: "lc-5", at: minsAgo(1), approvalId: "ap-login-passkey" },
      { kind: "question", id: "lc-6", at: minsAgo(1), approvalId: "ap-add-passkey" },
      { kind: "user", id: "lc-7u", at: minsAgo(0), text: "去云盘同步一下资料，再顺手看一眼门户公告" },
      { kind: "question", id: "lc-7", at: minsAgo(0), approvalId: "ap-login-same-account" },
      { kind: "question", id: "lc-8", at: minsAgo(0), approvalId: "ap-login-answered" },
    ];
  }

  if (scene === "login-cards-screens") {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) { hob.busy = false; hob.activity = undefined; }
    // 427 + 428：同一虚拟站点、同一虚拟账号在独立登录屏与共享登录屏下的待答与已答对照
    const sameAccount = { provider: "vault", providerName: "密码库", id: "v-portal", name: "Example 门户", username: "alex@example.org", uris: ["https://portal.example.org"] };
    const sharedOptions: Approval["options"] = [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }];
    const isolatedOptions: Approval["options"] = [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }];
    approvals["ap-iso-pending"] = {
      id: "ap-iso-pending",
      assistantId: "hob",
      title: "在 portal.example.org 登录",
      detail: "Hob 从 密码库 取出密码，直接填进登录页，助手看不到。",
      options: isolatedOptions,
      status: "pending",
      source: "router",
      createdAt: minsAgo(3),
      login: {
        site: "Example 门户",
        reason: "在独立登录屏里登录门户账号",
        screenId: "sc-demo01",
        fillLogin: { host: "portal.example.org", state: "pending", candidates: [sameAccount] },
      },
    };
    approvals["ap-shared-pending"] = {
      id: "ap-shared-pending",
      assistantId: "hob",
      title: "在 portal.example.org 登录",
      detail: "Hob 从 密码库 取出密码，直接填进登录页，助手看不到。",
      options: sharedOptions,
      status: "pending",
      source: "router",
      createdAt: minsAgo(2),
      login: {
        site: "Example 门户",
        reason: "在共享登录屏里登录门户账号",
        screenId: "ep-task01",
        fillLogin: { host: "portal.example.org", state: "pending", candidates: [sameAccount] },
      },
    };
    approvals["ap-iso-answered"] = {
      id: "ap-iso-answered",
      assistantId: "hob",
      title: "在 portal.example.org 登录",
      detail: "Hob 从 密码库 取出密码，直接填进登录页，助手看不到。",
      options: isolatedOptions,
      status: "answered",
      chosen: "B",
      source: "router",
      createdAt: minsAgo(1),
      answeredAt: minsAgo(1),
      login: {
        site: "Example 门户",
        reason: "在独立登录屏里登录门户账号",
        screenId: "sc-demo01",
        fillLogin: { host: "portal.example.org", state: "filled", chosenId: "vault:v-portal", result: "已登录 · 这次允许", candidates: [sameAccount] },
      },
    };
    approvals["ap-shared-answered"] = {
      id: "ap-shared-answered",
      assistantId: "hob",
      title: "在 portal.example.org 登录",
      detail: "Hob 从 密码库 取出密码，直接填进登录页，助手看不到。",
      options: sharedOptions,
      status: "answered",
      chosen: "C",
      source: "router",
      createdAt: minsAgo(0),
      answeredAt: minsAgo(0),
      login: {
        site: "Example 门户",
        reason: "在共享登录屏里登录门户账号",
        screenId: "ep-task01",
        fillLogin: { host: "portal.example.org", state: "filled", chosenId: "vault:v-portal", result: "已登录 · 以后都允许", candidates: [sameAccount] },
      },
    };
    items.hob = [
      { kind: "user", id: "lcs-u1", at: minsAgo(4), text: "分别在独立登录屏和共享登录屏打开 portal.example.org，登录 alex@example.org。" },
      { kind: "question", id: "lcs-q1", at: minsAgo(3), approvalId: "ap-iso-pending" },
      { kind: "question", id: "lcs-q2", at: minsAgo(2), approvalId: "ap-shared-pending" },
      { kind: "question", id: "lcs-q3", at: minsAgo(1), approvalId: "ap-iso-answered" },
      { kind: "question", id: "lcs-q4", at: minsAgo(0), approvalId: "ap-shared-answered" },
    ];
  }

  if (scene === "desktop-delete-card") {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) { hob.busy = false; hob.activity = undefined; }
    approvals["ap-del-iso"] = {
      id: "ap-del-iso",
      assistantId: "hob",
      title: L("删除长期屏幕「东京站点验收台」吗？", "Delete persistent screen “Tokyo QA Workbench”?"),
      detail: L(
        "将永久删除长期屏幕「东京站点验收台」（sc-jp-idle，独立登录），清除其中保存的浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复。你确认之前不会删除。",
        "This will permanently delete the persistent screen “Tokyo QA Workbench” (sc-jp-idle, isolated sign-in) and clear its saved browser sign-in state, tabs, and all files in its inbox and downloads, and cannot be undone. Nothing is deleted until you confirm.",
      ),
      options: [
        { key: "A", label: L("确认删除", "Delete screen") },
        { key: "B", label: L("先不删除", "Keep it") },
      ],
      status: "pending",
      source: "router",
      desktopScreenDelete: {
        screenId: "sc-jp-idle",
        name: L("东京站点验收台", "Tokyo QA Workbench"),
        loginIsolation: "isolated",
      },
      createdAt: minsAgo(2),
    };
    approvals["ap-del-shared"] = {
      id: "ap-del-shared",
      assistantId: "hob",
      title: L("删除长期屏幕「共享登录文档校验屏」吗？", "Delete persistent screen “Shared Docs Check”?"),
      detail: L(
        "将永久删除长期屏幕「共享登录文档校验屏」（sc-shared-idle，共享登录），清除其中保存的浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复。你确认之前不会删除。",
        "This will permanently delete the persistent screen “Shared Docs Check” (sc-shared-idle, shared sign-in) and clear its saved browser sign-in state, tabs, and all files in its inbox and downloads, and cannot be undone. Nothing is deleted until you confirm.",
      ),
      options: [
        { key: "A", label: L("确认删除", "Delete screen") },
        { key: "B", label: L("先不删除", "Keep it") },
      ],
      status: "pending",
      source: "router",
      desktopScreenDelete: {
        screenId: "sc-shared-idle",
        name: L("共享登录文档校验屏", "Shared Docs Check"),
        loginIsolation: "shared",
      },
      createdAt: minsAgo(1),
    };
    items.hob = [
      { kind: "user", id: "ddc-u1", at: minsAgo(3), text: L("把不再使用的长期屏幕删掉吧。", "Please remove the unused persistent screens.") },
      { kind: "question", id: "ddc-q1", at: minsAgo(2), approvalId: "ap-del-iso" },
      { kind: "question", id: "ddc-q2", at: minsAgo(1), approvalId: "ap-del-shared" },
    ];
  }

  if (scene.startsWith("h-")) {
    const server = assistants.find((assistant) => assistant.id === "server");
    if (server) server.dutyLong = "维护服务器、监控服务状态和磁盘空间；代理配置由其他助手负责。";
    delegations["dg-returned"] = { id: "dg-returned", from: "hob", to: "server", text: "检查代理节点为什么无法连接。", createdAt: minsAgo(4), status: "returned", reply: "退回：代理配置不属于服务器维护职责。", jobIds: [] };
    items.hob = [
      { kind: "user", id: "h-forward", at: minsAgo(8), text: "检查代理节点为什么无法连接。", from: { assistantId: "server", name: "服务器", delegationId: "hb-demo" } },
      { kind: "delegation", id: "h-card", at: minsAgo(4), delegationId: "dg-returned" },
    ];
    items.server = [
      { kind: "user", id: "h-user", at: minsAgo(9), text: "检查代理节点为什么无法连接。" },
      { kind: "note", id: "h-note", at: minsAgo(8), icon: "info", text: "已交回「Hob」：代理配置不属于我的职责。", handbackId: "hb-demo" },
      { kind: "user", id: "h-delegation-forward", at: minsAgo(4), text: "检查代理节点为什么无法连接。", from: { assistantId: "hob", name: "Hob", delegationId: "dg-returned" } },
    ];
  }

  if (scene.startsWith("act-")) {
    const hob = assistants.find((a) => a.id === "hob")!;
    hob.busy = true;
    hob.activity = scene === "act-think" || scene === "act-demo" ? { state: "thinking", label: "正在思考…" } : { state: "tool", label: "搜索：最新 AI 动态" };
    items.hob = [{ kind: "user", id: "act-user", at: minsAgo(1), text: "帮我搜索最新 AI 动态。" }];
    if (scene === "act-home") assistants.find((a) => a.id === "page")!.busy = true;
  }

  if (scene.startsWith("readme-")) {
    const writing = assistants.find((a) => a.id === "page")!;

    writing.models = { work: { ref: "anthropic/claude-sonnet", thinking: "high" }, allowed: ["anthropic/claude-sonnet", "openai/gpt-5"] };
    writing.last = { text: L("周报已整理好，发送前请确认。", "The weekly report is ready; check it before I send."), at: minsAgo(2) };
    const hob = assistants.find((a) => a.id === "hob")!;
    hob.busy = false;

    hob.last = { text: L("整理好了，适合用共享文档协作。", "Done. A shared doc fits how your team works."), at: minsAgo(1) };
    const done: Job = {
      id: "readme-job", assistantId: "hob", title: L("比较团队知识整理方案", "Compare ways to organize team docs"), instruction: L("比较团队资料的整理方式。", "Compare a few ways to organize the team's docs."),
      status: "done", createdAt: minsAgo(8), startedAt: minsAgo(8), endedAt: minsAgo(2), durationMs: 360000,
      stats: { reads: 3, commands: 1, edits: 0 }, summary: L("已比较三种方案并整理建议。", "Compared three options and wrote up a recommendation."),
      activity: [
        { at: minsAgo(7), verb: "读", text: L("团队资料/资料清单.md", "team-docs/index.md") },
        { at: minsAgo(6), verb: "搜", text: L("团队知识整理方案", "organize team docs") },
        { at: minsAgo(4), verb: "读", text: L("团队资料/现有流程.md", "team-docs/current-process.md") },
        { at: minsAgo(2), verb: "说", text: L("已完成三种方案的比较。", "Finished comparing the three options.") },
      ],
    };
    const active: Job = { ...done, id: "readme-active", assistantId: "bird", title: L("整理行业动态", "Collect industry updates"), status: "running", endedAt: undefined, durationMs: undefined, createdAt: minsAgo(4), startedAt: minsAgo(4), activity: [{ at: minsAgo(1), verb: "搜", text: L("本周行业动态", "industry news this week") }] };
    for (const key of Object.keys(jobs)) delete jobs[key];
    jobs[done.id] = done;
    jobs["readme-weekly"] = {
      id: "readme-weekly", assistantId: "page", title: L("整理本周周报", "Draft this week's report"), instruction: L("整理本周周报初稿。", "Draft this week's weekly report."),
      status: "done", createdAt: minsAgo(5), startedAt: minsAgo(5), endedAt: minsAgo(3), durationMs: 120000,
      stats: { reads: 3, commands: 0, edits: 1 }, summary: L("已整理周报初稿，等待确认后发送。", "Draft is ready; waiting for your OK to send."),
      activity: [{ at: minsAgo(4), verb: "读", text: L("周报/本周素材.md", "weekly/source.md") }, { at: minsAgo(3), verb: "说", text: L("周报初稿已整理。", "Draft is ready.") }],
    };
    if (scene === "readme-chat") jobs["readme-active"] = { ...active, assistantId: "hob", title: L("整理实施清单", "Draft an implementation checklist"), instruction: L("整理团队资料的实施清单。", "Draft an implementation checklist for the team's docs."), activity: [{ at: minsAgo(1), verb: "读", text: L("团队资料/资料清单.md", "team-docs/index.md") }] };
    for (const key of Object.keys(approvals)) delete approvals[key];
    approvals["readme-approval"] = { id: "readme-approval", assistantId: "page", title: L("将周报发到团队群吗？", "Send the weekly report to the team group?"), detail: L("周报初稿已整理好，发送前请确认。", "The draft is ready; check it before I send."), options: [{ key: "A", label: L("发送", "Send") }, { key: "B", label: L("暂不发送", "Not now") }], status: "pending", source: "router", createdAt: minsAgo(1) };
    items.hob = [
      { kind: "user", id: "readme-user", at: minsAgo(9), text: L("我们团队的资料有点散，比较几种整理方案，给我一个建议。", "Our team's docs are scattered. Compare a few ways to organize them and tell me what you'd do.") },
      asst("readme-reply", minsAgo(8), L("我会比较几种方式，整理成一页给你。", "I'll compare the options and put it on one page for you.")),
      { kind: "job", id: "readme-job-card", at: minsAgo(8), jobId: done.id },
      asst("readme-result", minsAgo(1), L("建议先用共享文档统一入口，现有资料不用搬家；下面是三种方案的比较。", "Start with a shared doc as the single entry point; nothing has to move. The comparison is below.")),
      { kind: "file", id: "readme-page-card", at: minsAgo(1), path: "/mock/readme-page.html", name: L("团队资料整理方案", "Organizing team docs"), meta: L("三种方式的对比与实施建议", "Three options compared, with a rollout plan") },
    ];
    if (scene === "readme-desktop") {
      // README 动图（票 335）：助手的任务正在云桌面里翻网页，右栏是实时小屏；地址栏 ?desktop=ready 才有桌面
      const desk: Job = {
        id: "readme-desk-job", assistantId: "hob", title: L("查看昨天的销量", "Check yesterday's sales"), instruction: L("打开店里后台，看看昨天卖了多少。", "Open the shop admin and see what sold yesterday."),
        status: "running", createdAt: minsAgo(3), startedAt: minsAgo(3), stats: { reads: 1, commands: 1, edits: 0 },
        activity: [
          { at: minsAgo(3), verb: "读", text: L("后台地址簿.md", "admin-sites.md") },
          { at: minsAgo(2), verb: "跑", text: L("浏览器 打开 https://shop.example.com/admin", "open https://shop.example.com/admin") },
          { at: minsAgo(1), verb: "搜", text: L("昨天 · 订单", "yesterday · orders") },
        ],
      };
      jobs[desk.id] = desk;
      items.hob = [
        { kind: "user", id: "readme-browser-user", at: minsAgo(3), text: L("打开店里的后台，看看昨天卖了多少，截个图给我。", "Open the shop admin, see what sold yesterday and send me a screenshot.") },
        asst("readme-browser-reply", minsAgo(3), L("我去后台看一下，先找昨天的订单。", "I'll look in the admin panel and find yesterday's orders first.")),
        { kind: "job", id: "readme-browser-card", at: minsAgo(3), jobId: desk.id },
      ];
    }
    // README 动图（票 335）：空对话，发一句后由 sendMessage 演完「交给任务 → 右栏实时过程 → 结果回到对话」
    if (scene === "readme-assistant") {
      delete jobs[done.id];
      delete hob.last;
      items.hob = [];
    }
    if (scene === "readme-apps") {
      // 应用卡：前几天让助手做的打卡页，一直挂着，已经有人打开过（访问数据在 demoAppStats 里）；右栏收起，和应用页一样是整页
      const ask = at(3, 21, 20);
      items.hob = [
        { kind: "user", id: "readme-app-ask", at: ask, text: L("帮我做个打卡页，跑步、读书、早睡三件，每天点一下就行，要一直开着。", "Make me a check-in page for running, reading and early nights: one tap a day, and it has to stay up.") },
        asst("readme-app-reply", at(3, 21, 40), L("做好了，一直挂着：三件事点一下记今天，月底看格子。", "Done, and it stays up: tap each one to mark today, and see the month as a grid.")),
        { kind: "app", id: "readme-app-card", at: at(3, 21, 40), appId: "daka" },
      ];
    }
    if (scene === "readme-chat" || scene === "readme-mobile-chat") {
      approvals["readme-chat-approval"] = { id: "readme-chat-approval", assistantId: "hob", title: L("将方案发给团队吗？", "Send the plan to the team?"), options: [{ key: "A", label: L("发送", "Send") }, { key: "B", label: L("暂不发送", "Not now") }], status: "pending", source: "router", createdAt: minsAgo(1) };
      items.hob = [
        { kind: "user", id: "readme-user", at: minsAgo(9), text: L("比较团队资料的整理方式，给我一个建议和实施清单。", "Compare ways to organize our team docs, then give me a recommendation and an implementation checklist.") },
        { kind: "job", id: "readme-job-card", at: minsAgo(8), jobId: done.id },
        asst("readme-result", minsAgo(3), L("建议先用**共享文档**统一入口，现有资料不用搬家。\n\n- 先建立目录，明确负责人\n- 再逐步整理高频使用的资料", "Start with a **shared doc** as the single entry point; existing files don't have to move.\n\n- Set up the folders first and name an owner\n- Then tidy the docs people use most")),
        { kind: "file", id: "readme-page-card", at: minsAgo(3), path: "/mock/readme-page.html", name: L("团队资料整理方案", "Organizing team docs"), meta: L("三种方式的对比与实施建议", "Three options compared, with a rollout plan") },
        { kind: "file", id: "readme-file-card", at: minsAgo(2), path: "/mock/knowledge/资料目录.md", name: L("资料目录.md", "docs-index.md"), meta: L("团队常用资料入口", "Where the team's docs live") },
        { kind: "job", id: "readme-active-card", at: minsAgo(2), jobId: "readme-active" },
        { kind: "question", id: "readme-chat-question", at: minsAgo(1), approvalId: "readme-chat-approval" },
      ];
    }
    if (scene === "readme-cards") {
      Object.assign(draft, { status: "pending", createdAssistantId: undefined, name: "资料助手", dutyLong: "整理团队资料，维护共享目录", instructions: "先梳理资料来源。\n按主题整理目录。\n保留原有文件名。\n遇到不确定的归属时列出问题。", routinesText: "每周整理资料", askFirst: ["对外发送"],  carry: { conversations: 3 } });
      delegations["readme-delegation"] = { id: "readme-delegation", from: "hob", to: "page", text: "整理团队资料的使用方法。", createdAt: minsAgo(3), status: "running", jobIds: [] };
      items.hob = [
        { kind: "image", id: "readme-image", at: minsAgo(4), startedAt: minsAgo(4), status: "done", prompt: "团队资料封面", size: "1536x1024", path: "/mock/readme-cover.svg" },
        { kind: "delegation", id: "readme-delegation-card", at: minsAgo(3), delegationId: "readme-delegation" },
        { kind: "draft", id: "readme-draft-card", at: minsAgo(2), draftId: draft.id },
        { kind: "note", id: "readme-note", at: minsAgo(1), icon: "memory", text: "记忆已更新 · 优先整理常用资料" },
      ];
    }
    items.page = [
      { kind: "user", id: "readme-weekly-user", at: minsAgo(5), text: L("整理本周周报，完成后发到团队群。", "Draft this week's report, then send it to the team group.") },
      { kind: "job", id: "readme-weekly-card", at: minsAgo(5), jobId: "readme-weekly" },
      asst("readme-weekly-reply", minsAgo(3), L("周报初稿已整理好。对外发送前，请先确认。", "The draft is ready. Please confirm before I send it out.")),
      { kind: "question", id: "readme-question-card", at: minsAgo(1), approvalId: "readme-approval" },
    ];
  }

  if (scene === "card-130" || scene === "card-130-dark") {
    // 票 130 的验收场景：每种状态一张任务卡，看卡上的状态原因和沉淀状态
    const card = (id: string, title: string, patch: Partial<Job>): Job => ({
      id, assistantId: "hob", title, instruction: title,
      status: "done", createdAt: minsAgo(50), startedAt: minsAgo(50), endedAt: minsAgo(40), durationMs: 600000,
      stats: { reads: 4, commands: 2, edits: 0 }, activity: [], ...patch,
    });
    const cards: Job[] = [
      card("t-130-stop", "整理项目资料", { status: "stopped", statusReason: "你叫停了", summary: "整理到一半停下了。" }),
      card("t-130-stuck", "核对接口文档", { status: "stuck", statusReason: "沙箱里没有网络，装不上依赖，换镜像也一样；接口文档在共享盘里也没找到，问了两个同事都说不知道放在哪里，先把已经核对过的部分记下来，等你处理网络和文档之后再继续。" }),
      card("t-130-running", "写周报初稿", { sediment: { status: "running" } }),
      card("t-130-saved", "整理行业动态", { sediment: { status: "saved", name: "daily-brief", title: "每日行业简报", version: 1, updated: false } }),
      card("t-130-updated", "对比团队资料方案", { sediment: { status: "saved", name: "daily-brief", title: "每日行业简报", version: 3, updated: true } }),
      card("t-130-failed", "清理旧日志", { sediment: { status: "failed", reason: "技能目录不可写" } }),
      card("t-130-empty", "备份相册", { sediment: { status: "empty", reason: "一次性的事情" } }),
    ];
    for (const job of cards) jobs[job.id] = job;
    items.hob = [
      { kind: "user", id: "c-130-user", at: minsAgo(60), text: "看看任务卡现在的样子。" },
      ...cards.map((job, index): Item => ({ kind: "job", id: `c-130-${index}`, at: job.endedAt ?? job.createdAt, jobId: job.id })),
    ];
  }

  const venueForm = ['<card title="布展时间">', '<choice name="slot" label="哪一天进场" options="周四上午|周四下午|周五上午" default="周四上午" required />', '<input name="note" label="补充" placeholder="例如需要几个人搬运" />', '<button primary submit>确定</button>', '<button>稍后再说</button>', "</card>"].join("\n");
  if (scene === "job-cards") {
    const hobEntry = assistants.find((a) => a.id === "hob");
    if (hobEntry) { hobEntry.busy = false; hobEntry.activity = undefined; }
    const job = (id: string, title: string, status: Job["status"], minutes: number, patch: Partial<Job> = {}): Job => ({
      id, assistantId: "hob", title, instruction: title, status, createdAt: minsAgo(minutes + 6), startedAt: minsAgo(minutes + 6), ...(status === "running" || status === "waiting" ? {} : { endedAt: minsAgo(6), durationMs: minutes * 60_000 }),
      stats: { reads: 3, commands: 2, edits: 0 }, activity: [], ...patch,
    });
    const list = [
      job("t-card-done", "整理三月的展览场地报价", "done", 4),
      job("t-card-failed", "下载去年的观众登记表", "failed", 2, { statusReason: "共享盘拒绝访问：这个账号没有「活动档案」文件夹的读取权限。" }),
      job("t-card-run", "核对展品清单和运输保险", "running", 3, { activity: [{ at: minsAgo(1), verb: "读", text: "展品清单-终稿.xlsx" }] }),
      job("t-card-wait", "把核对结果排成一页给策展人", "queued", 0, { after: ["t-card-run"], startedAt: undefined, endedAt: undefined, durationMs: undefined }),
    ];
    for (const entry of list) jobs[entry.id] = entry;
    const handed: Delegation = { id: "dg-card", from: "hob", to: "page", text: "把展览介绍改到两百字以内", status: "running", createdAt: minsAgo(4), jobIds: [], approvalIds: [] } as unknown as Delegation;
    delegations[handed.id] = handed;
    const card = (entry: Job) => ({ kind: "job" as const, id: `item-${entry.id}`, at: minsAgo(5), jobId: entry.id });
    items.hob = [
      { kind: "user", id: "jc-user", at: minsAgo(12), text: "展览下周布展，场地报价、观众登记表、展品清单都帮我过一遍。" },
      card(list[0]!), card(list[1]!),
      asst("jc-mid", minsAgo(6), "场地报价整理好了，登记表没有权限下载，需要你在共享盘里开一下。清单还在核对，介绍文字交给写作助手改短。"),
      card(list[2]!), card(list[3]!),
      { kind: "delegation", id: "jc-dele", at: minsAgo(4), delegationId: handed.id },
      { kind: "assistant", id: "jc-cards", at: minsAgo(2), cards: [null, "mock-job-form"], text: [
        '<card title="场地报价" subtitle="三月 · 三家" badge="已核对" tone="success">',
        '<stat label="最低" value="8,600 元" note="河畔展厅" tone="good" />', '<stat label="最高" value="13,200 元" note="旧厂房" />',
        '<item icon="check" title="河畔展厅" sub="含灯光，可提前一天进场" badge="可订" tone="success" />',
        '<item icon="clock" title="旧厂房" sub="周末档期待确认" badge="待回复" tone="warning" />',
        "</card>", "", "河畔展厅最合适。布展时间需要你定一下。", "", venueForm,
      ].join("\n") },
    ];
  }

  if (scene === "job-after" || scene === "job-after-dark") {
    // 票 142 的验收场景：排队里的任务卡在等前面的任务
    const waiting = (id: string, title: string, after: string[]): Job => ({ id, assistantId: "hob", title, instruction: title, status: "queued", createdAt: minsAgo(3), stats: { reads: 0, commands: 0, edits: 0 }, activity: [], after });
    const first: Job = { id: "t-after-a", assistantId: "hob", title: "先查目录", instruction: "查一下目录里有几个文件", status: "running", createdAt: minsAgo(5), startedAt: minsAgo(5), stats: { reads: 1, commands: 1, edits: 0 }, activity: [{ at: minsAgo(1), verb: "跑", text: "ls /tmp/资料 | wc -l" }] };
    const second = waiting("t-after-b", "再写总结", [first.id]);
    const third = waiting("t-after-c", "发布总结", [first.id, second.id]);
    for (const job of [first, second, third]) jobs[job.id] = job;
    items.hob = [
      { kind: "user", id: "after-user", at: minsAgo(6), text: "先查一下目录里有几个文件，查完再按数量写一句总结，最后发给我。" },
      asst("after-plan", minsAgo(5), "分三步：先查目录，按数量写一句总结，最后发布。后面两步等前面做完再开始。"),
      { kind: "job", id: "after-card-a", at: minsAgo(5), jobId: first.id },
      { kind: "job", id: "after-card-b", at: minsAgo(4), jobId: second.id },
      { kind: "job", id: "after-card-c", at: minsAgo(3), jobId: third.id },
    ];
  }

  /* ---------------- 群 ---------------- */
  // 群里的一段对话：两件事穿插、@、引用、任务卡、提问卡（效果图 g2 ~ g5 用的就是这一段）
  const groupJob = (patch: Partial<Job> & { id: string; assistantId: string; title: string }): Job => ({
    instruction: patch.title,
    status: "done",
    createdAt: at(0, 9, 10),
    startedAt: at(0, 9, 12),
    endedAt: at(0, 9, 14),
    durationMs: 120_000,
    stats: { reads: 3, commands: 1, edits: 0 },
    activity: [],
    groupId: "g-home",
    ...patch,
  });
  const homeJobs = [
    groupJob({ id: "t-g-log", assistantId: "house", title: L("查看昨晚的备份日志", "Check last night's backup log"), endedAt: at(0, 9, 14), durationMs: 60_000, summary: L("日志里没有报错，最后一次完整备份在 02:10。", "No errors in the log; the last full backup finished at 02:10.") }),
    groupJob({ id: "t-g-clean", assistantId: "server", title: L("清理 /backup 旧快照", "Clean old snapshots in /backup"), startedAt: at(0, 9, 15), endedAt: at(0, 9, 17), summary: L("清掉 6 个旧快照，腾出 12GB。", "Removed six old snapshots and freed 12 GB.") }),
    groupJob({ id: "t-g-backup", assistantId: "house", title: L("重新备份相册", "Back up photos again"), startedAt: at(0, 9, 19), endedAt: at(0, 9, 25), durationMs: 360_000, summary: L("补上 23 张漏掉的，总共 4.2GB。", "Added the 23 photos that were missed, 4.2 GB in all.") }),
    {
      ...groupJob({ id: "t-g-dl", assistantId: "server", title: L("检查下载目录", "Check the downloads folder"), startedAt: minsAgo(2) }),
      status: "running" as const,
      endedAt: undefined,
      instruction: L("看看下载目录里有什么能清，清之前列出来。", "See what can be cleaned from the downloads folder; list it before deleting."),
      stats: { reads: 2, commands: 4, edits: 0 },
      activity: [
        { at: minsAgo(2), verb: "$" as const, text: "du -sh /data/downloads/*" },
        { at: minsAgo(1), verb: "读" as const, text: "/data/downloads" },
      ],
    },
  ];
  for (const job of homeJobs) jobs[job.id] = job;
  approvals["ap-g-snap"] = {
    id: "ap-g-snap",
    assistantId: "server",
    groupId: "g-home",
    title: "删掉 /backup 里 30 天前的 11 个快照吗？",
    detail: "一共 86 GB，最近 30 天的都留着。",
    options: [{ key: "A", label: "删除" }],
    status: "answered",
    chosen: "A",
    source: "router",
    createdAt: at(0, 9, 15),
    answeredAt: at(0, 9, 16),
  };

  const homeItems: GroupItem[] = [
    { kind: "note", id: "gh-1", at: at(2, 15, 0), icon: "split", text: "已创建群「运维」：存储、服务器", speaker: "user" },
    { kind: "user", id: "gh-2", at: at(0, 9, 12), text: "昨晚相册好像没备份上，看看怎么回事", speaker: "user" },
    { kind: "assistant", id: "gh-3", at: at(0, 9, 12), text: "@存储 先看下昨晚的备份日志，找到出错的地方。", speaker: "hob" },
    { kind: "job", id: "gh-4", at: at(0, 9, 13), jobId: "t-g-log", speaker: "house" },
    { kind: "assistant", id: "gh-5", at: at(0, 9, 14), text: "备份在 02:14 中断：服务器上的 /backup 只剩 1.2 GB，这次要传 4.6 GB。\n@服务器 能腾点空间出来吗？", speaker: "house" },
    { kind: "user", id: "gh-6", at: at(0, 9, 15), text: "顺便看下下载目录，好像也快满了", speaker: "user" },
    { kind: "job", id: "gh-7", at: at(0, 9, 15), jobId: "t-g-clean", speaker: "server" },
    { kind: "question", id: "gh-8", at: at(0, 9, 15), approvalId: "ap-g-snap", speaker: "server" },
    { kind: "assistant", id: "gh-9", at: at(0, 9, 16), text: "删好了，/backup 现在空出 87 GB。@存储 可以重新备份了。", quote: { itemId: "gh-5", text: "能腾点空间出来吗？" }, speaker: "server" },
    { kind: "assistant", id: "gh-10", at: at(0, 9, 18), text: "@服务器 这件也交给你：看看下载目录里有什么能清，清之前列给我们看。", quote: { itemId: "gh-6", text: "顺便看下下载目录，好像也快满了" }, speaker: "hob" },
    { kind: "job", id: "gh-11", at: at(0, 9, 19), jobId: "t-g-backup", speaker: "house" },
    { kind: "assistant", id: "gh-12", at: at(0, 9, 19), text: "补上了：新增 312 张，共 4.6 GB。", speaker: "house" },
    { kind: "assistant", id: "gh-13", at: at(0, 9, 26), text: "相册这件办完了：服务器的备份盘满了，删掉 11 个旧快照后，相册已经补上。", quote: { itemId: "gh-2", text: "昨晚相册好像没备份上，看看怎么回事" }, speaker: "hob" },
    { kind: "job", id: "gh-14", at: at(0, 9, 27), jobId: "t-g-dl", speaker: "server" },
    { kind: "user", id: "gh-15", at: minsAgo(4), text: "顺便查下两块数据盘的 SMART 健康度和温度，另外把下载目录的大文件列一下。", speaker: "user" },
    {
      kind: "assistant",
      id: "gh-16",
      at: minsAgo(3),
      text: "NAS 这边查完了：两块 8TB 盘 SMART 都是 PASSED，温度 34°C / 36°C，重映射扇区 0，最近一次 scrub 没有校验错误。下载目录在服务器那边，@服务器 正在核对明细。",
      speaker: "house",
      turn: { tools: 4, durationMs: 38_000, sessionItemId: "a-5" },
    },
  ];

  const groupServerStart = secsAgo(54);
  const groupServerLastStep = secsAgo(8);
  const groupHouseStart = secsAgo(28);
  turns["group:g-home:house:gh-16"] = {
    assistantId: "house",
    groupId: "g-home",
    itemId: "gh-16",
    running: false,
    startedAt: minsAgo(4),
    endedAt: minsAgo(3),
    durationMs: 38_000,
    toolCount: 4,
    lastStepAt: minsAgo(3),
    cwd: "/volume1/ops",
    steps: [
      { id: "gh-h-k1", kind: "thinking", at: minsAgo(4), text: "依次查看两块数据盘的 SMART 健康度、温度、池状态以及最近一次 scrub 校验记录。" },
      { id: "gh-h-1", kind: "tool", at: minsAgo(4), name: "bash", title: "跑 `smartctl -H -A /dev/sda`", args: { command: "smartctl -H -A /dev/sda" }, output: "SMART overall-health self-assessment test result: PASSED\nTemperature_Celsius: 34\nReallocated_Sector_Ct: 0", durationMs: 620 },
      { id: "gh-h-2", kind: "tool", at: minsAgo(4), name: "bash", title: "跑 `smartctl -H -A /dev/sdb`", args: { command: "smartctl -H -A /dev/sdb" }, output: "SMART overall-health self-assessment test result: PASSED\nTemperature_Celsius: 36\nReallocated_Sector_Ct: 0", durationMs: 590 },
      { id: "gh-h-3", kind: "tool", at: minsAgo(4), name: "bash", title: "跑 `zpool status tank`", args: { command: "zpool status tank" }, output: "  pool: tank\n state: ONLINE\n  scan: scrub repaired 0B in 04:12:18 with 0 errors on Sun", durationMs: 340 },
      { id: "gh-h-4", kind: "tool", at: minsAgo(3), name: "read", title: "读 `/var/log/nas-scrub.log`", args: { path: "/var/log/nas-scrub.log", offset: 1, limit: 40 }, output: "2026-11-26 04:12:18 scrub finished: 0 checksum errors, 2 disks healthy", durationMs: 95 },
      { id: "gh-h-5", kind: "text", at: minsAgo(3), from: "assistant", text: "NAS 这边查完了：两块 8TB 盘 SMART 都是 PASSED，温度 34°C / 36°C，重映射扇区 0，最近一次 scrub 没有校验错误。下载目录在服务器那边，@服务器 正在核对明细。" },
    ],
  };
  turns["group:g-home:server:current"] = {
    assistantId: "server",
    groupId: "g-home",
    running: true,
    startedAt: groupServerStart,
    toolCount: 4,
    lastStepAt: groupServerLastStep,
    cwd: "/data/downloads",
    steps: [
      { id: "gh-s-k1", kind: "thinking", at: secsAgo(52), text: "先统计下载目录总占用和前 15 个大文件，再检查有没有正在做种的镜像避免误删。" },
      { id: "gh-s-1", kind: "tool", at: secsAgo(50), name: "ls", title: "看目录 `/data/downloads`", args: { path: "/data/downloads" }, output: "iso/\narchives/\nscratch/\ntemp/", durationMs: 110 },
      { id: "gh-s-2", kind: "tool", at: secsAgo(39), name: "bash", title: "跑 `du -sh /data/downloads/* | sort -hr`", args: { command: "du -sh /data/downloads/* | sort -hr" }, output: "64G\t/data/downloads/iso\n29G\t/data/downloads/archives\n14G\t/data/downloads/temp\n2.1G\t/data/downloads/scratch", durationMs: 1420 },
      { id: "gh-s-3", kind: "tool", at: secsAgo(21), name: "read", title: "读 `/etc/seed-keep.list`", args: { path: "/etc/seed-keep.list" }, output: "debian-12.8.0-amd64-netinst.iso\nubuntu-24.04.1-live-server-amd64.iso", durationMs: 85 },
      { id: "gh-s-4", kind: "tool", at: groupServerLastStep, name: "bash", title: "跑 `find /data/downloads -type f -size +1G -printf '%s %p\\n' | sort -nr | head -n 15`", args: { command: "find /data/downloads -type f -size +1G -printf '%s %p\\n' | sort -nr | head -n 15" }, running: true },
    ],
  };
  turns["group:g-home:house:current"] = {
    assistantId: "house",
    groupId: "g-home",
    running: true,
    startedAt: groupHouseStart,
    toolCount: 1,
    lastStepAt: groupHouseStart,
    cwd: "/volume1/ops",
    steps: [
      { id: "gh-hc-1", kind: "tool", at: secsAgo(26), name: "read", title: "读 `/volume1/ops/retention.yaml`", args: { path: "/volume1/ops/retention.yaml" }, output: "keep_days: 30\nmin_free_gb: 50", durationMs: 90 },
      { id: "gh-hc-k1", kind: "thinking", at: secsAgo(24), text: "对照保留策略整理一份可归档清单，等服务器列完下载目录后一起确认。" },
    ],
  };

  jobs["t-g-dev"] = { ...groupJob({ id: "t-g-dev", assistantId: "server", title: L("实现「记住我」", "Build \"Remember me\""), startedAt: minsAgo(6) }), groupId: "g-dev", status: "running", endedAt: undefined };
  approvals["ap-g-dev"] = {
    id: "ap-g-dev",
    assistantId: "po",
    groupId: "g-dev",
    title: "换了设备还要记住登录吗？",
    detail: "这决定 token 绑不绑设备。",
    options: [{ key: "A", label: "不用，换设备重新登录" }],
    status: "answered",
    chosen: "A",
    source: "router",
    createdAt: at(0, 9, 40),
    answeredAt: at(0, 9, 41),
  };

  // 敏捷团队的综合：用户说一件事，成员回了话；要几步的事他们会开话题、列待办。
  const devItems: GroupItem[] = [
    { kind: "note", id: "gd-1", at: at(5, 10, 0), icon: "split", text: "已创建群「敏捷团队」：产品负责人、架构师、开发、测试、发布", speaker: "user" },
    { kind: "user", id: "gd-2", at: at(0, 9, 38), text: "登录页加一个「记住我」，下周发版前要上", speaker: "user" },
    { kind: "question", id: "gd-3", at: at(0, 9, 40), approvalId: "ap-g-dev", speaker: "po" },
    { kind: "assistant", id: "gd-4", at: at(0, 9, 41), text: "这件事要分几步，我开个话题列上待办，做完给你结论。", speaker: "po" },
  ];

  if (scene === "home-attention") {
    approvals["ap-home-attention"] = {
      id: "ap-home-attention",
      assistantId: "po",
      groupId: "g-dev",
      title: "登录页要保留自动登录吗？",
      detail: "这会影响发布前的安全检查，请你定一下。",
      options: [{ key: "A", label: "保留，但只在本机" }, { key: "B", label: "不保留" }],
      status: "pending",
      source: "router",
      createdAt: minsAgo(2),
    };
    devItems.push({ kind: "question", id: "gd-home-attention", at: minsAgo(2), approvalId: "ap-home-attention", speaker: "po" });
  }

  const groups: GroupSummary[] = [
    {
      id: "g-home",
      name: L("运维", "Ops"),
      purpose: L("NAS 和服务器上的存储、备份和服务", "Storage, backups and services on the NAS and servers"),
      ownerId: "hob",
      members: ["hob", "house", "server"],
      createdAt: at(2, 15, 0),
      last: { at: at(0, 9, 27), speaker: "server", text: L("开始检查下载目录", "Started checking the downloads folder") },
      unread: 0,
      busy: ["house", "server"],
      activity: {
        house: { state: "thinking", label: L("正在思考…", "Thinking…"), startedAt: groupHouseStart, step: 1, lastStepAt: groupHouseStart },
        server: { state: "tool", label: L("正在读取：downloads", "Reading: downloads"), startedAt: groupServerStart, step: 4, lastStepAt: groupServerLastStep },
      },
      ...(scene === "g-chat" || scene === "g-mobile" || scene === "g-dark" ? { suggestions: [L("先把下载目录的清理清单发我", "Send me the cleanup list for the downloads folder first"), L("让服务器继续检查剩下的旧快照", "Have Ops check the remaining old snapshots")] } : {}),
    },
    {
      id: "g-dev",
      name: L("敏捷团队", "Agile team"),
      purpose: L("小工具和页面：方案、开发、测试和发布", "Small tools and pages: design, build, test and release"),
      ownerId: "po",
      members: ["po", "arch", "dev", "qa", "release"],
      createdAt: at(5, 10, 0),
      last: { at: at(0, 9, 49), speaker: "po", text: L("按方案做，做完先在本地跑一遍测试", "Follow the plan, then run the tests locally.") },
      unread: 1,
      busy: scene === "g-team" ? ["dev"] : [],
    },
  ];

  // 待办演示：单聊里一份在做、任务卡上一份带进度（话题里的在下面 topics 段落里给）
  if (scene === "todo-chat" || scene === "todo-job") {
    const hob = assistants.find((item) => item.id === "hob")!;
    hob.busy = false;
    hob.last = { text: L("找出变慢的那个接口", "Finding the endpoint that got slow"), at: minsAgo(3) };
    hob.todos = [
      { text: L("看这周的报错日志", "Read this week's error logs"), status: "done" },
      { text: L("找出变慢的那个接口", "Find the endpoint that got slow"), status: "doing" },
      { text: L("把结论和证据写成一段话", "Write the conclusion with its evidence"), status: "todo" },
    ];
    items.hob = [
      {
        kind: "todos",
        id: "todo-archived",
        at: minsAgo(48),
        why: "cleared",
        items: [
          { text: L("整理上个月的访问日志", "Sort last month's access logs"), status: "done" },
          { text: L("按天导出成 CSV", "Export one CSV per day"), status: "done" },
          { text: L("核对两天的数字对得上", "Check two days add up"), status: "todo" },
        ],
      },
      { kind: "user", id: "todo-user", at: minsAgo(9), text: L("这周页面有时候很慢，帮我看看为什么。", "The page is slow at times this week. Find out why.") },
      asst("todo-kick", minsAgo(9), L("要做几步，我列了待办，边做边更新，你在输入框上面就看得到。", "This takes a few steps. I listed them and will keep them updated; you can see the progress above the input box.")),
    ];
    if (scene === "todo-job") {
      items.hob.push({ kind: "job", id: "todo-job-card", at: minsAgo(6), jobId: "t-0931" });
    }
  }

  // 票 263：提问卡改用卡片渲染（单问题带推荐和 remember、多问题混合选择与填空、已答、任务提问、手机、深色）
  if (scene.startsWith("ask-cards-")) {
    const hob = assistants.find((item) => item.id === "hob")!;
    hob.busy = false;
    const multiQuestions: ApprovalQuestion[] = [
      {
        title: "活动形式",
        why: "决定预订场地还是只发会议链接。",
        options: [{ key: "A", label: "线下沙龙" }, { key: "B", label: "线上分享" }],
        recommended: "A",
      },
      {
        title: "报名确认方式",
        why: "人多时是否需要提前审核名额。",
        options: [
          { key: "A", label: "报名后自动发确认邮件并附上日程文件" },
          { key: "B", label: "先汇总报名名单，等你核对后再统一通知" },
        ],
        recommended: "A",
      },
      { title: "主题名称", options: [], input: "text", placeholder: "例如：秋季读书分享会" },
      { title: "预计人数", options: [], input: "number", placeholder: "填数字" },
      { title: "活动日期", options: [], input: "date", placeholder: "选择日期" },
      { title: "开始时间", options: [], input: "time" },
      { title: "活动说明", why: "会直接放进邀请正文。", options: [], input: "multiline", placeholder: "简单写几句活动内容和要带的东西" },
    ];

    if (scene === "ask-cards-single") {
      approvals["ap-263-single"] = {
        id: "ap-263-single",
        assistantId: "hob",
        title: "清理旧构建缓存吗？",
        detail: "清理后会释放约 4.2 GB 磁盘空间，不会影响当前运行的服务；下次构建需要重新拉取缓存。",
        options: [
          { key: "A", label: "立即清理" },
          { key: "B", label: "暂不清理" },
          { key: "C", label: "以后「清理旧构建缓存」直接执行", always: true },
        ],
        recommended: "A",
        ruleText: "清理旧构建缓存",
        status: "pending",
        source: "router",
        createdAt: minsAgo(2),
      };
      hob.last = { text: "找到 4.2 GB 的旧构建缓存，清理前先确认一下。", at: minsAgo(2) };
      items.hob = [
        { kind: "user", id: "ac-s-u", at: minsAgo(4), text: "帮忙看看构建目录占了多少空间，顺手清一下旧缓存。" },
        asst("ac-s-a", minsAgo(3), "查了一下，过去三个月的旧构建缓存一共占了 4.2 GB，当前版本没用到。"),
        { kind: "question", id: "ac-s-q", at: minsAgo(2), approvalId: "ap-263-single" },
      ];
    } else if (scene === "ask-cards-job") {
      jobs["j-263-ask"] = {
        id: "j-263-ask",
        assistantId: "hob",
        title: "批量整理季度报表",
        instruction: "合并三个月的原始表格并生成季度汇总。",
        status: "waiting",
        createdAt: minsAgo(8),
        stats: { reads: 6, commands: 2, edits: 1 },
        activity: [
          { at: minsAgo(7), verb: "读", text: "reports/q3-raw.csv" },
          { at: minsAgo(5), verb: "跑", text: "node scripts/merge-report.mjs --dry-run" },
        ],
      };
      approvals["ap-263-job"] = {
        id: "ap-263-job",
        assistantId: "hob",
        title: "目标目录里已有旧版汇总文件，怎么处理？",
        detail: "任务「批量整理季度报表」准备写入 `reports/q3-summary.xlsx`，但同名文件已存在（上次修改于上周五）。",
        options: [
          { key: "A", label: "先备份旧文件，再写入新汇总" },
          { key: "B", label: "直接覆盖旧文件" },
          { key: "C", label: "另存为带日期的新文件名" },
        ],
        recommended: "A",
        status: "pending",
        source: "job",
        jobId: "j-263-ask",
        createdAt: minsAgo(1),
      };
      hob.last = { text: "任务执行中需要你确认一下文件怎么处理。", at: minsAgo(1) };
      items.hob = [
        { kind: "user", id: "ac-j-u", at: minsAgo(9), text: "把三季度的原始报表合并成一份汇总表。" },
        { kind: "job", id: "ac-j-job", at: minsAgo(8), jobId: "j-263-ask" },
        { kind: "question", id: "ac-j-q", at: minsAgo(1), approvalId: "ap-263-job" },
      ];
    } else {
      const answered = scene === "ask-cards-multi-answered";
      approvals["ap-263-multi"] = {
        id: "ap-263-multi",
        assistantId: "hob",
        title: "安排秋季分享会，定一下这几项",
        detail: "填完以后我一次起草邀请和日程，发出去之前会再给你看一遍。",
        options: [],
        questions: multiQuestions,
        status: answered ? "answered" : "pending",
        ...(answered
          ? {
            answers: [
              { key: "A" },
              { key: "B" },
              { text: "秋季读书分享会" },
              { text: "18" },
              { text: "2026-11-28" },
              { text: "14:30" },
              { text: "一起聊两本近期的书，现场备好茶点，欢迎自带一本推荐书。" },
            ],
            answeredAt: minsAgo(1),
          }
          : {}),
        source: "router",
        createdAt: minsAgo(3),
      };
      hob.last = { text: answered ? "收到，我来起草邀请和日程。" : "有几项要你定一下，填完我就去起草邀请。", at: minsAgo(2) };
      items.hob = [
        { kind: "user", id: "ac-m-u", at: minsAgo(5), text: "帮我安排下周末的读书分享会，顺便起草一份邀请通知。" },
        asst("ac-m-a", minsAgo(4), "先把形式、时间和人数定一下，填好我就起草通知。"),
        { kind: "question", id: "ac-m-q", at: minsAgo(3), approvalId: "ap-263-multi" },
        ...(answered ? [asst("ac-m-done", minsAgo(1), "收到，我按 11 月 28 日 14:30、18 人线下沙龙起草邀请，写好发你确认。")] : []),
      ];
    }
  }

  // 票 147 的验收场景：一张卡问几个问题（待回答、已回答、群里、深色、手机）
  if (scene.startsWith("ask-rounds")) {
    const hob = assistants.find((item) => item.id === "hob")!;
    hob.busy = false;
    hob.last = { text: "有三处会改变做法，一起问清楚。", at: minsAgo(4) };
    const answered = scene === "ask-rounds-answered";
    const questions: ApprovalQuestion[] = [
      {
        title: "月份筛选放在导出对话框里，还是页面上直接选？",
        why: "放在哪决定要不要动页面布局，也决定这一版谁改。",
        options: [{ key: "A", label: "导出对话框里选月份" }, { key: "B", label: "页面上加一个月份选择器" }],
        recommended: "A",
      },
      {
        title: "默认导出哪一段时间？",
        why: "默认值决定大多数人一路点下去的后果。",
        options: [{ key: "A", label: "当前月份" }, { key: "B", label: "最近三个月" }, { key: "C", label: "全部" }],
        recommended: "A",
      },
      {
        title: "查不到订单的月份怎么出文件？",
        why: "导出的文件要给同事直接用表格软件打开。",
        options: [{ key: "A", label: "只出表头，写一句没有记录" }, { key: "B", label: "不导出，提示没有订单" }],
        recommended: "A",
      },
    ];
    approvals["ap-ask-rounds"] = {
      id: "ap-ask-rounds",
      assistantId: "hob",
      title: "导出加按月筛选，这几处定一下",
      detail: "定完就能开工；同意推荐的话直接提交。",
      options: [],
      questions,
      status: answered ? "answered" : "pending",
      ...(answered
        ? { answers: [{ key: "A" }, { key: "B" }, { text: "空月份也出表头，备注一句没有记录" }], answerText: "先按这个做，下周我看效果。", answeredAt: minsAgo(2) }
        : {}),
      source: "router",
      createdAt: minsAgo(4),
    };
    items.hob = [
      { kind: "user", id: "ask-user", at: minsAgo(8), text: "给导出的订单加上按月筛选，你先把要定的问清楚，别自己拍。" },
      asst("ask-plan", minsAgo(6), "有三处会改变做法，一起问清楚；按推荐来回复就行。"),
      { kind: "question", id: "ask-card", at: minsAgo(4), approvalId: "ap-ask-rounds" },
      ...(answered ? [asst("ask-done", minsAgo(2), "好，按这个来；空月份的备注我按你说的先定下。")] : []),
    ];

    const groupQuestions: ApprovalQuestion[] = [
      {
        title: "30 GB 以上的电影怎么处理？",
        why: "外置盘只剩 40 GB，删了要重新下载。",
        options: [{ key: "A", label: "删掉" }, { key: "B", label: "挪到外置盘" }],
        recommended: "A",
      },
      {
        title: "旧安装包还留着吗？",
        why: "留着能回滚，删了省 8 GB。",
        options: [{ key: "A", label: "留着" }, { key: "B", label: "删掉" }],
        recommended: "A",
      },
    ];
    approvals["ap-ask-group"] = {
      id: "ap-ask-group",
      assistantId: "server",
      groupId: "g-home",
      title: "下载目录里这几个大文件怎么处理",
      detail: "删了要重新下载，不动的话这周就满了。",
      options: [],
      questions: groupQuestions,
      status: "pending",
      source: "router",
      createdAt: minsAgo(2),
    };
    homeItems.push(
      { kind: "assistant", id: "ask-g1", at: minsAgo(3), text: "下载目录看完了：四个电影占 130 GB，旧安装包 8 GB。", speaker: "server" },
      { kind: "question", id: "ask-g2", at: minsAgo(2), approvalId: "ap-ask-group", speaker: "server" },
    );
  }

  // 票 152：话题和待办的演示场景。服务端 151 的行为在下面 createMock 里模拟；
  // 这里只摆数据：敏捷团队群三个进行中的话题（等你回答、进行中、等结论）和两个关了的，
  // 另一个群两个进行中的话题（没有待办，所以没有标签）。
  const topicItems: Record<string, GroupItem[]> = {};
  const readmeTopicItems: Record<string, GroupItem[]> = {};

  if (scene === "readme-group-now" || scene === "readme-mobile-list" || scene === "readme-mobile-chat" || scene === "readme-mobile-todos") {
    const product = assistants.find((assistant) => assistant.id === "page")!;
    const developer = assistants.find((assistant) => assistant.id === "bird")!;
    const tester = assistants.find((assistant) => assistant.id === "coin")!;
    product.name = L("产品负责人", "Product owner");
    product.duty = L("统筹和结论", "Coordination and conclusions");
    product.sprite = "sticky:purple";
    developer.name = L("开发", "Developer");
    developer.duty = L("写代码", "Code");
    developer.sprite = "code:green";
    developer.last = { text: L("深色模式正在实现。", "Dark mode is in progress."), at: minsAgo(3) };
    tester.name = L("测试", "Tester");
    tester.duty = L("测试和验证", "Testing and review");
    tester.sprite = "bug:red";
    tester.last = { text: L("主要页面的测试准备好了。", "The tests for the main pages are ready."), at: minsAgo(5) };
    const readmeGroup: GroupSummary = {
      id: "g-readme",
      name: L("网站项目", "Website project"),
      purpose: L("网站体验、开发和发布", "Website experience, build and release"),
      ownerId: product.id,
      members: [product.id, developer.id, tester.id],
      createdAt: at(4, 10, 0),
      last: { at: minsAgo(10), speaker: "page", text: L("已建立深色模式话题", "Started the dark mode topic") },
      unread: 1,
      busy: [developer.id],
    };
    const readmeTopic: GroupSummary = {
      id: "t-readme",
      name: L("网站加深色模式", "Dark mode for the website"),
      purpose: readmeGroup.purpose,
      ownerId: readmeGroup.ownerId,
      members: [...readmeGroup.members],
      createdAt: minsAgo(8),
      parentId: readmeGroup.id,
      createdBy: product.id,
      last: { at: minsAgo(1), speaker: developer.id, text: L("深色主题正在实现。", "Building the dark theme.") },
      unread: 1,
      busy: [developer.id],
      suggestions: [L("先把深色模式的切换入口列给我", "List the dark mode switch entry points first"), L("把手机端的验收结果也发我", "Send me the mobile acceptance results too")],
    };
    // 左栏的群二级页：一件刚写好说明、一件已经做完关了，和正在做的那件一起
    const readmeSearch: GroupSummary = {
      ...readmeTopic, id: "t-readme-search", name: L("博客加站内搜索", "Search for the blog"), createdAt: minsAgo(50), createdBy: product.id, unread: 0, busy: [],
      last: { at: minsAgo(20), speaker: product.id, text: L("正在列待办。", "Listing the to-dos.") },
    };
    const readmeLazy: GroupSummary = {
      ...readmeTopic, id: "t-readme-lazy", name: L("图片懒加载", "Lazy-loaded images"), createdAt: at(3, 10, 0), createdBy: product.id, unread: 0, busy: [],
      closedAt: at(1, 17, 0), closeNote: L("测试都过了，已上线", "The tests pass; shipped."),
      last: { at: at(1, 17, 0), speaker: product.id, text: L("测试都过了，已上线", "The tests pass; shipped.") },
    };
    groups.splice(0, groups.length, readmeGroup, readmeTopic, readmeSearch, readmeLazy);
    for (const [id, job] of Object.entries(jobs)) {
      if (job.groupId && job.groupId !== readmeTopic.id) delete jobs[id];
    }
    const readmePlan: Job = {
      id: "readme-site-plan", assistantId: tester.id, groupId: readmeTopic.id, title: L("检查页面颜色对比度", "Check color contrast"),
      instruction: L("检查网站现有页面的颜色对比度。", "Check color contrast on the site's existing pages."), status: "done", createdAt: minsAgo(7), startedAt: minsAgo(7), endedAt: minsAgo(5), durationMs: 120000,
      stats: { reads: 5, commands: 2, edits: 0 }, summary: L("已记录主要页面的颜色对比度。", "Recorded color contrast on the main pages."), activity: [],
    };
    const readmeBuild: Job = {
      id: "readme-site-build", assistantId: developer.id, groupId: readmeTopic.id, title: L("实现深色模式", "Build dark mode"),
      instruction: L("按颜色变量为网站加入深色模式，带上切换入口和测试。", "Add dark mode to the site through the color variables, with a toggle and tests."), status: "running", createdAt: minsAgo(4), startedAt: minsAgo(4),
      stats: { reads: 12, commands: 4, edits: 8 }, activity: [{ at: minsAgo(1), verb: "改", text: "web/src/theme.css" }],
    };
    jobs[readmePlan.id] = readmePlan;
    jobs[readmeBuild.id] = readmeBuild;
    readmeTopic.todos = [
      { text: L("检查页面颜色对比度", "Check color contrast"), status: "done" },
      { text: L("实现深色模式", "Build dark mode"), status: "doing" },
      { text: L("检查主要页面", "Check the main pages"), status: "todo" },
    ];
    readmeTopicItems[readmeTopic.id] = [
      { kind: "user", id: "readme-topic-request", at: minsAgo(8), text: L("给网站加深色模式，手机和电脑都要好用。", "Add dark mode to the website; it should work well on phones and desktops."), speaker: "user" },
      { kind: "question", id: "readme-topic-question", at: minsAgo(7), approvalId: "readme-topic-approval", speaker: product.id },
      { kind: "assistant", id: "readme-topic-summary", at: minsAgo(6), text: L("跟随系统，保留手动开关；列了 3 项待办。", "Follow the system and keep a manual toggle. Listed 3 to-dos."), speaker: product.id },
      { kind: "job", id: "readme-topic-plan-card", at: minsAgo(5), jobId: readmePlan.id, speaker: tester.id },
      { kind: "assistant", id: "readme-topic-plan-result", at: minsAgo(5), text: L("主要页面的对比度已记录。", "Contrast on the main pages is recorded."), speaker: tester.id },
      { kind: "job", id: "readme-topic-build-card", at: minsAgo(4), jobId: readmeBuild.id, speaker: developer.id },
    ];
    approvals["readme-topic-approval"] = { id: "readme-topic-approval", assistantId: product.id, groupId: readmeTopic.id, title: L("深色模式怎么切换？", "How should dark mode switch?"), detail: L("这决定入口放在哪里，也影响首次打开时的颜色。", "This decides where the toggle goes and the color you see on first open."), options: [{ key: "A", label: L("跟随系统，也保留手动切换", "Follow the system, keep a manual toggle") }, { key: "B", label: L("只提供手动切换", "Manual toggle only") }], status: "answered", chosen: "A", source: "router", createdAt: minsAgo(7), answeredAt: minsAgo(6) };
    readmeTopicItems[readmeGroup.id] = [
      { kind: "note", id: "readme-group-note", at: at(4, 10), icon: "split", text: L("已创建群「网站项目」：产品负责人、开发、测试", "Created the group \"Website project\": Product owner, Developer, Tester"), speaker: "user" },
      { kind: "topic", id: "readme-topic-card", at: minsAgo(8), topicId: readmeTopic.id, speaker: product.id },
    ];
  }

  const receipt = scene === "read-receipt" || scene === "read-receipt-hub";
  if (scene === "topics" || scene === "topics-plain" || scene === "todo-topic" || receipt) {
    const software = scene !== "topics-plain";
    const host: GroupSummary = software
      ? {
          id: "g-topics",
          name: "Hob 开发",
          purpose: "Hob 仓库的方案、开发、测试和发布",
          ownerId: "po",
          members: ["po", "arch", "dev", "qa", "release"],
          createdAt: at(30, 10, 0),
          last: { at: at(0, 9, 52), speaker: "po", text: "按方案做，做完先在本地跑一遍测试" },
          unread: 0,
          busy: [],
        }
      : groups.find((g) => g.id === "g-home")!;
    if (software) groups.push(host);

    const topic = (patch: Partial<GroupSummary> & { id: string; name: string }): GroupSummary => ({
      purpose: host.purpose,
      ownerId: host.ownerId,
      members: [...host.members],
      createdAt: at(0, 9, 30),
      parentId: host.id,
      createdBy: "po",
      unread: 0,
      busy: [],
      ...patch,
    });

    // 进行中 3：一个等你回答、一个进行中、一个快做完了
    const tExport = topic({
      id: "t-export",
      name: "导出月度报表",
      createdAt: at(0, 9, 30),
      last: { at: at(0, 9, 31), speaker: "po", text: "有两个问题要你定：按自然月还是按账期？导出 Excel 还是 CSV？" },
      unread: 2,
      ...(software ? { todos: [{ text: "定两件事：按自然月还是账期，导出 Excel 还是 CSV", status: "doing" as const }] } : {}),
    });
    const tRemember = topic({
      id: "t-remember",
      name: "登录页加「记住我」",
      createdAt: at(0, 9, 38),
      last: { at: at(0, 9, 50), speaker: "dev", text: "「实现记住我」在做，方案按架构师定的 httpOnly cookie。" },
      ...(software ? { todos: [
        { text: "定方案", status: "done" as const },
        { text: "实现「记住我」", status: "doing" as const },
        { text: "检查用例和回归", status: "todo" as const },
        { text: "上线前用手机试一次", status: "todo" as const },
      ] } : {}),
    });
    const tUpload = topic({
      id: "t-upload",
      name: "上传大文件失败",
      createdAt: at(0, 9, 44),
      last: { at: at(0, 9, 47), speaker: "qa", text: "过了两条，断网续传那条在复查" },
      ...(software ? { todos: [
        { text: "查日志定位", status: "done" as const },
        { text: "修合并逻辑", status: "done" as const },
        { text: "检查和回归", status: "doing" as const },
      ] } : {}),
    });
    // 已关闭 2：一件做完了、一件关了
    const tExportMonth = topic({
      id: "t-export-month",
      name: "导出加按月筛选",
      createdAt: at(14, 10, 0),
      closedAt: at(3, 16, 0),
      closeNote: "测试都过了，已上线",
      last: { at: at(3, 16, 0), speaker: "po", text: "测试都过了，已上线" },
      ...(software ? { todos: [{ text: "加月份筛选", status: "done" as const }] } : {}),
    });
    const tColorway = topic({
      id: "t-colorway",
      name: "首页配色改版",
      createdAt: at(6, 11, 0),
      closedAt: at(5, 11, 0),
      closeNote: "你说先不做了，等下个版本再看",
      last: { at: at(5, 11, 0), speaker: "po", text: "先不动配色，等下个版本一起改。" },
    });

    if (software) {
      groups.push(tExport, tRemember, tUpload, tExportMonth, tColorway);
    } else {
      // 另一个群：两个进行中的话题，都没列待办
      const tDisk = topic({ id: "t-disk", name: "换新硬盘", createdAt: at(1, 20, 0), createdBy: "hob", last: { at: at(1, 20, 10), speaker: "hob", text: "新盘到了告诉我，迁移步骤已经在话题里列好。" } });
      const tBackup = topic({ id: "t-backup", name: "相册备份出错", createdAt: at(0, 9, 10), createdBy: "hob", unread: 1, last: { at: at(0, 9, 10), speaker: "house", text: "补上了 312 张，有 3 张读不出来，原图可能坏了，要你看一眼。" } });
      const tDownload = topic({ id: "t-download", name: "清理下载目录", createdAt: at(4, 21, 0), createdBy: "hob", closedAt: at(2, 22, 0), closeNote: "清出来 11 GB，安装包都删了" });
      const tNas = topic({ id: "t-nas", name: "NAS 换盘位", createdAt: at(9, 19, 0), createdBy: "hob", closedAt: at(7, 19, 0), closeNote: "盘位换好了，拷贝校验通过" });
      groups.push(tDisk, tBackup, tDownload, tNas);
      topicItems[tDisk.id] = [
        { kind: "user", id: "td-1", at: at(1, 20, 0), text: "新硬盘到了，怎么换", speaker: "user" },
        { kind: "assistant", id: "td-2", at: at(1, 20, 10), text: "新盘到了告诉我，迁移步骤已经在话题里列好。", speaker: "hob" },
      ];
      topicItems[tBackup.id] = [
        { kind: "user", id: "tb-1", at: at(0, 9, 10), text: "相册备份好像少了图片", speaker: "user" },
        { kind: "assistant", id: "tb-2", at: at(0, 9, 10), text: "补上了 312 张，有 3 张读不出来，原图可能坏了，要你看一眼。", speaker: "house" },
      ];
      topicItems[tDownload.id] = [
        { kind: "user", id: "tn-1", at: at(4, 21, 0), text: "下载目录满了", speaker: "user" },
        { kind: "assistant", id: "tn-2", at: at(2, 22, 0), text: "清出来 11 GB，旧安装包都删了。", speaker: "server" },
      ];
      topicItems[tNas.id] = [
        { kind: "user", id: "ts-1", at: at(9, 19, 0), text: "NAS 的盘位换一下", speaker: "user" },
        { kind: "assistant", id: "ts-2", at: at(7, 19, 0), text: "盘位换好了，拷贝校验通过。", speaker: "hob" },
      ];
      homeItems.push(
        { kind: "topic", id: "gh-1", at: at(1, 20, 20), topicId: tDisk.id, speaker: "hob" },
        { kind: "topic", id: "gh-2", at: at(0, 9, 12), topicId: tBackup.id, speaker: "hob" },
      );
    }

    topicItems[tRemember.id] = [
      { kind: "user", id: "tr-1", at: at(0, 9, 38), text: "登录页加一个「记住我」，下周发版前要上", speaker: "user", ...(software ? { forwardedFrom: { groupId: host.id, itemId: "gt-4" } } : {}) },
      { kind: "assistant", id: "tr-2", at: at(0, 9, 40), text: "换了设备还要记住登录吗？\n这决定 token 绑不绑设备。", speaker: "po" },
      { kind: "assistant", id: "tr-3", at: at(0, 9, 41), text: "列了 4 项待办，第 4 项要你在手机上试一下。", speaker: "po" },
      ...(software ? [{ kind: "job" as const, id: "tr-4", at: at(0, 9, 43), jobId: "t-tp-1", speaker: "arch" }] : []),
      { kind: "assistant", id: "tr-5", at: at(0, 9, 46), text: "方案定了：30 天的长效 token 放 httpOnly cookie，库里只存哈希。", speaker: "arch" },
      ...(software ? [{ kind: "job" as const, id: "tr-6", at: at(0, 9, 47), jobId: "t-tp-2", speaker: "dev" }] : []),
      { kind: "assistant", id: "tr-7", at: at(0, 9, 49), text: "@开发 按方案做，做完先在本地跑一遍测试。", speaker: "po" },
      { kind: "assistant", id: "tr-8", at: at(0, 9, 50), text: "收到，在做了，预计 20 分钟。", speaker: "dev" },
    ];
    topicItems[tExport.id] = [
      { kind: "user", id: "te-1", at: at(0, 9, 30), text: "每月的报表想按月份导出", speaker: "user" },
      { kind: "assistant", id: "te-2", at: at(0, 9, 31), text: "有两个问题要你定：按自然月还是按账期？导出 Excel 还是 CSV？", speaker: "po" },
      // 已读：转进来的这句群主看过了，还没回
      ...(receipt ? [{ kind: "user" as const, id: "te-3", at: at(0, 9, 55), text: "用户在综合补充：导出先用 CSV，Excel 下个月再说。按自然月还是账期还没定。", speaker: "user", forwardedFrom: { groupId: host.id, itemId: "gt-10" }, reactions: [{ by: "po", emoji: "👀" }] }] : []),
    ];

    topicItems[tUpload.id] = [
      { kind: "user", id: "tu-1", at: at(0, 9, 44), text: "上传 2 GB 的文件卡在 99%", speaker: "user" },
      { kind: "assistant", id: "tu-2", at: at(0, 9, 45), text: "看了日志：分片传完最后一块后没有合并，是我这边的问题。修好了，测试现在过两条。", speaker: "dev" },
      { kind: "assistant", id: "tu-3", at: at(0, 9, 47), text: "过了两条，断网续传那条在复查。", speaker: "qa" },
    ];
    topicItems[tExportMonth.id] = [
      { kind: "user", id: "tx-1", at: at(14, 10, 0), text: "导出的表格想按月份筛", speaker: "user" },
      { kind: "assistant", id: "tx-2", at: at(3, 16, 0), text: "测试都过了，已上线。", speaker: "po" },
    ];
    topicItems[tColorway.id] = [
      { kind: "user", id: "tc-1", at: at(6, 11, 0), text: "首页的颜色换一换", speaker: "user" },
      { kind: "assistant", id: "tc-2", at: at(5, 11, 0), text: "先不动配色，等下个版本一起改。", speaker: "po" },
    ];

    if (software) {
      // 待办：进行中那件有完整的说明和待办，等结论的那件有检查结果，关掉的两件留着结论
      jobs["t-tp-1"] = groupJob({ id: "t-tp-1", assistantId: "arch", title: "定方案", groupId: tRemember.id, startedAt: at(0, 9, 42), endedAt: at(0, 9, 46), durationMs: 240_000 });
      jobs["t-tp-2"] = groupJob({ id: "t-tp-2", assistantId: "dev", title: "实现「记住我」", groupId: tRemember.id, status: "running", startedAt: minsAgo(6), endedAt: undefined });

      // 综合：闲聊 + 三张话题卡
      topicItems[host.id] = [
        { kind: "note", id: "gt-1", at: at(30, 10, 0), icon: "split", text: "已创建群「Hob 开发」：产品负责人、架构师、开发、测试、发布", speaker: "user" },
        { kind: "topic", id: "gt-2", at: at(0, 9, 30), topicId: tExport.id, speaker: "po" },
        { kind: "user", id: "gt-4", at: at(0, 9, 39), text: "今天线上好像有点慢，是不是我们昨天发的版本？", speaker: "user", ...(receipt ? { reactions: [{ by: "po", emoji: "👌" }, { by: "arch", emoji: "👀" }] } : {}) },
        { kind: "assistant", id: "gt-5", at: at(0, 9, 40), text: "@架构师 看一下线上昨天以后的响应时间，和昨天的发版对得上吗？", speaker: "po" },
        { kind: "topic", id: "gt-6", at: at(0, 9, 41), topicId: tRemember.id, speaker: "po" },
        { kind: "topic", id: "gt-7", at: at(0, 9, 44), topicId: tUpload.id, speaker: "po" },
        { kind: "assistant", id: "gt-8", at: at(0, 9, 46), text: "对不上。慢的是 09:10 以后，是备份任务把磁盘占满了，和发版无关；已经告诉服务器那边。", speaker: "arch" },
        { kind: "note", id: "gt-9", at: at(0, 9, 52), icon: "split", text: "产品负责人开了话题「登录页加「记住我」」", speaker: "po" },
        // 已读：你在综合补了一句，群主转进话题，自己没出声
        ...(receipt ? [
          { kind: "user" as const, id: "gt-10", at: at(0, 9, 55), text: "导出那个先用 CSV，Excel 下个月再说", speaker: "user", reactions: [{ by: "po", emoji: "👌" }] },
          { kind: "note" as const, id: "gt-11", at: at(0, 9, 55), icon: "info" as const, text: "转到了话题「导出月度报表」", targetGroupId: tExport.id, speaker: "po" },
        ] : []),
      ];

    }
  }

  if (scene === "workspace-cwd" || scene === "workspace-cwd-dark") {
    const devGroup = groups.find((g) => g.id === "g-dev")!;
    const homeGroup = groups.find((g) => g.id === "g-home")!;
    devGroup.cwd = "/workspace/hob-app";
    const devAssistant = assistants.find((a) => a.id === "dev");
    if (devAssistant) devAssistant.cwd = "/workspace/hob-app/packages/web";
    draft.cwd = "/workspace/ai-radar";

    const tDevCwd: GroupSummary = {
      id: "t-dev-cwd",
      name: L("工作目录只读展示", "Read-only workspace cwd"),
      purpose: devGroup.purpose,
      ownerId: devGroup.ownerId,
      members: [...devGroup.members],
      createdAt: at(0, 9, 30),
      parentId: devGroup.id,
      createdBy: "po",
      unread: 0,
      busy: [],
      last: { at: at(0, 9, 55), speaker: "dev", text: L("已按群目录 /workspace/hob-app 加载 AGENTS.md 并完成构建", "Loaded AGENTS.md from /workspace/hob-app and verified the build") },
    };
    const tHomeCwd: GroupSummary = {
      id: "t-home-cwd",
      name: L("NAS 自动备份脚本", "NAS backup scripts"),
      purpose: homeGroup.purpose,
      ownerId: homeGroup.ownerId,
      members: [...homeGroup.members],
      cwd: "/srv/home-nas/scripts",
      createdAt: at(1, 14, 0),
      parentId: homeGroup.id,
      createdBy: "user",
      unread: 0,
      busy: [],
      last: { at: at(1, 14, 20), speaker: "server", text: L("已绑定本话题目录 /srv/home-nas/scripts", "Bound to topic directory /srv/home-nas/scripts") },
    };
    groups.push(tDevCwd, tHomeCwd);
    topicItems[tDevCwd.id] = [
      { kind: "user", id: "wc-1", at: at(0, 9, 32), text: L("这个话题直接跟着群的工作目录跑，把前端构建和单测顺一遍。", "Run the frontend build and unit tests in the group workspace."), speaker: "user" },
      { kind: "assistant", id: "wc-2", at: at(0, 9, 55), text: L("已在 /workspace/hob-app 自动加载 AGENTS.md，构建和前端测试都通过了。", "Loaded AGENTS.md in /workspace/hob-app; both build and tests passed."), speaker: "dev" },
    ];
    topicItems[tHomeCwd.id] = [
      { kind: "user", id: "wc-3", at: at(1, 14, 5), text: L("帮我看下定时同步脚本为什么漏了隐藏目录。", "Check why the sync script skipped hidden folders."), speaker: "user" },
      { kind: "assistant", id: "wc-4", at: at(1, 14, 20), text: L("在 /srv/home-nas/scripts 找到了 rsync 过滤规则问题，修好后重跑正常。", "Found the rsync filter rule issue in /srv/home-nas/scripts and verified the fix."), speaker: "server" },
    ];
  }

  if (scene === "group-reply-all" || scene === "group-reply-all-dark") {
    const advisors: GroupSummary = {
      id: "g-advisors",
      name: L("产品评审团", "Product review"),
      purpose: L("从产品、工程和测试三个视角同步评审需求方案", "Review proposals from product, engineering, and QA perspectives"),
      ownerId: "po",
      members: ["po", "dev", "qa"],
      replyMode: "all",
      createdAt: at(3, 10, 0),
      unread: 0,
      busy: [],
      last: {
        at: at(0, 10, 14),
        speaker: "dev",
        text: L("工程这边补一条：同一条件并发点击需要做去重，另外大报表切分批查询，避免把主库读连接打满。", "From engineering: deduplicate concurrent requests with identical filters, and paginate large queries so exports don't saturate primary DB connections."),
      },
    };
    groups.unshift(advisors);
    topicItems[advisors.id] = [
      {
        kind: "user",
        id: "ra-1",
        at: at(0, 10, 10),
        text: L("下个版本想把导出报表改成后台异步生成，完成后通知用户下载，大家觉得有什么遗漏？", "For the next release, I want to move report exports to an async background job and notify users when ready. Anything we're missing?"),
        speaker: "user",
        reactions: [{ by: "qa", emoji: "👀" }],
      },
      {
        kind: "assistant",
        id: "ra-2",
        at: at(0, 10, 12),
        text: L("主流程没问题，建议补两个产品细节：一是导出记录里保留 7 天下载链接，用户关了通知也能再找；二是生成中给一个预计耗时，避免重复点导出。", "The core flow looks good. Two product details to add: keep download links for 7 days in export history so users can find them later, and show an estimated wait time while generating to avoid duplicate clicks."),
        speaker: "po",
      },
      {
        kind: "assistant",
        id: "ra-3",
        at: at(0, 10, 14),
        text: L("工程这边补一条：同一条件并发点击需要做去重，另外大报表切分批查询，避免把主库读连接打满。", "From engineering: deduplicate concurrent requests with identical filters, and paginate large queries so exports don't saturate primary DB connections."),
        speaker: "dev",
      },
    ];
  }

  const cards: Record<string, CardRecord> = {};
  if (scene === "job-cards") cards["mock-job-form"] = { id: "mock-job-form", owner: { type: "assistant", assistantId: "hob" }, card: parseReply(venueForm).segments.find((s) => s.type === "card")!.card, status: "open", createdAt: new Date().toISOString() };
  if (scene === "image-viewer") {
    items.hob = [
      { kind: "user", id: "folio-music", at: minsAgo(4), text: "把不同主题的配图放在一起看看。", files: ["/mock/avatar-gen/music-1-pass.png"] },
      { kind: "file", id: "folio-food", at: minsAgo(3), path: "/mock/photo.jpg", name: "美食摄影.jpg" },
      { kind: "file", id: "folio-desktop", at: minsAgo(2), path: "/mock/desktop.jpg", name: "桌面布局.jpg" },
      { kind: "image", id: "folio-fitness", at: minsAgo(1), startedAt: minsAgo(2), status: "done", prompt: "运动主题头像", path: "/mock/avatar-gen/fitness-2-pass.png" },
    ];
    // 浏览器测试拦截外链请求，截图用的场景只加载本地图片。
    if (new URLSearchParams(globalThis.location?.search).has("external")) {
      cards.folio = {
        id: "folio", owner: { type: "assistant", assistantId: "hob" }, status: "open", createdAt: minsAgo(0),
        card: { schema: "2.0", header: { title: "植物图鉴" }, body: { elements: [{ tag: "img", alt: "蕨叶", src: "https://example.org/fern" }] } },
      };
      items.hob.push(asst("folio-sky", minsAgo(0), "![星轨](https://example.org/stars)"), { kind: "card", id: "folio-card", at: minsAgo(0), cardId: "folio" });
    }
  }
  if (scene === "cards-demo") {
    const variant = new URLSearchParams(globalThis.location?.search ?? "").get("card") ?? "plugin";
    const now = new Date().toISOString();
    const makeCard = (id: string, owner: CardRecord["owner"], card: CardRecord["card"], patch: Partial<CardRecord> = {}): CardRecord => ({ id, owner, card, status: "open", createdAt: now, ...patch });
    const namedPlugin = (id: string, pluginId: string, pluginName: string, card: CardRecord["card"], patch: Partial<CardRecord> = {}) => makeCard(id, { type: "plugin", pluginId, assistantId: "hob" }, card, { plugin: { service: pluginId, callbackTool: "callback", pluginName }, ...patch });
    const plugin = (id: string, card: CardRecord["card"], patch: Partial<CardRecord> = {}) => namedPlugin(id, "bitwarden", "Bitwarden", card, patch);

    const formButton = (text: string): CardRecord["card"]["body"]["elements"][number] => ({ tag: "button", text, type: "primary_filled", form_action_type: "submit" });
    const secondaryButton = (text: string): CardRecord["card"]["body"]["elements"][number] => ({ tag: "button", text, type: "default", form_action_type: "submit" });
    const cardsByVariant: Record<string, CardRecord> = {
      plugin: plugin("mock-card-plugin", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "form", name: "login", elements: [
        { tag: "column_set", columns: [{ weight: 1, elements: [{ tag: "input", name: "name", label: "名称", default_value: "Example 论坛", required: true }] }, { weight: 1, elements: [{ tag: "select_static", name: "folder", label: "文件夹", options: [{ text: "论坛账号", value: "forum" }, { text: "工作", value: "work" }, { text: "个人", value: "personal" }, { text: "家庭", value: "family" }, { text: "财务", value: "finance" }, { text: "其他", value: "other" }], initial_option: "forum" }] }] },
        { tag: "input", name: "url", label: "网址", default_value: "https://forum.example.net/login" },
        { tag: "input", name: "username", label: "用户名", default_value: "lin@example.com" },
        { tag: "input", name: "password", label: "密码", input_type: "password", default_value: "••••••••••••", min_length: 10, required: true, generate: true },
        { tag: "button", text: "取消", type: "default", form_action_type: "reset" }, { tag: "button", text: "保存", type: "primary_filled", form_action_type: "submit" },
      ] }] } }),
      "plugin-done": plugin("mock-card-plugin-done", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "form", name: "login", elements: [{ tag: "input", name: "name", label: "名称" }, { tag: "input", name: "url", label: "网址" }, { tag: "input", name: "username", label: "用户名" }, { tag: "input", name: "password", label: "密码", input_type: "password" }] }] } }, { status: "done", feedback: { toast: { type: "success", content: "✓ 已保存到「论坛账号」" } }, result: { action: { tag: "button" }, fields: { name: "Example 论坛", url: "https://forum.example.net/login", username: "lin@example.com", password: "已填写" } } }),
      agent: makeCard("mock-card-agent", { type: "assistant", assistantId: "hob" }, { schema: "2.0", header: { title: "青岛行程", subtitle: "选好后点「按这个排」，不确定的可以空着。" }, body: { elements: [{ tag: "form", name: "trip", elements: [{ tag: "column_set", columns: [{ weight: 1, elements: [{ tag: "date_picker", name: "from", label: "出发", required: true, initial_date: "2026-12-12" }] }, { weight: 1, elements: [{ tag: "date_picker", name: "to", label: "回来", required: true, initial_date: "2026-12-15" }] }] }, { tag: "input", name: "people", label: "几个人", input_type: "number", default_value: 3, min: 1, max: 12 }, { tag: "multi_select_static", name: "places", label: "想去的地方", options: [{ text: "栈桥", value: "栈桥" }, { text: "八大关", value: "八大关" }, { text: "崂山", value: "崂山" }, { text: "啤酒博物馆", value: "啤酒博物馆" }, { text: "金沙滩", value: "金沙滩" }, { text: "小青岛", value: "小青岛" }], initial_options: ["栈桥", "八大关", "啤酒博物馆"] }, { tag: "select_static", name: "stay", label: "住宿", options: [{ text: "经济", value: "budget" }, { text: "舒适", value: "comfort" }, { text: "高档", value: "luxury" }], initial_option: "comfort" }, { tag: "input", name: "notes", label: "其他要求", input_type: "multiline_text", default_value: "爸妈腿脚不太好，每天别走太多路；想吃一次海鲜大排档" }, formButton("按这个排")] }] } }),
      table: namedPlugin("mock-card-table", "cloudflare", "Cloudflare", { schema: "2.0", header: { title: "example.com 的解析记录", subtitle: "一共 6 条，下面是全部" }, body: { elements: [{ tag: "table", columns: [{ name: "type", display_name: "类型" }, { name: "name", display_name: "名称" }, { name: "content", display_name: "内容" }, { name: "proxy", display_name: "代理" }], rows: [{ type: "A", name: "@", content: "203.0.113.10", proxy: true }, { type: "A", name: "www", content: "203.0.113.10", proxy: true }, { type: "CNAME", name: "blog", content: "example.pages.dev", proxy: true }, { type: "A", name: "api", content: "203.0.113.24", proxy: false }, { type: "MX", name: "@", content: "mx.mail.example.net" }, { type: "TXT", name: "@", content: "v=spf1 include:_spf.mail.example.net ~all" }] }, secondaryButton("添加记录")] } }),
      validate: namedPlugin("mock-card-validate", "nas", "家庭 NAS", { schema: "2.0", header: { title: "新建账号" }, body: { elements: [{ tag: "form", name: "account", elements: [{ tag: "input", name: "username", label: "用户名", default_value: "parents", required: true }, { tag: "input", name: "password", label: "密码", input_type: "password", default_value: "•••••", min_length: 8, required: true }, { tag: "multi_select_static", name: "folders", label: "能访问的文件夹", options: [{ text: "相册", value: "photos" }, { text: "家庭视频", value: "videos" }, { text: "工作", value: "work" }, { text: "下载", value: "downloads" }], initial_options: ["photos", "videos"] }, { tag: "checker", name: "remote", text: "允许从外网访问", checked: false }, { tag: "select_static", name: "quota", label: "空间上限", options: [{ text: "200 GB", value: "200" }, { text: "500 GB", value: "500" }, { text: "1 TB", value: "1000" }, { text: "2 TB", value: "2000" }, { text: "4 TB", value: "4000" }, { text: "不限制", value: "unlimited" }], initial_option: "200" }, formButton("创建")] }] } }, { feedback: { errors: { password: "密码至少 8 位" } } }),
      unavailable: plugin("mock-card-unavailable", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "markdown", content: "Bitwarden 暂时无法使用，请稍后再试。" }] } }, { feedback: { unavailable: "Bitwarden 暂时不可用" } }),
    };
    cardsByVariant["agent-done"] = makeCard("mock-card-agent-done", { type: "assistant", assistantId: "hob" }, { schema: "2.0", header: { title: "青岛行程" }, body: { elements: [{ tag: "markdown", content: "已经按你的选择排好行程。" }] } }, { status: "done", result: { action: { tag: "button" }, buttonText: "按这个排", fields: { 出发: "2025-12-12", 回来: "2025-12-15", 几个人: 3, 想去的地方: ["栈桥", "八大关"] } } });
    cardsByVariant.list = namedPlugin("mock-card-list", "github", "GitHub", { schema: "2.0", header: { title: "等你审的合并请求", subtitle: "acme/notes-app" }, body: { elements: [
      { tag: "interactive_container", elements: [{ tag: "div", text: "修复同步时偶尔丢失最后一条笔记\n#128 · 小林 · +42 −8 · 2 小时前" }, { tag: "div", text: "✓ 已合并" }] },
      { tag: "interactive_container", elements: [{ tag: "div", text: "笔记列表支持按标签筛选\n#131 · 阿周 · +310 −54 · 昨天" }, { tag: "button", text: "合并", type: "default" }, { tag: "button", text: "···", type: "default" }] },
      { tag: "interactive_container", elements: [{ tag: "div", text: "升级编辑器依赖到 4.2\n#133 · bot · +18 −18 · 3 天前" }, { tag: "button", text: "合并", type: "default" }, { tag: "button", text: "···", type: "default" }] },
      { tag: "collapsible_panel", header: { title: "其余开着的 2" }, expanded: false, elements: [] },
    ] } });

    cardsByVariant.draft = namedPlugin("mock-card-draft", "email", "邮箱 · 工作邮箱", { schema: "2.0", header: { title: "回复邮件" }, body: { elements: [{ tag: "form", name: "reply", elements: [{ tag: "input", name: "to", label: "收件人", default_value: "王经理 <wang@example.com>", required: true }, { tag: "input", name: "subject", label: "主题", default_value: "回复：下周项目评审时间", required: true }, { tag: "input", name: "body", label: "正文", input_type: "multiline_text", default_value: "王经理好，\n\n周四下午 2 点到 4 点我这边都可以，评审会就定在那天吧。上周的会议纪要附在附件里，有需要补充的地方您直接回我。\n\n小林" }, { tag: "div", icon: "file", text: "项目评审会议纪要-1116.docx · 48 KB" } as any, { tag: "button", text: "存为草稿", type: "default" }, { tag: "button", text: "发送", type: "primary_filled", form_action_type: "submit" }] }] } });
    cardsByVariant.toast = plugin("mock-card-toast", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "markdown", content: "已连接 Bitwarden。" }] } }, { feedback: { toast: { type: "success", content: "已连接 Bitwarden，可以填写了" } } });
    cardsByVariant.processing = plugin("mock-card-processing", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "form", name: "login", elements: [{ tag: "input", name: "username", label: "用户名", default_value: "lin@example.com" }, formButton("保存")] }] } });
    cardsByVariant.unavailable = plugin("mock-card-unavailable", { schema: "2.0", header: { title: "保存登录信息" }, body: { elements: [{ tag: "markdown", content: "Bitwarden 暂时无法使用，请稍后再试。" }] } }, { feedback: { unavailable: "Bitwarden 暂时不可用" } });
    const record = cardsByVariant[variant] ?? cardsByVariant.plugin!;
    cards[record.id] = record;
    const userTexts: Record<string, string> = {
      plugin: "帮我把刚注册的 Example 论坛账号存进 Bitwarden，用户名是 lin@example.com",
      "plugin-done": "帮我把刚注册的 Example 论坛账号存进 Bitwarden，用户名是 lin@example.com",
      agent: "下个月想带爸妈去青岛玩几天，帮我排个行程",
      list: "看看 notes-app 里还开着的合并请求",
      draft: "给王经理回一下，周四下午可以开评审会，顺便把上周的纪要附上",
      table: "example.com 现在有哪些解析记录？",
      validate: "帮我在 NAS 上新建一个给新同事用的账号",
    };
    const assistantTexts: Record<string, string> = {
      plugin: "好，密码在下面的卡片里填，会直接存进 Bitwarden，我看不到。",
      "plugin-done": "好，密码在下面的卡片里填，会直接存进 Bitwarden，我看不到。",
      agent: "先定几件事，填完我就按这个排。",
      list: "有 5 个开着，3 个在等你审：",
      draft: "草稿在下面，改好了点「发送」。",
      table: "一共 6 条，下面是全部：",
      validate: "账号信息在下面填，密码直接交给 NAS 插件。",
    };
    items.hob = [
      { kind: "user", id: "mock-card-user", at: minsAgo(3), text: userTexts[variant] ?? userTexts.plugin },
      { kind: "assistant", id: "mock-card-assistant", at: minsAgo(2), text: assistantTexts[variant] ?? assistantTexts.plugin },
      ...(variant === "plugin-done" ? [{ kind: "card" as const, id: "mock-card-item", at: minsAgo(1), cardId: record.id }, { kind: "assistant" as const, id: "mock-card-after", at: minsAgo(1), text: "存好了：Example 论坛（lin@example.com），在 Bitwarden 的「论坛账号」文件夹里。" }] : [{ kind: "card" as const, id: "mock-card-item", at: minsAgo(1), cardId: record.id }]),
    ];
  }

  if (scene === "setup-cards") {
    const hobEntry = assistants.find((a) => a.id === "hob");
    if (hobEntry) { hobEntry.busy = false; hobEntry.activity = undefined; }
    const demo = setupCardsDemo(new URLSearchParams(globalThis.location?.search ?? "").get("card") ?? "user");
    cards[demo.card.id] = demo.card;
    items.hob = demo.items;
  }

  if (scene === "app-market-env-cards" || scene === "app-market-env-cards-dark") {
    const hobEntry = assistants.find((a) => a.id === "hob");
    if (hobEntry) { hobEntry.busy = false; hobEntry.activity = undefined; }
    const now = new Date().toISOString();
    const filter = new URLSearchParams(globalThis.location?.search ?? "").get("card");
    const mkInstallCard = (id: string, spec: import("../../shared/types.ts").AppInstallCardSpec, patch: Partial<CardRecord> = {}): CardRecord => ({
      id,
      owner: { type: "assistant", assistantId: "hob" },
      appInstall: spec,
      card: {
        schema: "2.0",
        header: { title: `安装市场应用：${spec.appName}`, subtitle: spec.reason ?? spec.description },
        body: { elements: [{ tag: "markdown", content: `${spec.appName} v${spec.version}` }, { tag: "button", text: "取消", type: "default" }, { tag: "button", text: "确认安装", type: "primary_filled" }] },
      },
      status: "open",
      createdAt: now,
      ...patch,
    });
    const mkEnvCard = (id: string, spec: import("../../shared/types.ts").AppEnvCardSpec, patch: Partial<CardRecord> = {}): CardRecord => ({
      id,
      owner: { type: "assistant", assistantId: "hob" },
      appEnv: spec,
      card: {
        schema: "2.0",
        header: { title: `配置应用环境变量：${spec.appName}`, subtitle: spec.reason },
        body: { elements: [{ tag: "markdown", content: `${spec.appName}（${spec.appId}）` }, { tag: "button", text: "取消", type: "default" }, { tag: "button", text: "保存", type: "primary_filled" }] },
      },
      status: "open",
      createdAt: now,
      ...patch,
    });

    const cInstallOfficial = mkInstallCard("c-demo-install-official", {
      appId: "uptime-watch",
      appName: "站点巡检",
      description: "周期探测接口可用性与证书到期日，异常时立刻转交助手排查。",
      version: "1.2.0",
      license: "Apache-2.0",
      sourceId: "official",
      sourceName: "Hob 官方",
      sourceUrl: "https://github.com/FFatTiger/hob-plugins",
      official: true,
      assistantId: "hob",
      assistantName: "Hob",
      web: true,
      autostart: true,
      run: "node server.mjs",
      reason: "官方源里的站点巡检可以直接盯住接口健康状态和 TLS 证书有效期。",
      fields: [
        {
          key: "TARGET_URLS",
          field: { type: "string", title: "巡检地址", description: "多个地址用逗号分隔", required: true },
        },
        {
          key: "API_TOKEN",
          field: { type: "string", title: "探测令牌", description: "访问内部健康检查接口的凭据", required: true, sensitive: true },
        },
        {
          key: "CHECK_INTERVAL",
          field: { type: "number", title: "巡检间隔（秒）", default: 60, min: 10, max: 3600 },
        },
      ],
      prefill: { TARGET_URLS: "https://api.example.test/health" },
      defaultStart: true,
    });

    const cInstallOpen = mkInstallCard("c-demo-install-open", {
      appId: "webhook-relay",
      appName: "Webhook 转发器",
      description: "接收第三方服务事件并按规则签名转发到内部接口，支持证书校验。",
      version: "1.3.0",
      license: "Apache-2.0",
      sourceId: "community",
      sourceName: "社区插件源",
      sourceSubtitle: "github.com/hob-community/hob-plugins",
      sourceUrl: "https://github.com/hob-community/hob-plugins",
      official: false,
      assistantId: "hob",
      assistantName: "Hob",
      web: true,
      autostart: true,
      setup: "npm ci --omit=dev",
      run: "node server.mjs",
      reason: "市场里找到现成的 Webhook 转发器，我帮你预填了巡检周期，请核对来源和命令并补齐令牌后确认安装。",
      fields: [
        {
          key: "API_TOKEN",
          field: { type: "string", title: "鉴权令牌", description: "用于上游接口签名验证的访问令牌", required: true, sensitive: true },
        },
        {
          key: "CHECK_INTERVAL",
          field: { type: "number", title: "轮询间隔（秒）", description: "健康状态自检频率", required: true, default: 60, min: 10, max: 3600 },
        },
        {
          key: "TLS_CERT",
          field: { type: "file", title: "CA 证书文件", description: "可选，用于校验自签名下游服务的 PEM 证书" },
        },
      ],
      prefill: { CHECK_INTERVAL: 30 },
      defaultStart: true,
    });

    const cInstallDone = mkInstallCard(
      "c-demo-install-done",
      {
        appId: "uptime-watch",
        appName: "站点巡检",
        description: "周期探测接口可用性与证书到期日，异常时立刻转交助手排查。",
        version: "1.1.0",
        license: "Apache-2.0",
        sourceId: "official",
        sourceName: "Hob 官方",
        sourceUrl: "https://github.com/FFatTiger/hob-plugins",
        official: true,
        assistantId: "hob",
        assistantName: "Hob",
        web: true,
        autostart: true,
        run: "node server.mjs",
        reason: "按你的需求从官方源安装站点巡检，用于每分钟探测主站和文档接口。",
        fields: [
          { key: "TARGET_URLS", field: { type: "string", title: "巡检地址", required: true } },
          { key: "API_TOKEN", field: { type: "string", title: "探测令牌", required: true, sensitive: true } },
          { key: "CHECK_INTERVAL", field: { type: "number", title: "巡检间隔（秒）", default: 60 } },
        ],
        defaultStart: true,
        outcome: "installed",
        installedAppId: "uptime-watch",
        startedAfterInstall: true,
        resultSummary: "已安装并运行",
        frozenFields: [
          { key: "TARGET_URLS", title: "巡检地址", sensitive: false, displayValue: "https://api.example.test/health,https://docs.example.test/" },
          { key: "API_TOKEN", title: "探测令牌", sensitive: true, configured: true },
          { key: "CHECK_INTERVAL", title: "巡检间隔（秒）", sensitive: false, displayValue: "60" },
        ],
      },
      { status: "done" },
    );

    const cInstallCancel = mkInstallCard(
      "c-demo-install-cancel",
      {
        appId: "rss-digest",
        appName: "订阅聚合",
        description: "后台定时拉取 RSS 源并去重，新文章汇总后推送到对话。",
        version: "0.9.2",
        license: "MIT",
        sourceId: "official",
        sourceName: "Hob 官方",
        sourceUrl: "https://github.com/FFatTiger/hob-plugins",
        official: true,
        assistantId: "hob",
        assistantName: "Hob",
        web: false,
        autostart: true,
        run: "node worker.mjs",
        fields: [],
        defaultStart: true,
        outcome: "cancelled",
      },
      { status: "done" },
    );

    const cInstallExpired = mkInstallCard(
      "c-demo-install-expired",
      {
        appId: "oncall-roster",
        appName: "值班排班表",
        description: "团队轮值日历与交接清单，支持一键换班和临近提醒。",
        version: "1.0.1",
        license: "MIT",
        sourceId: "community",
        sourceName: "社区插件源",
        sourceSubtitle: "github.com/hob-community/hob-plugins",
        sourceUrl: "https://github.com/hob-community/hob-plugins",
        official: false,
        assistantId: "hob",
        assistantName: "Hob",
        web: true,
        autostart: false,
        run: "node server.mjs",
        fields: [],
        defaultStart: false,
        outcome: "expired",
        resultSummary: "发卡后市场应用清单或文件已变动，本次确认已作废，请重新发起。",
      },
      { status: "done", feedback: { unavailable: "发卡后市场应用清单或文件已变动，本次确认已作废，请重新发起。" } },
    );

    const cEnvRunning = mkEnvCard("c-demo-env-running", {
      appId: "uptime-watch",
      appName: "站点巡检",
      assistantId: "hob",
      assistantName: "Hob",
      reason: "需要轮换探测令牌并新增通知密钥，填完保存会自动重启站点巡检。",
      wasRunning: true,
      defaultStartAfterSave: false,
      fields: [
        {
          kind: "declared",
          key: "API_TOKEN",
          title: "探测令牌",
          description: "留空则继续保留当前已存密钥",
          field: { type: "string", title: "探测令牌", description: "留空则继续保留当前已存密钥", required: true, sensitive: true },
          configured: true,
        },
        {
          kind: "custom",
          key: "SLACK_WEBHOOK",
          title: "通知回调密钥",
          field: { type: "string", title: "通知回调密钥", required: true, sensitive: true },
          configured: false,
        },
        {
          kind: "custom",
          key: "SIGNING_SALT",
          title: "签名盐值",
          field: { type: "string", title: "签名盐值", required: false, sensitive: true },
          configured: false,
          upgradingFromPlain: true,
        },
      ],
    });

    const cEnvStopped = mkEnvCard("c-demo-env-stopped", {
      appId: "alert-relay",
      appName: "告警中继",
      assistantId: "hob",
      assistantName: "Hob",
      reason: "告警中继缺少 2 项必填配置，补齐后勾选下方开关即可直接启动。",
      wasRunning: false,
      defaultStartAfterSave: true,
      fields: [
        {
          kind: "declared",
          key: "API_TOKEN",
          title: "上游鉴权令牌",
          description: "告警平台颁发的访问密钥，将加密保存",
          field: { type: "string", title: "上游鉴权令牌", description: "告警平台颁发的访问密钥，将加密保存", required: true, sensitive: true },
          configured: false,
        },
        {
          kind: "declared",
          key: "WEBHOOK_URL",
          title: "回调地址",
          description: "告警聚合后推送的目标地址",
          field: { type: "string", title: "回调地址", description: "告警聚合后推送的目标地址", required: true },
          configured: false,
        },
      ],
    });

    const cEnvSavedOk = mkEnvCard(
      "c-demo-env-saved-ok",
      {
        appId: "uptime-watch",
        appName: "站点巡检",
        assistantId: "hob",
        assistantName: "Hob",
        reason: "轮换探测令牌并更新通知回调密钥。",
        wasRunning: true,
        defaultStartAfterSave: false,
        fields: [],
        outcome: "saved",
        restarted: true,
        resultSummary: "配置已保存并重启",
        frozenFields: [
          { kind: "declared", key: "API_TOKEN", title: "探测令牌", sensitive: true, state: "kept" },
          { kind: "custom", key: "SLACK_WEBHOOK", title: "通知回调密钥", sensitive: true, state: "saved" },
          { kind: "custom", key: "OLD_SECRET", title: "旧回调密钥", sensitive: true, state: "cleared" },
        ],
      },
      { status: "done" },
    );

    const cEnvCancelled = mkEnvCard(
      "c-demo-env-cancelled",
      {
        appId: "alert-relay",
        appName: "告警中继",
        assistantId: "hob",
        assistantName: "Hob",
        reason: "补充告警中继的推送密钥。",
        wasRunning: false,
        defaultStartAfterSave: true,
        fields: [],
        outcome: "cancelled",
      },
      { status: "done" },
    );

    const cEnvSaved = mkEnvCard(
      "c-demo-env-saved",
      {
        appId: "uptime-watch",
        appName: "站点巡检",
        assistantId: "hob",
        assistantName: "Hob",
        reason: "更新站点巡检密钥与自定义通知密钥。",
        wasRunning: true,
        defaultStartAfterSave: false,
        fields: [],
        outcome: "saved",
        restarted: false,
        resultSummary: "配置已保存，但重启未成功",
        restartError: "应用启动后 15 秒内未就绪（请通过日志排查端口占用）",
        frozenFields: [
          { kind: "declared", key: "API_TOKEN", title: "探测令牌", sensitive: true, state: "kept" },
          { kind: "custom", key: "SLACK_WEBHOOK", title: "通知回调密钥", sensitive: true, state: "saved" },
          { kind: "custom", key: "OLD_SECRET", title: "旧回调密钥", sensitive: true, state: "cleared" },
        ],
      },
      { status: "done" },
    );

    const cEnvExpired = mkEnvCard(
      "c-demo-env-expired",
      {
        appId: "removed-relay",
        appName: "旧告警中继",
        assistantId: "hob",
        assistantName: "Hob",
        reason: "请填写旧告警中继的推送令牌。",
        wasRunning: false,
        defaultStartAfterSave: false,
        fields: [],
        outcome: "expired",
        resultSummary: "应用已不存在",
      },
      { status: "done", feedback: { unavailable: "应用已不存在" } },
    );

    const allDemoCards: CardRecord[] = [
      cInstallOfficial,
      cInstallOpen,
      cInstallDone,
      cInstallCancel,
      cInstallExpired,
      cEnvRunning,
      cEnvStopped,
      cEnvSavedOk,
      cEnvCancelled,
      cEnvSaved,
      cEnvExpired,
    ];
    for (const c of allDemoCards) cards[c.id] = c;

    if (filter === "install-official") {
      items.hob = [
        { kind: "user", id: "ame-u0", at: minsAgo(9), text: "帮我装个能盯接口和证书有效期的应用。" },
        { kind: "card", id: "ame-c0", at: minsAgo(8), cardId: cInstallOfficial.id },
      ];
    } else if (filter === "install-third-party" || filter === "install-open") {
      items.hob = [
        { kind: "user", id: "ame-u1", at: minsAgo(8), text: "帮我在市场里找个能转发 Webhook 的应用装上，轮询间隔先设 30 秒。" },
        asst("ame-a1", minsAgo(7), "市场里的社区插件源有一个「Webhook 转发器」（v1.3.0）。需要填写鉴权令牌，我先帮你把轮询间隔预填好了，核对没问题点安装就行。"),
        { kind: "card", id: "ame-c1", at: minsAgo(7), cardId: cInstallOpen.id },
      ];
    } else if (filter === "install-done") {
      items.hob = [
        { kind: "card", id: "ame-c2", at: minsAgo(6), cardId: cInstallDone.id },
      ];
    } else if (filter === "install-cancelled") {
      items.hob = [
        { kind: "card", id: "ame-c3", at: minsAgo(5), cardId: cInstallCancel.id },
        { kind: "card", id: "ame-c4", at: minsAgo(4), cardId: cInstallExpired.id },
      ];
    } else if (filter === "install-states") {
      items.hob = [
        { kind: "card", id: "ame-c2", at: minsAgo(6), cardId: cInstallDone.id },
        { kind: "card", id: "ame-c3", at: minsAgo(5), cardId: cInstallCancel.id },
        { kind: "card", id: "ame-c4", at: minsAgo(4), cardId: cInstallExpired.id },
      ];
    } else if (filter === "env-running") {
      items.hob = [
        { kind: "user", id: "ame-u2", at: minsAgo(5), text: "帮我给站点巡检加个通知回调密钥。" },
        { kind: "card", id: "ame-c5", at: minsAgo(4), cardId: cEnvRunning.id },
      ];
    } else if (filter === "env-missing") {
      items.hob = [
        { kind: "user", id: "ame-u3", at: minsAgo(5), text: "告警中继启动不了，帮我看看缺什么配置。" },
        { kind: "card", id: "ame-c6", at: minsAgo(4), cardId: cEnvStopped.id },
      ];
    } else if (filter === "env-submitted") {
      items.hob = [
        { kind: "card", id: "ame-c7ok", at: minsAgo(4), cardId: cEnvSavedOk.id },
        { kind: "card", id: "ame-c7", at: minsAgo(3), cardId: cEnvSaved.id },
        { kind: "card", id: "ame-c7c", at: minsAgo(2), cardId: cEnvCancelled.id },
        { kind: "card", id: "ame-c8", at: minsAgo(1), cardId: cEnvExpired.id },
      ];
    } else if (filter === "env-open") {
      items.hob = [
        { kind: "user", id: "ame-u2", at: minsAgo(5), text: "帮我给站点巡检加个通知回调密钥，另外把告警中继缺的配置也补齐启动起来。" },
        { kind: "card", id: "ame-c5", at: minsAgo(4), cardId: cEnvRunning.id },
        { kind: "card", id: "ame-c6", at: minsAgo(3), cardId: cEnvStopped.id },
      ];
    } else if (filter === "env-states") {
      items.hob = [
        { kind: "card", id: "ame-c7", at: minsAgo(2), cardId: cEnvSaved.id },
        { kind: "card", id: "ame-c8", at: minsAgo(1), cardId: cEnvExpired.id },
      ];
    } else {
      items.hob = [
        { kind: "user", id: "ame-u1", at: minsAgo(12), text: "帮我在市场里找个能转发 Webhook 的应用装上，轮询间隔先设 30 秒。" },
        asst("ame-a1", minsAgo(11), "社区插件源里有「Webhook 转发器」（v1.3.0），我帮你预填了 30 秒间隔，令牌你在下方卡片加密填一下，确认来源后点「确认安装」。"),
        { kind: "card", id: "ame-c1", at: minsAgo(11), cardId: cInstallOpen.id },
        { kind: "card", id: "ame-c2", at: minsAgo(9), cardId: cInstallDone.id },
        { kind: "card", id: "ame-c3", at: minsAgo(8), cardId: cInstallCancel.id },
        { kind: "card", id: "ame-c4", at: minsAgo(7), cardId: cInstallExpired.id },
        { kind: "user", id: "ame-u2", at: minsAgo(5), text: "再帮我配置一下站点巡检的回调密钥，顺便把告警中继缺的必填配置补齐启动。" },
        { kind: "card", id: "ame-c5", at: minsAgo(4), cardId: cEnvRunning.id },
        { kind: "card", id: "ame-c6", at: minsAgo(3), cardId: cEnvStopped.id },
        { kind: "card", id: "ame-c7", at: minsAgo(2), cardId: cEnvSaved.id },
        { kind: "card", id: "ame-c8", at: minsAgo(1), cardId: cEnvExpired.id },
      ];
    }
  }

  if (scene === "read-receipt-chat") {
    // 单聊：前一条助手点了个赞；最后一条它接手了、正在想
    const hob = assistants.find((item) => item.id === "hob");
    // ?play=1 时由 store 按时间挂上 👀、换成 👍，开头先不挂
    if (hob) hob.busy = true;
    items.hob = [
      { kind: "user", id: "rc-1", at: minsAgo(6), text: "周六的露营改到周日了，提醒事项也挪一下", reactions: [{ by: "hob", emoji: "👍" }] },
      { kind: "assistant", id: "rc-2", at: minsAgo(6), text: "挪好了：周日早上 7:00 提醒你出发，周六那条删掉了。" },
      { kind: "user", id: "rc-3", at: minsAgo(1), text: "再帮我看看周日那边的天气" },
      { kind: "user", id: "rc-4", at: minsAgo(1), text: "要是下雨就顺延一周" },
    ];
  }

  if (scene === "cards-gallery" || scene === "cards-gallery-dark") {
    const now = new Date().toISOString();
    const records = galleryRecords(now);
    for (const record of records) cards[record.id] = record;
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) hob.busy = false;
    items.hob = records.flatMap((record, index) => [
      { kind: "assistant" as const, id: `gallery-label-${index}`, at: minsAgo(60 - index), text: `${index + 1}. ${GALLERY[index]!.label}` },
      { kind: "card" as const, id: `gallery-item-${index}`, at: minsAgo(60 - index), cardId: record.id },
    ]);
  }

  if (scene === "cards-v2" || scene === "cards-v2-dark") {
    const now = new Date().toISOString();
    const records = cardsV2Records(now);
    for (const record of records) cards[record.id] = record;
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) hob.busy = false;
    const flow: Item[] = [];
    CARDS_V2_ENTRIES.forEach((entry, index) => {
      const baseMin = 40 - index * 5;
      if (entry.userBefore) flow.push({ kind: "user", id: `${entry.id}-u`, at: minsAgo(baseMin), text: entry.userBefore });
      if (entry.bubbleBefore) flow.push({ kind: "assistant", id: `${entry.id}-b1`, at: minsAgo(baseMin), text: entry.bubbleBefore });
      flow.push({ kind: "card", id: `${entry.id}-c`, at: minsAgo(baseMin), cardId: entry.id });
      if (entry.bubbleAfter) flow.push({ kind: "assistant", id: `${entry.id}-b2`, at: minsAgo(baseMin), text: entry.bubbleAfter });
    });
    items.hob = flow;
  }

  if (scene === "cards-v2-group" || scene === "cards-v2-group-dark") {
    const now = new Date().toISOString();
    const records = cardsV2Records(now, "g-home");
    for (const record of records) cards[record.id] = record;
    homeItems.length = 0;
    const first = CARDS_V2_ENTRIES[0]!;
    const second = CARDS_V2_ENTRIES[1]!;
    homeItems.push(
      { kind: "user", id: "gv2-u1", at: minsAgo(15), text: first.userBefore!, speaker: "user" },
      { kind: "assistant", id: "gv2-b1", at: minsAgo(14), text: first.bubbleBefore!, speaker: "hob" },
      { kind: "card", id: "gv2-c1", at: minsAgo(14), cardId: first.id, speaker: "hob" },
      { kind: "assistant", id: "gv2-b2", at: minsAgo(14), text: first.bubbleAfter!, speaker: "hob" },
      { kind: "user", id: "gv2-u2", at: minsAgo(8), text: second.userBefore!, speaker: "user" },
      { kind: "assistant", id: "gv2-b3", at: minsAgo(7), text: "我按仓单逐项核对了一遍，当前备货状态如下：", speaker: "house" },
      { kind: "card", id: "gv2-c2", at: minsAgo(7), cardId: second.id, speaker: "house" },
      { kind: "assistant", id: "gv2-b4", at: minsAgo(7), text: "提袋那项点「补订」后我会直接联系包装厂加急发同城闪送。", speaker: "house" },
    );
  }

  if (scene === "cards-doc" || scene === "cards-doc-dark") {
    const now = new Date().toISOString();
    const cardId = "doc-report-card";
    cards[cardId] = {
      id: cardId,
      owner: { type: "assistant", assistantId: "hob" },
      card: DOC_REPORT_CARD,
      status: "open",
      createdAt: now,
    };
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) hob.busy = false;
    items.hob = [
      { kind: "user", id: "doc-u1", at: minsAgo(4), text: "帮我评估一下图表渲染库升到 v4.0 的兼容性，顺便发一份简短对照。" },
      {
        kind: "assistant",
        id: "doc-a1",
        at: minsAgo(3),
        text: "普通回复对照：这里先用一段话说明升级范围。\n\n测试覆盖了三个业务页面，主要变更集中在初始化参数格式，参考 [变更清单](https://example.org/changelog)。\n\n详细评估整理在下面这张卡片里：",
      },
      { kind: "card", id: "doc-card-item", at: minsAgo(2), cardId },
    ];
  }

  if (scene === "inline-cards" || scene === "inline-cards-dark" || scene === "inline-cards-streaming") {
    // 票 412：回复正文里直接写卡片，按顺序显示成「气泡 → 卡片 → 气泡」，最后一张要用户选
    const now = new Date().toISOString();
    const formCard = parseReply([
      '<card title="定下一期的时间" subtitle="读书会 · 《夜航西飞》" badge="待你定" tone="warning">',
      '<choice name="slot" label="哪个时间段" options="周六 14:00–16:00|周日 10:00–12:00|下周三 19:00–21:00" default="周六 14:00–16:00" required />',
      '<input name="note" label="想补充的一句" type="multiline" placeholder="比如要不要准备茶点" />',
      '<toggle name="remind" label="前一天提醒我" checked />',
      '<button primary submit>就定这个时间</button>',
      '<button>先不定</button>',
      "</card>",
    ].join("\n")).segments.find((s) => s.type === "card")!.card;
    cards["mock-inline-form"] = { id: "mock-inline-form", owner: { type: "assistant", assistantId: "hob" }, card: formCard, status: "open", createdAt: now };
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) {
      hob.busy = false;
      hob.last = { text: L("三个时间段都问过了，哪个人多就定哪个。", "I asked about all three slots; we'll go with the one most people can make."), at: minsAgo(1) };
    }
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    items.hob = [
      { kind: "user", id: "inl-u1", at: minsAgo(9), text: L("读书会报名的情况整理一下，顺便把下一期的时间定下来。", "Sum up the sign-ups for the reading club and let's fix the next date.") },
      {
        kind: "assistant",
        id: "inl-a1",
        at: minsAgo(8),
        // 流式截图：停在最后一张卡片写到一半（刚写出标题和一个选项）
        text: scene === "inline-cards-streaming"
          ? [
              L("这一期报名 18 人，比上期多了 6 个；有 3 位还没回要不要来，场地已经够用。", "18 people signed up this time, 6 more than last round; 3 haven't replied yet, and the room is big enough."),
              "",
              '<card title="本期报名" subtitle="《夜航西飞》· 社区图书馆三楼" badge="已截止" tone="success">',
              L('<stat label="已报名" value="18 人" note="上期 12 人" tone="good" />', '<stat label="Signed up" value="18" note="last time 12" tone="good" />'),
              L('<stat label="待回复" value="3 人" note="周五前再问一次" tone="bad" />', '<stat label="No reply yet" value="3" note="ask again by Friday" tone="bad" />'),
              L('<stat label="场地容量" value="24 座" note="够用" />', '<stat label="Room capacity" value="24 seats" note="enough" />'),
              "</card>",
              "",
              L("场地和材料都好说，时间还得你定：周六下午人最多，但两位领读人只有周日早上有空。", "The room and materials are easy; the date is your call: Saturday afternoon works for the most people, but both facilitators are only free Sunday morning."),
              "",
              '<card title="定下一期的时间" subtitle="读书会 · 《夜航西飞》" badge="待你定" tone="warning">',
              '<choice name="slot" label="哪个时间段" options="周六 14:00–16:00|周日 10:00',
            ].join("\n")
          : [
          L("这一期报名 18 人，比上期多了 6 个；有 3 位还没回要不要来，场地已经够用。", "18 people signed up this time, 6 more than last round; 3 haven't replied yet, and the room is big enough."),
          "",
          '<card title="本期报名" subtitle="《夜航西飞》· 社区图书馆三楼" badge="已截止" tone="success">',
          L('<stat label="已报名" value="18 人" note="上期 12 人" tone="good" />', '<stat label="Signed up" value="18" note="last time 12" tone="good" />'),
          L('<stat label="待回复" value="3 人" note="周五前再问一次" tone="bad" />', '<stat label="No reply yet" value="3" note="ask again by Friday" tone="bad" />'),
          L('<stat label="场地容量" value="24 座" note="够用" />', '<stat label="Room capacity" value="24 seats" note="enough" />'),
          "",
          L("<progress label=\"筹备\" steps=\"报名|定场地|准备材料|开场\" current=\"2\" />", "<progress label=\"Prep\" steps=\"Sign-ups|Room|Materials|Start\" current=\"2\" />"),
          "",
          '<item icon="check" title="场地预约" sub="三楼活动室，已确认" badge="已确认" tone="success" />',
          L('<item icon="clock" title="导读材料" sub="还有两章没整理" badge="进行中" tone="info" />', '<item icon="clock" title="Reading guide" sub="two chapters left" badge="In progress" tone="info" />'),
          L('<item icon="alert" title="茶点" sub="还没人认领" badge="待安排" tone="warning" />', '<item icon="alert" title="Refreshments" sub="nobody has claimed it" badge="To arrange" tone="warning" />'),
          "</card>",
          "",
          L("场地和材料都好说，时间还得你定：周六下午人最多，但两位领读人只有周日早上有空。", "The room and materials are easy; the date is your call: Saturday afternoon works for the most people, but both facilitators are only free Sunday morning."),
          "",
          '<card title="定下一期的时间" subtitle="读书会 · 《夜航西飞》" badge="待你定" tone="warning">',
          '<choice name="slot" label="哪个时间段" options="周六 14:00–16:00|周日 10:00–12:00|下周三 19:00–21:00" default="周六 14:00–16:00" required />',
          '<input name="note" label="想补充的一句" type="multiline" placeholder="比如要不要准备茶点" />',
          '<toggle name="remind" label="前一天提醒我" checked />',
          '<button primary submit>就定这个时间</button>',
          '<button>先不定</button>',
          "</card>",
        ].join("\n"),
        ...(scene === "inline-cards-streaming" ? { streaming: true } : { cards: [null, "mock-inline-form"] }),
      },
    ];
    if (scene === "inline-cards-streaming" && hob) hob.busy = true;
  }

  if (scene === "mermaid" || scene === "mermaid-dark") {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) {
      hob.busy = false;
      hob.activity = undefined;
      hob.last = { text: L("把借阅预约到还书验收的流程画出来了，点图能放大看细节。", "Here is the borrowing and return flow—click the diagram to zoom in."), at: minsAgo(1) };
    }
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    items.hob = [
      { kind: "user", id: "mmd-u1", at: minsAgo(4), text: L("帮我画一下社区图书角的预约、借出和还书流转流程。", "Draw the reservation, checkout, and return flow for our community library.") },
      asst(
        "mmd-a1",
        minsAgo(1),
        [
          L("按现有借阅规则整理了一版流程图，预约保留 3 天，归还后先检查品相再重新上架：", "Here is the current circulation flow—holds stay active for 3 days, and returned books go through a quick check before reshelving:"),
          "",
          "```mermaid",
          "flowchart TD",
          L("  A[读者预约] --> B{书在架上?}", "  A[Reserve] --> B{On Shelf?}"),
          L("  B -- 是 --> C[锁书通知取书]", "  B -- Yes --> C[Hold & Notify]"),
          L("  B -- 否 --> D[进入等候队列]", "  B -- No --> D[Join Waitlist]"),
          L("  D --> C", "  D --> C"),
          L("  C --> E[扫码借出 · 14天]", "  C --> E[Checkout · 14d]"),
          L("  E --> F[还书验收上架]", "  E --> F[Return & Reshelve]"),
          "```",
          "",
          L("如果后面要加续借或逾期提醒，我可以顺着「扫码借出」这一步再补一条分支。", "If you want to add renewals or overdue reminders later, I can branch them off the checkout step."),
        ].join("\n"),
      ),
    ];
  }

  if (scene === "card-icons") {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) {
      hob.busy = false;
      hob.activity = undefined;
      hob.last = { text: L("周末市集布展清单整理好了，8 项物料和现场布置都列在卡里。", "Here is the weekend craft market setup checklist with all 8 items."), at: minsAgo(1) };
    }
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    items.hob = [
      { kind: "user", id: "icons-u1", at: minsAgo(3), text: L("把周末市集的布展物料和现场准备项整理成一张清单卡片。", "Put together a checklist card for our weekend craft market booth setup.") },
      asst(
        "icons-a1",
        minsAgo(1),
        [
          L("按摊位 B-12 的进度整理了一张清点卡，涵盖基础图标、新增图标、别名和未收录图标：", "Here is the booth B-12 setup checklist covering known icons, new icons, aliases, and fallback dots:"),
          "",
          '<card title="周末市集布展清单" subtitle="摊位 B-12 · 混合图标名验收" badge="筹备中" tone="info">',
          "<stats>",
          '<stat label="物料清点" value="64 件" icon="tag" />',
          '<stat label="备选点位" value="3 处" icon="compass-pin" />',
          "</stats>",
          '<item icon="check" title="摊位供电与照明" sub="已有图标 check · 物业已接通电源" badge="就绪" tone="success" />',
          '<item icon="spark" title="主视觉招牌灯箱" sub="新增图标 spark · Hob 图标集覆盖" badge="就绪" tone="success" />',
          '<item icon="search" title="现场导览检索牌" sub="新增图标 search · Hob 图标集覆盖" badge="已核对" tone="info" />',
          '<item icon="tag" title="手作价签与分类卡" sub="新增图标 tag · 由 SIU 绘制" value="64 张" />',
          '<item icon="apps" title="展架分层陈列方案" sub="别名 apps → layers · 三层阶梯陈列" badge="已定稿" tone="info" />',
          '<item icon="fa-info-circle" title="入场动线与须知" sub="前缀别名 fa-info-circle → info" value="2 页" />',
          '<item icon="lantern" title="夜场氛围灯串" sub="编造图标名 lantern · 圆点占位" badge="待领用" tone="warning" />',
          '<item icon="wrench" title="便携折叠桌备件" sub="编造图标名 wrench · 圆点占位" badge="待确认" tone="neutral" />',
          "</card>",
        ].join("\n"),
      ),
    ];
  }

  const chartsEntry = CHARTS_SCENES[scene];
  if (chartsEntry) {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) hob.busy = false;
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    const ids = parseReply(chartsEntry.reply).segments.flatMap(segment => {
      if (segment.type !== "card") return [];
      if (!cardNeedsRecord(segment.card)) return [null];
      const id = `mock-${scene}-${Object.keys(cards).length}`;
      cards[id] = { id, owner: { type: "assistant", assistantId: "hob" }, card: segment.card, status: "open", createdAt: minsAgo(5) };
      return [id];
    });
    items.hob = [
      { kind: "user", id: `${scene}-u`, at: minsAgo(6), text: chartsEntry.user },
      { kind: "assistant", id: `${scene}-a`, at: minsAgo(5), text: chartsEntry.reply, cards: ids },
    ];
  }

  if (scene === "choice-kinds" || scene === "choice-kinds-dark") {
    // 现有「让用户选」的各种样子：每种一张待答、一张答完
    const cardOf = (md: string) => parseReply(md).segments.find((segment) => segment.type === "card")!.card;
    const list: Item[] = [];
    const add = (id: string, md: string, done?: { buttonText?: string; values?: Record<string, unknown> }) => {
      cards[id] = { id, owner: { type: "assistant", assistantId: "hob" }, card: cardOf(md), status: done ? "done" : "open", createdAt: minsAgo(1), ...(done ? { updatedAt: minsAgo(1), ...(done.values ? { values: done.values } : {}), result: { action: { tag: done.buttonText ? "button" : "select_static" }, ...(done.buttonText ? { buttonText: done.buttonText } : {}), ...(done.values ? { fields: done.values, values: done.values } : {}) } } : {}) };
      list.push({ kind: "assistant", id: `ck-${id}`, at: minsAgo(1), text: md, cards: [id] });
    };
    const two = '<card title="项目周报 · 第 47 周">\n三件事做完、两件顺到下周。\n<button primary>发到群里</button>\n<button>先别发</button>\n</card>';
    const three = '<card title="周四评审会订哪间" subtitle="14:00–15:30 · 8 人">\n<button primary>大会议室（12 人）</button>\n<button>二号小会议室（8 人）</button>\n<button>改成线上开</button>\n</card>';
    const quickShort = '<card title="什么时候去取件">\n<choice name="when" label="选一个时间" options="今天|明天|周末" />\n</card>';
    const quickLong = '<card title="下周读书会选书">\n<choice name="book" label="选一本" options="《城市的胜利》|《枪炮、病菌与钢铁》|《思考，快与慢》|《人类简史》" />\n</card>';
    const form = [
      '<card title="陶艺体验课报名" subtitle="周六 · 城西工作室">',
      '<choice name="session" label="场次（胶囊）" options="上午|下午|晚上" required />',
      '<choice name="level" label="基础（单选行）" options="完全没碰过陶土，第一次来|上过一两次体验课|自己会拉坯，想学修坯" required />',
      '<choice name="clay" label="陶土（下拉菜单）" options="白陶土|红陶土|黑陶土|粗陶土|瓷土|紫砂泥" required />',
      '<choice name="glaze" label="釉色（多选胶囊）" options="青瓷|哑光白|铁锈红|钴蓝" multiple />',
      '<choice name="tools" label="自带工具（多选，长的）" options="自己的拉坯工具套装|围裙和袖套|装成品的硬纸盒" multiple />',
      '<toggle name="photo" label="上课拍照片发给我（开关）" checked />',
      '<button primary submit>确认报名</button>',
      '<button>这周先不去</button>',
      '</card>',
    ].join("\n");
    add("k-two", two);
    add("k-two-done", two, { buttonText: "发到群里" });
    add("k-three", three);
    add("k-three-done", three, { buttonText: "二号小会议室（8 人）" });
    add("k-qs", quickShort);
    add("k-qs-done", quickShort, { values: { when: "明天" } });
    add("k-ql", quickLong);
    add("k-ql-done", quickLong, { values: { book: "《思考，快与慢》" } });
    add("k-form", form);
    add("k-form-done", form, { buttonText: "确认报名", values: { session: "下午", level: "上过一两次体验课", clay: "红陶土", glaze: ["青瓷", "钴蓝"], tools: ["围裙和袖套"], photo: true } });
    const apBase = { assistantId: "hob", source: "router" as const, createdAt: minsAgo(1) };
    const apOpts: Approval["options"] = [{ key: "A", label: "生成访问密钥" }, { key: "B", label: "先不用" }];
    approvals["k-ap"] = { ...apBase, id: "k-ap", title: "让有访问密钥的人打开「共读清单」吗？", detail: "有访问密钥的人不用登录 Hob 就能打开。", options: apOpts, recommended: "A", status: "pending" };
    approvals["k-ap-done"] = { ...apBase, id: "k-ap-done", title: "让有访问密钥的人打开「共读清单」吗？", detail: "有访问密钥的人不用登录 Hob 就能打开。", options: apOpts, recommended: "A", status: "answered", chosen: "B", answeredAt: minsAgo(1) };
    const questions: ApprovalQuestion[] = [
      { title: "旧照片怎么处理？", why: "外置盘快满了。", options: [{ key: "A", label: "压缩后保留" }, { key: "B", label: "挪到云盘" }, { key: "C", label: "先不动" }], recommended: "A" },
      { title: "以后多久备份一次？", options: [{ key: "A", label: "每周" }, { key: "B", label: "每月" }] },
    ];
    approvals["k-aq"] = { ...apBase, id: "k-aq", title: "照片库备份的两件事", options: [], questions, status: "pending" };
    approvals["k-aq-done"] = { ...apBase, id: "k-aq-done", title: "照片库备份的两件事", options: [], questions, answers: [{ key: "B" }, { key: "A" }], status: "answered", answeredAt: minsAgo(1) };
    for (const id of ["k-ap", "k-ap-done", "k-aq", "k-aq-done"]) list.push({ kind: "question", id: `ck-${id}`, at: minsAgo(1), approvalId: id });
    items.hob = list;
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
  }

  if (scene === "card-states" || scene === "card-states-dark") {
    // 票 416：一个对话里三张卡——问题卡、快捷提问、活卡片
    const now = new Date().toISOString();
    const questionMd = [
      '<card title="木工体验课报名" subtitle="周日 14:00 · 城东木作工坊" badge="待你定" tone="warning">',
      '<choice name="wood" label="选一块木料" options="黑胡桃木|白橡木|樱桃木" default="黑胡桃木" required />',
      '<input name="engraving" label="托盘底部刻字" placeholder="名字缩写或日期（可选）" />',
      '<toggle name="apron" label="现场借用围裙和护目镜" checked />',
      "<button primary submit>确认报名</button>",
      "<button>这周先不去</button>",
      "</card>",
    ].join("\n");
    const quickMd = [
      '<card title="中场茶歇喝点什么" subtitle="工坊提供一杯现冲饮品">',
      '<choice name="drink" label="挑一杯" options="手冲单品咖啡|桂花乌龙茶|气泡苹果汁" />',
      "</card>",
    ].join("\n");
    const liveMd = [
      '<card title="进工坊前准备清单" subtitle="边收拾边勾，随时改">',
      '<choice name="pack" label="要带的东西" options="包头防滑鞋|大号帆布袋|保温杯|发圈袖套" multiple />',
      '<toggle name="remind" label="开课前 2 小时提醒我出发" checked />',
      "</card>",
    ].join("\n");
    const qCard = parseReply(questionMd).segments.find((s) => s.type === "card")!.card;
    const quickCard = parseReply(quickMd).segments.find((s) => s.type === "card")!.card;
    const liveCard = parseReply(liveMd).segments.find((s) => s.type === "card")!.card;
    cards["mock-cs-question"] = { id: "mock-cs-question", owner: { type: "assistant", assistantId: "hob" }, card: qCard, status: "open", createdAt: now };
    cards["mock-cs-quick"] = { id: "mock-cs-quick", owner: { type: "assistant", assistantId: "hob" }, card: quickCard, status: "open", createdAt: now };
    cards["mock-cs-live"] = { id: "mock-cs-live", owner: { type: "assistant", assistantId: "hob" }, card: liveCard, status: "open", createdAt: now };
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) {
      hob.busy = false;
      hob.last = { text: "周日木工体验课的报名表、饮品和准备清单都整理好了。", at: minsAgo(1) };
    }
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    items.hob = [
      { kind: "user", id: "cs-u1", at: minsAgo(6), text: "周日下午城东那家木工体验课帮我安排一下，顺便列一份准备清单。" },
      {
        kind: "assistant",
        id: "cs-a1",
        at: minsAgo(5),
        text: [
          "问过工坊了，周日下午 14:00 还有名额。报名表、茶歇和准备清单都放下面了：",
          "",
          questionMd,
          "",
          quickMd,
          "",
          liveMd,
        ].join("\n"),
        cards: ["mock-cs-question", "mock-cs-quick", "mock-cs-live"],
      },
    ];
  }

  const showcaseMatch = scene.match(/^card-showcase-(glm|deepseek|gemini|qwen)(?:-dark)?$/);
  if (showcaseMatch) {
    // 票 418：真实模型卡片展示集，照真实链路 parseReply + cardNeedsRecord 挂接交互卡记录
    const modelKey = showcaseMatch[1] as ShowcaseModelKey;
    const entries = CARD_SHOWCASE_DATA[modelKey] ?? [];
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) {
      hob.busy = false;
      hob.duty = SHOWCASE_MODEL_LABELS[modelKey];
      hob.last = { text: `${SHOWCASE_MODEL_LABELS[modelKey]} · ${entries.length} 条真实回复`, at: minsAgo(1) };
    }
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    const timeline: Item[] = [];
    const keys: Array<"A" | "B" | "C"> = ["A", "B", "C"];
    entries.forEach((entry, idx) => {
      const userAt = minsAgo((entries.length - idx) * 4 + 1);
      const replyAt = minsAgo((entries.length - idx) * 4);
      timeline.push({ kind: "user", id: `sc-${modelKey}-${entry.id}-u`, at: userAt, text: entry.user });
      if (entry.reply) {
        const parsed = parseReply(entry.reply);
        let cardIdx = 0;
        const cardIds = parsed.segments.flatMap((seg) => {
          if (seg.type !== "card") return [];
          const ci = cardIdx++;
          if (!cardNeedsRecord(seg.card)) return [null];
          const cardId = `mock-sc-${modelKey}-${entry.id}-${ci}`;
          cards[cardId] = {
            id: cardId,
            owner: { type: "assistant", assistantId: "hob" },
            card: seg.card,
            status: "open",
            createdAt: replyAt,
          };
          return [cardId];
        });
        timeline.push({
          kind: "assistant",
          id: `sc-${modelKey}-${entry.id}-a`,
          at: replyAt,
          text: entry.reply,
          ...(cardIds.some(Boolean) ? { cards: cardIds } : {}),
        });
      }
      if (entry.askUser) {
        const apId = `ap-sc-${modelKey}-${entry.id}`;
        approvals[apId] = {
          id: apId,
          assistantId: "hob",
          title: entry.askUser.title,
          ...(entry.askUser.detail ? { detail: entry.askUser.detail } : {}),
          options: entry.askUser.options.slice(0, 3).map((opt, oi) => ({
            key: keys[oi]!,
            label: opt.label,
          })),
          status: "pending",
          source: "router",
          createdAt: replyAt,
        };
        timeline.push({ kind: "question", id: `sc-${modelKey}-${entry.id}-q`, at: replyAt, approvalId: apId });
      }
      if (entry.legacyPage) {
        const noteText = entry.legacyPage.summary
          ? `历史页面：「${entry.legacyPage.title}」（${entry.legacyPage.summary}）`
          : `历史页面：「${entry.legacyPage.title}」`;
        timeline.push({ kind: "note", id: `sc-${modelKey}-${entry.id}-p`, at: replyAt, icon: "info", text: noteText });
      }
    });
    items.hob = timeline;
  }

  if (
    scene === "share-ring" || scene === "share-ring-dark"
    || scene === "share-bar" || scene === "share-bar-dark"
    || scene === "share-edge-many" || scene === "share-edge-long" || scene === "share-edge-dominant"
  ) {
    const hob = assistants.find((item) => item.id === "hob");
    if (hob) hob.busy = false;
    groups.length = 0;
    for (const key of Object.keys(jobs)) delete jobs[key];
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    if (scene === "share-ring" || scene === "share-ring-dark") {
      items.hob = [
        { kind: "user", id: "sr-u1", at: minsAgo(6), text: "社区烘焙坊十月份的原材料采购一共花了多少？各项各占多少给我画一下。" },
        {
          kind: "assistant",
          id: "sr-a1",
          at: minsAgo(5),
          text: [
            "十月原材料合计 11,000 元，黄油一项占了四成以上，比上月涨了 7 个点。",
            "",
            '<card title="十月原材料采购占比" subtitle="社区烘焙坊 · 10 月入库单汇总">',
            '<share unit="元" total-label="月度原料">',
            '<part label="进口发酵黄油" value="4,800" />',
            '<part label="高筋与全麦面粉" value="2,600" />',
            '<part label="动物淡奶油" value="1,900" />',
            '<part label="核桃与蔓越莓干" value="1,100" />',
            '<part label="白砂糖与鲜酵母" value="600" />',
            "</share>",
            "</card>",
            "",
            "如果下月准备换国产黄油试烘一批可颂，我可以先按现在用量帮你算省出多少。",
          ].join("\n"),
        },
      ];
    } else if (scene === "share-bar" || scene === "share-bar-dark") {
      items.hob = [
        { kind: "user", id: "sb-u1", at: minsAgo(6), text: "春季城郊徒步全程 33 公里，各段路况和里程占比整理一张卡给我发群里。" },
        {
          kind: "assistant",
          id: "sb-a1",
          at: minsAgo(5),
          text: [
            "沿江绿道占了一半以上，坡度集中在半山林径那一段，整体对新手友好。",
            "",
            '<card title="春季城郊徒步分段里程">',
            '<share style="bar" unit="公里">',
            '<part label="沿江绿道" value="18" sub="平缓柏油步道，适合热身拉速" />',
            '<part label="古桥老街" value="6.5" sub="青石板慢行段，沿途有补水点" />',
            '<part label="半山林径" value="4.5" sub="碎石缓坡，累计爬升 240 米" />',
            '<part label="水库环线" value="3" sub="木栈道与湖边土路" />',
            '<part label="终点草坪" value="1" sub="拉伸放松与返程集合区" />',
            "</share>",
            "",
            "来源：徒步协会春季勘线轨迹（实测 GPX 汇总）。",
            "</card>",
          ].join("\n"),
        },
      ];
    } else if (scene === "share-edge-many") {
      items.hob = [
        { kind: "user", id: "sm-u1", at: minsAgo(6), text: "把开源影像工具集 11 个模块的代码行数占比列出来，看看超过 8 项时怎么显示。" },
        {
          kind: "assistant",
          id: "sm-a1",
          at: minsAgo(5),
          text: [
            "超过 8 项时前 7 项单独列出，后面 4 个小模块自动合并成「其他」。",
            "",
            '<card title="影像工具集代码占比（11 个模块）">',
            '<share unit="千行" total-label="总行数">',
            '<part label="RAW 解码引擎" value="42" />',
            '<part label="色彩管理管线" value="28" />',
            '<part label="GPU 滤镜着色器" value="21" />',
            '<part label="镜头畸变校正" value="16" />',
            '<part label="元数据读写" value="12" />',
            '<part label="缩略图缓存服务" value="9" />',
            '<part label="命令行批处理" value="7" />',
            '<part label="导出插件接口" value="4" />',
            '<part label="快捷键映射" value="3" />',
            '<part label="本地化词库" value="2" />',
            '<part label="测试夹具脚本" value="1" />',
            "</share>",
            "</card>",
          ].join("\n"),
        },
      ];
    } else if (scene === "share-edge-long") {
      items.hob = [
        { kind: "user", id: "sl-u1", at: minsAgo(6), text: "把这次高原长途自驾的油费路桥费明细做成占比卡，类目名字都写完整。" },
        {
          kind: "assistant",
          id: "sl-a1",
          at: minsAgo(5),
          text: [
            '<card title="长名字换行测试 · 高原环线交通开支">',
            '<share unit="元" total-label="交通合计">',
            '<part label="川西高海拔连续爬坡与垭口盘山路段 95 号汽油全程加注费用" value="2,460" sub="含康定至理塘、稻城至香格里拉两段高油耗区间及中途补油" />',
            '<part label="跨省高速公路分段通行费及特长隧道群桥梁附加收费" value="1,320" sub="ETC 账单核对已扣 95 折" />',
            '<part label="景区摆渡车换乘与城区地下车库过夜停车费" value="540" />',
            '<part label="出发前机油防冻液更换与备胎动平衡整备" value="680" />',
            "</share>",
            "",
            "---",
            "",
            '<share style="bar" unit="元">',
            '<part label="川西高海拔连续爬坡与垭口盘山路段 95 号汽油全程加注费用" value="2,460" sub="含康定至理塘、稻城至香格里拉两段高油耗区间及中途补油" />',
            '<part label="跨省高速公路分段通行费及特长隧道群桥梁附加收费" value="1,320" sub="ETC 账单核对已扣 95 折" />',
            '<part label="景区摆渡车换乘与城区地下车库过夜停车费" value="540" />',
            '<part label="出发前机油防冻液更换与备胎动平衡整备" value="680" />',
            "</share>",
            "</card>",
          ].join("\n"),
        },
      ];
    } else if (scene === "share-edge-dominant") {
      items.hob = [
        { kind: "user", id: "sd-u1", at: minsAgo(6), text: "冷库去年的用电结构拉一下，压缩机是不是几乎占了全部？" },
        {
          kind: "assistant",
          id: "sd-a1",
          at: minsAgo(5),
          text: [
            "对，制冷压缩机占了 95%，其余三项加起来只占 5%，门禁照明不到 1%。",
            "",
            '<card title="冷库全年用电去向（单项占 95%）">',
            '<share style="bar" unit="万度">',
            '<part label="主压缩机制冷机组" value="95" sub="24 小时恒温运行" />',
            '<part label="冷风机与库内照明" value="3.2" />',
            '<part label="定期除霜电加热" value="1.4" />',
            '<part label="门禁监控与值班室" value="0.4" />',
            "</share>",
            "",
            "---",
            "",
            '<share style="ring" unit="万度" total-label="年总耗电">',
            '<part label="主压缩机制冷机组" value="95" />',
            '<part label="冷风机与库内照明" value="3.2" />',
            '<part label="定期除霜电加热" value="1.4" />',
            '<part label="门禁监控与值班室" value="0.4" />',
            "</share>",
            "</card>",
          ].join("\n"),
        },
      ];
    }
  }

  if (scene === "readme-interactive-cards") {
    const hob = assistants.find((item) => item.id === "hob")!;
    hob.busy = false;
    hob.last = { text: L("解析记录已查好，上线前还有几项等你定一下。", "DNS records are ready; a few release details need your call."), at: minsAgo(1) };
    groups.length = 0;
    for (const key of Object.keys(jobs)) {
      if (key !== "readme-job") delete jobs[key];
    }
    for (const key of Object.keys(approvals)) delete approvals[key];
    for (const key of Object.keys(delegations)) delete delegations[key];
    cards["readme-card-dns"] = {
      id: "readme-card-dns",
      owner: { type: "plugin", pluginId: "cloudflare", assistantId: "hob" },
      plugin: { service: "cloudflare", callbackTool: "callback", pluginName: "Cloudflare" },
      status: "open",
      createdAt: minsAgo(3),
      card: {
        schema: "2.0",
        header: {
          title: L("example.com 的解析记录", "DNS records for example.com"),
        },
        body: {
          elements: [
            {
              tag: "table",
              columns: [
                { name: "type", display_name: L("类型", "Type") },
                { name: "name", display_name: L("名称", "Name") },
                { name: "content", display_name: L("内容", "Content") },
                { name: "proxy", display_name: L("代理", "Proxied") },
              ],
              rows: [
                { type: "A", name: "@", content: "203.0.113.10", proxy: true },
                { type: "CNAME", name: "docs", content: "docs.example.pages.dev", proxy: true },
                { type: "A", name: "api", content: "203.0.113.24", proxy: false },
              ],
            },
            {
              tag: "collapsible_panel",
              expanded: false,
              header: { title: L("查看其余记录与切换建议", "More records & cutover notes") },
              elements: [
                {
                  tag: "markdown",
                  content: L(
                    "- `TXT @`：`v=spf1 include:_spf.mail.example.net ~all`\n- 建议在切换前半小时将 `@` 的 TTL 调到 60 秒。",
                    "- `TXT @`: `v=spf1 include:_spf.mail.example.net ~all`\n- Lower the `@` TTL to 60s half an hour before cutover.",
                  ),
                },
              ],
            },
          ],
        },
      },
    };
    approvals["readme-ask-release"] = {
      id: "readme-ask-release",
      assistantId: "hob",
      title: L("周末上线前，定一下这几项", "A few details before the weekend release"),
      options: [],
      questions: [
        {
          title: L("发布方式", "Rollout plan"),
          options: [
            { key: "A", label: L("先灰度 10%，观察半小时再全量", "Canary 10% for 30 min, then full rollout") },
            { key: "B", label: L("直接全量切换", "Switch all traffic at once") },
          ],
          recommended: "A",
        },
        {
          title: L("版本说明标题", "Release note title"),
          options: [],
          input: "text",
          placeholder: L("例如：v2.1 首页改版上线", "e.g. v2.1 homepage refresh"),
        },
        {
          title: L("计划上线日期", "Target release date"),
          options: [],
          input: "date",
          placeholder: L("选择日期", "Choose a date"),
        },
      ],
      status: "pending",
      source: "router",
      createdAt: minsAgo(1),
    };
    items.hob = [
      { kind: "user", id: "rc-u", at: minsAgo(4), text: L("查下解析，安排上线。", "Check DNS & plan release.") },
      { kind: "card", id: "rc-dns", at: minsAgo(3), cardId: "readme-card-dns" },
      { kind: "question", id: "rc-ask", at: minsAgo(1), approvalId: "readme-ask-release" },
    ];
  }

  if (scene.startsWith("cards-380-")) {
    const hob = assistants.find((item) => item.id === "hob")!;
    hob.busy = false;
    const stateKind = scene.endsWith("-answered") ? "answered" : scene.endsWith("-expired") ? "expired" : "pending";
    if (scene.startsWith("cards-380-single-")) {
      approvals["ap-380-single"] = {
        id: "ap-380-single",
        assistantId: "hob",
        title: "归档去年项目的临时导出包吗？",
        detail: "共有 3 个构建产物包（合计 4.2 GB），当前线上版本不再引用；清理后下次回滚需重新打包。",
        options: [
          { key: "A", label: "立即清理" },
          { key: "B", label: "先压缩归档" },
          { key: "C", label: "以后「归档旧构建包」直接执行", always: true },
        ],
        recommended: "A",
        ruleText: "归档旧构建包",
        status: stateKind,
        ...(stateKind === "answered" ? { chosen: "B", answeredAt: minsAgo(1) } : {}),
        source: "router",
        createdAt: minsAgo(3),
      };
      items.hob = [
        { kind: "user", id: "c380-su", at: minsAgo(4), text: "看下构建目录还剩多少旧产物，处理前跟我说一声。" },
        { kind: "question", id: "c380-sq", at: minsAgo(3), approvalId: "ap-380-single" },
      ];
    } else if (scene.startsWith("cards-380-multi-")) {
      approvals["ap-380-multi"] = {
        id: "ap-380-multi",
        assistantId: "hob",
        title: "确定社区读书会的三项安排",
        detail: "定完后我一次生成报名表单和场地预约草稿。",
        options: [],
        questions: [
          {
            title: "活动形式怎么安排？",
            why: "决定需要预留线上会议室还是线下场地。",
            options: [
              { key: "A", label: "线下沙龙（含茶歇）" },
              { key: "B", label: "线上语音分享" },
            ],
            recommended: "A",
          },
          {
            title: "活动日期",
            options: [],
            input: "date",
            placeholder: "选择日期",
          },
          {
            title: "预计人数",
            options: [],
            input: "number",
            placeholder: "填数字",
          },
        ],
        status: stateKind,
        ...(stateKind === "answered"
          ? {
            answers: [{ text: "线下为主，同步开一段录播" }, { text: "2026-06-14" }, { text: "24" }],
            answeredAt: minsAgo(1),
          }
          : {}),
        source: "router",
        createdAt: minsAgo(3),
      };
      items.hob = [
        { kind: "user", id: "c380-mu", at: minsAgo(4), text: "周末我想办一场社区读书会，先帮我把要定的事列出来。" },
        { kind: "question", id: "c380-mq", at: minsAgo(3), approvalId: "ap-380-multi" },
      ];
    } else if (scene.startsWith("cards-380-form-")) {
      cards["c380-form"] = {
        id: "c380-form",
        owner: { type: "assistant", assistantId: "hob" },
        status: stateKind === "pending" ? "open" : "done",
        createdAt: minsAgo(3),
        ...(stateKind === "answered" ? { updatedAt: minsAgo(1) } : {}),
        ...(stateKind === "expired" ? { feedback: { unavailable: "已结束" }, updatedAt: minsAgo(1) } : {}),
        card: {
          schema: "2.0",
          header: { title: "会议室与设备预订", subtitle: "季度复盘会前资源核对" },
          body: {
            elements: [
              { tag: "markdown", content: "当前可用时段为 **周四下午 14:00–17:00**，请在提交前核对参会人数。" },
              {
                tag: "collapsible_panel",
                header: { title: "查看各会议室设备清单" },
                expanded: false,
                elements: [{ tag: "markdown", content: "- **A101**：6 人桌，4K 投屏\n- **B203**：12 人桌，双屏视频会议系统" }],
              },
              {
                tag: "form",
                name: "room_booking",
                elements: [
                  { tag: "input", name: "topic", label: "会议主题", placeholder: "输入会议主题", required: true },
                  {
                    tag: "select_static",
                    name: "room",
                    label: "会议室",
                    options: [
                      { text: "A101（6 人）", value: "a101" },
                      { text: "B203（12 人）", value: "b203" },
                    ],
                    initial_option: "a101",
                  },
                  {
                    tag: "multi_select_static",
                    name: "gear",
                    label: "附加设备",
                    options: [
                      { text: "白板", value: "whiteboard" },
                      { text: "无线麦", value: "mic" },
                      { text: "录屏盒", value: "recorder" },
                    ],
                  },
                  { tag: "button", text: "提交预订", type: "primary_filled", form_action_type: "submit" },
                ],
              },
            ],
          },
        },
        ...(stateKind === "answered"
          ? {
            result: {
              action: { tag: "button" },
              buttonText: "提交预订",
              fields: { topic: "研发季度复盘", room: "b203", gear: ["whiteboard", "recorder"] },
            },
          }
          : {}),
      };
      items.hob = [
        { kind: "user", id: "c380-fu", at: minsAgo(4), text: "帮我订周四下午开复盘会的会议室。" },
        { kind: "card", id: "c380-fc", at: minsAgo(3), cardId: "c380-form" },
      ];
    }
  }

  // README 演示只保留核心的 4 个可见助手，以及当前场景里群、任务、审批、转交引用到的成员助手（收起显示，避免头像空白和原始 ID 露在预览里）
  if (scene.startsWith("readme-")) {
    const core = new Set(["hob", "page", "bird", "coin"]);
    const referenced = new Set<string>(core);
    for (const g of groups) {
      referenced.add(g.ownerId);
      for (const id of g.members) referenced.add(id);
      if (g.last?.speaker && g.last.speaker !== "user" && g.last.speaker !== "system") referenced.add(g.last.speaker);
    }
    for (const j of Object.values(jobs)) referenced.add(j.assistantId);
    for (const a of Object.values(approvals)) referenced.add(a.assistantId);
    for (const d of Object.values(delegations)) {
      referenced.add(d.from);
      referenced.add(d.to);
    }
    const kept = assistants.filter((a) => referenced.has(a.id));
    for (const a of kept) {
      if (!core.has(a.id)) {
        a.pinned = false;
        a.hidden = true;
      }
    }
    assistants.splice(0, assistants.length, ...kept);
  }

  if (isRunScene(scene)) addRunScene(scene, { assistants, items, jobs, jobContext, turns, runSteps });
  return {
    assistants,
    groups,
    runSteps,
    groupItems: { "g-home": homeItems, "g-dev": devItems, ...readmeTopicItems, ...topicItems },
    items,
    jobs,
    jobContext,
    turns,
    delegations,
    approvals,
    drafts: { "d-bird": draft },
    avatars: mockAvatarGen(avatarSeries, scene, assistants),
    faces: clone(MOCK_FACES),
    routines: scene.startsWith("readme-") ? routines.filter((r) => r.id === "r-weekly-draft" || r.id === "r-daily") : routines,
    assistantSkills: { bird: [
      { name: "daily-brief", title: "每日行业简报", description: "整理值得关注的行业动态。", path: "/mock/assistants/bird/skills/daily-brief/SKILL.md", version: 2, createdAt: at(7, 9), updatedAt: at(1, 9), uses: 3, lastUsedAt: at(0, 9), enabled: true },
      { name: "release-watch", title: "重要发布追踪", description: "追踪模型和产品的重要发布。", path: "/mock/assistants/bird/skills/release-watch/SKILL.md", version: 1, createdAt: at(2, 9), updatedAt: at(2, 9), uses: 0, enabled: true },
    ] },
    rules: {
      hob: [
        { id: "rule-1", text: L("涉及付款、订阅或改计费的操作前先问我", "Ask before paying, subscribing, or changing billing"), changedAt: at(10, 9, 0) },
        { id: "rule-2", text: L("改动线上服务配置前先说明影响并征求确认", "Explain the impact and ask before changing live service settings"), changedAt: at(10, 9, 0) },
        { id: "rule-3", text: L("清理或删除工作目录以外的文件前先问我", "Ask before deleting files outside the workspace"), changedAt: at(3, 9, 0) },
      ],
      page: scene.startsWith("readme-") ? [{ id: "readme-rule", text: L("向团队群发送周报前先给我看一眼", "Show me the weekly report before sending it to the team group"), changedAt: at(9, 9) }] : [
        { id: "rule-4", text: "删除未发布的草稿前先问我", changedAt: at(9, 9, 0) },
        { id: "rule-5", text: "购买付费图片或订阅素材库前先确认", changedAt: at(9, 9, 0) },
        { id: "rule-6", text: "校对通过的公众号文章直接发布，不用再问", changedAt: minsAgo(120) },
      ],
      bird: [{ id: "rule-7", text: "需要付费订阅的信息源先问我再开通", changedAt: at(7, 9, 0) }],
    },
    worklog: {
      hob: [
        { at: at(0, 10, 5), text: "任务已完成：排查页面卡顿", jobId: "t-0931" },
        { at: at(0, 8, 2), text: "转述写作的审批：发布公众号" },
        { at: at(0, 8, 0), text: "早报：两件事均已完成" },
      ],
      page: [
        { at: at(0, 10, 21), text: "新增定时任务：周报初稿", jobId: "r-weekly-draft" },
        { at: at(0, 7, 44), text: "发布的文章：Grok Bot 能借鉴什么" },
        { at: at(0, 7, 40), text: "完成《Grok Bot 能借鉴什么》，3200 字" },
        { at: at(1, 17, 8), text: "周报初稿修改标题" },
      ],
      bird: [
        { at: at(0, 9, 0), text: "每日简报：今天 6 条", jobId: "t-0926" },
        { at: at(1, 9, 0), text: "每日简报：昨天 5 条", jobId: "t-0925" },
      ],
      server: [{ at: at(1, 3, 5), text: "任务已完成：清理旧日志", jobId: "t-0927" }],
      house: [{ at: at(0, 7, 30), text: "相册备份：新增 312 张" }],
      coin: [{ at: at(1, 21, 10), text: "10 月账单已整理" }],
      book: [],
      leaf: [],
    },
    assistantTopics: (() => {
      if (!scene.startsWith("assistant-topics") && !scene.startsWith("channels-")) return [];
      const planner: AssistantSummary = {
        id: "planner",
        name: L("日程统筹", "Schedule planner"),
        duty: L("搬家、预约与日常事务", "Moving, bookings and errands"),
        sprite: "page",
        primary: false,
        pinned: true,
        hidden: false,
        notify: true,
        cwd: "/workspace/life-planner",
        models: { conversation: { ref: "anthropic/claude-sonnet-4-5", thinking: "medium" }, work: { ref: "openai/gpt-5", thinking: "high" } },
        topics: { enabledAt: at(10, 9, 0) },
        createdAt: at(12, 9, 0),
        last: { text: L("已开启多话题，这里是主对话", "Topics are on. This is the main conversation."), at: at(0, 9, 15) },
        unread: 0,
        busy: false,
      };
      const reading: AssistantSummary = {
        id: "reading",
        name: L("读书笔记", "Reading notes"),
        duty: L("书籍摘录、章节梳理与书单", "Book excerpts, chapter notes, and reading lists"),
        sprite: "book:teal",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        topics: { enabledAt: at(7, 14, 0) },
        createdAt: at(14, 10, 0),
        last: { text: L("已整理完本月书单。", "Finished organizing this month's reading list."), at: at(1, 16, 0) },
        unread: 0,
        busy: false,
      };
      const travel: AssistantSummary = {
        id: "travel",
        name: L("旅行规划", "Trip planner"),
        duty: L("行程安排与交通衔接", "Itineraries and transit plans"),
        sprite: "rocket:amber",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        topics: { enabledAt: at(2, 11, 0) },
        createdAt: at(8, 10, 0),
        last: { text: L("已开启多话题，这里是主对话", "Topics are on. This is the main conversation."), at: at(2, 11, 0) },
        unread: 0,
        busy: false,
      };
      assistants.splice(1, 0, planner, reading, travel);
      items.planner = [
        { kind: "user", id: "pm-1", at: at(0, 9, 10), text: L("下个月初要从城西搬到城东，帮我排一下搬家筹备和比价。", "I'm moving across town early next month. Help me plan and compare movers.") },
        { kind: "assistant", id: "pm-2", at: at(0, 9, 11), text: L("收到，这件事要来回确认几轮，我单独开了一个话题来跟进。", "Got it. Since this needs several rounds of follow-up, I opened a separate topic for it.") },
        { kind: "topic", id: "pm-3", at: at(0, 9, 12), topicId: "tp-move" },
        { kind: "note", id: "pm-4", at: at(0, 9, 15), icon: "info", text: L("已开启多话题，这里是主对话", "Topics are on. This is the main conversation.") },
        { kind: "topic", id: "pm-5", at: at(0, 9, 20), topicId: "tp-checkup" },
        { kind: "topic", id: "pm-6", at: at(2, 16, 0), topicId: "tp-reno" },
      ];
      items.reading = [
        { kind: "note", id: "rm-1", at: at(7, 14, 0), icon: "info", text: L("已开启多话题，这里是主对话", "Topics are on. This is the main conversation.") },
        { kind: "topic", id: "rm-2", at: at(0, 9, 25), topicId: "tp-notes" },
      ];
      items["reading@tp-notes"] = [
        { kind: "user", id: "rn-1", at: at(0, 9, 25), text: L("整理一下第三章关于模块化设计的批注。", "Organize the chapter 3 notes on modular design.") },
        { kind: "assistant", id: "rn-2", at: minsAgo(2), text: L("第三章的批注已经按接口边界和隐藏细节分成两组清单。", "Sorted the chapter 3 notes into interface boundaries and hidden details.") },
      ];
      items["planner@tp-move"] = [
        { kind: "user", id: "tm-1", at: at(0, 9, 12), text: L("下个月初要从城西搬到城东，帮我排一下搬家筹备和比价。", "I'm moving across town early next month. Help me plan and compare movers."), forwardedFrom: { assistantId: "planner", itemId: "pm-1" } },
        { kind: "assistant", id: "tm-2", at: at(0, 9, 14), text: L("我已经整理好三家常驻搬家团队的报价和车辆规格：\n\n1. **安居厢货**：4.2 米厢车含 2 位师傅，起步价 680 元，楼层费另计。\n2. **顺心搬运**：一口价 950 元含拆装衣柜。\n3. **城际快搬**：按件计费，预估 820 元。\n\n周六上午 10 点目前前两家都可以上门看货，你倾向先约哪一家？", "I compared three local movers:\n\n1. **Anju Van**: 4.2m box truck + 2 movers, from 680.\n2. **Shunxin Moving**: 950 flat rate including wardrobe disassembly.\n3. **Metro Express**: itemized quote around 820.\n\nBoth #1 and #2 are free this Saturday at 10 AM for an on-site estimate. Which one would you like to book?") },
        { kind: "job", id: "tm-3", at: at(0, 9, 13), jobId: "t-tp-move-1" },
      ];
      items["planner@tp-checkup"] = [
        { kind: "user", id: "tc-1", at: at(0, 9, 18), text: L("帮我看下周末上午哪家体检中心还能约基础加项。", "Check which clinic has Saturday morning slots for the standard checkup plus add-ons.") },
        { kind: "assistant", id: "tc-2", at: at(0, 9, 20), text: L("正在核对市一院和瑞和体检中心的周六号源。", "Checking Saturday availability at City First and Ruihe clinics.") },
        { kind: "job", id: "tc-3", at: minsAgo(3), jobId: "t-tp-checkup-1" },
      ];
      items["planner@tp-tax"] = [
        { kind: "user", id: "tt-1", at: at(0, 8, 50), text: L("今年专项附加扣除需要提前核对哪些凭证？", "Which receipts should I check ahead of time for this year's deductions?") },
        { kind: "assistant", id: "tt-2", at: at(0, 9, 5), text: L("整理好了房贷与子女教育两项凭证清单，有两项材料需要你确认金额。", "I listed the mortgage and education documents; two amounts need your confirmation.") },
      ];
      items["planner@tp-reno"] = [
        { kind: "user", id: "tr-1", at: at(3, 14, 0), text: L("阳台渗水想重新做防水，帮我对比两家报价。", "Compare two quotes for redoing the balcony waterproofing.") },
        { kind: "assistant", id: "tr-2", at: at(1, 18, 0), text: L("两家施工方案和质保都核对过了：聚氨酯整刷报价 2,800 元、质保五年，性价比更稳妥。", "Compared both quotes: polyurethane coating at 2,800 with a 5-year warranty is the better value.") },
      ];
      jobs["t-tp-move-1"] = {
        id: "t-tp-move-1",
        assistantId: "planner",
        topicId: "tp-move",
        title: L("核对三家搬家报价与车型", "Compare three moving quotes"),
        instruction: L("整理三家搬家公司的起步价、楼层费与档期。", "Collect base rates, stair fees, and availability."),
        status: "done",
        createdAt: at(0, 9, 12),
        startedAt: at(0, 9, 12),
        endedAt: at(0, 9, 14),
        durationMs: 95_000,
        summary: L("三家报价已整理完毕，前两家周六上午均可上门看货。", "Compared all three quotes; #1 and #2 are available Saturday morning."),
        stats: { reads: 2, commands: 1, edits: 1 },
        activity: [],
      };
      jobs["t-tp-checkup-1"] = {
        id: "t-tp-checkup-1",
        assistantId: "planner",
        topicId: "tp-checkup",
        title: L("查询周末体检中心号源", "Check weekend clinic slots"),
        instruction: L("核对两家体检中心周六上午的可约名额。", "Check Saturday morning slots at both clinics."),
        status: "running",
        createdAt: minsAgo(3),
        startedAt: minsAgo(3),
        stats: { reads: 2, commands: 1, edits: 0 },
        activity: [
          { at: minsAgo(2), verb: "搜", text: "市一院 周六 体检 加项 号源" },
          { at: minsAgo(1), verb: "读", text: "/workspace/life-planner/checkup-clinics.md" },
        ],
      };
      routines.push(
        {
          id: "r-planner-main",
          assistantId: "planner",
          name: L("每周日程梳理", "Weekly schedule digest"),
          instruction: L("汇总下周重要预约和待确认事项。", "Summarize next week's appointments and pending items."),
          schedules: ["0 9 * * 1"],
          active: true,
          createdAt: at(8, 9, 0),
          runs: [{ at: at(1, 9, 0), status: "done", jobId: "t-tp-move-1" }],
        },
        {
          id: "r-tp-move",
          assistantId: "planner",
          topicId: "tp-move",
          name: L("跟进搬家报价确认", "Follow up on mover quote"),
          instruction: L("检查预约回执并确认上门时间。", "Check booking confirmation and arrival window."),
          schedules: ["0 10 * * *"],
          active: true,
          createdAt: at(0, 9, 13),
          runs: [],
        },
        {
          id: "r-tp-checkup",
          assistantId: "planner",
          topicId: "tp-checkup",
          name: L("刷新周末体检退号", "Watch weekend clinic cancellations"),
          instruction: L("检查两家医院周六上午是否有新放出号源。", "Check if Saturday morning slots opened up."),
          schedules: ["0 */2 * * *"],
          active: true,
          createdAt: at(0, 9, 19),
          runs: [],
        },
      );
      if (scene === "assistant-topics-draft") {
        Object.assign(draft, {
          status: "pending",
          createdAssistantId: undefined,
          name: L("行程助理", "Itinerary assistant"),
          duty: L("拆解出差行程、票务比对与行前准备", "Business travel itineraries and prep"),
          dutyLong: L("负责出差与出行行程安排，对比车次航班并整理行前确认清单。", "Plans trips, compares transit options, and tracks pre-trip checklists."),
          instructions: L("先确认出发日期与预算范围。\n关键节点保留原链接。", "Confirm travel dates and budget first.\nKeep source links for key options."),
          cwd: "/workspace/trips",
          topics: false,
          routinesText: L("出行前一天提醒核对证件", "Remind to check documents the day before"),
          askFirst: [L("下单购票", "Purchase tickets"), L("改签或退票", "Change or cancel bookings")],
        });
        items.hob = [
          { kind: "user", id: "hd-1", at: minsAgo(4), text: L("帮我新建一个专门管出差和旅行行程的助手，可以按每次出行开话题。", "Create an assistant for trips that can use a topic per trip.") },
          { kind: "assistant", id: "hd-2", at: minsAgo(3), text: L("草稿已准备好。你可以先选好对话方式，再点创建。", "The draft is ready. Pick the conversation mode below and click Create.") },
          { kind: "draft", id: "hd-3", at: minsAgo(2), draftId: draft.id },
        ];
      }
      return [
        {
          id: "tp-move",
          assistantId: "planner",
          name: L("下月搬家筹备", "Next month's move"),
          overrides: { models: { work: { ref: "deepseek/deepseek-chat", thinking: "high" } } },
          createdAt: at(0, 9, 12),
          createdBy: "planner",
          unread: 2,
          busy: false,
          last: { at: at(0, 9, 14), text: L("周六上午 10 点目前前两家都可以上门看货，你倾向先约哪一家？", "Both #1 and #2 are free Saturday at 10 AM. Which should I book?") },
          todos: [
            { text: L("比价三家搬家团队", "Compare three moving quotes"), status: "done" },
            { text: L("预约周六上午上门看货", "Book Saturday morning estimate"), status: "doing" },
            { text: L("整理打包物品清单", "Prepare packing checklist"), status: "todo" },
          ],
          suggestions: [L("先约安居厢货周六上午 10 点", "Book Anju Van for Saturday 10 AM"), L("列出打包需要的纸箱尺寸", "List box sizes needed for packing")],
        },
        {
          id: "tp-checkup",
          assistantId: "planner",
          name: L("年度体检预约", "Annual checkup booking"),
          createdAt: at(0, 9, 18),
          createdBy: "user",
          unread: 0,
          busy: true,
          activity: { state: "tool", label: L("正在筛选周末可约时段…", "Checking weekend slots…") },
          last: { at: at(0, 9, 20), text: L("正在核对市一院和瑞和体检中心的周六号源。", "Checking Saturday availability at City First and Ruihe clinics.") },
        },
        {
          id: "tp-tax",
          assistantId: "planner",
          name: L("年度抵扣凭证核对", "Annual deduction checklist"),
          createdAt: at(0, 8, 50),
          createdBy: "user",
          unread: 2,
          busy: false,
          last: { at: at(0, 9, 5), text: L("整理好了两项凭证清单，有两项材料需要你确认金额。", "Listed two deduction checklists; two items need your confirmation.") },
        },
        {
          id: "tp-reno",
          assistantId: "planner",
          name: L("阳台防水报价对比", "Balcony waterproofing quotes"),
          createdAt: at(3, 14, 0),
          createdBy: "user",
          closedAt: at(1, 18, 0),
          closeNote: L("已选定聚氨酯方案，总价 2,800 元，下周施工", "Selected polyurethane option at 2,800; scheduled next week"),
          unread: 0,
          busy: false,
          last: { at: at(1, 18, 0), text: L("已选定聚氨酯方案，总价 2,800 元，下周施工", "Selected polyurethane option at 2,800; scheduled next week") },
        },
        {
          id: "tp-notes",
          assistantId: "reading",
          name: L("第三章读书笔记", "Chapter 3 reading notes"),
          createdAt: at(0, 9, 25),
          createdBy: "user",
          unread: 3,
          busy: false,
          last: { at: minsAgo(2), text: L("第三章的批注已经按接口边界和隐藏细节分成两组清单。", "Sorted the chapter 3 notes into interface boundaries and hidden details.") },
        },
      ];
    })(),
    settings: {
      revision: 1,
      settings: {
        general: {
          theme: scene.endsWith("-dark") || (typeof location !== "undefined" && new URLSearchParams(location.search).get("dark") === "1") ? "dark" : (typeof location !== "undefined" && new URLSearchParams(location.search).get("light") === "1") ? "light" : "system",
          timezone: "Asia/Tokyo",
          proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" },
          avatarSeries,
          proxy: scene === "s1" || scene === "h-settings" ? "http://demo-user:demo-pass@proxy.example.test:8080" : "",
          noProxy: "localhost,127.0.0.1,::1",
          aboutYou: { name: L("小林", "Sam"), language: L("中文", "English"), notes: "" },
        },
        providers: [
          { kind: "builtin", id: "anthropic" },
          {
            kind: "custom",
            id: "my-proxy",
            name: "我的代理",
            api: "openai-completions",
            baseUrl: "https://models.example.invalid/v1",
            models: [
              { id: "gpt-x", name: "GPT X", input: ["text", "image"], reasoning: true, contextWindow: 200_000 },
              { id: "claude-sample", name: "Claude Sample", input: ["text", "image"], reasoning: true, contextWindow: 100_000 },
              { id: "gemini-sample", name: "Gemini Sample", input: ["text"], reasoning: false, contextWindow: 1_000_000 },
            ],
          },
        ],
        models: scene.startsWith("readme-") ? {
          roster: [{ ref: "openai/gpt-5", note: L("日常对话", "Everyday chat"), thinking: "low" }, { ref: "anthropic/claude-sonnet", note: L("整理资料", "Organizing docs"), thinking: "high" }],
          conversation: { ref: "openai/gpt-5", thinking: "low" },
          work: { ref: "anthropic/claude-sonnet", thinking: "high" },
        } : {
          roster: [
            { ref: "faux/fast", note: "响应快、成本低，适合日常对话", thinking: "low" },
            { ref: "faux/smart", note: "能力最强但速度较慢，适合复杂问题", thinking: "high" },
            { ref: "faux/vision", note: "支持图像输入，适合截图和图片", thinking: "medium" },
          ],
          conversation: { ref: "faux/fast", thinking: "low" },
          work: { ref: "faux/smart", thinking: "high" },
        },
        image: (scene.startsWith("avatar-") || scene.startsWith("cast-") || Boolean(seriesParam)) && scene !== "avatar-nogen" ? { source: "openai", baseUrl: "http://127.0.0.1:8080/v1", model: "gpt-image-1" } : { source: "off" },
        search: [
          { name: "searxng", enabled: true, baseUrl: "http://127.0.0.1:8888" },
          { name: "exa", enabled: true },
          ...defaultSearch().filter((p) => p.name !== "searxng" && p.name !== "exa"),
        ],
        work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
        push: { email: "" },
      },
    },
    cards,
  };
}

/** 浏览器内假模型名单：界面截图用，不呼叫真模型。 */
const MOCK_MODELS: ModelsView = {
  models: [
    {
      ref: "faux/fast",
      provider: "faux",
      id: "fast",
      name: "Faux Fast",
      reasoning: false,
      thinkingLevels: ["off"],
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 8_192,
      cost: { input: 0.1, output: 0.4 },
    },
    {
      ref: "faux/smart",
      provider: "faux",
      id: "smart",
      name: "Faux Smart",
      reasoning: true,
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      input: ["text"],
      contextWindow: 400_000,
      maxTokens: 32_000,
      cost: { input: 3, output: 15 },
    },
    {
      ref: "faux/vision",
      provider: "faux",
      id: "vision",
      name: "Faux Vision",
      reasoning: true,
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 16_000,
      cost: { input: 2, output: 8 },
    },
    // 两个还没进名单的，用来演示「添加模型」的分组
    {
      ref: "faux/tiny",
      provider: "faux",
      id: "tiny",
      name: "Faux Tiny",
      reasoning: false,
      thinkingLevels: ["off"],
      input: ["text"],
      contextWindow: 64_000,
      maxTokens: 4_096,
      cost: { input: 0.05, output: 0.2 },
    },
    {
      ref: "sample/deep",
      provider: "sample",
      id: "deep",
      name: "Sample Deep",
      reasoning: true,
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      cost: { input: 8, output: 40 },
    },
  ],
  roster: [],
};

/** 假图像生成 Key 状态：演示模式里只看界面。 */
const MOCK_IMAGE_KEY: ImageKeyView = { keyConfigured: true };

/** 演示模式的引擎自带服务商目录。 */
const MOCK_BUILTIN = [
  { id: "anthropic", name: "Anthropic" },
  { id: "openai", name: "OpenAI" },
  { id: "google", name: "Google" },
  { id: "deepseek", name: "DeepSeek" },
  { id: "openrouter", name: "OpenRouter" },
];

/** 演示模式里内置服务商的模型（真数据来自引擎目录，这里只要形状对）。 */
const MOCK_BUILTIN_MODELS: Record<string, { id: string; name: string; reasoning: boolean }[]> = {
  anthropic: [
    { id: "claude-x", name: "Claude X", reasoning: true },
    { id: "claude-x-haiku", name: "Claude X Haiku", reasoning: false },
  ],
  openai: [{ id: "gpt-6-astra", name: "GPT-6 Astra", reasoning: true }],
};

/** 演示模式里一个服务商的模型和思考档：和 Hob 一样按默认规则算，存了自定义就按自定义。 */
function mockThinking(
  provider: ProviderSettings,
  thinking: Record<string, ThinkingLevelMapSetting> | undefined,
): ModelThinkingView[] {
  const models =
    provider.kind === "custom"
      ? provider.models.map((model) => ({
          id: model.id,
          name: model.name?.trim() || model.id,
          reasoning: model.reasoning === true,
        }))
      : (MOCK_BUILTIN_MODELS[provider.id] ?? []);
  return models.map((model) => {
    const ref = `${provider.id}/${model.id}`;
    const custom = thinking?.[ref];
    const plan = thinkingPlan(model.id, model.reasoning, custom, provider.kind === "custom" ? provider.api : undefined);
    return {
      ref,
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      levels: plan.levels.map((level) => ({ level, text: plan.chars[level] ?? "" })),
      custom: custom !== undefined,
    };
  });
}

/** 演示模式里的「本机配置」：来源目录和能导入的项。 */
const MOCK_IMPORT_SOURCE = "/Users/me/.pi/agent";
const MOCK_LORE_SOURCE = "/Users/me/.lore";
const MOCK_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function mockIpv4ToInt(octets: readonly number[]): number {
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

const MOCK_PRIVATE_IPV4_RANGES: readonly (readonly [number, number])[] = [
  [mockIpv4ToInt([127, 0, 0, 0]), 8],
  [mockIpv4ToInt([10, 0, 0, 0]), 8],
  [mockIpv4ToInt([172, 16, 0, 0]), 12],
  [mockIpv4ToInt([192, 168, 0, 0]), 16],
  [mockIpv4ToInt([169, 254, 0, 0]), 16],
  [mockIpv4ToInt([100, 64, 0, 0]), 10],
];

function isMockPlainHttpAllowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (MOCK_LOOPBACK_HOSTS.has(lower)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.every((octet) => octet <= 255)) {
      const value = mockIpv4ToInt(octets);
      if (MOCK_PRIVATE_IPV4_RANGES.some(([base, bits]) => value >>> (32 - bits) === base >>> (32 - bits))) return true;
    }
  }
  if (lower.startsWith("[") && lower.endsWith("]")) {
    const addr = lower.slice(1, -1);
    if (/^f[cd][0-9a-f]{2}:/.test(addr) || /^fe[89ab][0-9a-f]:/.test(addr)) return true;
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|ts\.net)$/.test(lower);
}

function validateMockKiokuUrl(raw: string):
  | { ok: true; baseUrl: string }
  | { ok: false; reason: "invalid_url" | "insecure_http"; message: string } {
  if (/\p{Cc}/u.test(raw)) {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址不能包含空白或控制字符" };
  }
  const baseUrl = raw.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址不能为空" };
  }
  if (/[\s\p{Cc}]/u.test(baseUrl)) {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址不能包含空白或控制字符" };
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址不是合法的 URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址必须是 http(s)" };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, reason: "invalid_url", message: "Kioku 服务地址不能包含用户名、密码、查询参数或片段" };
  }
  if (parsed.protocol === "http:" && !isMockPlainHttpAllowedHost(parsed.hostname)) {
    return { ok: false, reason: "insecure_http", message: "公网地址必须使用 https，明文 http 仅允许本机或局域网地址。" };
  }
  return { ok: true, baseUrl };
}

const MOCK_KIOKU_SOURCE = "/Users/me/.config/kioku";
const MOCK_KIOKU_PROFILES: KiokuImportView["items"] = [
  { profile: "default", baseUrl: "http://127.0.0.1:18920", keyPresent: true },
  { profile: "cloud", baseUrl: "https://kioku.example.com", keyPresent: true },
];
const MOCK_PROVIDER_IMPORTS: ProviderImportItem[] = [
  { id: "anthropic", kind: "builtin", models: 12, key: "literal", exists: true, selectable: true },
  {
    id: "my-proxy",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "https://proxy.example/v1",
    targetOrigin: "https://proxy.example",
    models: 4,
    key: "literal",
    exists: false,
    selectable: true,
  },
  {
    id: "cmd-proxy",
    kind: "custom",
    api: "anthropic-messages",
    baseUrl: "http://127.0.0.1:8080",
    targetOrigin: "http://127.0.0.1:8080",
    models: 2,
    key: "command",
    exists: false,
    selectable: true,
    noteCode: "command_key",
    note: "Key 需通过命令获取，已禁止自动执行，请导入后手动填写。",
  },
  {
    id: "openrouter",
    kind: "builtin",
    models: 20,
    key: "oauth",
    oauth: { loggedIn: true, expired: false, canRefresh: false },
    exists: false,
    selectable: true,
    noteCode: "oauth_static_copy",
    note: "凭据将复制到 Hob 独立目录（0600），来源文件只读。",
  },
  {
    id: "openai-codex",
    kind: "builtin",
    models: 10,
    key: "oauth",
    exists: false,
    selectable: false,
    noteCode: "oauth_subscription_disabled",
    note: "订阅类 OAuth「openai-codex」默认关闭（尚未纳入白名单），暂不可导入。",
  },
];
/** 导入时写进设置的服务商（演示模式里只要形状对）。 */
const MOCK_IMPORTED_PROVIDERS: Record<string, ProviderSettings> = {
  anthropic: { kind: "builtin", id: "anthropic" },
  openrouter: { kind: "builtin", id: "openrouter" },
  "my-proxy": {
    kind: "custom",
    id: "my-proxy",
    name: "my-proxy",
    api: "openai-completions",
    baseUrl: "https://proxy.example/v1",
    models: [
      { id: "gpt-x", name: "GPT X" },
      { id: "gpt-x-mini" },
    ],
  },
  "cmd-proxy": {
    kind: "custom",
    id: "cmd-proxy",
    name: "cmd-proxy",
    api: "anthropic-messages",
    baseUrl: "http://127.0.0.1:8080",
    models: [{ id: "claude-x" }],
  },
};

/** 假后端：和 realApi 同一套接口，操作真的改内存里的状态并发事件。 */
const mockUploads = new Map<string, string>();

/** 演示用：换设置 → 应用显示的方式，?mock=1&appsMode=subdomain（domain / same 同理）。 */
function mockAppsSettings(): AppsSettings {
  const mode = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("appsMode");
  if (mode === "domain") return { mode: "domain", template: "https://apps.example.com", url: "https://apps.example.com/daka/", probe: "https://apps.example.com/daka/.hob/ping" };
  if (mode === "subdomain") return { mode: "subdomain", template: "https://{app}.apps.example.com", url: mockSubdomainUrl("daka"), probe: `${mockSubdomainUrl("daka")}.hob/ping` };
  if (mode === "same") return { mode: "same", url: `http://${MOCK_HOST}/apps/daka/`, probe: `http://${MOCK_HOST}/apps/daka/.hob/ping` };
  return { mode: "port", port: MOCK_APPS_PORT, url: `${MOCK_APPS_BASE}/daka/`, probe: `${MOCK_APPS_BASE}/daka/.hob/ping` };
}

export function createMock(scene: SceneId = "s1"): HobApi {
  const db = buildDb(scene);
  const en = englishDemo(scene);
  const L: Say = (zh, english) => (en ? english : zh);
  // 票 420：演示页上改的卡片值从浏览器本地读回来，刷新后还在
  const savedCardValues = storedCardValues(scene);
  for (const [cardId, values] of Object.entries(savedCardValues)) {
    const card = db.cards[cardId];
    if (card) card.values = { ...(card.values ?? {}), ...clone(values) };
  }
  // 票 420：?saveFail=1 存值一律失败，用来看失败提示和重试；?saveFail=once 每张卡头一次失败、重试能成功
  const saveFail = new URLSearchParams(globalThis.location?.search ?? "").get("saveFail");
  const saveFailedOnce = new Set<string>();
  // 首页推荐：像一个真在用的账号那样，从手上的事里想出几件具体的事（不是「帮我看看 X」）；
  // 只放 s1 / s6：这两套数据里写作、服务器、记账都在
  const homeSuggestions: HomeSuggestion[] = scene === "s1" || scene === "s6"
    ? [
        { assistantId: "page", text: L("初稿里引用的数据核对一遍", "Double-check the numbers cited in the draft") },
        { assistantId: "server", text: L("备份校验的结果发我", "Send me the backup check results") },
        { assistantId: "coin", text: L("超支的那两笔标出来", "Flag the two categories that went over") },
      ]
    : [];
  // 票 326、333：演示的应用和动态（话题里的应用只在多话题场景里有，那边才有话题）
  // 337：首页空状态、纯空闲历史与仅动态场景不挂演示应用
  const appList = scene === "home-empty" || scene === "home-idle" || scene === "home-feed-only" ? [] : demoApps(at, minsAgo, scene, L);
  const withComputers = new URLSearchParams(globalThis.location?.search).has("computers");
  if (withComputers) appList.unshift(...demoComputerApps(at, L));
  /** 上传应用 zip 后的演示预览：和真后端同一个形状（票 490 截图用） */
  const mockAppUploadPreview = (filename: string): AppUploadPreview => ({
    id: "demo-upload",
    filename,
    snapshot: "demo-snapshot",
    files: 12,
    totalBytes: 148 * 1024,
    manifest: {
      id: "club-signup",
      version: "0.2.0",
      name: L("社团活动报名", "Club sign-up"),
      description: L("报名、签到和名单导出，扫码就能填。", "Sign-ups, check-ins and roster export via QR code."),
      run: "node server.mjs",
      setup: "npm install --omit=dev",
      web: true,
      autostart: true,
      license: "MIT",
      config: {
        NOTIFY_EMAIL: { type: "string", title: L("通知邮箱", "Notify email"), description: L("有人报名时发一封邮件到这个地址", "Where to email new sign-ups"), required: true },
        ADMIN_PASS: { type: "string", title: L("管理密码", "Admin password"), description: L("导出名单和关闭报名时要用", "Needed to export the roster or close sign-ups"), required: true, sensitive: true },
        CAPACITY: { type: "number", title: L("人数上限", "Capacity"), default: 50, min: 1 },
      },
    },
  });
  const appConfigMap = demoAppConfigs(scene, L);
  let mockAppUpdates = demoAppUpdates(scene, L);
  // 图标（票 359）：打卡页自带图标，小店订单用的是预设、家庭账本是用户上传的照片；其余和服务端一样，是通用的「应用」预设
  const defaultIcon = (app: AppSummary): AppSummary["icon"] => ({ kind: "preset", name: DEFAULT_APP_ICON, color: appIconTint(app.id) });
  for (const app of appList) app.icon ??= defaultIcon(app);
  // 演示用的访问密钥（不是真密钥，只在 ?mock=1 里出现）
  const demoKeys = new Map<string, string>();
  // 打卡页、订单和库存盘点在各自助手的对话末尾有一张卡片：用户提一句，助手做好发出来
  const appTalk: [string, string, string, string][] = [
    ["hob", "daka", "帮我做个打卡页，跑步、读书、早睡三件，每天点一下就行。", "做好了。手机上打开以后加到主屏幕，用起来和一个应用一样。"],
    ["coin", "orders", "网店每来一单都推给我，超过五百的马上告诉我。", "接上了：一直在后台收订单，收到就记下来，超过 500 的马上提醒你。"],
    ["house", "stock", "把仓库里的货扫一遍记下来，月底和货架对一遍。", "做好了，不过应用端口没对外开放，现在从外面打不开；部署那边把 30149 映射出来就能用。"],
  ];
  // README 截图用的场景内容是挑过的，不往里加；卡片写法的演示（412）也只要卡片那一条回复
  for (const [aid, appId, ask, reply] of scene.startsWith("readme") || scene === "job-cards" || scene === "setup-cards" || scene.startsWith("cards-380-") || scene.startsWith("inline-cards") || scene.startsWith("share-") || scene.startsWith("charts-") || scene.startsWith("card-states") || scene.startsWith("card-showcase-") || scene.startsWith("app-market-env-cards") || scene === "mermaid" || scene === "mermaid-dark" || scene === "card-icons" || scene === "login-cards-screens" || scene === "image-viewer" || scene === "desktop-delete-card" ? [] : appTalk) {
    const app = appList.find((entry) => entry.id === appId);
    if (!app) continue;
    app.itemId = `app-card-${appId}`;
    db.items[aid] = [
      ...(db.items[aid] ?? []),
      { kind: "user", id: `app-ask-${appId}`, at: minsAgo(9), text: ask },
      { kind: "assistant", id: `app-reply-${appId}`, at: minsAgo(8), text: reply, lead: true },
      { kind: "app", id: app.itemId, at: minsAgo(8), appId },
    ];
  }
  for (const app of appList) app.last = demoAppLog(app.id, at, minsAgo, L).at(-1);
  const feedMode = typeof location !== "undefined" ? new URLSearchParams(location.search).get("feed") : null;
  if (feedMode === "off") {
    db.settings.settings.general.feed = { enabled: false, dailyLimit: 5, searchBudget: 30 };
  }
  // 首页的动态：几个助手按聊过的事找来的东西，有链接、有图；一条标了不感兴趣，一条收藏了；README 和空状态里没有
  const feedPosts: FeedPost[] = scene === "home-empty" || scene.startsWith("readme") || feedMode === "empty" ? [] : [
    ...(feedMode === "long"
      ? [{
          id: "feed-long-guide",
          assistantId: "hob",
          at: minsAgo(12),
          unread: true,
          text: L(
            [
              "整理了一份周末徒步与露营的轻量化核对清单，按「出发前」「路途上」「营地」三段拆开，方便临走前扫一眼。",
              "",
              "### 一、出发前一天",
              "",
              "- 核对山区逐小时降水与阵风预报，若傍晚降温超过 8℃，备一件薄抓绒。",
              "- 把离线等高线地图下载到手机，顺便截一张下撤路线图存进相册。",
              "- 充电宝充到满电，头灯装好备用电池，确认哨子和简易急救包在包顶袋。",
              "",
              "### 二、路上节奏与补给",
              "",
              "- 前 30 分钟放慢步频热身，每爬升 300 米歇 5 分钟补水，不要一次猛喝。",
              "- 午餐选免开火的高热量干粮（坚果、能量棒、咸味饼干），避免中途耽误太久。",
              "- 下午三点半前如果还没到垭口，按预案折返，宁可早下山也不赶夜路。",
              "",
              "### 三、营地与撤收",
              "",
              "- 避开低洼河床和孤立高树，风大时优先找背风坡面搭帐篷。",
              "- 做饭远离帐篷门厅，收尾时把炉头气罐拧紧，垃圾全部装袋带回山下。",
              "- 临睡前把鞋放进前庭、手机贴身放睡袋里，省得低温掉电太快。",
              "",
              "这份清单适合两天一夜、海拔 2000 米以内的常规路线；如果临时改成重装或雨天出行，需要额外加防雨罩和干燥备用袜。",
            ].join("\n"),
            [
              "Put together a lightweight weekend hiking and camping checklist split into three phases so you can scan it quickly before leaving.",
              "",
              "### 1. The day before",
              "",
              "- Check hourly rain and wind-gust forecasts for the ridge; pack a light fleece if the evening drop exceeds 8°C.",
              "- Download offline topo maps and save a screenshot of the bail-out trail to your photos.",
              "- Top up the power bank, check spare headlamp batteries, and keep a whistle and basic first-aid kit in the top lid.",
              "",
              "### 2. Pace and fuel on the trail",
              "",
              "- Warm up slowly for the first 30 minutes and take a 5-minute water break every 300 m of gain.",
              "- Bring no-cook, calorie-dense lunches (nuts, bars, salted crackers) so stops stay brief.",
              "- Set a strict 3:30 pm turnaround if you have not reached the saddle yet.",
              "",
              "### 3. Camp and pack-out",
              "",
              "- Avoid low stream beds and lone tall trees; favor sheltered slopes when winds pick up.",
              "- Cook away from the vestibule, shut fuel valves tightly, and pack out every piece of trash.",
              "- Tuck boots under the vestibule and keep your phone inside the sleeping bag overnight.",
              "",
              "This list covers standard two-day routes under 2,000 m; add a pack cover and extra dry socks for rain or heavier loads.",
            ].join("\n"),
          ),
          link: { site: L("户外手记", "Trail notes"), title: L("两天一夜轻量化装备参考表", "Lightweight two-day gear checklist"), url: "https://trails.example.test/lightweight-list" },
        }]
      : []),
    ...(scene === "home-idle" || scene === "home-idle-day" || scene === "home-feed-only" || scene === "home-one-ask"
      ? [{
          id: "feed-hidden-book",
          assistantId: "book",
          at: minsAgo(15),
          unread: true,
          text: L("一本新出的读书方法论整理好了，按章节列了要点。", "Organized notes on a new reading methodology book, grouped by chapter."),
        }]
      : []),
    {
      id: "feed-hike", assistantId: "travel", at: minsAgo(40), unread: true, reaction: "less",
      text: L("周末两天都是晴，山里白天 18 度，早上有雾。带上外套就不用赶早，十点出发正好。", "Both weekend days are sunny, 18°C in the hills with fog in the morning. Bring a jacket and there's no need to leave early; 10 am works."),
      link: { site: L("本地气象", "Local weather"), title: L("周六周日晴，山区早晨有雾", "Sunny weekend, morning fog in the hills"), url: "https://weather.example.test/weekend" },
    },
    {
      id: "feed-fish", assistantId: "hob", at: minsAgo(95), unread: true, starred: true,
      text: L("上次说想学剁椒鱼头：剁椒先用油炒香再铺上去，蒸的时候盘底垫两根筷子，水汽从边上走，鱼肉不容易散。", "You wanted to try steamed fish with chopped chilies: fry the chilies in oil before spreading them on, and rest the fish on two chopsticks so the steam escapes and the flesh stays whole."),
      image: "mock/photo.jpg",
    },
    {
      id: "feed-retrieval", assistantId: "bird", at: minsAgo(3 * 60),
      text: L("一篇讲长文本检索的论文，结论是分块方式比换更大的模型影响更明显。附录里有三种分块的对照，数字很干净。", "A paper on long-document retrieval: how you chunk matters more than a bigger model. The appendix compares three chunking schemes with clean numbers."),
      link: { site: L("论文预印本", "Preprint server"), title: L("分块方式对长文本检索的影响", "How chunking affects long-document retrieval"), url: "https://papers.example.test/abs/2403.00001" },
    },
    {
      id: "feed-scheduler", assistantId: "server", at: minsAgo(4 * 60 + 20),
      text: L("那个调度项目发了 3.0，配置文件要改两处。我们的部署脚本里正好有这两项，改完不用动别的。", "The scheduler project shipped 3.0 and two config keys changed. Our deploy script uses exactly those two, so nothing else needs touching."),
      link: { site: L("开源项目主页", "Project site"), title: L("3.0 发布说明：新的调度器和迁移步骤", "3.0 release notes: the new scheduler and migration steps"), url: "https://projects.example.test/scheduler/releases/3.0" },
    },
    {
      id: "feed-fee", assistantId: "coin", at: at(1, 14, 30),
      text: L("货币基金的申购费率这周降到 0.1%，你定投的那两只都在名单里。按现在的额度，一年能省下两顿饭钱。", "Money market fund fees drop to 0.1% this week, and both funds you invest in monthly are on the list. At your current amount that saves about two dinners a year."),
      link: { site: L("基金公告", "Fund notice"), title: L("申购费率调整公告", "Notice of fee changes"), url: "https://funds.example.test/notice/fee" },
    },
  ];
  if (scene === "proactive-act") {
    const jobId = "t-proactive-observation";
    db.jobs[jobId] = {
      id: jobId, assistantId: "hob", origin: "proactive", title: L("整理观测准备清单", "Prepare an observation checklist"),
      instruction: L("按用户下周参加天文社团活动的计划，整理装备与天气核对清单。", "Prepare equipment and weather checks for next week's astronomy club outing."),
      status: "done", createdAt: minsAgo(12), startedAt: minsAgo(12), endedAt: minsAgo(4), durationMs: 480_000,
      stats: { reads: 4, commands: 0, edits: 1 }, activity: [],
      summary: L("已按保暖、照明、记录三组整理装备清单。出发前核对云量和场地公告，按清单逐项准备即可。", "The checklist groups equipment into warmth, lighting, and notes. Check cloud cover and venue notices before departure, then pack each item."),
    };
    feedPosts.unshift({ id: "feed-proactive-observation", kind: "done", jobId, assistantId: "hob", at: minsAgo(4), unread: true,
      text: L("下周观测活动的准备清单整理好了，分为保暖、照明和记录三组。打开任务查看完整清单，出发前再核对云量和场地公告，就可以逐项准备。", "Your checklist for next week's observation outing is ready, grouped into warmth, lighting, and notes. Open the task for the full checklist, then check cloud cover and venue notices before departure.") });
  }
  if (scene === "home-empty" || scene === "home-feed-only") {
    // 337：刚装好、还没有活干过（或仅留动态无历史）：没有任务、问题、定时，也没有应用；对话和群都还没说过话
    db.jobs = {};
    db.approvals = {};
    db.delegations = {};
    db.routines = [];
    db.assistants = db.assistants.map((a) => ({ ...a, busy: false, unread: 0, last: undefined, suggestions: undefined }));
    db.groups = db.groups.map((g) => ({ ...g, busy: [], unread: 0, last: undefined, activity: undefined }));
    db.items = {};
  }
  if (scene === "home-idle" || scene === "home-idle-day" || scene === "home-one-ask") {
    const homeGroup = db.groups.find((g) => g.id === "g-home");
    const idleTopic: GroupSummary | null = homeGroup
      ? {
          ...homeGroup,
          id: "t-idle-expand",
          parentId: homeGroup.id,
          name: L("周末扩容方案", "Weekend storage expansion"),
          createdAt: at(2, 11, 0),
          createdBy: "user",
          unread: 0,
          busy: [],
          last: { at: at(1, 19, 20), speaker: "server", text: L("先做整盘校验，再挂载新盘迁移冷数据。", "Verify the array first, then mount the new drive and move cold data.") },
        }
      : null;
    const closedTopic: GroupSummary | null = homeGroup
      ? {
          ...homeGroup,
          id: "t-idle-closed",
          parentId: homeGroup.id,
          name: L("清理旧镜像", "Prune old container images"),
          createdAt: at(4, 15, 0),
          createdBy: "hob",
          closedAt: at(1, 14, 0),
          closeNote: L("已清理完毕", "Finished cleaning"),
          unread: 0,
          busy: [],
          last: { at: at(1, 14, 0), speaker: "server", text: L("已释放 9 GB", "Freed 9 GB") },
        }
      : null;
    db.jobs = {
      "t-idle-report": {
        id: "t-idle-report",
        assistantId: "page",
        title: L("整理季度复盘提纲", "Quarterly review outline"),
        instruction: L("汇总三份纪要，整理成结构化季度复盘提纲。", "Combine the three notes into a structured quarterly review outline."),
        status: "done",
        createdAt: at(1, 17, 30),
        startedAt: at(1, 17, 30),
        endedAt: at(1, 18, 10),
        durationMs: 2400_000,
        stats: { reads: 12, commands: 2, edits: 3 },
        summary: L("已完成季度复盘提纲，分为目标达成、瓶颈分析与下季度重点三节。", "Drafted the quarterly review outline covering goals, bottlenecks, and next quarter priorities."),
        files: ["/srv/example/private/q2-outline.md"],
        activity: [{ at: at(1, 18, 9), verb: "读", text: "/srv/example/private/secret-notes.md" }],
      },
      "t-idle-backup": {
        id: "t-idle-backup",
        assistantId: "server",
        groupId: homeGroup?.id,
        title: L("核对机房备份日志", "Verify server backup logs"),
        instruction: L("检查过去一周的定时备份校验结果。", "Verify the past week's scheduled backup checksums."),
        status: "done",
        createdAt: at(1, 15, 10),
        startedAt: at(1, 15, 10),
        endedAt: at(1, 15, 40),
        durationMs: 1800_000,
        stats: { reads: 9, commands: 4, edits: 0 },
        summary: L("全部 7 份快照校验通过，磁盘剩余空间充足。", "All 7 snapshots verified cleanly with healthy disk headroom."),
        activity: [{ at: at(1, 15, 39), verb: "$", text: "sha256sum /var/backups/internal.tar" }],
      },
      "t-idle-hidden": {
        id: "t-idle-hidden",
        assistantId: "book",
        title: L("整理本月书摘索引", "Index monthly reading notes"),
        instruction: L("汇总本月书摘。", "Index this month's reading highlights."),
        status: "done",
        createdAt: at(1, 19, 50),
        startedAt: at(1, 19, 50),
        endedAt: at(1, 20, 5),
        durationMs: 900_000,
        stats: { reads: 4, commands: 0, edits: 1 },
        summary: L("已整理完 14 条本月书摘索引，按主题归类好了。", "Indexed 14 monthly reading highlights grouped by topic."),
        activity: [],
      },
    };
    db.approvals = scene === "home-one-ask"
      ? {
          "ap-publish": {
            id: "ap-publish",
            assistantId: "page",
            title: L("发到公众号吗？", "Publish it to the blog?"),
            options: [
              { key: "A", label: L("发布", "Publish") },
              { key: "B", label: L("暂不发布", "Not now") },
            ],
            status: "pending",
            source: "router",
            createdAt: at(0, 9, 30),
          },
        }
      : {};
    db.delegations = {};
    if (scene === "home-idle") {
      db.routines = [];
    } else {
      db.routines = db.routines
        .filter((r) => ["r-pr-watch", "r-issue-watch", "r-weekly"].includes(r.id))
        .map((r) => ({ ...r, active: true }));
    }
    const yesterdayAt: Record<string, { at: string; text: string }> = {
      hob: { at: at(2, 10, 15), text: L("上周的几项安排都已经确认好了。", "Last week's arrangements are all confirmed.") },
      page: { at: at(1, 18, 12), text: L("季度复盘提纲已整理好，需要调整告诉我。", "The quarterly review outline is ready if you want changes.") },
      coin: { at: at(1, 16, 30), text: L("本月账单明细核对完毕，餐饮比上月低 12%。", "Monthly expenses checked; dining is down 12% from last month.") },
      server: { at: at(1, 15, 42), text: L("过去一周的备份快照全部校验通过。", "All backup snapshots from the past week verified cleanly.") },
    };
    db.assistants = db.assistants.map((a) => ({
      ...a,
      busy: false,
      unread: 0,
      last: yesterdayAt[a.id],
      suggestions: undefined,
    }));
    db.groups = [
      ...db.groups.filter((g) => !g.parentId).map((g) => ({
        ...g,
        busy: [],
        unread: 0,
        activity: undefined,
        last: g.id === "g-home" ? { at: at(1, 15, 45), speaker: "server", text: L("备份快照核对完成，剩余空间充足。", "Backup check complete with healthy free space.") } : undefined,
      })),
      ...(idleTopic ? [idleTopic] : []),
      ...(closedTopic ? [closedTopic] : []),
    ];
    if (idleTopic) {
      db.groupItems[idleTopic.id] = [
        { kind: "user", id: "gi-idle-1", at: at(1, 19, 10), speaker: "user", text: L("周末给主盘扩容需要准备哪些步骤？", "What steps do we need for the weekend storage expansion?") },
        { kind: "assistant", id: "gi-idle-2", at: at(1, 19, 20), speaker: "server", text: L("先做整盘校验，再挂载新盘迁移冷数据。", "Verify the array first, then mount the new drive and move cold data.") },
      ];
    }
  }
  if (scene === "plugin-demo") {
    db.assistants = db.assistants.filter(a => ["hob", "page", "bird"].includes(a.id)).map(a => ({ ...a, name: a.id === "hob" ? "Hob" : a.id === "page" ? "写作" : "研究", duty: a.id === "hob" ? "主助手" : a.id === "page" ? "整理文章" : "收集资料", last: undefined, unread: 0, busy: false }));
    db.groups = []; db.jobs = {}; db.approvals = {}; db.delegations = {}; db.routines = []; db.items = {};
  }
  const pluginViews: PluginView[] = [];
  const pluginSources: import("../../shared/types.ts").PluginSourceView[] = [{ id: "official", name: "Hob 官方", url: "https://github.com/FFatTiger/hob-plugins", official: true }];
  const pluginAppsCatalog: import("../../shared/types.ts").CatalogAppItem[] = [];
  const pluginCatalog: import("../../shared/types.ts").PluginCatalogView["plugins"] = [
    { id: "github", version: scene === "plugin-demo" ? "1.0.0" : "1.2.0", manifest: { name: "GitHub", description: "查看和管理代码仓库、议题与拉取请求。", mockIcon: githubIcon, extensions: { "com.hob.plugins": { publisher: "GitHub", categories: ["development"] } } }, installed: false },
    { id: "gmail", version: "1.0.0", manifest: { name: "Gmail", description: "查找邮件、创建草稿并管理邮件。", mockIcon: gmailIcon, extensions: { "com.hob.plugins": { publisher: "Google", categories: ["communication"] } } }, installed: false },
    { id: "email", version: "1.0.0", manifest: { ...emailManifest, mockIcon: emailIcon }, installed: false },
    { id: "vault", version: "1.0.0", source: "builtin", sourceName: "Hob 自带", manifest: { name: "密码库", description: "Saves the usernames and passwords for your websites on this machine, encrypted. Assistants can see which logins you have and ask you to save new ones on a card, but never the passwords: when a site needs a login, Hob fills it into the page itself after you approve. The key is stored next to the vault in Hob's data folder, so anyone who can read that folder can read the vault.", extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["productivity"] } } }, installed: false },
    { id: "calendar", version: "1.0.0", manifest: { name: "日历", description: "查看和安排日程。", extensions: { "com.hob.plugins": { categories: ["productivity"], hooks: [{ event: "session.start", service: "calendar", tool: "today" }, { event: "tool.before", service: "calendar", tool: "check_conflict", match: ["calendar_create_event"] }] } } }, installed: false },
  ];
  const mockPluginModelOriginals = new Map<string, import("../../shared/types.ts").PluginProviderModelView>();
  /** 302 演示：给这套系列的一个头像画一张（直接算完成），定基准那一步不自动确认。画出来的是同一套小机器人（297 那套真生成的像素图）。 */
  const mockCastDraw = (series: AvatarSeries, face: string): void => {
    const role = series.design?.roles?.find((entry) => entry.face === face);
    if (!role) return;
    const id = uid("gen-cast");
    const users = db.assistants.filter((entry) => parseSprite(entry.sprite)?.face === face);
    // 全家福里已经画了几张，就轮着用下一张机器人，四张用完后重复
    const used = db.avatars.generated.filter((entry) => entry.seriesId === series.id).length;
    const art = MOCK_ROBOT_CHARACTERS[used % MOCK_ROBOT_CHARACTERS.length]!.character as PixelAvatarCharacter;
    const character: PixelAvatarCharacter = { ...art, id, name: role.name, keywords: [], face };
    db.avatars.generated = [...db.avatars.generated.filter((entry) => entry.seriesId !== series.id || entry.face !== face), { id, seriesId: series.id, face, createdAt: new Date().toISOString(), subject: role.subject, character }];
    db.avatars.runs = [{ id, seriesId: series.id, face, assistantId: users[0]?.id ?? "", assistantName: users.map((entry) => entry.name).join("、") || role.name, status: "done", role, characterId: id, attempts: [{ n: 1 }], auto: true, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }, ...db.avatars.runs];
  };
  const mockPluginUpdates = (): PluginUpdate[] => {
    const out: PluginUpdate[] = [];
    for (const view of pluginViews) {
      if (view.plugin.source === "builtin" || view.plugin.source === "custom") continue;
      const entry = pluginCatalog.find((item) => item.id === view.plugin.id && (item.source ?? "official") === view.plugin.source && !item.error);
      if (entry && newerPluginVersion(entry.version, view.plugin.version)) {
        out.push({ id: view.plugin.id, source: view.plugin.source, current: view.plugin.version, latest: entry.version });
      }
    }
    return out;
  };
  const mockPlugin = (id: string): PluginView => {
    const found = pluginViews.find(p => p.plugin.id === id);
    if (!found) throw new Error(`插件 ${id} 未安装`);
    return found;
  };
  const makePlugin = (id: string, source: "official" | "custom" | "builtin"): PluginView => {
    const config: PluginView["config"] = id === "email" ? Object.fromEntries(Object.entries(emailManifest.userConfig).map(([key, field]) => [key, { ...field, ...("sensitive" in field && field.sensitive ? { configured: false } : {}) }])) : id === "github" ? { GITHUB_PERSONAL_ACCESS_TOKEN: { type: "string", title: "个人访问令牌", description: "在 [GitHub](https://github.com/settings/personal-access-tokens) 创建个人访问令牌。", required: true, sensitive: true, configured: false } } : id === "gmail" ? { GOOGLE_CLIENT_ID: { type: "string", title: "OAuth 客户端 ID", required: true }, GOOGLE_CLIENT_SECRET: { type: "string", title: "OAuth 客户端密钥", required: true, sensitive: true, configured: false } } : {};
    const missing = Object.keys(config);
    return { plugin: { id, version: "1.0.0", source, enabled: true, runMode: "resident", tools: {}, config: {} }, manifest: { name: id }, config, missing, canSleep: id !== "gmail", services: [{ pluginId: id, name: id, status: missing.length ? "pending_config" : "connected", missing, tools: [], ...(id === "gmail" ? { oauth: { declared: true, loggedIn: false } } : {}) }] };
  };
  const github = makePlugin("github", "official");
  github.manifest = pluginCatalog[0]!.manifest;
  github.config.GITHUB_PERSONAL_ACCESS_TOKEN!.configured = true;
  github.missing = [];
  github.services[0]!.status = "connected";
  github.services[0]!.missing = [];
  const githubTools: [string, string, boolean][] = [
    ["search_repositories", "Search for repositories matching a query.", true], ["get_repository", "Get details for a repository.", true], ["list_issues", "List issues in a repository.", true], ["get_issue", "Get details for an issue.", true], ["search_issues", "Search issues across repositories.", true], ["create_issue", "Create an issue in a repository.", false], ["update_issue", "Update an existing issue.", false], ["add_issue_comment", "Add a comment to an issue.", false],
    ["list_pull_requests", "List pull requests in a repository.", true], ["get_pull_request", "Get details for a pull request.", true], ["create_pull_request", "Create a pull request.", false], ["update_pull_request", "Update a pull request.", false], ["merge_pull_request", "Merge a pull request.", false], ["get_pull_request_files", "List files changed by a pull request.", true], ["get_pull_request_comments", "List comments on a pull request.", true], ["create_pull_request_review", "Create a review for a pull request.", false],
    ["list_branches", "List branches in a repository.", true], ["create_branch", "Create a branch in a repository.", false], ["get_file_contents", "Get the contents of a file.", true], ["search_code", "Search for code across repositories.", true], ["create_or_update_file", "Create or update a repository file.", false], ["delete_file", "Delete a file from a repository.", false], ["list_commits", "List commits on a branch.", true], ["get_commit", "Get details for a commit.", true], ["list_releases", "List releases in a repository.", true], ["get_release", "Get details for a release.", true], ["list_tags", "List tags in a repository.", true], ["get_user", "Get details for a user.", true], ["list_workflows", "List workflows in a repository.", true], ["run_workflow", "Start a workflow run.", false],
  ];
  github.services[0]!.tools = githubTools.map(([name, description, readOnlyHint]) => ({ name, toolName: `github_${name}`, enabled: true, description, inputSchema: {}, annotations: { readOnlyHint } }));
  const gmail = makePlugin("gmail", "official");
  gmail.manifest = pluginCatalog[1]!.manifest;
  gmail.services[0]!.tools = ([ ["search_messages", "Search messages matching a query."], ["get_message", "Get the contents of a message."], ["create_draft", "Create a draft message."], ["modify_message_labels", "Add or remove labels from a message."] ] as const).map(([name, description], index) => ({ name, toolName: `gmail_${name}`, enabled: true, description, inputSchema: {}, annotations: { readOnlyHint: index < 2 } }));
  const custom = makePlugin("custom-service", "custom");
  custom.manifest = { name: "团队笔记", description: "自定义 MCP" };
  custom.services[0]!.status = "error";
  custom.services[0]!.error = "Error: connect ECONNREFUSED 127.0.0.1:7071";
  delete custom.services[0]!.oauth;
  custom.hooks = [
    { event: "turn.start", service: "custom-service", tool: "find_notes", lastError: { at: new Date(Date.now() - 12 * 60_000).toISOString(), reason: L("服务没有连上", "The service is not connected") } },
    { event: "tool.before", service: "custom-service", tool: "check_command", match: ["bash", "write"], onError: "deny" },
    { event: "turn.end", service: "custom-service", tool: "save_note" },
    { event: "user.wait", service: "custom-service", tool: "notify" },
  ];
  const email = makePlugin("email", "official");
  email.manifest = pluginCatalog[2]!.manifest;
  email.profiles = ["工作邮箱", "个人"].map((name, index) => ({ id: `email-profile-${index}`, name, config: Object.fromEntries(Object.entries(email.config).map(([key, field]) => [key, { ...field, ...(key === "EMAIL_ADDRESS" ? { value: index === 0 ? "work@corp.example" : "lin@qq.example" } : key === "EMAIL_PASSWORD" ? { configured: index === 0 } : {}) }])), missing: index === 0 ? [] : ["EMAIL_PASSWORD"] }));
  email.plugin.profiles = email.profiles.map(profile => ({ id: profile.id, name: profile.name, config: {} }));
  email.missing = ["EMAIL_PASSWORD"];
  email.services[0]!.missing = ["EMAIL_PASSWORD"];
  email.services[0]!.status = "pending_config";
  email.services[0]!.tools = ([
    ["list_folders", "列出邮箱里的文件夹和未读数。", true], ["search_messages", "按条件搜索邮件，最新的在前。", true], ["get_message", "读一封邮件的正文和附件列表。", true], ["create_draft", "写一封草稿存进草稿箱。", false], ["send_message", "发送一封邮件。", false], ["move_message", "移动邮件到另一个文件夹。", false], ["delete_message", "删除一封邮件。", false], ["mark_message", "标记邮件已读或未读。", false],
  ] as [string, string, boolean][]).map(([name, description, readOnlyHint]) => ({ name, toolName: `email_${name}`, enabled: true, description, inputSchema: {}, annotations: { readOnlyHint } }));
  const vault = makePlugin("vault", "builtin");
  vault.manifest = pluginCatalog[3]!.manifest;
  vault.plugin.fillTotp = false;
  vault.plugin.usePasskeys = false;
  vault.supportsPasskeys = true;
  vault.missing = [];
  vault.services[0]!.status = "connected";
  vault.services[0]!.missing = [];
  vault.credentialRoles = ["list", "secret", "generate", "save", "delete"];
  vault.autoLogins = scene === "vault-empty" ? [] : [{ provider: "vault", itemId: "vault-forum", host: "forum.example.net", username: "lin@example.com", at: new Date().toISOString() }];
  vault.services[0]!.tools = ([
    ["list_logins", "列出密码库里的登录，不返回密码。", true],
    ["save_login", "请用户把一个登录存进密码库。", false],
  ] as [string, string, boolean][]).map(([name, description, readOnlyHint]) => ({ name, toolName: `vault_${name}`, enabled: true, description, inputSchema: {}, annotations: { readOnlyHint: Boolean(readOnlyHint) } }));
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const mockVaultLogins: PasswordView[] = scene === "vault-empty" ? [] : [
    {
      id: "vault-forum",
      name: "Example 论坛",
      username: "lin@example.com",
      uris: ["https://forum.example.net/login", "https://accounts.example.net"],
      folder: "论坛账号",
      hasPassword: true,
      hasTotp: true,
      hasPasskey: true,
      rpIds: ["forum.example.net"],
      createdAt: daysAgo(120),
      updatedAt: daysAgo(3),
    },
    { id: "vault-photo", name: "摄影社区", username: "linphoto", uris: ["https://photo.example.org"], folder: "论坛账号", hasPassword: false, hasTotp: false, hasPasskey: true, rpIds: ["photo.example.org"], createdAt: daysAgo(90), updatedAt: daysAgo(12) },
    { id: "vault-books", name: "二手书市", username: "lin@example.com", uris: ["https://books.example.com"], folder: "论坛账号", hasPassword: true, hasTotp: false, createdAt: daysAgo(75), updatedAt: daysAgo(40) },
    { id: "vault-shop", name: "Example 商城", username: "lin@example.com", uris: ["https://shop.example.com"], folder: "购物", hasPassword: true, hasTotp: false, createdAt: daysAgo(60), updatedAt: daysAgo(18) },
    { id: "vault-water", name: "水电缴费", username: "13800000000", uris: ["https://pay.example.cn"], folder: "生活", hasPassword: true, hasTotp: false, createdAt: daysAgo(150), updatedAt: daysAgo(25) },
    { id: "vault-router", name: "办公室路由器", username: "admin", uris: ["http://192.168.1.1"], folder: "网络", hasPassword: true, hasTotp: false, createdAt: daysAgo(200), updatedAt: daysAgo(60) },
  ];
  const mockVaultDeleted: PasswordView[] = scene === "vault-empty" ? [] : [
    { id: "vault-old-blog", name: "旧技术博客", username: "lin@example.com", uris: ["https://blog.example.org"], folder: "论坛账号", hasPassword: true, hasTotp: false, createdAt: daysAgo(180), updatedAt: daysAgo(30), deletedAt: daysAgo(4) },
    { id: "vault-old-cloud", name: "临时云盘", username: "archive@example.net", uris: ["https://storage.example.net"], folder: "网络", hasPassword: true, hasTotp: false, createdAt: daysAgo(110), updatedAt: daysAgo(45), deletedAt: daysAgo(24) },
  ];
  const mockVaultSecrets = new Map<string, Omit<PasswordSecret, "username">>(scene === "vault-empty" ? [] : [
    ["vault-forum", {
      password: "mock-vault-secret",
      totp: "JBSWY3DPEHPK3PXP",
      notes: "用于订阅每周技术摘要与私信通知。",
      history: [
        { password: "prev-forum-pass-2026", replacedAt: daysAgo(22) },
        { password: "init-forum-pass-2025", replacedAt: daysAgo(95) },
      ],
    }],
    ["vault-photo", { password: "", history: [] }],
    ["vault-books", { password: "books-example-pass", history: [] }],
    ["vault-shop", { password: "shop-example-pass", notes: "默认收货地址已设好。", history: [] }],
    ["vault-water", { password: "water-example-pass", history: [] }],
    ["vault-router", { password: "router-example-pass", history: [] }],
    ["vault-old-blog", { password: "old-blog-pass", history: [] }],
    ["vault-old-cloud", { password: "old-cloud-pass", history: [] }],
  ]);
  const mockVaultTotps = new Map<string, string>(scene === "vault-empty" ? [] : [["vault-forum", "JBSWY3DPEHPK3PXP"]]);
  // 399：一个外部凭据插件（Bitwarden），和自带密码库一样有「代填两步验证码」开关（这里演示打开的样子）；400：两个都声明了能存取通行密钥，有「使用通行密钥」开关
  const bitwarden: PluginView = {
    plugin: { id: "bitwarden", version: "2.0.3", source: "official", sourceName: "Hob 官方", enabled: true, runMode: "resident", fillTotp: true, usePasskeys: true, assistants: ["hob", "page"], tools: {}, config: {} },
    canSleep: true,
    manifest: { name: "Bitwarden", displayName: "Bitwarden", description: L("连接 Bitwarden 密码库，登录网站时由 Hob 直接填写密码。", "Connect your Bitwarden vault so Hob fills logins directly."), mockIcon: bitwardenIcon, extensions: { "com.hob.plugins": { publisher: "Bitwarden", categories: ["productivity"] } } },
    config: {},
    missing: [],
    credentialRoles: ["list", "secret", "generate", "save"],
    supportsPasskeys: true,
    services: [{ pluginId: "bitwarden", name: "bitwarden", status: "connected", missing: [], tools: [] }],
  };
  const mockBitwardenLogins: PluginLoginView[] = [
    { id: "bw-mail", name: "Example 邮箱", username: "lin@example.org", uris: ["https://mail.example.org"], folder: "生活", hasPassword: true, hasTotp: true },
    { id: "bw-cloud", name: "Example 网盘", username: "lin@example.org", uris: ["https://cloud.example.org"], hasPassword: true, hasTotp: false },
  ];
  for (const plugin of [github, gmail, email, vault, custom]) plugin.plugin.assistants = ["hob", "page"];
  const isProviderScene = scene.startsWith("provider-");
  const mockHost: import("../../shared/types.ts").ProviderHostStatusView = {
    status: scene === "provider-login-cli" || scene === "provider-login-apikey" ? "stopped" : "running",
    bunVersion: "1.4.2",
    bunInstalled: scene !== "provider-install-progress",
    ...(scene === "provider-login-cli" || scene === "provider-login-apikey" ? {} : { pid: 41234 }),
    idleMs: 600_000,
  };
  const nowIso = new Date().toISOString();
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
  const in14Min = new Date(Date.now() + 14 * 60_000).toISOString();
  const in9Min = new Date(Date.now() + 9 * 60_000).toISOString();
  const copilotModels: import("../../shared/types.ts").PluginProviderModelView[] = [
    { id: "claude-sonnet-4.5", apiId: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", api: "anthropic-messages", reasoning: true, variants: ["low", "medium", "high"], thinkingLevels: ["off", "low", "medium", "high"], input: ["text", "image"], contextWindow: 200_000, maxTokens: 16_384 },
    { id: "gpt-4.1", apiId: "gpt-4.1", name: "GPT-4.1", api: "openai-completions", reasoning: false, variants: [], thinkingLevels: ["off"], input: ["text", "image"], contextWindow: 128_000, maxTokens: 16_384 },
    { id: "o3-mini", apiId: "o3-mini", name: "o3-mini", api: "openai-responses", reasoning: true, variants: ["low", "medium", "high"], thinkingLevels: ["low", "medium", "high"], input: ["text"], contextWindow: 200_000, maxTokens: 32_768 },
    { id: "gpt-4o", apiId: "gpt-4o", name: "GPT-4o", api: "openai-completions", reasoning: false, variants: [], thinkingLevels: ["off"], input: ["text", "image"], contextWindow: 128_000, maxTokens: 16_384 },
    { id: "claude-haiku-4.5", apiId: "claude-haiku-4.5", name: "Claude Haiku 4.5", api: "anthropic-messages", reasoning: true, variants: ["low", "high"], thinkingLevels: ["off", "low", "high"], input: ["text", "image"], contextWindow: 200_000, maxTokens: 8_192 },
    { id: "gemini-2.5-pro", apiId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", api: "openai-completions", reasoning: true, variants: ["medium", "high"], thinkingLevels: ["off", "medium", "high"], input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 16_384 },
  ];
  const zcodeModels: import("../../shared/types.ts").PluginProviderModelView[] = [
    { id: "glm-4.7", apiId: "glm-4.7", name: "GLM-4.7", api: "openai-completions", reasoning: true, variants: ["low", "medium", "high"], thinkingLevels: ["off", "low", "medium", "high"], input: ["text"], contextWindow: 128_000, maxTokens: 8_192 },
    { id: "glm-4.6", apiId: "glm-4.6", name: "GLM-4.6", api: "openai-completions", reasoning: true, variants: ["high"], thinkingLevels: ["off", "high"], input: ["text"], contextWindow: 128_000, maxTokens: 8_192 },
    { id: "glm-4.5-air", apiId: "glm-4.5-air", name: "GLM-4.5-Air", api: "openai-completions", reasoning: false, variants: [], thinkingLevels: ["off"], input: ["text"], contextWindow: 128_000, maxTokens: 8_192 },
  ];
  const providerCatalogItems = [
    {
      id: "zen-free",
      version: "1.0.0",
      hasProviders: true,
      manifest: {
        name: "zen-free",
        displayName: "Zen Free",
        description: "免费公开模型，无需登录即可启用，适合试用和日常对话。",
        mockBrand: "mem",
        extensions: {
          "com.hob.plugins": {
            publisher: "magpie-community",
            sourceUrl: "https://github.com/magpie-community/plugins/tree/main/packages/zen-free",
            categories: ["providers"],
            unofficial: true,
            reviewedVersion: "0.1.28",
            permissions: ["network", "bun_runtime"],
            providers: [{ package: "@magpie-community/opencode-zen-free-auth", version: "0.1.28", integrity: "sha512-mock" }],
          },
        },
      },
      installed: false,
    },
    {
      id: "copilot",
      version: scene === "provider-update-confirm" ? "0.5.0" : "0.4.2",
      hasProviders: true,
      manifest: {
        name: "copilot",
        displayName: "Copilot",
        description: "使用 GitHub Copilot 订阅中的 Claude、GPT 与 o3 等模型。",
        mockBrand: "github",
        extensions: {
          "com.hob.plugins": {
            publisher: "magpie-community",
            sourceUrl: "https://github.com/magpie-community/plugins/tree/main/packages/copilot",
            categories: ["providers"],
            unofficial: true,
            reviewedVersion: scene === "provider-update-confirm" ? "0.5.0" : "0.4.2",
            permissions: scene === "provider-update-confirm" ? ["network", "subprocess", "local_credentials", "bun_runtime"] : ["network", "bun_runtime"],
            providers: [{ package: "@magpie-community/opencode-copilot-auth", version: scene === "provider-update-confirm" ? "0.5.0" : "0.4.2", integrity: "sha512-mock" }],
          },
        },
      },
      installed: false,
    },
    {
      id: "zcode",
      version: "1.1.0",
      hasProviders: true,
      manifest: {
        name: "zcode",
        displayName: "ZCode",
        description: "接入 GLM 编程套餐模型，附带联网搜索与网页读取工具。",
        mockBrand: "zhipu",
        extensions: {
          "com.hob.plugins": {
            publisher: "magpie-community",
            sourceUrl: "https://github.com/magpie-community/plugins/tree/main/packages/zcode",
            categories: ["providers", "search"],
            unofficial: true,
            reviewedVersion: "1.1.0",
            permissions: ["network", "bun_runtime"],
            providers: [{ package: "@magpie-community/opencode-zcode-auth", version: "1.1.0", integrity: "sha512-mock" }],
          },
        },
      },
      installed: false,
    },
    {
      id: "chatgpt",
      version: "0.8.4",
      hasProviders: true,
      manifest: {
        name: "chatgpt",
        displayName: "ChatGPT 订阅",
        description: "使用 ChatGPT Plus / Pro 订阅中的 GPT 与 Codex 模型。",
        mockBrand: "openai",
        extensions: {
          "com.hob.plugins": {
            publisher: "numman-ali",
            sourceUrl: "https://github.com/numman-ali/opencode-openai-codex-auth",
            categories: ["providers"],
            unofficial: true,
            reviewedVersion: "0.8.4",
            permissions: ["network", "bun_runtime"],
            providers: [{ package: "opencode-openai-codex-auth", version: "0.8.4", integrity: "sha512-mock" }],
          },
        },
      },
      installed: false,
    },
    {
      id: "agy-cli",
      version: "0.3.1",
      hasProviders: true,
      manifest: {
        name: "agy-cli",
        displayName: "Antigravity",
        description: "通过运行 Hob 的机器上已登录的 agy CLI 接入 Antigravity 账号中的模型，支持动态获取可用模型列表与思考档。",
        mockBrand: "google",
        extensions: {
          "com.hob.plugins": {
            publisher: "magpie-community",
            sourceUrl: "https://github.com/magpie-community/plugins/tree/main/packages/agy-cli",
            categories: ["providers"],
            unofficial: true,
            reviewedVersion: "0.3.1",
            summary: { zh: "通过运行 Hob 机器上的 agy CLI 接入 Antigravity 模型。", en: "Connect Antigravity models via the local agy CLI on the Hob host." },
            permissions: ["network", "subprocess", "local_credentials", "bun_runtime"],
            providers: [{ package: "@magpie-community/opencode-agy-cli-auth", version: "0.3.1", integrity: "sha512-mock" }],
          },
        },
      },
      installed: false,
    },
  ];
  if (isProviderScene) {
    pluginCatalog.unshift(...providerCatalogItems);
  }

  const copilotPlugin: PluginView = {
    plugin: {
      id: "copilot",
      version: scene === "provider-update-confirm" ? "0.5.0" : "0.4.2",
      source: "official",
      enabled: scene !== "provider-update-confirm",
      tools: {},
      config: {},
      ...(scene === "provider-update-confirm" ? { needsApproval: true, capabilityChanges: ["新增权限：subprocess", "新增权限：local_credentials"] } : {}),
    },
    manifest: providerCatalogItems[1]!.manifest,
    config: {},
    missing: [],
    services: [],
    providerHost: mockHost,
    providers: [
      {
        hobProviderId: "plugin-copilot",
        providerId: "github-copilot",
        name: "Copilot",
        single: false,
        methods: [{ index: 0, type: "oauth", label: "设备码登录" }],
        accounts: scene === "provider-login-device"
          ? []
          : scene === "provider-update-confirm" || scene === "provider-errors"
            ? [{ id: "acc-1", providerId: "github-copilot", displayName: "lin@example.com", authType: "oauth", active: true, status: "logged_in", plan: "Pro", createdAt: twoHoursAgo, updatedAt: tenMinAgo }]
            : [
                { id: "acc-1", providerId: "github-copilot", displayName: "lin@example.com", authType: "oauth", active: true, status: "logged_in", plan: "Pro", createdAt: twoHoursAgo, updatedAt: tenMinAgo },
                { id: "acc-2", providerId: "github-copilot", displayName: "work@example.org", authType: "oauth", active: false, status: "needs_relogin", plan: "Enterprise", lastError: "授权令牌已失效", createdAt: twoHoursAgo, updatedAt: twoHoursAgo },
                { id: "acc-3", providerId: "github-copilot", displayName: "dev@example.net", authType: "oauth", active: false, status: "expired", plan: "Pro", lastError: "登录已于昨天过期", createdAt: twoHoursAgo, updatedAt: twoHoursAgo },
              ],
        activeAccountId: scene === "provider-login-device" ? undefined : "acc-1",
        models: scene === "provider-login-device" ? [] : scene === "provider-errors" ? copilotModels.slice(0, 4) : copilotModels,
        ...(scene === "provider-errors" ? { modelsCachedAt: twoHoursAgo, modelsError: "连接 api.example.com 超时（10 秒）。", modelsFellBack: true } : {}),
        usageSupported: true,
        ...(scene === "provider-errors"
          ? { usage: { windows: [], error: "服务端返回 429，请求过于频繁，请稍后重试。", fetchedAt: nowIso } }
          : scene === "provider-login-device"
            ? {}
            : {
                usage: {
                  plan: "Pro",
                  fetchedAt: nowIso,
                  windows: [
                    { name: "5 小时", used: 40, display: "已用 40%", resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
                    { name: "本周", used: 12, display: "已用 12%", resetsAt: new Date(Date.now() + 3 * 86400_000).toISOString() },
                  ],
                },
              }),
        ...(scene === "provider-login-device"
          ? {
              signIn: {
                sessionId: "mock-device-1",
                pluginId: "copilot",
                providerId: "github-copilot",
                methodIndex: 0,
                kind: "device_code",
                status: "waiting",
                userCode: "ABCD-1234",
                url: "https://github.com/login/device",
                createdAt: nowIso,
                expiresAt: in14Min,
              },
            }
          : {}),
      },
    ],
  };

  const zcodePlugin: PluginView = {
    plugin: { id: "zcode", version: "1.1.0", source: "official", enabled: true, assistants: ["hob", "page"], tools: { save_snippet: { enabled: false } }, config: {} },
    manifest: providerCatalogItems[2]!.manifest,
    config: {},
    missing: [],
    services: [
      {
        pluginId: "zcode",
        name: "zcode-tools",
        status: "connected",
        tools: [
          { name: "web_search", toolName: "zcode_web_search", enabled: true, description: "使用套餐内置搜索检索网页与技术文档。", inputSchema: {}, annotations: { readOnlyHint: true } },
          { name: "read_webpage", toolName: "zcode_read_webpage", enabled: true, description: "读取指定网页正文并转为 Markdown。", inputSchema: {}, annotations: { readOnlyHint: true } },
          { name: "save_snippet", toolName: "zcode_save_snippet", enabled: false, description: "将代码片段保存到 ZCode 账号收藏。", inputSchema: {}, annotations: { readOnlyHint: false } },
        ],
      },
    ],
    providerHost: { ...mockHost, status: scene === "provider-login-web" ? "running" : "stopped" },
    providers: [
      {
        hobProviderId: "plugin-zcode",
        providerId: "zcode",
        name: "ZCode",
        single: false,
        methods: [
          { index: 0, type: "oauth", label: "网页登录" },
          { index: 1, type: "api", label: "API 密钥", placeholder: "sk-..." },
        ],
        accounts: scene === "provider-login-web" || scene === "provider-login-apikey"
          ? []
          : [{ id: "z-1", providerId: "zcode", displayName: "lin@example.com", authType: "oauth", active: true, status: "logged_in", plan: "GLM 编程套餐 Pro", hint: "模型与工具共用此账号", createdAt: twoHoursAgo, updatedAt: tenMinAgo }],
        activeAccountId: scene === "provider-login-web" || scene === "provider-login-apikey" ? undefined : "z-1",
        models: scene === "provider-login-web" || scene === "provider-login-apikey" ? [] : zcodeModels,
        usageSupported: false,
        ...(scene === "provider-login-web"
          ? {
              signIn: {
                sessionId: "mock-web-1",
                pluginId: "zcode",
                providerId: "zcode",
                methodIndex: 0,
                kind: "server_poll",
                status: "waiting",
                url: "https://zcode.example.com/oauth/authorize",
                createdAt: nowIso,
                expiresAt: in9Min,
              },
            }
          : scene === "provider-login-apikey"
            ? {
                signIn: {
                  sessionId: "mock-api-tab",
                  pluginId: "zcode",
                  providerId: "zcode",
                  methodIndex: 1,
                  kind: "api",
                  status: "pending",
                  createdAt: nowIso,
                  expiresAt: in9Min,
                },
              }
            : {}),
      },
    ],
  };

  const chatgptPlugin: PluginView = {
    plugin: { id: "chatgpt", version: "0.8.4", source: "official", enabled: true, tools: {}, config: {} },
    manifest: providerCatalogItems[3]!.manifest,
    config: {},
    missing: [],
    services: [],
    providerHost: mockHost,
    providers: [
      {
        hobProviderId: "plugin-chatgpt",
        providerId: "openai-codex",
        name: "ChatGPT 订阅",
        single: false,
        methods: [{ index: 0, type: "oauth", label: "网页登录" }],
        accounts: [],
        models: [],
        usageSupported: false,
        ...(scene === "provider-login-paste"
          ? {
              signIn: {
                sessionId: "mock-paste-1",
                pluginId: "chatgpt",
                providerId: "openai-codex",
                methodIndex: 0,
                kind: "loopback_paste",
                status: "waiting",
                url: "https://auth.example.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback",
                loopbackPasteAllowed: true,
                createdAt: nowIso,
                expiresAt: in9Min,
              },
            }
          : {}),
      },
    ],
  };

  const agyPlugin: PluginView = {
    plugin: { id: "agy-cli", version: "0.3.1", source: "official", enabled: true, tools: {}, config: {} },
    manifest: providerCatalogItems[4]!.manifest,
    config: {},
    missing: [],
    services: [],
    providerHost: { ...mockHost, status: "stopped" },
    providers: [
      {
        hobProviderId: "plugin-agy-cli",
        providerId: "agy-cli",
        name: "Antigravity",
        single: true,
        methods: [{ index: 0, type: "oauth", label: "本机 agy CLI" }],
        accounts: [],
        models: [],
        usageSupported: true,
        cli: { declared: true, name: "agy CLI", installed: false, installing: false },
      },
    ],
  };

  if (scene === "readme-plugins") {
    const readmeCatalog: import("../../shared/types.ts").PluginCatalogView["plugins"] = [
      {
        id: "github",
        version: "1.0.0",
        manifest: {
          name: "GitHub",
          displayName: "GitHub",
          description: L("查看和管理代码仓库、议题与拉取请求。", "Browse and manage repositories, issues and pull requests."),
          mockIcon: githubIcon,
          extensions: { "com.hob.plugins": { publisher: "GitHub", categories: ["development"] } },
        },
        installed: true,
      },
      {
        id: "cloudflare",
        version: "1.0.0",
        manifest: {
          name: "Cloudflare",
          displayName: "Cloudflare",
          description: L("管理域名解析、Workers、R2 与 D1 等 Cloudflare 资源。", "Manage DNS, Workers, R2, D1 and the rest of your Cloudflare account."),
          mockIcon: cloudflareIcon,
          extensions: { "com.hob.plugins": { publisher: "Cloudflare", categories: ["development"] } },
        },
        installed: true,
      },
      {
        id: "gmail",
        version: "1.0.0",
        manifest: {
          name: "Gmail",
          displayName: "Gmail",
          description: L("查找邮件、起草回复并管理收件箱。", "Search mail, draft replies and organize your inbox."),
          mockIcon: gmailIcon,
          extensions: { "com.hob.plugins": { publisher: "Google", categories: ["communication"] } },
        },
        installed: true,
      },
      {
        id: "email",
        version: "1.0.0",
        manifest: {
          name: "email",
          displayName: L("邮箱", "Email"),
          description: L("用应用专用密码连接任意支持 IMAP/SMTP 的邮箱。", "Connect any IMAP/SMTP mailbox with an app password."),
          mockIcon: emailIcon,
          extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["communication"] } },
        },
        installed: false,
      },
      {
        id: "bitwarden",
        version: "2.0.3",
        manifest: {
          name: "Bitwarden",
          displayName: "Bitwarden",
          description: L("连接 Bitwarden 密码库，登录网站时由 Hob 直接填写密码。", "Connect your Bitwarden vault so Hob fills logins directly."),
          mockIcon: bitwardenIcon,
          extensions: { "com.hob.plugins": { publisher: "Bitwarden", categories: ["productivity"] } },
        },
        installed: true,
      },
      {
        id: "copilot",
        version: "1.0.1",
        hasProviders: true,
        manifest: {
          name: "copilot",
          displayName: "Copilot",
          description: L("使用 GitHub Copilot 订阅中的 Claude、GPT 与 o3 等模型。", "Use Claude, GPT and o3 models from your Copilot subscription."),
          mockIcon: copilotIcon,
          extensions: {
            "com.hob.plugins": {
              publisher: "magpie-community",
              categories: ["providers"],
              unofficial: true,
              reviewedVersion: "0.1.2",
              permissions: ["network", "bun_runtime"],
              providers: [{ package: "@magpie-community/opencode-copilot-auth", version: "0.1.2" }],
            },
          },
        },
        installed: true,
      },
      {
        id: "chatgpt",
        version: "1.0.1",
        hasProviders: true,
        manifest: {
          name: "chatgpt",
          displayName: L("ChatGPT 订阅", "ChatGPT"),
          description: L("使用 ChatGPT Plus / Pro 订阅调用 GPT 与 Codex 模型。", "Use GPT and Codex models with ChatGPT Plus or Pro."),
          mockIcon: chatgptIcon,
          extensions: {
            "com.hob.plugins": {
              publisher: "numman-ali",
              categories: ["providers"],
              unofficial: true,
              reviewedVersion: "4.4.0",
              permissions: ["network", "bun_runtime"],
              providers: [{ package: "opencode-openai-codex-auth", version: "4.4.0" }],
            },
          },
        },
        installed: false,
      },
      {
        id: "zcode",
        version: "1.0.1",
        hasProviders: true,
        manifest: {
          name: "zcode",
          displayName: "ZCode",
          description: L("接入智谱 GLM 编程套餐与团队席位，支持网页登录与额度查询。", "Connect the GLM Coding Plan with web sign-in and quota tracking."),
          mockIcon: zcodeIcon,
          extensions: {
            "com.hob.plugins": {
              publisher: "magpie-community",
              categories: ["providers"],
              unofficial: true,
              reviewedVersion: "0.1.69",
              permissions: ["network", "bun_runtime"],
              providers: [{ package: "@magpie-community/opencode-zcode-auth", version: "0.1.69" }],
            },
          },
        },
        installed: false,
      },
      {
        id: "agy-cli",
        version: "1.0.1",
        hasProviders: true,
        manifest: {
          name: "agy-cli",
          displayName: "Antigravity",
          description: L("通过本机 agy CLI 接入 Antigravity 订阅模型与思考档。", "Connect Antigravity models through the local agy CLI."),
          mockIcon: agyCliIcon,
          extensions: {
            "com.hob.plugins": {
              publisher: "magpie-community",
              categories: ["providers"],
              unofficial: true,
              reviewedVersion: "0.1.115",
              permissions: ["network", "subprocess", "local_credentials", "bun_runtime"],
              providers: [{ package: "@magpie-community/opencode-agy-cli-auth", version: "0.1.115" }],
            },
          },
        },
        installed: false,
      },
    ];
    pluginCatalog.splice(0, pluginCatalog.length, ...readmeCatalog);
    const makeConnected = (item: (typeof readmeCatalog)[number], role?: "vault"): PluginView => ({
      plugin: { id: item.id, version: item.version, source: (item.source as "official" | "builtin" | undefined) ?? "official", enabled: true, assistants: ["hob", "page"], tools: {}, config: {} },
      manifest: item.manifest,
      config: {},
      missing: [],
      ...(role === "vault" ? { credentialRoles: ["list", "secret", "generate", "save", "delete"] as PluginView["credentialRoles"] } : {}),
      services: [{ pluginId: item.id, name: item.id, status: "connected", missing: [], tools: [] }],
    });
    const readmeCopilot: PluginView = {
      ...copilotPlugin,
      plugin: { ...copilotPlugin.plugin, version: "1.0.1", enabled: true },
      manifest: readmeCatalog[5]!.manifest,
      providers: copilotPlugin.providers?.map((p) => ({
        ...p,
        accounts: [p.accounts[0]!],
      })),
    };
    pluginViews.push(
      makeConnected(readmeCatalog[0]!),
      makeConnected(readmeCatalog[1]!),
      makeConnected(readmeCatalog[2]!),
      makeConnected(readmeCatalog[4]!, "vault"),
      readmeCopilot,
    );
  } else if (scene === "tool-login-signed-out" || scene === "tool-login-device" || scene === "tool-login-signed-in" || scene === "tool-login-optional") {
    const codeforgePlugin: PluginView = {
      plugin: {
        id: "codeforge",
        version: "1.2.0",
        source: "official",
        sourceName: "Hob 官方",
        enabled: true,
        runMode: "resident",
        assistants: ["hob", "page"],
        tools: {},
        config: { SIGN_COMMITS: true },
      },
      canSleep: true,
      manifest: {
        name: "codeforge",
        displayName: "CodeForge",
        version: "1.2.0",
        description: L(
          "连接 CodeForge 代码托管与流水线，查看合并请求与构建状态，并在命令行中自动携带已登录身份。",
          "Connect CodeForge repositories and pipelines, inspect merge requests and builds, and carry your signed-in identity in CLI commands.",
        ),
        extensions: { "com.hob.plugins": { publisher: "CodeForge", categories: ["development"], bin: "bin" } },
      },
      config: {
        SIGN_COMMITS: {
          type: "boolean",
          title: L("提交时自动署名", "Sign commits automatically"),
          description: L("通过自带命令行提交代码时附带协作署名。", "Append a co-author trailer when committing via the bundled CLI."),
          default: true,
          value: true,
        },
        WORKSPACE: {
          type: "string",
          title: L("工作区", "Workspace"),
          description: L("选填。只用这个工作区的仓库；不填就是账号能访问的全部。", "Optional. Limit to repositories in this workspace; leave blank for all you can access."),
          value: "",
        },
        API_TOKEN: {
          type: "string",
          title: L("访问令牌", "Access token"),
          description: L("选填。不登录时用它连接，在 CodeForge 的个人设置里创建。", "Optional. Used when not signed in; create it in CodeForge personal settings."),
          sensitive: true,
          configured: true,
        },
        DEPLOY_KEY: {
          type: "file",
          title: L("部署密钥", "Deploy key"),
          description: L("在 CodeForge 的项目设置里生成部署密钥，把下载的文件选上来。", "Generate a deploy key in CodeForge project settings and choose the downloaded file."),
          sensitive: true,
          configured: false,
        },
      },
      missing: [],
      login: {
        service: "codeforge",
        roles: ["status", "start", "poll", "logout"],
        status: scene === "tool-login-signed-in"
          ? {
              signedIn: true,
              account: "lin-dev",
              detail: L(
                "已登录 lin-dev · 应用已装在 2 个工作区上 · [管理授权](https://codeforge.example/apps)",
                "Signed in as lin-dev · Installed on 2 workspaces · [Manage access](https://codeforge.example/apps)",
              ),
            }
          : scene === "tool-login-optional"
            ? {
                signedIn: false,
                optional: true,
                detail: L("正在用访问令牌（lin-dev），不用再登录。", "Using the access token (lin-dev); no sign-in needed."),
                startLabel: L("改用 CodeForge 登录", "Sign in with CodeForge instead"),
              }
            : { signedIn: false },
      },
      services: [
        {
          pluginId: "codeforge",
          name: "codeforge",
          status: "connected",
          tools: [
            { name: "list_repos", toolName: "codeforge_list_repos", enabled: true, description: L("列出当前账号可访问的代码仓库。", "List repositories accessible to the signed-in account."), inputSchema: {}, annotations: { readOnlyHint: true } },
            { name: "list_merge_requests", toolName: "codeforge_list_merge_requests", enabled: true, description: L("按状态查看仓库的合并请求与评审意见。", "Inspect open merge requests and review comments."), inputSchema: {}, annotations: { readOnlyHint: true } },
            { name: "create_merge_request", toolName: "codeforge_create_merge_request", enabled: true, description: L("为指定分支创建新的合并请求。", "Create a new merge request for a branch."), inputSchema: {}, annotations: { readOnlyHint: false } },
            { name: "trigger_pipeline", toolName: "codeforge_trigger_pipeline", enabled: true, description: L("在目标分支触发一次持续集成流水线。", "Trigger a CI pipeline run on the target branch."), inputSchema: {}, annotations: { readOnlyHint: false } },
          ],
        },
      ],
    };
    pluginViews.push(codeforgePlugin, email, vault);
  } else if (isProviderScene) {
    if (scene === "provider-install-progress") {
      pluginViews.push(github, vault);
    } else if (scene === "provider-install-done") {
      pluginViews.push(copilotPlugin, github, vault);
    } else if (scene === "provider-login-paste" || scene === "provider-login-cli") {
      pluginViews.push(copilotPlugin, zcodePlugin, chatgptPlugin, agyPlugin, github, vault);
    } else {
      pluginViews.push(copilotPlugin, zcodePlugin, github, vault);
    }
  } else {
    pluginViews.push(github, gmail, email, vault, bitwarden, custom);
    if (scene !== "plugin-demo") {
      pluginSources[0]!.updatedAt = new Date(Date.now() - 18 * 60_000).toISOString();
      pluginSources.push({
        id: "community",
        name: L("社区插件源", "Community source"),
        subtitle: L("Hob 社区整理的常用工具与应用", "Community-curated plugins and apps for Hob"),
        url: "https://github.com/hob-community/hob-plugins",
        updatedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      });
      const extraPlugins: import("../../shared/types.ts").PluginCatalogView["plugins"] = [
        { id: "bitwarden", version: "2.0.3", manifest: bitwarden.manifest, installed: false },
        { id: "cloudflare", version: "1.1.0", manifest: { name: "Cloudflare", description: L("管理 DNS 解析、Workers 与 Pages 部署记录，查看站点流量与证书状态。", "Manage DNS records, Workers, and Pages deployments, and inspect traffic and certificates."), mockIcon: cloudflareIcon, extensions: { "com.hob.plugins": { publisher: "Cloudflare", categories: ["development"] } } }, installed: false },
        { id: "copilot", version: "1.0.1", hasProviders: true, manifest: { name: "copilot", displayName: "GitHub Copilot", description: L("使用 GitHub Copilot 订阅接入主流推理与编程模型，支持多账号与额度查询。", "Use your GitHub Copilot subscription for chat and coding models with quota tracking."), mockIcon: copilotIcon, extensions: { "com.hob.plugins": { publisher: "magpie-community", categories: ["providers", "development"], unofficial: true, reviewedVersion: "1.0.1", permissions: ["network", "bun_runtime"], providers: [{ package: "@magpie-community/copilot-auth", version: "1.0.1" }] } } }, installed: false },
        { id: "chatgpt", version: "1.0.1", hasProviders: true, manifest: { name: "chatgpt", displayName: "ChatGPT", description: L("接入 ChatGPT 订阅模型。", "Connect models included in your ChatGPT subscription."), mockIcon: chatgptIcon, extensions: { "com.hob.plugins": { publisher: "magpie-community", categories: ["providers"], unofficial: true, reviewedVersion: "4.4.0", permissions: ["network", "bun_runtime"], providers: [{ package: "opencode-openai-codex-auth", version: "4.4.0" }] } } }, installed: false },
        { id: "zcode", version: "1.0.1", hasProviders: true, manifest: { name: "zcode", displayName: "ZCode", description: L("接入智谱 GLM 编程套餐与团队席位，支持网页登录与额度查询。", "Connect GLM coding plans and team seats with web sign-in and quota tracking."), mockIcon: zcodeIcon, extensions: { "com.hob.plugins": { publisher: "magpie-community", categories: ["providers"], unofficial: true, reviewedVersion: "0.1.69", permissions: ["network", "bun_runtime"], providers: [{ package: "@magpie-community/opencode-zcode-auth", version: "0.1.69" }] } } }, installed: false },
        { id: "agy-cli", version: "1.0.1", source: "community", sourceName: L("社区插件源", "Community source"), hasProviders: true, manifest: { name: "agy-cli", displayName: "Antigravity", description: L("通过本机命令行接入 Antigravity 模型与多档思考配置。", "Connect Antigravity models and thinking levels through the local CLI."), mockIcon: agyCliIcon, extensions: { "com.hob.plugins": { publisher: "magpie-community", categories: ["providers"], unofficial: true, reviewedVersion: "0.1.115", permissions: ["network", "subprocess", "local_credentials", "bun_runtime"], providers: [{ package: "@magpie-community/opencode-agy-cli-auth", version: "0.1.115" }] } } }, installed: false },
        { id: "slack", version: "1.3.0", manifest: { name: "Slack", description: L("读取频道消息、搜索历史讨论，并在确认后发送通知到指定频道。", "Read channel threads, search past discussions, and post updates after confirmation."), extensions: { "com.hob.plugins": { publisher: "Slack", categories: ["communication"] } } }, installed: false },
        { id: "telegram-bot", version: "1.0.4", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Telegram", description: L("转发群组摘要和定时提醒。", "Forward group digests and scheduled alerts."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["communication"] } } }, installed: false },
        { id: "discord-bridge", version: "1.1.2", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Discord", description: L("查看服务器频道动态、整理社区反馈并回复公告帖。", "Monitor server channels, summarize community feedback, and reply to announcements."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["communication"] } } }, installed: false },
        { id: "notion", version: "1.4.0", manifest: { name: "Notion", description: L("检索工作区页面、查询数据库条目，并按模板创建项目周报和会议纪要。", "Search workspace pages, query databases, and draft meeting notes from templates."), extensions: { "com.hob.plugins": { publisher: "Notion", categories: ["productivity"] } } }, installed: false },
        { id: "linear", version: "1.2.1", manifest: { name: "Linear", description: L("查看迭代进度、筛选缺陷单，并创建或更新任务状态。", "Inspect sprint progress, filter bug reports, and create or update issues."), extensions: { "com.hob.plugins": { publisher: "Linear", categories: ["development", "productivity"] } } }, installed: false },
        { id: "jira", version: "1.0.8", manifest: { name: "Jira", description: L("查询项目工单和看板列，汇总每周延期事项。", "Query project tickets and board columns and summarize overdue items."), extensions: { "com.hob.plugins": { publisher: "Atlassian", categories: ["development", "productivity"] } } }, installed: false },
        { id: "gitlab", version: "1.1.0", manifest: { name: "GitLab", description: L("检查合并请求、流水线状态与发布标签，支持自托管实例。", "Inspect merge requests, CI pipelines, and release tags on self-hosted instances."), extensions: { "com.hob.plugins": { publisher: "GitLab", categories: ["development"] } } }, installed: false },
        { id: "sentry", version: "1.0.5", manifest: { name: "Sentry", description: L("拉取线上报错堆栈、受影响用户数与最近发布关联。", "Pull production stack traces, affected user counts, and recent release links."), extensions: { "com.hob.plugins": { publisher: "Sentry", categories: ["development", "data"] } } }, installed: false },
        { id: "postgres", version: "1.2.0", manifest: { name: "PostgreSQL", description: L("以只读方式查看表结构并执行统计查询，辅助定位数据异常。", "Inspect schemas and run read-only analytical queries to diagnose data anomalies."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["data", "development"] } } }, installed: false },
        { id: "bigquery", version: "1.0.2", manifest: { name: "BigQuery", description: L("查询分析数据集并导出汇总结果。", "Query analytics datasets and export summary tables."), extensions: { "com.hob.plugins": { publisher: "Google", categories: ["data"] } } }, installed: false },
        { id: "duckdb-local", version: "0.9.4", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "DuckDB", description: L("直接对本地 CSV 和 Parquet 文件做聚合分析，无需搭建数据库服务。", "Run SQL aggregations directly over local CSV and Parquet files with no server setup."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["data"] } } }, installed: false },
        { id: "brave-search", version: "1.1.0", manifest: { name: "Brave Search", description: L("实时检索网页和新闻摘要，补充公开文档与最新动态。", "Search web pages and news summaries for up-to-date public documentation."), extensions: { "com.hob.plugins": { publisher: "Brave", categories: ["search"] } } }, installed: false },
        { id: "arxiv-reader", version: "1.0.0", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "arXiv", description: L("按主题和作者检索预印本论文，提取摘要与引用信息。", "Search preprints by topic or author and extract abstracts and citations."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["search", "data"] } } }, installed: false },
        { id: "figma", version: "1.2.3", manifest: { name: "Figma", description: L("读取设计稿节点、组件标注与设计变量，方便前端核对间距与配色。", "Inspect design frames, component specs, and tokens for front-end handoff."), extensions: { "com.hob.plugins": { publisher: "Figma", categories: ["design"] } } }, installed: false },
        { id: "svg-craft", version: "1.0.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "SVG 优化器", description: L("清理多余路径与元数据，压缩图标和插画体积。", "Strip redundant paths and metadata to shrink icons and vector artwork."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["design"] } } }, installed: false },
        { id: "podcast-notes", version: "1.0.3", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: L("播客笔记", "Podcast Notes"), description: L("拉取订阅节目的单集列表与章节时间戳，整理收听要点。", "Fetch subscribed podcast episodes with chapter timestamps and key takeaways."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["media"] } } }, installed: false },
        { id: "youtube-transcript", version: "1.1.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "YouTube 字幕", description: L("获取公开视频的字幕文稿与章节分段，快速提炼重点。", "Fetch public video transcripts and chapters to summarize long talks."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["media", "search"] } } }, installed: false },
        { id: "stripe", version: "1.0.6", manifest: { name: "Stripe", description: L("查看订单收入、订阅续费与退款记录，生成月度对账摘要。", "Review revenue, subscription renewals, and refunds to prepare monthly summaries."), extensions: { "com.hob.plugins": { publisher: "Stripe", categories: ["finance"] } } }, installed: false },
        { id: "exchange-rates", version: "1.0.0", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: L("汇率换算", "Exchange Rates"), description: L("查询多币种实时与历史汇率，辅助报销与跨境账单核对。", "Look up live and historical currency rates for expense reports and invoices."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["finance"] } } }, installed: false },
        { id: "home-assistant", version: "1.3.1", manifest: { name: "Home Assistant", description: L("读取家中传感器状态、电耗统计与自动化场景，并按规则执行控制。", "Read home sensors, energy stats, and scenes, and trigger actions by rule."), extensions: { "com.hob.plugins": { publisher: "Home Assistant", categories: ["home"] } } }, installed: false },
        { id: "weather-desk", version: "1.0.2", manifest: { name: L("气象预报", "Weather Forecast"), description: L("获取未来 7 天逐小时天气、降水概率与空气质量。", "Fetch hourly 7-day forecasts, precipitation chances, and air quality."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["home", "other"] } } }, installed: false },
        { id: "vercel", version: "1.2.0", manifest: { name: "Vercel", description: L("查看前端项目部署记录、预览链接与构建日志。", "Inspect project deployments, preview URLs, and build logs."), extensions: { "com.hob.plugins": { publisher: "Vercel", categories: ["development"] } } }, installed: false },
        { id: "docker-local", version: "1.0.4", manifest: { name: "Docker", description: L("列出本机容器状态、资源占用和最近日志，协助排查服务异常。", "List local containers, resource usage, and recent logs for troubleshooting."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["development"] } } }, installed: false },
        { id: "kubernetes-ro", version: "1.1.0", manifest: { name: "Kubernetes", description: L("只读查看集群节点、Pod 状态、事件和滚动发布进度。", "Read-only inspection of cluster nodes, pods, events, and rollout status."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["development"] } } }, installed: false },
        { id: "datadog", version: "1.0.3", manifest: { name: "Datadog", description: L("查询服务监控指标、告警历史与链路追踪摘要。", "Query service metrics, alert history, and distributed trace summaries."), extensions: { "com.hob.plugins": { publisher: "Datadog", categories: ["development", "data"] } } }, installed: false },
        { id: "grafana", version: "1.0.7", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Grafana", description: L("按面板拉取时序图表快照与告警规则状态。", "Fetch time-series panel snapshots and alert rule states."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["data", "development"] } } }, installed: false },
        { id: "clickhouse", version: "1.0.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "ClickHouse", description: L("执行只读分析查询，统计日志规模与慢查询排行。", "Run read-only analytical queries and inspect slow query stats."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["data"] } } }, installed: false },
        { id: "redis-inspect", version: "0.9.5", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Redis", description: L("查看键空间分布、内存占用与慢日志。", "Inspect keyspace distribution, memory usage, and slow logs."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["data", "development"] } } }, installed: false },
        { id: "airtable", version: "1.1.2", manifest: { name: "Airtable", description: L("读取与筛选多维表格视图，按确认规则补充新记录。", "Read and filter base views and append records after confirmation."), extensions: { "com.hob.plugins": { publisher: "Airtable", categories: ["productivity", "data"] } } }, installed: false },
        { id: "todoist", version: "1.0.9", manifest: { name: "Todoist", description: L("查看今日待办、项目清单与逾期任务，协助安排优先级。", "Review today's tasks, project lists, and overdue items."), extensions: { "com.hob.plugins": { publisher: "Doist", categories: ["productivity"] } } }, installed: false },
        { id: "obsidian-vault", version: "1.2.0", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Obsidian", description: L("按标签和双向链接检索本地 Markdown 笔记库。", "Search local Markdown vaults by tags and backlinks."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["productivity", "search"] } } }, installed: false },
        { id: "google-drive", version: "1.3.0", manifest: { name: "Google Drive", description: L("搜索云端文档、读取共享表格内容并汇总评论。", "Search cloud files, read shared sheets, and summarize comments."), extensions: { "com.hob.plugins": { publisher: "Google", categories: ["productivity"] } } }, installed: false },
        { id: "dropbox-files", version: "1.0.0", manifest: { name: "Dropbox", description: L("浏览同步目录与最近改动文件，生成共享摘要。", "Browse synced folders and recent file updates."), extensions: { "com.hob.plugins": { publisher: "Dropbox", categories: ["productivity"] } } }, installed: false },
        { id: "zoom-meetings", version: "1.0.6", manifest: { name: "Zoom", description: L("查询会议日程、录屏链接与会后纪要草稿。", "Look up scheduled meetings, recordings, and summary drafts."), extensions: { "com.hob.plugins": { publisher: "Zoom", categories: ["communication"] } } }, installed: false },
        { id: "teams-chat", version: "1.0.2", manifest: { name: "Microsoft Teams", description: L("查看团队频道消息与未读提及，整理每日沟通要点。", "Read team channel messages and unread mentions to prepare daily digests."), extensions: { "com.hob.plugins": { publisher: "Microsoft", categories: ["communication"] } } }, installed: false },
        { id: "feishu-docs", version: "1.1.4", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: L("飞书文档", "Feishu Docs"), description: L("读取知识空间文档与多维表格，汇总项目周报。", "Read wiki documents and bitables for weekly project summaries."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["communication", "productivity"] } } }, installed: false },
        { id: "exa-search", version: "1.0.5", manifest: { name: "Exa Search", description: L("面向技术文档与论文的语义网页检索。", "Semantic web search tailored for technical documentation and research."), extensions: { "com.hob.plugins": { publisher: "Exa", categories: ["search"] } } }, installed: false },
        { id: "wikipedia", version: "1.0.0", manifest: { name: L("维基百科", "Wikipedia"), description: L("快速检索多语种词条摘要与参考条目。", "Look up multilingual article summaries and references."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["search"] } } }, installed: false },
        { id: "hackernews", version: "1.0.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Hacker News", description: L("拉取热门榜单、按关键词检索讨论帖并归纳高赞评论。", "Fetch front-page stories, search discussions, and summarize top threads."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["search", "media"] } } }, installed: false },
        { id: "canva-assets", version: "1.0.0", manifest: { name: "Canva", description: L("查找团队品牌素材与模板尺寸，导出预览图。", "Browse team brand assets and templates and export previews."), extensions: { "com.hob.plugins": { publisher: "Canva", categories: ["design"] } } }, installed: false },
        { id: "lottie-check", version: "0.9.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Lottie 检查器", description: L("检查动效 JSON 帧率、图层体积与兼容性问题。", "Inspect Lottie JSON frame rates, layer sizes, and compatibility warnings."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["design", "media"] } } }, installed: false },
        { id: "spotify-dj", version: "1.0.2", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: "Spotify", description: L("查看最近播放歌单、按心情整理曲目列表。", "Inspect recently played playlists and organize tracks by mood."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["media"] } } }, installed: false },
        { id: "unsplash-stock", version: "1.0.0", manifest: { name: "Unsplash", description: L("按主题检索可商用配图并附带署名信息。", "Search royalty-free photography by topic with attribution details."), extensions: { "com.hob.plugins": { publisher: "Unsplash", categories: ["media", "design"] } } }, installed: false },
        { id: "invoice-parser", version: "1.0.3", manifest: { name: L("发票核对", "Invoice Checker"), description: L("提取 PDF 电子发票抬头、税号与金额，导出报销明细。", "Extract titles, tax IDs, and totals from PDF invoices for expense sheets."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["finance", "productivity"] } } }, installed: false },
        { id: "budget-sync", version: "1.0.0", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: L("预算同步", "Budget Sync"), description: L("汇总银行账单 CSV 与分类预算，标记异常大额支出。", "Consolidate bank CSV statements against category budgets and flag spikes."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["finance"] } } }, installed: false },
        { id: "smart-energy", version: "1.0.1", source: "community", sourceName: L("社区插件源", "Community source"), manifest: { name: L("用电监测", "Energy Monitor"), description: L("读取智能插座功率曲线，统计峰谷电费占比。", "Read smart-plug power curves and break down peak/off-peak electricity cost."), extensions: { "com.hob.plugins": { publisher: "Community", categories: ["home", "data"] } } }, installed: false },
        { id: "parcel-track", version: "1.0.0", manifest: { name: L("快递追踪", "Parcel Tracker"), description: L("查询国内外快递物流节点，异常停滞时主动提醒。", "Track domestic and international parcel milestones and alert on stalls."), extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["home", "other"] } } }, installed: false },
      ];
      pluginCatalog.push(...extraPlugins);
      pluginAppsCatalog.push(
        {
          id: "focus-timer",
          version: "1.2.0",
          source: "official",
          sourceName: "Hob 官方",
          official: true,
          installedAssistants: [],
          manifest: { id: "focus-timer", version: "1.2.0", name: L("番茄专注", "Focus Timer"), description: L("带网页的专注计时器，记录每日完成时段并生成每周专注曲线。", "Web focus timer that tracks daily sessions and charts weekly focus trends."), run: "node server.mjs", web: true, autostart: true, license: "MIT" },
        },
        {
          id: "expense-ledger",
          version: "1.0.4",
          source: "official",
          sourceName: "Hob 官方",
          official: true,
          installedAssistants: ["hob"],
          manifest: { id: "expense-ledger", version: "1.0.4", name: L("日常账本", "Expense Ledger"), description: L("轻量记账面板，支持分类预算提醒和月底导出表格。", "Lightweight expense tracker with category budgets and monthly CSV exports."), run: "node server.mjs", web: true, autostart: true, license: "MIT" },
        },
        {
          id: "rss-digest",
          version: "0.9.2",
          source: "official",
          sourceName: "Hob 官方",
          official: true,
          installedAssistants: [],
          manifest: { id: "rss-digest", version: "0.9.2", name: L("订阅聚合", "RSS Digest"), description: L("后台定时拉取 RSS 源并去重，新文章汇总后推送到对话。", "Fetches and deduplicates RSS feeds in the background and sends summaries."), run: "node worker.mjs", web: false, autostart: true, license: "MIT" },
        },
        {
          id: "uptime-watch",
          version: "1.1.0",
          source: "official",
          sourceName: "Hob 官方",
          official: true,
          installedAssistants: [],
          manifest: {
            id: "uptime-watch",
            version: "1.1.0",
            name: L("站点巡检", "Uptime Watch"),
            description: L("周期探测接口可用性与证书到期日，异常时立刻转交助手排查。", "Monitors endpoint availability and TLS expiry, handing off outages immediately."),
            run: "node server.mjs",
            web: true,
            autostart: true,
            license: "Apache-2.0",
            config: {
              TARGET_URLS: { type: "string", title: L("巡检地址", "Target URLs"), description: L("多个接口用逗号分隔", "Comma-separated endpoint URLs"), required: true },
              API_TOKEN: { type: "string", title: L("探测令牌", "Probe token"), description: L("用于访问受保护健康检查接口的 Bearer 令牌", "Bearer token for protected health endpoints"), required: true, sensitive: true },
              CHECK_INTERVAL: { type: "number", title: L("巡检间隔（秒）", "Interval (sec)"), description: L("两次探测之间的等待秒数", "Seconds between probe runs"), default: 60, min: 10, max: 3600 },
              NOTIFY_LEVEL: { type: "string", title: L("告警级别", "Alert level"), options: ["all", "errors-only", "silent"], default: "errors-only" },
              VERIFY_TLS: { type: "boolean", title: L("校验 TLS 证书", "Verify TLS certificate"), description: L("开启后会在证书临近过期时提前提醒", "Warn before certificates expire"), default: true },
            },
          },
        },
        {
          id: "oncall-roster",
          version: "1.0.1",
          source: "community",
          sourceName: L("社区插件源", "Community source"),
          official: false,
          installedAssistants: [],
          manifest: {
            id: "oncall-roster",
            version: "1.0.1",
            name: L("值班排班表", "On-call Roster"),
            description: L("团队轮值日历与交接清单，支持一键换班和临近提醒。", "Team rotation calendar and handoff checklist with quick shift swaps."),
            run: "node server.mjs",
            web: true,
            autostart: false,
            license: "MIT",
            config: {
              ROTATION_DAYS: { type: "number", title: L("轮值周期（天）", "Rotation days"), default: 7, min: 1, max: 30 },
              SHIFT_START_HOUR: { type: "number", title: L("交班时间（小时）", "Shift start hour"), default: 9, min: 0, max: 23 },
            },
          },
        },
        {
          id: "pantry-inventory",
          version: "0.8.5",
          source: "community",
          sourceName: L("社区插件源", "Community source"),
          official: false,
          installedAssistants: [],
          manifest: { id: "pantry-inventory", version: "0.8.5", name: L("家庭物资清单", "Home Inventory"), description: L("记录常备耗材数量与保质期，临期或低库存时提醒补货。", "Tracks household supplies and expiry dates with low-stock reminders."), run: "node server.mjs", web: true, autostart: false, license: "MIT" },
        },
        {
          id: "release-board",
          version: "1.0.0",
          source: "official",
          sourceName: "Hob 官方",
          official: true,
          installedAssistants: [],
          manifest: { id: "release-board", version: "1.0.0", name: L("发布日历", "Release Calendar"), description: L("按版本汇总待发变更、检查项完成度与上线窗口。", "Tracks upcoming releases, readiness checklists, and rollout windows."), run: "node server.mjs", web: true, autostart: true, license: "MIT" },
        },
        {
          id: "reading-queue",
          version: "0.9.0",
          source: "community",
          sourceName: L("社区插件源", "Community source"),
          official: false,
          installedAssistants: [],
          manifest: { id: "reading-queue", version: "0.9.0", name: L("稍后阅读", "Reading Queue"), description: L("收藏长文链接并离线保存正文，按阅读时长排每日清单。", "Saves long-form articles offline and organizes daily reading queues."), run: "node server.mjs", web: true, autostart: false, license: "MIT" },
        },
      );
    }
  }
  // 297：本地装的头像系列插件（画廊里有它的「森林小队」，插件详情里列出来）
  if (scene.startsWith("avatar-")) {
    pluginViews.push({
      plugin: { id: "forest-pack", version: "1.0.0", source: "local", sourceName: "本地安装", enabled: true, tools: {}, config: {} },
      manifest: { name: "forest-pack", displayName: "森林头像包", version: "1.0.0", description: "一套像素动物头像：狮子、猫、猫头鹰、狐狸、兔子、熊。只带数据，装上以后在 设置 → 外观 的画廊里。", extensions: { "com.hob.plugins": { avatarSeries: [{ path: "avatars/forest/series.json" }] } } },
      config: {},
      missing: [],
      services: [],
      avatarSeries: [{ id: "forest-pack/forest", name: "森林小队", errors: [] }],
    });
  }
  const mockPluginProviderSummaries: import("../../shared/types.ts").PluginProviderSummary[] = isProviderScene
    ? [
        { id: "plugin-copilot", pluginId: "copilot", pluginName: "Copilot", providerId: "github-copilot", name: "Copilot", enabled: true, loggedIn: true, activeAccount: "lin@example.com", modelCount: 6 },
        { id: "plugin-zen-free", pluginId: "zen-free", pluginName: "Zen Free", providerId: "zen-free", name: "Zen Free", enabled: true, loggedIn: true, activeAccount: "public", modelCount: 4 },
        { id: "plugin-zcode", pluginId: "zcode", pluginName: "ZCode", providerId: "zcode", name: "ZCode", enabled: true, loggedIn: true, activeAccount: "lin@example.com", modelCount: 3 },
        { id: "plugin-chatgpt", pluginId: "chatgpt", pluginName: "ChatGPT 订阅", providerId: "openai-codex", name: "ChatGPT 订阅", enabled: true, loggedIn: false, modelCount: 5, error: "需要重新登录" },
      ]
    : [];
  const mockPluginModels: import("../../shared/types.ts").ModelInfo[] = isProviderScene
    ? [
        { ref: "anthropic/claude-sonnet-4-5", provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"], input: ["text", "image"], contextWindow: 200_000, maxTokens: 16_384, cost: { input: 3, output: 15 } },
        { ref: "plugin-copilot/gpt-4.1", provider: "plugin-copilot", id: "gpt-4.1", name: "GPT-4.1", reasoning: false, thinkingLevels: ["off"], input: ["text", "image"], contextWindow: 128_000, maxTokens: 16_384, cost: { input: 0, output: 0 } },
        { ref: "plugin-copilot/o3-mini", provider: "plugin-copilot", id: "o3-mini", name: "o3-mini", reasoning: true, thinkingLevels: ["low", "medium", "high"], input: ["text"], contextWindow: 200_000, maxTokens: 32_768, cost: { input: 0, output: 0 } },
        { ref: "plugin-chatgpt/gpt-5.2-codex", provider: "plugin-chatgpt", id: "gpt-5.2-codex", name: "GPT-5.2 Codex", reasoning: true, thinkingLevels: ["low", "medium", "high"], input: ["text", "image"], contextWindow: 200_000, maxTokens: 32_768, cost: { input: 0, output: 0 } },
        { ref: "plugin-zcode/glm-4.7", provider: "plugin-zcode", id: "glm-4.7", name: "GLM-4.7", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"], input: ["text"], contextWindow: 128_000, maxTokens: 8_192, cost: { input: 0, output: 0 } },
        { ref: "plugin-zen-free/qwen3-coder-free", provider: "plugin-zen-free", id: "qwen3-coder-free", name: "Qwen3 Coder Free", reasoning: false, thinkingLevels: ["off"], input: ["text"], contextWindow: 128_000, maxTokens: 8_192, cost: { input: 0, output: 0 } },
      ]
    : [];
  if (isProviderScene) {
    db.settings.settings.providers = [db.settings.settings.providers[0]!];
    db.settings.settings.models = {
      ...db.settings.settings.models,
      conversation: { ref: "anthropic/claude-sonnet-4-5", thinking: "medium" },
      work: { ref: "plugin-copilot/gpt-4.1", thinking: "off" },
      suggest: { ref: "plugin-zen-free/qwen3-coder-free", thinking: "off" },
      background: {
        assist: { ref: "plugin-zen-free/qwen3-coder-free", thinking: "off" },
      },
      roster: [
        { ref: "anthropic/claude-sonnet-4-5", note: "", scores: { smart: 85, cost: 55, speed: 70 }, scoresConfirmed: true, thinking: "medium" },
        { ref: "plugin-copilot/gpt-4.1", note: "", scores: { smart: 80, cost: 10, speed: 80 }, scoresConfirmed: true, thinking: "off" },
        { ref: "plugin-copilot/o3-mini", note: "", scores: { smart: 85, cost: 15, speed: 65 }, scoresConfirmed: true, thinking: "medium" },
        { ref: "plugin-chatgpt/gpt-5.2-codex", note: "", scores: { smart: 90, cost: 10, speed: 70 }, scoresConfirmed: true, thinking: "high" },
        { ref: "plugin-zcode/glm-4.7", note: "", scores: { smart: 80, cost: 15, speed: 75 }, scoresConfirmed: true, thinking: "medium" },
        { ref: "plugin-zen-free/qwen3-coder-free", note: "", scores: { smart: 70, cost: 0, speed: 85 }, scoresConfirmed: true, thinking: "off" },
      ],
    };
  }
  const mockProfileFields = (p: PluginView, profile: NonNullable<PluginView["profiles"]>[number]) => profile.config;
  const mockProfileMissing = (profile: NonNullable<PluginView["profiles"]>[number]) => profile.missing;

  const groupRules: Record<string, Rule[]> = {};
  const groupRuleOverrides: Record<string, RuleOverrides> = {};
  const ruleOverridesOf = (id: string): RuleOverrides => (groupRuleOverrides[id] ??= { own: [], changed: {}, hidden: {} });
  const assistantRuleOverrides: Record<string, RuleOverrides> = {};
  const assistantRuleOverridesOf = (aid: string, tid: string): RuleOverrides => (assistantRuleOverrides[`${aid}@${tid}`] ??= { own: [], changed: {}, hidden: {} });
  if (scene.startsWith("assistant-topics")) {
    db.rules.planner = [
      { id: "pl-r1", text: L("预约或付款前先问我确认", "Ask before booking or paying"), changedAt: at(10, 9) },
      { id: "pl-r2", text: L("对比报价时保留原始链接，方便核对", "Keep original quote links when comparing"), changedAt: at(10, 9) },
      { id: "pl-r3", text: L("中间草稿直接写进工作目录，不用另存", "Write intermediate drafts straight into the workspace"), changedAt: at(10, 9) },
    ];
    assistantRuleOverrides["planner@tp-move"] = {
      own: [{ id: "tp-r1", text: L("搬家时间只约周六上午，其余时段先问我", "Only book Saturday morning slots; ask for other times"), changedAt: at(0, 9, 13) }],
      changed: { "pl-r2": { text: L("对比报价时附带楼层与拆装明细", "Include stair and disassembly fees in comparisons"), changedAt: at(0, 9, 13) } },
      hidden: { "pl-r3": at(0, 9, 13) },
    };
  }
  let extraMockModels: ModelsView["models"] = [];
  if (scene === "group-delegation" || scene === "group-delegation-dark") {
    const parent = db.groups.find((item) => item.id === "g-dev")!;
    const prevTopic: GroupSummary = {
      ...parent,
      id: "t-gd-spec",
      parentId: parent.id,
      name: L("需求梳理", "Scope review"),
      createdAt: at(1, 10, 0),
      createdBy: "po",
      busy: [],
      unread: 0,
      last: { at: at(0, 9, 25), speaker: "po", text: L("转到了话题「协议审查」", "Forwarded to topic “Agreement review”") },
    };
    const extTarget = db.assistants.find((item) => item.id === "house") ?? db.assistants[0]!;
    const activeTopic: GroupSummary = {
      ...parent,
      id: "t-gd-review",
      parentId: parent.id,
      name: L("协议审查", "Agreement review"),
      createdAt: at(1, 11, 0),
      createdBy: "po",
      busy: ["po"],
      unread: 0,
      last: { at: at(0, 9, 42), speaker: "po", text: L(`交给「${extTarget.name}」`, `Assigned to ${extTarget.name}`) },
    };
    db.groups.push(prevTopic, activeTopic);
    const dgRunning: Delegation = {
      id: "dg-gd-run",
      from: "po",
      to: extTarget.id,
      fromGroupId: activeTopic.id,
      text: L("请核对供应商数据留存与销毁条款，给出修改建议。", "Check the vendor data retention and deletion clauses and suggest edits."),
      createdAt: at(0, 9, 40),
      status: "running",
      jobIds: [],
    };
    const dgWaiting: Delegation = {
      id: "dg-gd-wait",
      from: "po",
      to: "server",
      fromGroupId: activeTopic.id,
      text: L("确认测试环境外网白名单是否覆盖回调域名。", "Confirm whether the staging egress allowlist covers the callback domain."),
      createdAt: at(0, 9, 42),
      status: "waiting",
      jobIds: [],
    };
    db.delegations[dgRunning.id] = dgRunning;
    db.delegations[dgWaiting.id] = dgWaiting;
    db.groupItems[prevTopic.id] = [
      { kind: "user", id: "gds-1", at: at(0, 9, 10), speaker: "user", text: L("这期新供应商接入要先梳理范围，也要把协议条款和环境白名单确认掉。", "For the new vendor onboarding, scope it out and also verify the agreement clauses and staging allowlist.") },
      { kind: "note", id: "gds-2", at: at(0, 9, 25), speaker: "po", icon: "info", text: L("转到了话题「协议审查」", "Forwarded to topic “Agreement review”"), targetGroupId: activeTopic.id },
    ];
    db.groupItems[parent.id] = [
      ...(db.groupItems[parent.id] ?? []),
      { kind: "note", id: "gdp-1", at: at(0, 9, 25), speaker: "po", icon: "info", text: L("话题「需求梳理」转到了话题「协议审查」", "Topic “Scope review” forwarded to topic “Agreement review”"), targetGroupId: activeTopic.id },
    ];
    db.groupItems[activeTopic.id] = [
      {
        kind: "user",
        id: "gdr-1",
        at: at(0, 9, 25),
        speaker: "user",
        text: L("请把新供应商的数据留存条款和回调白名单拆给对应的群外助手核查。", "Please delegate the vendor data retention clause and callback allowlist checks to the right external assistants."),
        forwardedFrom: { groupId: prevTopic.id, assistantId: "po" },
      },
      {
        kind: "assistant",
        id: "gdr-2",
        at: at(0, 9, 39),
        speaker: "po",
        text: L("这两项归群外助手负责，我已分别转交给对应助手，结果会自动回到这个话题。", "Those two belong to external assistants. I have delegated both and their results will come back to this topic."),
      },
      { kind: "delegation", id: "gdr-3", at: at(0, 9, 40), speaker: "po", delegationId: dgRunning.id },
      { kind: "delegation", id: "gdr-4", at: at(0, 9, 42), speaker: "po", delegationId: dgWaiting.id },
    ];
  }
  if (scene === "g-owns" || scene === "g-owns-dark") {
    const group = db.groups.find((item) => item.id === "g-dev")!;
    
    const topic: GroupSummary = { ...group, id: "g-owns-topic", parentId: group.id, name: "监听项目动态", busy: [], unread: 0 };
    db.groups.push(topic);
    db.groupItems[topic.id] = [];
    groupRules[group.id] = ["发布新版本前先在群里确认", "删除数据库表或归档记录前先问我"].map((text, i) => ({ id: `owns-rule-${i}`, text, changedAt: at(0, 9) }));
    db.assistantSkills[group.id] = ["问清要做什么", "代码审查", "发布前确认"].map((title, i) => ({ name: `team-${i}`, title, description: `团队${title}的做法`, path: `/mock/groups/${group.id}/skills/team-${i}/SKILL.md`, version: 1, createdAt: at(3, 9), updatedAt: at(1, 9), uses: 0, enabled: true }));
    for (let i = 0; i < 2; i++) db.routines.push({ id: `owns-routine-${i}`, assistantId: group.ownerId, groupId: i ? topic.id : group.id, name: i ? "监听项目动态" : "每日进度汇总", instruction: "检查进展并汇报", schedules: [i ? "*/15 * * * *" : "0 9 * * *"], active: true, createdAt: at(2, 9), runs: [{ at: at(0, 9), status: "handed" }] });
    (db.groupItems[group.id] ??= []).push({ id: "owns-routine-note", kind: "note", icon: "routine", speaker: group.ownerId, at: at(0, 9), text: "定时任务「监听项目动态」开始本次运行，检查到：\n问题一：登录异常\n问题二：保存失败\n问题三：加载缓慢\n问题四：显示错位\n问题五：链接失效\n问题六：通知延迟\n问题七：搜索错误" });
    const example = Object.values(db.jobs)[0]!;
    delete db.jobs["t-g-dev"];
    group.busy = ["dev"];
    for (let i = 0; i < 5; i++) { const id = `owns-job-${i}`; db.jobs[id] = { ...example, id, groupId: i % 2 ? topic.id : group.id, assistantId: i === 0 ? "dev" : group.members[i % group.members.length]!, title: ["整理资料", "确定实现方案", "完成开发", "跑测试", "确认发布准备"][i]!, status: i === 0 ? "running" : "done", createdAt: at(0, 9, i * 5), startedAt: at(0, 9, i * 5), endedAt: i === 0 ? undefined : at(0, 9, i * 5 + 4), durationMs: i === 0 ? undefined : 240000, activity: [] }; }
  }
  if (GIVEN) {
    const settings = db.settings.settings;
    settings.providers = [];
    settings.image = { source: "given" };
    settings.knowledge = { embedding: { source: "given", model: "demo" } };
    settings.search = defaultSearch();
    settings.models = { ...settings.models, roster: givenModels().map(({ ref }) => ({ ref: given(ref), note: "" })), conversation: { ref: NO_MODELS ? "" : given("faux/fast"), thinking: "off" }, work: { ref: given("faux/smart"), thinking: "high" } };
  }
  if (scene === "topic-panel") {
    const longClaude = "anthropic/claude-sonnet-4-6-20260901-enterprise-preview";
    const longCodex = "openai/gpt-5.3-codex-high-throughput-20261015";
    const longGemini = "google/gemini-3-pro-experimental-20261101";
    extraMockModels = [
      { ref: longClaude, provider: "anthropic", id: "claude-sonnet-4-6-20260901-enterprise-preview", name: "Claude Sonnet 4.6 · 20260901 Enterprise Preview", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"], input: ["text", "image"], contextWindow: 200_000, maxTokens: 8_192, cost: { input: 3, output: 15 } },
      { ref: longCodex, provider: "openai", id: "gpt-5.3-codex-high-throughput-20261015", name: "GPT-5.3 Codex High-Throughput (2026-10-15)", reasoning: true, thinkingLevels: ["off", "low", "medium", "high", "xhigh"], input: ["text", "image"], contextWindow: 256_000, maxTokens: 16_384, cost: { input: 5, output: 20 } },
      { ref: longGemini, provider: "google", id: "gemini-3-pro-experimental-20261101", name: "Gemini 3 Pro Experimental Build 2026-11-01", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"], input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 8_192, cost: { input: 2, output: 12 } },
    ];
    db.settings.settings.models = {
      ...db.settings.settings.models,
      conversation: { ref: longClaude, thinking: "medium" },
      work: { ref: longCodex, thinking: "high" },
      roster: [
        { ref: longClaude, note: "长文本与复杂评审", thinking: "medium" },
        { ref: longCodex, note: "工程实现与调试", thinking: "high" },
        { ref: longGemini, note: "长上下文检索", thinking: "high" },
      ],
    };
    const longLead = db.assistants.find((item) => item.id === "po")!;
    longLead.name = "产品需求分析与迭代统筹首席顾问";
    longLead.duty = "拆解复杂产品目标、协调多方进度并把关发布节奏";
    const longDev = db.assistants.find((item) => item.id === "dev")!;
    longDev.name = "全栈工程与自动化运维首席助手";
    longDev.duty = "负责前后端架构改造、测试覆盖与容器部署";
    const longQa = db.assistants.find((item) => item.id === "qa")!;
    longQa.name = "端到端质量保障与回归验证专员";
    longQa.duty = "编写自动化组件测试与跨端浏览器验收";
    longQa.models = { work: { ref: longGemini, thinking: "high" } };

    const parentGroup = db.groups.find((item) => item.id === "g-dev")!;
    parentGroup.members = ["po", "dev", "qa", "arch"];
    parentGroup.models = { default: { ref: longClaude, thinking: "medium" } };
    parentGroup.memberModels = { dev: { model: { ref: longGemini, thinking: "high" } } };
    parentGroup.replyMode = "owner";
    parentGroup.busy = ["qa"];

    const topicA: GroupSummary = {
      ...parentGroup,
      id: "t-p3-a",
      parentId: parentGroup.id,
      name: "订单导出性能优化与分页重构方案",
      replyMode: "all",
      overrides: {
        replyMode: "all",
        models: { default: { ref: longGemini, thinking: "high" } },
        memberModels: { po: { model: { ref: longClaude, thinking: "high" } } },
      },
      memberModels: {
        ...parentGroup.memberModels,
        po: { model: { ref: longClaude, thinking: "high" } },
      },
      busy: ["dev"],
      unread: 0,
    };
    const topicB: GroupSummary = {
      ...parentGroup,
      id: "t-p3-b",
      parentId: parentGroup.id,
      name: "夜间日志归档脚本排查",
      replyMode: "owner",
      overrides: {},
      busy: ["qa"],
      unread: 0,
    };
    db.groups.push(topicA, topicB);
    db.groupItems[topicA.id] = [
      { kind: "user", id: "p3-u1", at: at(0, 9, 10), text: "先把订单导出接口的分页慢查询定位清楚，再定改造方案。", speaker: "user" },
      { kind: "assistant", id: "p3-a1", at: at(0, 9, 11), text: "好，我让全栈工程与自动化运维首席助手跑一遍慢查询剖析，输出索引建议。", speaker: "po" },
    ];
    db.groupItems[topicB.id] = [
      { kind: "user", id: "p3-u2", at: at(0, 8, 30), text: "看看昨晚的日志归档为什么超时。", speaker: "user" },
    ];

    groupRules[parentGroup.id] = [
      { id: "p3-r1", text: "对外发布新版本或发公告前先问我", changedAt: at(2, 9) },
      { id: "p3-r2", text: "修改生产数据库索引前先给出备份方案并确认", changedAt: at(2, 9) },
      { id: "p3-r3", text: "日常排查直接运行只读诊断命令，不用每次问", changedAt: at(2, 9) },
    ];
    groupRuleOverrides[topicA.id] = {
      own: [{ id: "p3-own-1", text: "导出超过十万行数据时自动拆成异步任务", changedAt: at(0, 9) }],
      changed: { "p3-r2": { text: "修改索引前先在预发库压测验证，通过后再问我上线", changedAt: at(0, 9) } },
      hidden: { "p3-r3": at(0, 9) },
    };

    db.assistantSkills[parentGroup.id] = [
      { name: "sql-tuning", title: "慢查询定位流程", description: "先看执行计划再加联合索引", path: `/mock/groups/${parentGroup.id}/skills/sql-tuning/SKILL.md`, version: 1, createdAt: at(3, 9), updatedAt: at(1, 9), uses: 2, enabled: true },
      { name: "release-check", title: "发版前回归核对", description: "核对类型检查、单测与端到端验证", path: `/mock/groups/${parentGroup.id}/skills/release-check/SKILL.md`, version: 1, createdAt: at(3, 9), updatedAt: at(1, 9), uses: 1, enabled: true },
    ];

    db.routines.push(
      { id: "p3-rt-topicA", assistantId: parentGroup.ownerId, groupId: topicA.id, name: "导出慢查询巡检", instruction: "统计超过 2 秒的导出接口请求", schedules: ["0 9 * * *"], active: true, createdAt: at(1, 9), runs: [{ at: at(0, 9), status: "done" }] },
      { id: "p3-rt-topicB", assistantId: parentGroup.ownerId, groupId: topicB.id, name: "归档脚本超时告警", instruction: "检查夜间归档脚本耗时", schedules: ["*/30 * * * *"], active: true, createdAt: at(1, 9), runs: [{ at: at(0, 8), status: "done" }] },
    );

    const example = Object.values(db.jobs)[0]!;
    delete db.jobs["t-g-dev"];
    db.jobs["p3-job-a1"] = { ...example, id: "p3-job-a1", groupId: topicA.id, assistantId: "dev", title: "剖析导出 SQL 执行计划", status: "running", createdAt: at(0, 9, 12), startedAt: at(0, 9, 12), activity: [{ at: at(0, 9, 13), verb: "跑", text: "EXPLAIN ANALYZE SELECT * FROM orders" }] };
    db.jobs["p3-job-a2"] = { ...example, id: "p3-job-a2", groupId: topicA.id, assistantId: "po", title: "整理分批导出方案文档", status: "done", createdAt: at(0, 8, 50), startedAt: at(0, 8, 50), endedAt: at(0, 8, 55), durationMs: 300_000, activity: [] };
    db.jobs["p3-job-b1"] = { ...example, id: "p3-job-b1", groupId: topicB.id, assistantId: "qa", title: "复现夜间归档脚本卡顿", status: "running", createdAt: at(0, 8, 35), startedAt: at(0, 8, 35), activity: [] };
  }
  let globalRules: Rule[] = [
    ...[
      L("删除或覆盖文件、数据和备份之前，先问我。", "Ask me before deleting or overwriting files, data or backups."),
      L("对外发消息、发邮件、发布内容，或者付费、充值、改计费之前，先问我。", "Ask me before sending messages or emails, publishing content, or paying, topping up or changing billing."),
      L("停止或重启别人正在用的服务和设备之前，先问我。", "Ask me before stopping or restarting services or devices that others are using."),
      L("改网络、防火墙、登录方式这类可能让我连不上的设置之前，先问我。", "Ask me before changing network, firewall or sign-in settings that could cut off my access."),
      L("过去的记录是线索不是现状：动手前先核实实际状态。", "Past records are leads, not the current state: check the actual state before acting."),
      L("改配置、改数据前先留好退路（备份或记下原值）；改完用实际效果验证，不只看命令返回。", "Before changing configuration or data, keep a way back (a backup or the original values); afterwards, verify the actual effect, not just the command's output."),
      L("凭据（密码、密钥、令牌、Cookie）只在用的时候读取，不回显，不写进文件和报告，也不存起来。", "Read credentials (passwords, keys, tokens, cookies) only when you use them; don't echo them, write them into files or reports, or store them."),
    ].map((text, i) => ({ id: `global-${i}`, text, changedAt: i === 6 && !scene.startsWith("readme-") ? minsAgo(90) : at(10, 9) })),
  ];
  groupRules["g-dev"] ??= [
    { id: "dev-r1", text: L("合并到主分支并触发部署前先问我", "Ask before merging to main and triggering deployment"), changedAt: at(3, 9) },
    { id: "dev-r2", text: L("日常修小问题先跑单测和类型检查，全部通过后直接提交", "Run unit tests and typecheck before committing routine fixes directly"), changedAt: at(2, 9) },
    { id: "dev-r3", text: L("新增第三方依赖前先说明原因和替代方案", "Explain the reason and alternatives before adding a new dependency"), changedAt: minsAgo(45) },
  ];
  if (new URLSearchParams(globalThis.location?.search ?? "").has("citation")) (db.items.hob ??= []).push({ kind: "assistant", id: "mock-citation", at: new Date().toISOString(), text: "这里是资料里的结论：[工作记录.md](#k/k-2/0)。" });
  if (desktopMockMulti()) {
    for (const existing of Object.values(db.jobs)) {
      if (existing.assistantId === "hob" && !existing.groupId && existing.status === "running") {
        existing.status = "done";
        existing.endedAt = minsAgo(15);
      }
    }
    const multiRunJob: Job = {
      id: "job-multi-ephemeral",
      assistantId: "hob",
      title: "核查开源文档站演示页",
      instruction: "使用独立临时屏幕访问 https://docs.example.org/demo，检查导航、示例链接和移动端排版是否正常。",
      status: "running",
      createdAt: minsAgo(4),
      startedAt: minsAgo(4),
      stats: { reads: 2, commands: 3, edits: 0 },
      desktop: { mode: "ephemeral", screenId: "ep-task01", loginIsolation: "shared" },
      activity: [
        { at: minsAgo(4), verb: "读", text: "docs/checklist.md" },
        { at: minsAgo(3), verb: "跑", text: "浏览器 打开 https://docs.example.org/demo" },
        { at: minsAgo(1), verb: "搜", text: "broken links · mobile layout" },
      ],
    };
    const multiDoneEphemeralJob: Job = {
      id: "job-multi-done-ephemeral",
      assistantId: "hob",
      title: "验证公开文档站访客视角",
      instruction: "用独立登录的临时屏幕以未登录访客身份验证 https://docs.example.org/getting-started 页面展示。",
      status: "done",
      summary: "已完成未登录访客视角验证：文档首页、快速开始与 API 参考均可正常匿名访问，无登录跳转拦截。",
      createdAt: minsAgo(25),
      startedAt: minsAgo(25),
      endedAt: minsAgo(18),
      durationMs: 7 * 60_000,
      stats: { reads: 1, commands: 2, edits: 0 },
      desktop: { mode: "ephemeral", screenId: "ep-old99", loginIsolation: "isolated", destroyedAt: minsAgo(18) },
      activity: [
        { at: minsAgo(24), verb: "跑", text: "浏览器 打开 https://docs.example.org/getting-started" },
        { at: minsAgo(19), verb: "说", text: "访客视角核验完成" },
      ],
    };
    const multiNamedJob: Job = {
      id: "job-multi-named",
      assistantId: "hob",
      title: "更新项目演示后台配置",
      instruction: "在长期屏幕「项目演示后台」中核对演示站环境变量和构建状态。",
      status: "done",
      summary: "已核对演示后台配置，等待完成本次账号验证后同步最新预览版本。",
      createdAt: minsAgo(40),
      startedAt: minsAgo(40),
      endedAt: minsAgo(34),
      durationMs: 6 * 60_000,
      stats: { reads: 1, commands: 2, edits: 0 },
      desktop: { mode: "named", screenId: "sc-demo01", loginIsolation: "isolated" },
      activity: [
        { at: minsAgo(39), verb: "跑", text: "浏览器 打开 https://demo.example.org/admin" },
        { at: minsAgo(35), verb: "说", text: "演示后台配置检查完成" },
      ],
    };
    db.jobs[multiRunJob.id] = multiRunJob;
    db.jobs[multiDoneEphemeralJob.id] = multiDoneEphemeralJob;
    db.jobs[multiNamedJob.id] = multiNamedJob;
    const multiLoginApproval: Approval = {
      id: "ap-multi-login",
      assistantId: "hob",
      title: "需要登录：demo.example.org",
      detail: "该页面需要独立账号登录，完成后继续检查演示后台构建状态。",
      options: [{ key: "A", label: "已登录" }],
      recommended: "A",
      status: "pending",
      source: "router",
      createdAt: minsAgo(2),
      login: {
        site: "demo.example.org",
        reason: "登录 demo.example.org 的演示账号",
        screenId: "sc-demo01",
      },
    };
    db.approvals[multiLoginApproval.id] = multiLoginApproval;
    db.items.hob = [
      { kind: "user", id: "multi-u1", at: minsAgo(26), text: "先用访客视角核对公开文档站，再同时开一块临时屏检查演示页，并帮我查看项目演示后台的配置。" },
      { kind: "assistant", id: "multi-a1", at: minsAgo(25), text: "好的，我先用独立登录的临时屏幕完成访客视角检查，再把演示页核查放到单独的临时屏幕并行执行，后台核对留在「项目演示后台」长期屏幕里，互不干扰。" },
      { kind: "job", id: "multi-j-done", at: minsAgo(25), jobId: multiDoneEphemeralJob.id },
      { kind: "job", id: "multi-j-named", at: minsAgo(16), jobId: multiNamedJob.id },
      { kind: "job", id: "multi-j-run", at: minsAgo(4), jobId: multiRunJob.id },
      { kind: "question", id: "multi-q-login", at: minsAgo(2), approvalId: multiLoginApproval.id },
    ];
  }
  let collections: KnowledgeCollection[] = [{ id: "kc-1", name: L("工作资料", "Work docs"), createdAt: minsAgo(1000), count: 0 }, { id: "kc-2", name: L("灵感收藏", "Ideas"), createdAt: minsAgo(900), count: 0 }];
  let entries: KnowledgeEntry[] = [
    ["项目封面.png", "Project cover.png"],
    ["产品设计页面.html", "Product design page.html"],
    ["工作记录.md", "Work log.md"],
    ["数据汇总.csv", "Data summary.csv"],
    ["参考文档.pdf", "Reference doc.pdf"],
    ["插画.png", "Illustration.png"],
    ["会议纪要.md", "Meeting notes.md"],
    ["网站方案.html", "Website plan.html"],
    ["预算表.csv", "Budget.csv"],
    ["资料.txt", "Notes.txt"],
    ["附件.json", "Attachments.json"],
    ["录音.mp3", "Recording.mp3"],
  ].map(([zhName, enName], i) => {
    const name = L(zhName!, enName!);
    return {
    id: `k-${i}`, origin: i % 3 === 0 ? "chat" : i % 3 === 1 ? "output" : "upload", name,
    description: en ? `Project file · ${name}, notes on the design and progress so far.` : `项目资料 · ${name}，记录设计与工作进展。`, kind: name.endsWith(".png") ? "image" : name.endsWith(".html") ? "html" : name.endsWith(".csv") ? "csv" : name.endsWith(".pdf") ? "pdf" : name.endsWith(".json") ? "json" : name.endsWith(".mp3") ? "audio" : "markdown",
    path: `/mock/knowledge/${name}`, hash: `hash-${i}`, size: 2048 + i * 1000, createdAt: minsAgo(i < 6 ? i * 60 : 14 * 24 * 60 + i), updatedAt: minsAgo(i < 6 ? i * 60 : 14 * 24 * 60 + i),
    source: { assistantId: "hob", itemId: scene === "bubbles" || scene === "bubbles-dark" ? ["bubble-file", "bubble-page", "bubble-audio", "bubble-video", "bubble-job"][i % 5] : scene === "image" ? "image-done" : db.items.hob?.[0]?.id }, collections: i % 2 ? ["kc-1"] : ["kc-2"],
    };
  });
  const indexStates = ["queued", "indexing", "ready", "failed", "unsupported"] as const;
  entries.forEach((entry, i) => { entry.index = { state: indexStates[i % indexStates.length]!, ...(i % indexStates.length === 3 ? { error: "无法读取文件" } : {}) }; });
  if (scene === "readme-knowledge") {
    collections = [{ id: "kc-1", name: L("工作资料", "Work docs"), createdAt: minsAgo(1000), count: 0 }];
    const documents: { name: string; description: string; kind: KnowledgeEntry["kind"] }[] = [
      { name: "团队资料整理方案.html", description: "比较共享文档、知识库和文件夹的适用场景。", kind: "html" },
      { name: "周报进度表.csv", description: "汇总本周各项工作、负责人和进度。", kind: "csv" },
      { name: "团队活动封面.png", description: "团队活动通知使用的封面图片。", kind: "image" },
      { name: "项目会议纪要.md", description: "记录项目讨论的决定与后续安排。", kind: "markdown" },
      { name: "资料目录.md", description: "收录团队常用资料及其访问入口。", kind: "markdown" },
    ];
    entries = documents.map((doc, i) => ({
      ...doc, id: `readme-k-${i}`, origin: i === 2 ? "upload" : "output", path: `/mock/knowledge/${doc.name}`,
      hash: `readme-hash-${i}`, size: 2048 + i * 1000, createdAt: minsAgo(i * 60), updatedAt: minsAgo(i * 60),
      source: { assistantId: "hob" }, collections: ["kc-1"], index: { state: "ready", chunks: 1 },
    }));
  }
  const hob = db.assistants.find((a) => a.id === "hob");
  if (hob) hob.knowledge = ["kc-1"];
  if (scene.startsWith("assistant-topics")) {
    entries.unshift(
      {
        id: "k-tp-move-1",
        origin: "output",
        name: L("搬家团队报价对比.md", "moving-quotes.md"),
        description: L("三家搬家公司车型与报价明细", "Quotes and vehicle comparison for three movers"),
        kind: "markdown",
        path: "/mock/knowledge/搬家团队报价对比.md",
        hash: "hash-tp-move-1",
        size: 3840,
        createdAt: minsAgo(25),
        updatedAt: minsAgo(25),
        source: { assistantId: "planner", jobId: "t-tp-move-1", topicId: "tp-move" },
        collections: [],
      },
      {
        id: "k-tp-checkup-1",
        origin: "output",
        name: L("体检中心周末号源.csv", "weekend-checkup-slots.csv"),
        description: L("两家体检中心周六上午名额清单", "Saturday morning slot inventory"),
        kind: "csv",
        path: "/mock/knowledge/体检中心周末号源.csv",
        hash: "hash-tp-checkup-1",
        size: 2150,
        createdAt: minsAgo(15),
        updatedAt: minsAgo(15),
        source: { assistantId: "planner", jobId: "t-tp-checkup-1", topicId: "tp-checkup" },
        collections: [],
      },
    );
  }
  let embeddingKeyConfigured = false;
  let mockBackup: BackupView = {
    revision: 1,
    settings: {
      ...DEFAULT_BACKUP_SETTINGS,
      enabled: false,
      time: "04:00",
      encrypt: true,
      includeAssistantWork: false,
      includeJobWork: false,
      targetType: "local",
      local: { path: "" },
    },
    envOverrides: { target: false, path: false, password: false },
    secretsConfigured: {
      password: false,
      sshPassword: false,
      sshKey: false,
      s3AccessKey: false,
      s3SecretKey: false,
      webdavPassword: false,
    },
    status: {
      running: false,
      lastErrorAt: minsAgo(48 * 60),
      lastError: "未设置备份口令，无法开始加密备份。请先在「设置 → 备份」设置口令。",
    },
    workDirBytes: 42_500_000,
  };
  let mockBackupArchives: BackupArchiveInfo[] = [
    {
      name: "hob-backup-2026-05-15T04-00-00-000Z.tar.gz.enc",
      size: 18_420_000,
      createdAt: "2026-05-15T04:00:00.000Z",
      encrypted: true,
      preRestore: false,
    },
    {
      name: "hob-backup-2026-05-14T04-00-00-000Z.tar.gz.enc",
      size: 17_950_000,
      createdAt: "2026-05-14T04:00:00.000Z",
      encrypted: true,
      preRestore: false,
    },
  ];
  const listeners = new Set<(ev: HobEvent) => void>();
  const emit = (ev: HobEvent) => listeners.forEach((l) => l(ev));
  const channelMock = mockChannels({ db, emit, L, scene });
  const computerMock = mockComputers(emit, withComputers);
  const remotePreset = new URLSearchParams(globalThis.location?.search ?? "").get("remote") ?? "ready";
  const remoteDemoUrl = "https://hob-box.tail9a21.ts.net";
  let remoteState: RemoteAccessView = remotePreset === "on"
    ? { state: "ready", mode: "serve", url: remoteDemoUrl }
    : remotePreset === "funnel"
      ? { state: "ready", mode: "funnel", url: remoteDemoUrl }
      : remotePreset === "missing"
        ? { state: "missing", mode: "off" }
        : remotePreset === "offline"
          ? { state: "offline", mode: "off" }
          : remotePreset === "container"
            ? {
                state: "container",
                mode: "off",
                hostCommands: [
                  "tailscale serve --bg --https=443 http://127.0.0.1:30148",
                  "tailscale serve --bg --https=8443 http://127.0.0.1:30149",
                ],
              }
            : remotePreset === "denied"
              ? {
                  state: "ready",
                  mode: "off",
                  problem: {
                    text: L("当前系统用户没有权限修改 Tailscale 设置。", "The current system user doesn't have permission to change Tailscale settings."),
                    command: "sudo tailscale set --operator=alice",
                  },
                }
              : { state: "ready", mode: "off" };
  const assistant = (id: string) => db.assistants.find((a) => a.id === id);
  /** 把标志物写在头像上（演示）：自定义头像原地改，预设头像新建一个自定义头像再指过去。改了返回 true。 */
  const writeEmblem = (a: AssistantSummary, emblem: string | undefined, by: "user" | "model" = "user"): boolean => {
    const parsed = parseSprite(a.sprite);
    // 改的是 db 里那一份；共享登记表里的是克隆，只拿来查预设头像的画法
    const stored = db.faces.find((item) => item.id === parsed?.face);
    const preset = faceById(parsed?.face);
    if (!emblem) {
      if (!stored) return false;
      delete stored.emblem;
      delete stored.emblemBy;
      return true;
    }
    if (stored) {
      stored.emblem = emblem;
      stored.emblemBy = by;
      return true;
    }
    const id = `f-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
    const created: Face = { id, name: emblem, preset: false, emblem, emblemBy: by, ...(preset?.flame ? { flame: preset.flame } : {}), createdBy: a.id };
    db.faces = [...db.faces, created];
    a.sprite = `${id}:${parsed?.color ?? "orange"}`;
    return true;
  };
  /** 模拟模式里的记忆设置：没配 Lore 时缺省本地记忆。 */
  const keys = new Set<string>(["anthropic", "my-proxy"]);
  let desktop: DesktopView = { ...clone(DESKTOP_VIEWS[desktopMockScene()]), ...DESKTOP_STATES[new URLSearchParams(globalThis.location?.search ?? "").get("desktop_state") ?? ""] };
  if (desktopMockScene() !== "none" && !desktopMockUpdate()) {
    desktop = { ...desktop, version: "2.0.0", needsUpdate: false };
  }

  if (desktopMockMode() === "env" || desktopMockMode() === "legacy" || desktopMockMode() === "locale-only" || desktopMockMode() === "proxy-only") {
    desktop = {
      ...desktop,
      proxyPresets: clone(MOCK_ENV_PROXY_PRESETS),
      ...(desktopMockMode() === "env" && new URLSearchParams(globalThis.location?.search ?? "").get("default_proxy") !== "off"
        ? { defaultProxyPresetId: "jp-tokyo" }
        : {}),
    };
  } else {
    desktop = { ...desktop, proxyPresets: desktop.proxyPresets ?? [] };
  }
  let mockDesktopState: DesktopScreensView = clone(initialMockDesktopScreens());
  const mockDesktopFileEntry = (
    screenId: string,
    relPath: string,
    size: number,
    modifiedAt: string,
    incomplete?: boolean,
  ): DesktopScreenFileEntry => {
    const slash = relPath.lastIndexOf("/");
    const name = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    const dir = slash >= 0 ? relPath.slice(0, slash) : "";
    return {
      path: relPath,
      desktopPath: `/data/files/${screenId}/${relPath}`,
      name,
      dir,
      type: "file",
      size,
      modifiedAt,
      mtime: modifiedAt,
      ...(incomplete ? { incomplete: true } : {}),
    };
  };
  const mockDesktopFiles: Record<string, DesktopScreenFileEntry[]> = {
    hob: [
      mockDesktopFileEntry("hob", "downloads/release-notes.pdf", 1_482_240, minsAgo(12)),
      mockDesktopFileEntry("hob", "downloads/example-report.csv", 49_766, minsAgo(35)),
      mockDesktopFileEntry("hob", "downloads/demo-bundle.zip.crdownload", 19_293_798, minsAgo(1), true),
      mockDesktopFileEntry("hob", "inbox/contract-draft.docx", 221_184, minsAgo(18)),
      mockDesktopFileEntry("hob", "inbox/design-tokens.json", 14_540, minsAgo(64)),
    ],
    "sc-demo01": [
      mockDesktopFileEntry("sc-demo01", "downloads/release-notes.pdf", 1_482_240, minsAgo(6)),
      mockDesktopFileEntry("sc-demo01", "downloads/example-report.csv", 49_766, minsAgo(24)),
      mockDesktopFileEntry("sc-demo01", "downloads/dataset-export.tar.gz.crdownload", 13_421_772, minsAgo(1), true),
      mockDesktopFileEntry("sc-demo01", "inbox/contract-draft.docx", 221_184, minsAgo(10)),
      mockDesktopFileEntry("sc-demo01", "inbox/demo-banner.png", 393_216, minsAgo(42)),
    ],
    "ep-task01": [
      mockDesktopFileEntry("ep-task01", "downloads/site-audit-summary.csv", 33_178, minsAgo(2)),
      mockDesktopFileEntry("ep-task01", "inbox/docs-checklist.md", 6_963, minsAgo(3)),
    ],
  };
  const mockDesktopDownloadUrls = new Map<string, string>();
  const pickMockUploadName = (screenId: string, dir: string, rawName: string, conflict: "rename" | "overwrite" | "fail"): string => {
    const list = mockDesktopFiles[screenId] ?? [];
    const safeName = rawName.split(/[/\\]/).filter(Boolean).pop() || "file";
    const exists = (name: string) => list.some((entry) => entry.path === `${dir}/${name}`);
    if (!exists(safeName)) return safeName;
    if (conflict === "overwrite") return safeName;
    if (conflict === "fail") throw new ApiError(409, `目标文件已存在：${dir}/${safeName}`);
    const dot = safeName.lastIndexOf(".");
    const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot > 0 ? safeName.slice(dot) : "";
    for (let n = 2; n <= 999; n++) {
      const candidate = `${stem}-${n}${ext}`;
      if (!exists(candidate)) return candidate;
    }
    return `${stem}-${Date.now()}${ext}`;
  };
  const oauthStates = new Map<string, ProviderImportItem["oauth"]>();
  const mockImportPreviews = new Map<string, { revision: number; expiresAt: number }>();
  const providersView = (): ProvidersView => ({
    providers: db.settings.settings.providers.map((provider) => {
      const oauth = oauthStates.get(provider.id);
      return {
        ...provider,
        keyConfigured: keys.has(provider.id),
        ...(oauth ? { oauth: clone(oauth) } : {}),
      };
    }),
    ...(mockPluginProviderSummaries.length ? { pluginProviders: clone(mockPluginProviderSummaries) } : {}),
    ...(GIVEN ? { given: { name: sharedName() } } : {}),
    builtin: clone(MOCK_BUILTIN),
    settings: clone(db.settings),
    models: {
      ...Object.fromEntries(
        db.settings.settings.providers.map((provider) => [
          provider.id,
          mockThinking(provider, db.settings.settings.models.thinking),
        ]),
      ),
      ...(GIVEN ? { "hob-shared": givenModels().map(({ ref, id, name, reasoning, input, contextWindow }) => ({ ref: given(ref), id: `shared/${id}`, name, reasoning, input, contextWindow, levels: [], custom: false })) } : {}),
    },
  });
  const memory: MemoryConfig = {
    revision: db.settings.revision,
    provider: "local",
    providerExplicit: false,
    lorePlugin: "1.12.5",
    lore: { configured: false, baseUrl: null, source: "none", tokenConfigured: false },
    kioku: { configured: false, baseUrl: null, source: "none", deployed: false, keyConfigured: false },
    localMemory: { hasEntries: true, entryCount: 3, migratedCount: 0, remainingCount: 3 },
  };
  let kiokuDeviceSeq = 0;
  const kiokuDeviceFlows = new Map<string, { baseUrl: string; polls: number; cancelled: boolean; expiresAtMs: number }>();
  /** 模拟模式里已经订阅的设备：看图用的假设备。 */
  const devices: PushView["devices"] = [
    { endpoint: "https://push.example/mock-iphone", label: "iPhone", createdAt: new Date(Date.now() - 3 * 86400_000).toISOString() },
  ];
  const pushView = (): PushView => ({
    publicKey: "BOmockVapidPublicKeyForPreviewOnly",
    email: db.settings.settings.push.email,
    devices: clone(devices),
  });

  /** 模拟模式的任务过程：拿活动流拼一份，只为看界面。 */
  const stepsOf = (job: Job): JobStep[] => {
    const steps: JobStep[] = [];
    // 英文界面里工具行用英文动词，和真服务的工具名对得上
    const verb: Record<string, string> = en
      ? { "读": "read", "跑": "bash", "改": "edit", "说": "report", "搜": "search", "写": "write" }
      : { "读": "读", "跑": "跑", "改": "改", "说": "说", "搜": "搜", "写": "写" };
    job.activity.forEach((line, index) => {
      if (line.verb === "$") return;
      // 压缩提示只在「正在做」里出现，不算执行步骤（真后端从会话文件推导步骤，也不含它）
      if (line.text === "正在压缩上下文…" || line.text === "Compacting context…") return;
      // 「浏览器 打开 地址」是云桌面里开网页的动作，演成 browser_* 步骤（任务详情里有“看桌面”入口）
      const browser = line.text.match(/^(?:浏览器 打开|open) (\S+)/);
      const name = browser ? "browser_open" : line.verb === "读" ? "read" : line.verb === "跑" ? "bash" : line.verb === "改" ? "edit" : line.verb === "说" ? "report" : "ls";
      steps.push({
        id: `mock-${job.id}-${index}`,
        kind: "tool",
        at: line.at,
        name,
        title: name === "report" ? L("提交结果", "Submit result") : `${verb[line.verb] ?? line.verb} ${line.text}`,
        args:
          browser
            ? { url: browser[1] }
            : name === "bash"
              ? { command: line.text }
              : name === "report"
                ? { outcome: "done", summary: line.text }
                : { path: line.text },
        output: name === "report" ? "结果已记录。" : browser ? "已打开页面。" : `${line.text}\n`,
        durationMs: 120,
      });
    });
    if (job.id === "t-0931") steps.push({ id: "mock-search", kind: "tool", at: job.createdAt, name: "web_search", title: "联网搜索：浏览器页面性能优化", args: { query: "浏览器页面性能优化" }, output: "演示结果：网页性能优化指南。", durationMs: 120 });
    return steps;
  };

  function setAssistant(id: string, patch: Partial<AssistantSummary>) {
    const a = assistant(id);
    if (!a) return;
    Object.assign(a, patch);
    emit({ type: "assistant", assistant: clone(a) });
  }

  function pushItem(assistantId: string, item: Item) {
    const list = (db.items[assistantId] ??= []);
    const i = list.findIndex((x) => x.id === item.id);
    if (i >= 0) list[i] = item;
    else list.push(item);
    emit({ type: "item", assistantId, item });
  }

  function touch(assistantId: string, text: string) {
    setAssistant(assistantId, { last: { text, at: new Date().toISOString() } });
  }

  /** README 动图（票 335）：readme-assistant 场景里发一句后演一遍「助手回一句并出任务卡 → 右栏过程一行行出来 → 做完结果回到对话」。只在 ?mock=1 里。 */
  function playReadmeJob() {
    const now = () => new Date().toISOString();
    const job: Job = {
      id: "readme-play-job", assistantId: "hob", title: L("核对本周报销单", "Check this week's expense reports"), instruction: L("核对金额，汇总成一张表。", "Check the amounts and put them in one table."),
      status: "running", createdAt: now(), startedAt: now(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [],
    };
    const say = (id: string, text: string) => {
      pushItem("hob", { kind: "assistant", id, at: now(), text, lead: true });
      touch("hob", text);
    };
    setTimeout(() => {
      say("readme-play-reply", L("这周单据不少，我开个任务慢慢核，做完告诉你。", "Quite a few receipts this week, so I'm handing it to a job. I'll tell you when it's done."));
      setAssistant("hob", { busy: false });
      db.jobs[job.id] = job;
      pushItem("hob", { kind: "job", id: "readme-play-card", at: now(), jobId: job.id });
      emit({ type: "job", job: clone(job) });
    }, 700);
    const lines: Omit<Job["activity"][number], "at">[] = [
      { verb: "读", text: L("报销/周一 · 车票、餐费.pdf", "expenses/monday · taxi and meals.pdf") },
      { verb: "读", text: L("报销/周三 · 出差发票.pdf", "expenses/wednesday · trip invoices.pdf") },
      { verb: "搜", text: L("差旅报销标准 2026", "travel expense policy 2026") },
      { verb: "跑", text: "python3 check.py" },
      { verb: "写", text: L("报销汇总.md", "expense-summary.md") },
      { verb: "说", text: L("已核对 23 张，2 张金额对不上。", "Checked 23; 2 amounts don't match.") },
    ];
    const step = 520;
    lines.forEach((line, index) => setTimeout(() => {
      job.activity.push({ ...line, at: now() });
      if (line.verb === "读") job.stats.reads += 1;
      if (line.verb === "跑") job.stats.commands += 1;
      if (line.verb === "写") job.stats.edits += 1;
      emit({ type: "job", job: clone(job) });
    }, 1300 + index * step));
    const done = 1300 + lines.length * step;
    setTimeout(() => {
      job.status = "done";
      job.endedAt = now();
      job.durationMs = done;
      job.summary = L("核对了 23 张单据，2 张金额对不上，已经标出来。", "Checked 23 receipts; 2 amounts don't match and are flagged.");
      emit({ type: "job", job: clone(job) });
    }, done);
    setTimeout(() => {
      say("readme-play-result", L("核完了。23 张里 2 张金额对不上：周三的出租车票和周五的餐费，都标在表里了。合计 ¥4,826，比上周少 ¥312。", "Done. 2 of the 23 amounts don't match: Wednesday's taxi and Friday's meals, both flagged in the table. Total ¥4,826, ¥312 less than last week."));
      pushItem("hob", { kind: "file", id: "readme-play-file", at: now(), path: "/mock/readme-page.html", name: L("报销汇总.md", "expense-summary.md"), meta: L("本周 23 张单据，2 处待确认", "23 receipts this week, 2 to confirm") });
    }, done + 600);
  }

  const assistantName = (id: string) => db.assistants.find((a) => a.id === id)?.name ?? id;

  function matchesGroup(actual: string | undefined, requested: string, exact = false): boolean {
    if (requested === "none") return !actual;
    if (exact) return actual === requested;
    const selected = db.groups.find((group) => group.id === requested);
    const root = selected?.parentId ?? requested;
    return actual === root || db.groups.some((group) => group.id === actual && group.parentId === root);
  }

  function emitGroup(groupId: string) {
    const group = db.groups.find((g) => g.id === groupId);
    if (group) emit({ type: "group", group: clone(group) });
  }

  /** 消耗页的价格：默认价 + 设置里改过的。 */
  const usagePrices = (): UsagePrices => {
    const overrides = db.settings.settings.usage?.prices ?? {};
    const models: Record<string, UsageModelPrice> = {};
    for (const model of USAGE_MODELS) {
      const custom = overrides[model.id];
      models[model.id] = custom ? { price: custom, custom: true, default: model.price } : { price: model.price, custom: false };
    }
    return { updatedAt: minsAgo(90), error: null, models };
  };
  let usageData: { timezone: string; rows: UsageRow[]; assistants: UsageAssistant[] } | undefined;

  const starsDemo = new URLSearchParams(globalThis.location?.search ?? "").has("starsDemo");
  if (starsDemo) {
    db.items.hob = [
      { kind: "user", id: "star-demo-user", at: minsAgo(40), text: "整理温室的浇水计划。" },
      { kind: "assistant", id: "star-demo-answer", at: minsAgo(39), text: "温室的浇水计划：\n\n- 春季每三天检查土壤湿度。\n- 夏季清晨浇水，保持通风。\n\n记录模板在 [种植手册](https://example.org/garden)。" },
      { kind: "assistant", id: "star-demo-code", at: minsAgo(20), text: "可以用这条命令查看温室记录：\n\n```sh\ngarden report --weekly\n```" },
    ];
  }
  let stars: import("../../shared/types.ts").StarredMessage[] = starsDemo ? ["star-demo-answer", "star-demo-code"].map((id, i) => {
    const item = db.items.hob.find((row) => row.id === id)! as Extract<Item, { kind: "assistant" }>;
    return { conversation: { kind: "assistant" as const, id: "hob" }, itemId: id, speaker: "hob", at: item.at, starredAt: minsAgo(i), text: item.text };
  }) : [];
  // 收藏了的那条动态也要出现在收藏页里
  for (const post of feedPosts.filter((item) => item.starred)) {
    stars = [{ conversation: { kind: "feed", id: post.assistantId }, itemId: post.id, speaker: post.assistantId, at: post.at, starredAt: post.at, text: post.text }, ...stars];
  }
  const watchGroups: import("../../shared/types.ts").FeedWatchGroup[] = [
    {
      assistantId: "hob",
      assistantName: L("Hob", "Hob"),
      items: [
        { id: "w-demo-1", kind: "github" as const, target: "acme/planner", why: L("你说过在等这个项目修掉导出乱码", "You said you were waiting for this project to fix garbled exports"), createdAt: minsAgo(3 * 24 * 60), checkedAt: minsAgo(8), foundAt: minsAgo(2 * 60) },
        { id: "w-demo-2", kind: "rss" as const, target: "https://example.test/notices/feed.xml", why: L("你在等这份公告的下一版", "You are waiting for the next version of this notice"), createdAt: minsAgo(3 * 24 * 60), checkedAt: minsAgo(8) },
      ],
    },
    {
      assistantId: "travel",
      assistantName: L("旅行助手", "Travel"),
      items: [
        { id: "w-demo-3", kind: "page" as const, target: "https://example.test/rail/updates", why: L("你说想确认带自行车上车的规则", "You wanted to confirm the bike-on-train rules"), createdAt: minsAgo(2 * 24 * 60), checkedAt: minsAgo(30), error: "请求超时", failedAt: minsAgo(30) },
      ],
    },
  ];
  if (feedMode === "paused") {
    Object.assign(watchGroups[0]!.items[0]!, { paused: true, lessCount: 2 });
  }
  const removedWatch = new Map<string, { assistantId: string; assistantName: string; groupIndex: number; itemIndex: number; item: import("../../shared/types.ts").FeedWatchItem }>();
  // 头像生成（演示）：开一个 run，每隔一会儿推进一步，最后拿一只现成的像素动物当结果
  const startAvatarGen = async (seriesId: string, faces: string[]) => {
    if (scene === "avatar-nogen") throw new ApiError(400, "尚未配置图像生成：请在「设置 → 图像生成」中配置。");
    const runs = faces.flatMap((face) => {
      const users = db.assistants.filter((entry) => parseSprite(entry.sprite)?.face === face);
      if (!faceById(face)) throw new ApiError(404, "没有这个头像。");
      if (db.avatars.runs.some((run) => run.seriesId === seriesId && run.face === face && run.status === "running")) return [];
      const run: AvatarGenRun = { id: uid("gen-"), seriesId, face, assistantId: users[0]?.id ?? "", assistantName: users.map((entry) => entry.name).join("、") || faceById(face)!.name, status: "running", step: "image", role: { face, name: faceById(face)!.name, subject: "A single character avatar", action: "", emblem: false }, attempts: [], startedAt: new Date().toISOString() };
      return [run];
    });
    runs.forEach((run, index) => {
      db.avatars.runs = [run, ...db.avatars.runs];
      emit({ type: "avatar-gen", run: clone(run) });
      const art = Object.values(MOCK_GEN_ART)[index % 3]!;
      const image = { path: "mock/avatar-gen/fitness-2-pass.png", width: 1024, height: 1024 };
      const steps: Partial<AvatarGenRun>[] = [
        { attempts: [{ n: 1, image }], step: "normalize" },
        { attempts: [{ n: 1, image, result: art }], step: "check" },
      ];
      steps.forEach((patch, step) => setTimeout(() => {
        const latest = db.avatars.runs.find((entry) => entry.id === run.id);
        if (!latest || latest.status !== "running") return;
        Object.assign(latest, clone(patch));
        emit({ type: "avatar-gen", run: clone(latest) });
      }, 900 * (step + 1)));
      setTimeout(() => {
        const latest = db.avatars.runs.find((entry) => entry.id === run.id);
        if (!latest || latest.status !== "running") return;
        const subject = latest.role?.subject ?? "";
        const name = latest.role?.name ?? subject;
        const character = { id: run.id, name, keywords: [], face: run.face, defaultColor: "blue" as const, art: art.art, pal: art.pal, eyeBg: art.eyeBg };
        db.avatars.generated = [...db.avatars.generated.filter((entry) => entry.face !== run.face || entry.seriesId !== seriesId), { id: run.id, seriesId, face: run.face, createdAt: new Date().toISOString(), subject, character }];
        Object.assign(latest, { status: "done", step: undefined, characterId: run.id, endedAt: new Date().toISOString() });
        emit({ type: "avatar-gen", run: clone(latest), generated: clone(db.avatars.generated) });
      }, 900 * 4);
    });
    return { runs: clone(runs) };
  };
  return {
    stars: async (conversation) => ({
      stars: clone(
        conversation
          ? stars.filter((star) => star.conversation.kind === conversation.kind && star.conversation.id === conversation.id)
          : stars,
      ),
    }),
    addStar: async ({ conversation, itemId }) => {
      if (conversation.kind === "feed") {
        const post = feedPosts.find((entry) => entry.id === itemId && entry.assistantId === conversation.id);
        if (!post) throw new ApiError(404, "这条动态已不在");
        post.starred = true;
        const star: import("../../shared/types.ts").StarredMessage = { conversation, itemId, speaker: post.assistantId, at: post.at, starredAt: new Date().toISOString(), text: post.text };
        stars = [star, ...stars.filter((old) => old.conversation.kind !== conversation.kind || old.conversation.id !== conversation.id || old.itemId !== itemId)];
        emit({ type: "stars" });
        emit({ type: "feed", unreadCount: feedPosts.filter((entry) => entry.unread).length });
        return { star: clone(star) };
      }
      const item = (conversation.kind === "assistant" ? db.items[conversation.id] : conversation.kind === "topic" ? Object.values(db.items).flat() : db.groupItems[conversation.id])?.find((entry) => entry.id === itemId);
      if (!item || (item.kind !== "user" && item.kind !== "assistant")) throw new ApiError(404, "原消息已不在");
      const starItem = item as { id: string; at: string; text: string; speaker?: string };
      const speaker = starItem.speaker ?? (item.kind === "user" ? "user" : conversation.id);
      const star: import("../../shared/types.ts").StarredMessage = { conversation, itemId, speaker, at: starItem.at, starredAt: new Date().toISOString(), text: starItem.text };
      stars = [star, ...stars.filter((old) => old.conversation.kind !== conversation.kind || old.conversation.id !== conversation.id || old.itemId !== itemId)];
      emit({ type: "stars" });
      return { star: clone(star) };
    },
    deleteStar: async ({ conversation, itemId }) => {
      stars = stars.filter((star) => star.conversation.kind !== conversation.kind || star.conversation.id !== conversation.id || star.itemId !== itemId);
      if (conversation.kind === "feed") {
        const post = feedPosts.find((entry) => entry.id === itemId);
        if (post) post.starred = false;
        emit({ type: "feed", unreadCount: feedPosts.filter((entry) => entry.unread).length });
      }
      emit({ type: "stars" });
      return { ok: true };
    },
    feed: async () => {
      if (feedMode === "error") throw new ApiError(503, "模拟动态服务暂不可用");
      return { posts: clone(feedPosts) };
    },
    feedWatch: async () => ({ groups: clone(watchGroups) }),
    unwatchFeed: async (assistantId, itemId) => {
      const groupIndex = watchGroups.findIndex((g) => g.assistantId === assistantId);
      if (groupIndex < 0) throw new ApiError(404, "这条关注已不在");
      const group = watchGroups[groupIndex]!;
      const itemIndex = group.items.findIndex((entry) => entry.id === itemId);
      if (itemIndex < 0) throw new ApiError(404, "这条关注已不在");
      const [removed] = group.items.splice(itemIndex, 1);
      removedWatch.set(`${assistantId}\0${itemId}`, { assistantId, assistantName: group.assistantName, groupIndex, itemIndex, item: removed! });
      if (!group.items.length) watchGroups.splice(groupIndex, 1);
      emit({ type: "feed-watch" });
      return { groups: clone(watchGroups) };
    },
    resumeWatchFeed: async (assistantId, itemId) => {
      const item = watchGroups.find((group) => group.assistantId === assistantId)?.items.find((entry) => entry.id === itemId);
      if (!item) throw new ApiError(404, "这条关注已不在");
      item.paused = false;
      emit({ type: "feed-watch" });
      return { groups: clone(watchGroups) };
    },
    restoreWatchFeed: async (assistantId, itemId) => {
      const key = `${assistantId}\0${itemId}`;
      const stashed = removedWatch.get(key);
      if (!stashed) throw new ApiError(404, "这条关注已无法撤销");
      let group = watchGroups.find((g) => g.assistantId === assistantId);
      if (!group) {
        group = { assistantId, assistantName: stashed.assistantName, items: [] };
        watchGroups.splice(Math.min(stashed.groupIndex, watchGroups.length), 0, group);
      }
      if (!group.items.some((entry) => entry.id === stashed.item.id)) {
        group.items.splice(Math.min(stashed.itemIndex, group.items.length), 0, stashed.item);
      }
      removedWatch.delete(key);
      emit({ type: "feed-watch" });
      return { groups: clone(watchGroups) };
    },
    feedReaction: async (id, reaction) => {
      const post = feedPosts.find((entry) => entry.id === id);
      if (!post) throw new ApiError(404, "这条动态已不在");
      if (reaction) post.reaction = reaction; else delete post.reaction;
      emit({ type: "feed", unreadCount: feedPosts.filter((entry) => entry.unread).length });
      return { post: clone(post) };
    },
    feedSeen: async (id) => {
      const post = feedPosts.find((entry) => entry.id === id);
      if (!post) throw new ApiError(404, "这条动态已不在");
      post.unread = false;
      emit({ type: "feed", unreadCount: feedPosts.filter((entry) => entry.unread).length });
      return { post: clone(post) };
    },
    apps: async () => ({ apps: clone(appList) }),
    // 演示里换方式看设置页：?mock=1&appsMode=subdomain（port / domain / subdomain / same）
    appsSettings: async () => mockAppsSettings(),
    appLog: async (id) => ({ lines: demoAppLog(id, at, minsAgo, L) }),
    appStats: async (id) => clone(demoAppStats(id, minsAgo)),
    appConfig: async (id) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      const existing = appConfigMap[id];
      return clone(existing ?? { appId: id, fields: [], missing: [], customEnv: [] });
    },
    saveAppConfig: async (id, body) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      const current = appConfigMap[id] ?? { appId: id, fields: [], missing: [], customEnv: [] };
      const nextFields = current.fields.map((field) => {
        if (!body.config || !Object.hasOwn(body.config, field.key)) return { ...field };
        const incoming = body.config[field.key];
        if (incoming === null || incoming === undefined || incoming === "") {
          if (field.sensitive) return { ...field, configured: false };
          const copy = { ...field };
          delete copy.value;
          return copy;
        }
        if (field.sensitive) return { ...field, configured: true };
        return { ...field, value: incoming };
      });
      const nextMissing = nextFields
        .filter((field) => {
          if (!field.required) return false;
          if (field.sensitive) return !field.configured;
          const eff = field.value ?? field.default;
          return eff === undefined || eff === null || eff === "" || (Array.isArray(eff) && eff.length === 0);
        })
        .map((field) => field.key);
      if (nextMissing.length > 0) {
        throw new ApiError(400, `缺少必填配置项：${nextMissing.join("、")}`, { missing: nextMissing });
      }
      const nextCustom = body.customEnv
        ? body.customEnv.map((item) => {
            const sensitive = item.sensitive === true;
            return sensitive
              ? { key: item.key.trim(), sensitive: true, configured: true }
              : { key: item.key.trim(), sensitive: false, value: item.value ?? "" };
          }).sort((a, b) => a.key.localeCompare(b.key))
        : current.customEnv;
      const updatedView = { ...current, fields: nextFields, missing: nextMissing, customEnv: nextCustom };
      appConfigMap[id] = updatedView;
      if (nextMissing.length > 0) app.missingConfig = nextMissing;
      else delete app.missingConfig;
      const wasRunning = app.status === "running";
      const restarted = Boolean(wasRunning && body.restart !== false);
      if (restarted) app.since = new Date().toISOString();
      emit({ type: "app", app: clone(app) });
      return { app: clone(app), config: clone(updatedView), restarted };
    },
    controlApp: async (id, action) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      if ((action === "start" || action === "restart") && app.missingConfig?.length) {
        throw new ApiError(
          400,
          `缺少必填配置项：${app.missingConfig.join("、")}，请在「环境变量」中补齐后启动。`,
          { missing: [...app.missingConfig] },
        );
      }
      app.status = action === "stop" ? "stopped" : "running";
      app.since = new Date().toISOString();
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    setAppAccess: async (id, access) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app?.web) throw new ApiError(404, "没有这个应用");
      app.web = { access };
      if (access === "key") demoKeys.set(id, demoKeys.get(id) ?? `demo_${id}_key_${Math.random().toString(36).slice(2, 14)}`);
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    setAppAutostart: async (id, on) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      app.autostart = on;
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    setAppIcon: async (id, form) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      const kind = String(form.get("kind") ?? "");
      if (kind === "default") app.icon = defaultIcon(app);
      else if (kind === "preset") {
        const name = String(form.get("name") ?? "");
        const color = String(form.get("color") ?? "");
        if (!isAppIconPreset(name)) throw new ApiError(400, "没有这个预设图标。");
        app.icon = { kind: "preset", name, color: isAppIconTint(color) ? color : appIconTint(app.id) };
      } else if (kind === "image") {
        const file = form.get("file");
        if (!(file instanceof File)) throw new ApiError(400, "没有收到图片。");
        const url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new ApiError(400, "这张图读不出来，换一张。"));
          reader.readAsDataURL(file);
        });
        app.icon = { kind: "image", url };
      } else throw new ApiError(400, "kind 要填 preset、image 或 default。");
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    installMarketApp: async (body) => {
      const app: AppSummary = {
        id: body.appId,
        name: body.appId,
        summary: "演示市场应用",
        assistantId: body.assistantId,
        status: "running",
        since: new Date().toISOString(),
        autostart: true,
        source: { sourceId: body.source ?? "official", sourceName: "Hob 官方", appId: body.appId, version: "1.0.0" },
      };
      appList.push(app);
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    // 票 490：本地上传的应用 zip。导出在演示模式里返回一个占位 zip；?appShot=export-blocked 时演示密钥扫描拦下导出的提示
    exportApp: async (id) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      if (new URLSearchParams(globalThis.location?.search ?? "").get("appShot") === "export-blocked") {
        throw new ApiError(400, `不能导出「${app.name}」：扫描发现疑似密钥或凭据，先处理（改成 app.json 里 config 声明的配置项，或删掉凭据文件）再导出：\n- push.js:3 · GitHub token`);
      }
      return { filename: `${id}-0.1.0.zip`, blob: new Blob([new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])], { type: "application/zip" }) };
    },
    installLocalApp: async (body) => {
      const app: AppSummary = {
        id: "club-signup",
        name: L("社团活动报名", "Club sign-up"),
        summary: L("报名、签到和名单导出，扫码就能填。", "Sign-ups, check-ins and roster export via QR code."),
        assistantId: body.assistantId,
        status: body.start === false ? "stopped" : "running",
        since: new Date().toISOString(),
        autostart: true,
        source: { sourceId: "local", appId: "club-signup", version: "0.2.0" },
      };
      appList.push(app);
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    cancelAppUpload: async () => undefined,
    updateMarketApp: async (id, body) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      const pending = mockAppUpdates.find((u) => u.id === id);
      if (pending?.missingConfig) {
        const vals = body?.values ?? {};
        const missing = Object.entries(pending.missingConfig)
          .filter(([k, f]) => f.required && (vals[k] === undefined || vals[k] === null || vals[k] === ""))
          .map(([k]) => k);
        if (missing.length > 0) throw new ApiError(400, `缺少必填配置项：${missing.join("、")}`);
        const curCfg = appConfigMap[id] ?? { appId: id, fields: [], missing: [], customEnv: [] };
        const addedFields = Object.entries(pending.missingConfig).map(([key, field]) =>
          field.sensitive
            ? { ...field, key, configured: true }
            : { ...field, key, value: vals[key] as import("../../shared/types.ts").AppConfigValue },
        );
        appConfigMap[id] = { ...curCfg, fields: [...curCfg.fields, ...addedFields] };
      }
      if (pending && app.source) {
        app.source = { ...app.source, previousVersion: app.source.version, version: pending.latest };
        mockAppUpdates = mockAppUpdates.filter((u) => u.id !== id);
        emit({ type: "app-updates", updates: clone(mockAppUpdates) });
      }
      app.since = new Date().toISOString();
      emit({ type: "app", app: clone(app) });
      return { app: clone(app) };
    },
    rollbackMarketApp: async (id) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      return { app: clone(app) };
    },
    publishApp: async (id, body) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app) throw new ApiError(404, "没有这个应用");
      const now = new Date().toISOString();
      const job: Job = {
        id: uid("t"),
        assistantId: app.assistantId,
        assistantName: db.assistants.find((a) => a.id === app.assistantId)?.name ?? app.assistantId,
        title: `发布应用「${app.name}」`,
        instruction: body.note?.trim() ? `发布「${app.name}」（${body.note.trim()}）` : `发布「${app.name}」`,
        status: "running",
        createdAt: now,
        startedAt: now,
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      };
      db.jobs[job.id] = job;
      emit({ type: "job", job: clone(job) });
      return { job: clone(job) };
    },
    appKey: async (id) => {
      const app = appList.find((entry) => entry.id === id);
      if (!app?.web) throw new ApiError(404, "没有这个应用");
      const key = demoKeys.get(id) ?? `demo_${id}_key_${Math.random().toString(36).slice(2, 14)}`;
      demoKeys.set(id, key);
      return { key, url: `${app.url}?hob_key=${key}` };
    },
    resetAppKey: async (id) => {
      const key = `demo_${id}_key_${Math.random().toString(36).slice(2, 14)}`;
      demoKeys.set(id, key);
      const app = appList.find((entry) => entry.id === id);
      return { key, url: app?.url ? `${app.url}?hob_key=${key}` : undefined };
    },
    deleteApp: async (id) => {
      const index = appList.findIndex((entry) => entry.id === id);
      if (index >= 0) appList.splice(index, 1);
      emit({ type: "app_removed", id });
      return { ok: true };
    },
    searchHistory: async (query) => {
      const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
      const snippetOf = (text: string) => {
        const lower = text.toLowerCase();
        const pos = words.length ? Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0)) : 0;
        const start = Math.max(0, pos - 40);
        const end = Math.min(text.length, pos + 80);
        return `${start ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
      };
      const rows: { ref: import("../../shared/types.ts").ConversationRef; ownerId: string; item: Item | GroupItem }[] = [
        ...Object.entries(db.items).flatMap(([key, items]) => {
          const at = key.indexOf("@");
          const ref: import("../../shared/types.ts").ConversationRef = at !== -1
            ? { kind: "topic", id: key.slice(at + 1) }
            : { kind: "assistant", id: key };
          const ownerId = at !== -1 ? key.slice(0, at) : key;
          return items.map((item) => ({ ref, ownerId, item }));
        }),
        ...Object.entries(db.groupItems).flatMap(([id, items]) => items.map((item) => ({ ref: { kind: "group" as const, id }, ownerId: id, item }))),
      ];
      const results = rows.flatMap(({ ref, ownerId, item }) => {
        if ((item.kind !== "user" && item.kind !== "assistant") || !words.every((word) => item.text.toLowerCase().includes(word))) return [];
        const speaker = "speaker" in item ? String(item.speaker) : item.kind === "user" ? "user" : ownerId;
        const topic = ref.kind === "topic" ? db.assistantTopics.find((t) => t.id === ref.id) : undefined;
        const assistantName = db.assistants.find((a) => a.id === ownerId)?.name ?? ownerId;
        const conversationName = ref.kind === "topic"
          ? (topic ? `${assistantName} · ${topic.name}` : ref.id)
          : ref.kind === "assistant"
            ? assistantName
            : db.groups.find((g) => g.id === ref.id)?.name ?? ref.id;
        return [{ conversation: ref, conversationName, itemId: item.id, speaker, speakerName: speaker === "user" ? "用户" : db.assistants.find((a) => a.id === speaker)?.name ?? speaker, at: item.at, snippet: snippetOf(item.text), starred: stars.some((star) => star.conversation.kind === ref.kind && star.conversation.id === ref.id && star.itemId === item.id) }];
      }).sort((a, b) => b.at.localeCompare(a.at));
      return { results: results.slice(0, 50), total: results.length };
    },
    usage: async (range: UsageRange = "month"): Promise<UsageView> => {
      const timezone = db.settings.settings.general.timezone;
      if (usageData?.timezone !== timezone) usageData = { timezone, ...mockUsageRows(timezone) };
      const models = db.settings.settings.models;
      const refs = [
        ...models.roster.map((entry) => entry.ref),
        models.conversation.ref,
        models.work.ref,
        ...Object.values(configuredBackgroundModels(models)).map((pick) => pick.ref),
      ];
      const configuredModels = [
        ...refs.map((ref) => {
          const slash = ref.indexOf("/");
          return slash >= 0 ? ref.slice(slash + 1) : ref;
        }),
        ...Object.keys(db.settings.settings.usage?.prices ?? {}),
      ];
      return sliceUsageView({
        timezone,
        range,
        rows: usageData.rows,
        assistants: usageData.assistants,
        prices: usagePrices(),
        configuredModels,
      });
    },
    putUsagePrice: async (body) => {
      if (body.revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改，已刷新");
      const prices = { ...(db.settings.settings.usage?.prices ?? {}) };
      if (body.price) prices[body.model] = body.price;
      else delete prices[body.model];
      db.settings = {
        revision: db.settings.revision + 1,
        settings: { ...db.settings.settings, ...(Object.keys(prices).length ? { usage: { prices } } : { usage: undefined }) },
      };
      return { settings: clone(db.settings), price: usagePrices().models[body.model] ?? null };
    },
    knowledge: async (query = {}) => {
      const q = query.q?.toLowerCase();
      const matches = entries.filter((e) => (!query.origin || e.origin === query.origin) && (!query.collection || e.collections.includes(query.collection)) && (!query.kind || knowledgeGroup(e.kind) === query.kind) && (!query.assistantId || e.source?.assistantId === query.assistantId) && (!query.groupId || matchesGroup(e.source?.jobId ? db.jobs[e.source.jobId]?.groupId : undefined, query.groupId, query.exact)) && (!query.topicId || (e.origin === "output" && (e.source?.topicId === query.topicId || (!!e.source?.jobId && db.jobs[e.source.jobId]?.topicId === query.topicId)))) && (!query.before || e.updatedAt < query.before) && (!q || `${e.name} ${e.description}`.toLowerCase().includes(q)));
      const limit = query.limit ?? 50;
      return { entries: clone(matches.slice(0, limit).map((e) => q ? { ...e, snippet: e.description ?? e.name } : e)), hasMore: matches.length > limit, collections: clone(collections.map((c) => ({ ...c, count: entries.filter((e) => e.collections.includes(c.id)).length, indexed: entries.filter((e) => e.collections.includes(c.id) && e.index?.state === "ready").length, failed: entries.filter((e) => e.collections.includes(c.id) && e.index?.state === "failed").length, unsupported: entries.filter((e) => e.collections.includes(c.id) && e.index?.state === "unsupported").length }))) };
    },
    knowledgeEntry: async (id, chunk) => { const entry = entries.find((e) => e.id === id); if (!entry) throw new ApiError(404, "文件不存在"); return { entry: clone(entry), ...(chunk !== undefined ? { chunk: { index: chunk, heading: entry.name, text: "模拟模式中的项目资料。" } } : {}) }; },
    reindexKnowledge: async (id) => { if (!collections.some((c) => c.id === id)) throw new ApiError(404, "知识库不存在"); entries.filter((e) => e.collections.includes(id) && e.index?.state === "failed").forEach((e) => { e.index = { state: "queued" }; }); emit({ type: "knowledge" }); return { ok: true }; },
    embeddingKey: async () => ({ keyConfigured: embeddingKeyConfigured }),
    putEmbedding: async (revision, embedding, apiKey) => { if (revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改"); db.settings = { revision: revision + 1, settings: { ...db.settings.settings, knowledge: { embedding } } }; if (apiKey) embeddingKeyConfigured = true; return { settings: clone(db.settings), keyConfigured: embeddingKeyConfigured }; },
    embeddingTest: async () => ({ ok: true, dims: 1024 }),
    createKnowledgeCollection: async (name) => { const c = { id: `kc-${Date.now()}`, name, createdAt: new Date().toISOString(), count: 0 }; collections.push(c); emit({ type: "knowledge" }); return clone(c); },
    renameKnowledgeCollection: async (id, name) => { const c = collections.find((c) => c.id === id); if (!c) throw new ApiError(404, "知识库不存在"); c.name = name; emit({ type: "knowledge" }); return clone(c); },
    deleteKnowledgeCollection: async (id) => { collections = collections.filter((c) => c.id !== id); const before = entries.length; entries = entries.filter((e) => !(e.origin === "upload" && e.collections.length === 1 && e.collections[0] === id)).map((e) => ({ ...e, collections: e.collections.filter((c) => c !== id) })); emit({ type: "knowledge" }); return { deleted: before - entries.length }; },
    patchKnowledgeEntry: async (id, patch) => { const e = entries.find((e) => e.id === id); if (!e) throw new ApiError(404, "文件不存在"); Object.assign(e, patch); emit({ type: "knowledge" }); return clone(e); },
    deleteKnowledgeEntry: async (id) => { entries = entries.filter((e) => e.id !== id); emit({ type: "knowledge" }); return { ok: true }; },
    uploadKnowledge: async (collection, files) => { const added = files.map((file, i): KnowledgeEntry => ({ id: `k-${Date.now()}-${i}`, origin: "upload", name: file.name, kind: "other", path: URL.createObjectURL(file), hash: `mock-${Date.now()}-${i}`, size: file.size, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), collections: [collection] })); entries.unshift(...added); emit({ type: "knowledge" }); return { entries: clone(added) }; },
    me: async () => demoMe,
    login: async () => {},
    logout: async () => {},
    bootstrap: async () => ({
      ...(scene.startsWith("channels-") ? { hasChannels: true as const } : {}),
      assistants: clone(db.assistants),
      assistantTopics: clone(db.assistantTopics),
      jobs: clone(Object.values(db.jobs)),
      delegations: clone(Object.values(db.delegations)),
      routines: clone(db.routines),
      approvals: clone(Object.values(db.approvals).filter((a) => a.status === "pending")),
      settings: clone(db.settings),
      desktop: clone(desktop),
      homeSuggestions: clone(homeSuggestions),
      update: clone(mockUpdate),
      pluginUpdates: mockPluginUpdates(),
      appUpdates: clone(mockAppUpdates),
      avatars: clone(db.avatars),
      faces: clone(db.faces),
      feedUnreadCount: feedPosts.filter((post) => post.unread).length,
    }),
    settings: async () => clone(db.settings),
    rules: async () => ({ rules: clone(globalRules) }),
    saveRules: async (rules) => {
      globalRules = rules.map((rule) => ({ ...rule, id: rule.id ?? `rule-${crypto.randomUUID()}`, changedAt: globalRules.find((old) => old.id === rule.id && old.text === rule.text)?.changedAt ?? new Date().toISOString() }));
      emit({ type: "rules" });
      return { rules: clone(globalRules) };
    },
    models: async () => ({
      ...clone(MOCK_MODELS),
      models: [
        ...(mockPluginModels.length
          ? clone(mockPluginModels)
          : scene.startsWith("readme-")
            ? clone(MOCK_MODELS.models.slice(0, 2)).map((model, i) => ({ ...model, ref: i ? "anthropic/claude-sonnet" : "openai/gpt-5", name: i ? "Claude Sonnet" : "GPT-5" }))
            : clone(GIVEN ? givenModels() : MOCK_MODELS.models).map((model) => (GIVEN ? { ...model, ref: given(model.ref), provider: "hob-shared", id: `shared/${model.id}`, note: model.reasoning ? "Long documents and careful work" : "Everyday chats and quick jobs" } : model))),
        ...clone(extraMockModels),
      ],
      roster: clone(db.settings.settings.models.roster),
    }),
    providers: async () => providersView(),
    claude: async () => ({ settings: clone(db.settings), status: { found: false, loggedIn: false } }),
    saveClaude: async (revision, claude) => {
      if (revision !== db.settings.revision) throw new ApiError(409, "设置已更改，请刷新后重试。");
      db.settings = { revision: revision + 1, settings: { ...db.settings.settings, claude } };
      return { settings: clone(db.settings), status: { found: false, loggedIn: false } };
    },
    putThinking: async (body) => {
      const provider = db.settings.settings.providers.find((item) => body.ref.startsWith(`${item.id}/`));
      const current = provider
        ? mockThinking(provider, db.settings.settings.models.thinking).find((item) => item.ref === body.ref)
        : undefined;
      if (!provider || !current) throw new ApiError(400, `模型 ${body.ref} 不在已配置的服务商里。`);
      const next = { ...(db.settings.settings.models.thinking ?? {}) };
      const levels = body.levels === null ? undefined : normalizeThinkingMap(body.levels);
      if (levels) next[body.ref] = levels;
      else delete next[body.ref];
      db.settings = {
        revision: db.settings.revision + 1,
        settings: {
          ...db.settings.settings,
          models: {
            roster: db.settings.settings.models.roster,
            conversation: db.settings.settings.models.conversation,
            work: db.settings.settings.models.work,
            ...(Object.keys(next).length ? { thinking: next } : {}),
          },
        },
      };
      const thinking = mockThinking(provider, db.settings.settings.models.thinking).find(
        (item) => item.ref === body.ref,
      )!;
      return { settings: clone(db.settings), thinking };
    },
    putProvider: async (id: string, body: unknown) => {
      const input = body as { key?: string } & Record<string, unknown>;
      const next = { ...input, id } as unknown as ProviderSettings;
      delete (next as { key?: string }).key;
      const providers = db.settings.settings.providers.filter((provider) => provider.id !== id);
      if (input.key) keys.add(id);
      const prevModels = db.settings.settings.models;
      let nextModels = prevModels;
      if (prevModels.roster.length === 0) {
        const available = mockThinking(next, prevModels.thinking);
        const picked = next.kind === "custom" ? available : available.slice(0, 1);
        if (picked.length > 0 && (next.kind === "custom" || keys.has(id))) {
          const added: RosterEntry[] = picked.map((item) => ({
            ref: item.ref,
            note: "",
            scores: guessModelScores({ id: item.id, name: item.name, reasoning: item.reasoning }),
            scoresConfirmed: false,
          }));
          const firstRef = added[0]!.ref;
          nextModels = {
            ...prevModels,
            roster: added,
            conversation: prevModels.conversation.ref ? prevModels.conversation : { ref: firstRef, thinking: prevModels.conversation.thinking },
            work: prevModels.work.ref ? prevModels.work : { ref: firstRef, thinking: prevModels.work.thinking },
          };
        }
      }
      db.settings = {
        revision: db.settings.revision + 1,
        settings: { ...db.settings.settings, providers: [...providers, next], models: nextModels },
      };
      return providersView();
    },
    deleteProvider: async (id: string) => {
      db.settings = {
        revision: db.settings.revision + 1,
        settings: {
          ...db.settings.settings,
          providers: db.settings.settings.providers.filter((provider) => provider.id !== id),
        },
      };
      keys.delete(id);
      return providersView();
    },
    discoverProvider: async () => ({
      models: [
        { id: "gpt-x", name: "GPT X" },
        { id: "gpt-x-mini", name: "GPT X mini" },
        { id: "gpt-x-vision" },
      ],
    }),
    providersImport: async () => {
      const previewId = `mock-preview-${db.settings.revision}-${Date.now()}`;
      mockImportPreviews.set(previewId, { revision: db.settings.revision, expiresAt: Date.now() + 10 * 60 * 1000 });
      return {
        previewId,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        source: MOCK_IMPORT_SOURCE,
        items: MOCK_PROVIDER_IMPORTS.map((item) => {
          const existing = db.settings.settings.providers.find((provider) => provider.id === item.id);
          const exists = item.exists || Boolean(existing);
          const existingAuthenticated = Boolean(existing && (keys.has(existing.id) || oauthStates.has(existing.id)));
          const hasWithoutConsent = item.key === "literal" || Boolean(item.oauth);
          const configOnlyOverwrite = Boolean(
            item.configOnlyOverwrite || (exists && existingAuthenticated && !hasWithoutConsent),
          );
          return {
            ...item,
            exists,
            ...(existing?.kind === "custom" ? { existingBaseUrl: existing.baseUrl } : {}),
            ...(configOnlyOverwrite ? { configOnlyOverwrite: true } : {}),
          };
        }),
      };
    },
    importProviders: async (
      ids: string[],
      options: {
        previewId: string;
        allowEnv?: Record<string, string[]>;
        confirmInsecureHttpIds?: string[];
        confirmConfigOnlyIds?: string[];
      },
    ) => {
      const preview = options?.previewId ? mockImportPreviews.get(options.previewId) : undefined;
      if (!preview || preview.expiresAt <= Date.now()) {
        throw new ApiError(400, "导入预览已失效或已使用，请重新预览后再导入。");
      }
      mockImportPreviews.delete(options.previewId);
      if (preview.revision !== db.settings.revision) {
        throw new ApiError(400, "当前 Hob 服务商设置已在预览后发生变化，请重新预览核对目标后再导入。");
      }
      const selectedSet = new Set(ids);
      if (options.allowEnv) {
        for (const k of Object.keys(options.allowEnv)) {
          if (!selectedSet.has(k)) {
            throw new ApiError(400, `未选中的服务商「${k}」不能携带环境变量授权，请重新选择后再导入。`);
          }
        }
      }
      const itemsById = new Map(MOCK_PROVIDER_IMPORTS.map((item) => [item.id, item]));
      const confirmHttpSet = new Set(options.confirmInsecureHttpIds ?? []);
      const confirmConfigOnlySet = new Set(options.confirmConfigOnlyIds ?? []);
      const picked = ids
        .map((id) => ({ item: itemsById.get(id), provider: MOCK_IMPORTED_PROVIDERS[id] }))
        .filter(
          (entry): entry is { item: ProviderImportItem; provider: ProviderSettings } =>
            Boolean(entry.item?.selectable && entry.provider),
        );
      if (!picked.length) throw new ApiError(400, "没有可导入的服务商：请选择状态为可导入的项目。");
      for (const { item, provider } of picked) {
        const willCarryCredentials = Boolean(
          item.oauth ||
          item.key === "literal" ||
          (item.key === "env" && (options.allowEnv?.[provider.id]?.length ?? 0) > 0),
        );
        if (willCarryCredentials && item.insecureHttpWarning && !confirmHttpSet.has(provider.id)) {
          throw new ApiError(
            400,
            `服务商「${provider.id}」使用非本地 HTTP 地址（${item.targetOrigin ?? item.baseUrl ?? ""}）且将携带凭据，请显式确认风险或改用 HTTPS。`,
          );
        }
        const existing = db.settings.settings.providers.find((p) => p.id === provider.id);
        const existingAuthenticated = Boolean(existing && (keys.has(existing.id) || oauthStates.has(existing.id)));
        const isConfigOnlyOverwrite = Boolean(item.configOnlyOverwrite || (existing && existingAuthenticated));
        if (isConfigOnlyOverwrite && !willCarryCredentials && !confirmConfigOnlySet.has(provider.id)) {
          throw new ApiError(
            400,
            `服务商「${provider.id}」将覆盖已配置凭据的现有项但未携带新凭据，请勾选授权环境变量、提供凭据或明确选择仅配置覆盖后再导入。`,
          );
        }
      }
      const providers = db.settings.settings.providers.filter(
        (provider) => !picked.some((entry) => entry.provider.id === provider.id),
      );
      db.settings = {
        revision: db.settings.revision + 1,
        settings: { ...db.settings.settings, providers: [...providers, ...picked.map((entry) => entry.provider)] },
      };
      for (const { item, provider } of picked) {
        if (item.oauth) {
          keys.delete(provider.id);
          oauthStates.set(provider.id, clone(item.oauth));
        } else if (item.key === "literal" || (item.key === "env" && options.allowEnv?.[provider.id]?.length)) {
          oauthStates.delete(provider.id);
          keys.add(provider.id);
        } else {
          oauthStates.delete(provider.id);
          keys.delete(provider.id);
        }
      }
      return {
        ...providersView(),
        importResults: picked.map(({ item }) => ({
          id: item.id,
          ok: true,
          status: "imported" as const,
          ...(item.targetOrigin ? { targetOrigin: item.targetOrigin } : {}),
        })),
      };
    },
    testProvider: async () => undefined,
    imageKey: async () => clone(MOCK_IMAGE_KEY),
    putImage: async (revision: number, image: ImageSettings, apiKey?: string) => {
      if (revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改，已刷新");
      db.settings = { revision: db.settings.revision + 1, settings: { ...db.settings.settings, image } };
      return { settings: clone(db.settings), keyConfigured: Boolean(apiKey) || MOCK_IMAGE_KEY.keyConfigured };
    },
    assistantSkills: async (id) => clone(db.assistantSkills[id] ?? []),
    patchAssistantSkill: async (id, name, enabled) => {
      const skill = db.assistantSkills[id]?.find((s) => s.name === name);
      if (!skill) throw new Error("技能不存在");
      skill.enabled = enabled;
      emit({ type: "skills", assistantId: id });
      return clone(skill);
    },
    rollbackAssistantSkill: async (id, name) => {
      const skill = db.assistantSkills[id]?.find((s) => s.name === name);
      if (!skill || skill.version <= 1) throw new Error("没有上一版");
      skill.version--;
      emit({ type: "skills", assistantId: id });
      return clone(skill);
    },
    deleteAssistantSkill: async (id, name) => {
      db.assistantSkills[id] = (db.assistantSkills[id] ?? []).filter((s) => s.name !== name);
      emit({ type: "skills", assistantId: id });
      return { ok: true };
    },
    sedimentJob: async (id) => {
      if (!db.jobs[id]) throw new Error("任务不存在");
      if (db.jobs[id].status !== "done") throw new Error("任务尚未完成");
      db.jobs[id].sediment = { status: "running" };
      emit({ type: "job", job: clone(db.jobs[id]) });
      setTimeout(() => {
        db.jobs[id].sediment = { status: "empty", reason: "没有需要沉淀的" };
        emit({ type: "job", job: clone(db.jobs[id]) });
      }, 0);
      return { ok: true };
    },
    skills: async () => {
      const off = db.settings.settings.skills?.disabled ?? [];
      const skill = (id: string, source: "hob" | "common" | "lore", description: string, content: string, overridden = false, extra: { title?: string; version?: number; updatedAt?: string; rollbackable?: boolean } = {}) =>
        ({ id, name: id, description, source, content, enabled: !off.includes(`${source}:${id}`), overridden, ...extra });
      const at = new Date(Date.now() - 86400_000 * 2).toISOString();
      const loreActive = memory.provider === "lore";
      return { skills: [
        skill("weekly-report", "hob", "按固定结构整理本周进展、风险和下周计划，生成可直接发出的周报。", "# 周报\n\n1. 汇总本周做完的事\n2. 列出风险和需要的支持\n3. 写下周计划", false, { title: "每周周报", version: 3, updatedAt: at, rollbackable: true }),
        skill("research", "hob", "查阅可靠来源，交叉核对后整理结论，并为每条结论注明出处。", "# 研究\n\n查阅可靠来源，整理结论并注明出处。", false, { title: "资料研究", version: 1, updatedAt: at, rollbackable: false }),
        skill("server-checkup", "hob", "检查主机的磁盘、内存、服务状态和最近的错误日志，给出处理建议。", "# 主机巡检\n\n逐台检查磁盘、内存、服务与日志。", false, { title: "主机巡检", version: 2, updatedAt: at, rollbackable: true }),
        skill("browser", "common", "在浏览器中打开页面、操作并截图，验证改动是否生效。", "# 浏览器\n\n通过浏览器检查和验证页面。"),
        skill("pdf", "common", "读取、拆分、合并 PDF，提取其中的表格和文字。", "# PDF\n\n处理 PDF 文件。"),
        skill("research", "common", "通用的资料检索流程。", "# research", true),
        ...(loreActive ? [
          skill("meeting-notes", "lore", "把会议记录整理成带待办的纪要。", "# 纪要\n\n1. 分段\n2. 列出待办"),
          skill("release-notes", "lore", "把一批变更整理成可直接发出的发布说明。", "# 发布说明\n\n按模块分组，标注影响面。"),
        ] : []),
      ], loreActive, loreUrl: loreActive ? (memory.lore.baseUrl ?? "https://lore.example.com") : memory.lore.baseUrl };
    },
    skillsImport: async () => ({ found: true, skipped: [], skills: [{ id: "review", name: "review", description: "检查代码和资料。", exists: false }, { id: "research", name: "research", description: "整理研究结果。", exists: true }] }),
    importSkills: async (_source, ids) => ({ imported: ids, skipped: [], errors: [] }),
    deleteSkill: async () => {},
    rollbackGeneralSkill: async (name) => ({ name, title: name, description: "回退后的技能", path: `/skills/${name}/SKILL.md`, version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), uses: 0, enabled: true }),
    desktop: async () => clone(desktop),
    desktopProxyPresets: async () => ({
      revision: desktop.revision,
      presets: clone(desktop.proxyPresets ?? []),
    }),
    saveDesktopProxyPreset: async (id, body) => {
      const cleanId = id.trim();
      if (!/^[a-z0-9-]{1,32}$/.test(cleanId)) throw new ApiError(400, "代理预设 ID 仅支持小写字母、数字和短横线（1–32 字符）。");
      if (body.revision !== undefined && body.revision !== desktop.revision) {
        throw new ApiError(409, "设置已被其他窗口修改，请刷新后再保存。");
      }
      const name = (body.name ?? "").trim();
      if (!name || [...name].length > 40) throw new ApiError(400, "出口代理预设名称须为 1–40 字。");
      const host = (body.host ?? "").trim();
      if (!host || host.includes("@") || host.includes("://") || /\s/.test(host)) {
        throw new ApiError(400, "代理主机地址无效，请不要填写完整地址或用户名密码。");
      }
      if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
        throw new ApiError(400, "代理端口须为 1–65535 的整数。");
      }
      const existing = (desktop.proxyPresets ?? []).find((item) => item.id === cleanId);
      const hasNewCreds = Boolean((body.username && body.username.trim()) || body.password);
      const hasAuth = body.clearCredentials ? false : hasNewCreds ? true : (body.hasAuth ?? existing?.hasAuth ?? false);
      const credentialsConfigured = !hasAuth
        ? false
        : hasNewCreds
          ? true
          : Boolean(existing?.credentialsConfigured);
      const nextPreset: DesktopProxyPresetView = {
        id: cleanId,
        name,
        protocol: body.protocol,
        host,
        port: body.port,
        hasAuth,
        credentialsConfigured,
        ...(body.defaultTimezone?.trim() ? { defaultTimezone: body.defaultTimezone.trim() } : {}),
        ...(body.defaultLang?.trim() ? { defaultLang: body.defaultLang.trim() } : {}),
      };
      const prevList = desktop.proxyPresets ?? [];
      const nextList = existing
        ? prevList.map((item) => (item.id === cleanId ? nextPreset : item))
        : [...prevList, nextPreset];
      desktop = { ...desktop, revision: desktop.revision + 1, proxyPresets: nextList };
      // 同步实时预设名称到屏幕 catalog
      mockDesktopState = {
        ...mockDesktopState,
        catalog: mockDesktopState.catalog.map((item) =>
          item.proxy?.presetId === cleanId
            ? {
                ...item,
                proxy: {
                  protocol: nextPreset.protocol,
                  host: nextPreset.host,
                  port: nextPreset.port,
                  hasAuth: nextPreset.hasAuth,
                  presetId: nextPreset.id,
                  presetName: nextPreset.name,
                },
              }
            : item,
        ),
      };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: clone(mockDesktopState) }));
      }
      const affectedRunningScreens = mockDesktopState.catalog
        .filter((item) => item.proxy?.presetId === cleanId && mockDesktopState.screens.some((s) => s.id === item.id && s.running))
        .map((item) => item.id);
      return {
        preset: clone(nextPreset),
        proxyPresets: clone(nextList),
        revision: desktop.revision,
        affectedRunningScreens,
      };
    },
    deleteDesktopProxyPreset: async (id, options) => {
      const cleanId = id.trim();
      const existing = (desktop.proxyPresets ?? []).find((item) => item.id === cleanId);
      if (!existing) throw new ApiError(404, `出口代理预设不存在：${cleanId}。`);
      const refs = mockDesktopState.catalog.filter((item) => item.proxy?.presetId === cleanId);
      if (!options?.force && refs.length > 0) {
        const names = refs.map((item) => `屏幕「${item.name ?? item.id}」（${item.id}）`).join("、");
        throw new ApiError(
          409,
          `出口代理预设「${existing.name}」（${cleanId}）正在被引用（${names}），请先更换或关闭这些屏幕/任务后再删除，或传入 force=true 强制删除（强制删除后原屏幕不会降级为直连，将拒绝启动）。`,
        );
      }
      const nextList = (desktop.proxyPresets ?? []).filter((item) => item.id !== cleanId);
      desktop = { ...desktop, revision: desktop.revision + 1, proxyPresets: nextList };
      return { ok: true as const, deleted: true as const, revision: desktop.revision, proxyPresets: clone(nextList) };
    },
    desktopScreens: async () => clone(mockDesktopState),
    updateDesktopScreen: async (id, body) => {
      const target = mockDesktopState.catalog.find((item) => item.id === id);
      if (!target) throw new ApiError(404, "屏幕不存在。", { code: "screen_not_found" });
      if (target.kind === "primary") throw new ApiError(400, "默认主屏不能修改。", { code: "invalid_screen_kind" });
      if (target.kind === "ephemeral") throw new ApiError(400, "临时屏幕创建后不可修改。", { code: "screen_ephemeral_immutable" });
      const live = mockDesktopState.screens.find((s) => s.id === id);
      const users = mockDesktopState.users?.[id] ?? [];
      if ((live?.viewers ?? 0) > 0) {
        throw new ApiError(409, "当前有界面正在观看该屏幕，请等待空闲后再修改代理、时区或语言。", { code: "screen_busy" });
      }
      if (users.length > 0) {
        throw new ApiError(409, "屏幕当前正在使用中，请等待空闲后再修改代理、时区或语言。", { code: "screen_in_use" });
      }
      if ((live?.managedAppsRunning ?? 0) > 0) {
        throw new ApiError(409, "屏幕上仍有运行中的常驻应用，请先停掉后再修改代理、时区或语言。", { code: "screen_has_managed_apps" });
      }
      const caps = mockDesktopState.capabilities ?? [];
      const touchesProxy = body.proxyPresetId !== undefined || body.proxy !== undefined;
      const touchesLocale = body.timezone !== undefined || body.lang !== undefined;
      if (touchesProxy && !caps.includes("screen-proxy")) {
        throw new ApiError(409, "当前云桌面镜像版本不支持每屏独立出口代理（缺少 screen-proxy 能力），请升级 hob-desktop 镜像。", { code: "desktop_upgrade_required" });
      }
      if (touchesLocale && !caps.includes("screen-locale")) {
        throw new ApiError(409, "当前云桌面镜像版本不支持每屏时区或语言覆盖（缺少 screen-locale 能力），请升级 hob-desktop 镜像。", { code: "desktop_upgrade_required" });
      }
      let nextProxy = target.proxy;
      if (body.proxyPresetId !== undefined) {
        if (body.proxyPresetId === null || body.proxyPresetId === "") {
          nextProxy = undefined;
        } else {
          if (target.loginIsolation !== "isolated") {
            throw new ApiError(400, "只有独立登录屏幕才能配置出口代理。", { code: "proxy_requires_isolation" });
          }
          const preset = (desktop.proxyPresets ?? []).find((item) => item.id === body.proxyPresetId);
          if (!preset) throw new ApiError(404, `未找到出口代理预设「${body.proxyPresetId}」。`, { code: "proxy_preset_not_found" });
          if (preset.hasAuth && !preset.credentialsConfigured) {
            throw new ApiError(409, `出口代理预设「${preset.name}」（${preset.id}）需要认证凭据，但尚未填写；请先在「设置 → 云桌面」填写凭据后再试。`, { code: "proxy_credentials_missing" });
          }
          nextProxy = {
            protocol: preset.protocol,
            host: preset.host,
            port: preset.port,
            hasAuth: preset.hasAuth,
            presetId: preset.id,
            presetName: preset.name,
          };
        }
      } else if (body.proxy === null) {
        nextProxy = undefined;
      }
      const nextTimezone = body.timezone !== undefined ? (body.timezone ? body.timezone.trim() : undefined) : target.timezone;
      const nextLang = body.lang !== undefined ? (body.lang ? body.lang.trim() : undefined) : target.lang;
      if (nextLang && !/^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-[A-Za-z]{2}|[0-9]{3})?$/.test(nextLang)) {
        throw new ApiError(400, "语言标签格式无效，请使用 BCP 47 格式（如 zh-CN、en-US、ja-JP）。", { code: "invalid_lang" });
      }
      const updated = {
        ...target,
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(nextProxy ? { proxy: nextProxy } : {}),
        ...(nextTimezone ? { timezone: nextTimezone } : {}),
        ...(nextLang ? { lang: nextLang } : {}),
      };
      if (!nextProxy) delete updated.proxy;
      if (!nextTimezone) delete updated.timezone;
      if (!nextLang) delete updated.lang;
      mockDesktopState = {
        ...mockDesktopState,
        catalog: mockDesktopState.catalog.map((item) => (item.id === id ? updated : item)),
      };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: clone(mockDesktopState) }));
      }
      const envChanged = touchesProxy || touchesLocale;
      const wasRunning = Boolean(live?.running);
      return {
        ok: true as const,
        screen: clone(updated),
        envChanged,
        restarted: envChanged && wasRunning,
        effectiveTiming: !envChanged ? "immediate_metadata" : wasRunning ? "immediate_restarted" : "next_start",
      };
    },
    promoteDesktopScreen: async (id, body) => {
      if (!mockDesktopState.connected) {
        throw new ApiError(409, "云桌面当前未连接，请稍后重试。");
      }
      if (!mockDesktopState.capabilities?.includes("screen-promote")) {
        throw new ApiError(409, "当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。", { code: "desktop_upgrade_required" });
      }
      const target = mockDesktopState.catalog.find((item) => item.id === id);
      if (!target) throw new ApiError(404, "屏幕不存在。", { code: "screen_not_found" });
      if (target.kind !== "ephemeral") throw new ApiError(409, "该屏幕已是长期屏幕，无需转换。", { code: "screen_not_ephemeral" });
      const nextName = body.name.trim();
      if (!nextName || [...nextName].length > 40) {
        throw new ApiError(400, "长期屏幕名称须为 1–40 字。", { code: "invalid_name" });
      }
      const nextPurpose = body.purpose === null ? undefined : (body.purpose?.trim() || undefined);
      if (nextPurpose && [...nextPurpose].length > 120) {
        throw new ApiError(400, "屏幕用途说明不能超过 120 字。", { code: "invalid_purpose" });
      }
      const { owner: _owner, ...rest } = target;
      const updated = {
        ...rest,
        kind: "named" as const,
        name: nextName,
        ...(nextPurpose ? { purpose: nextPurpose } : {}),
      };
      if (body.purpose === null || body.purpose === "") delete updated.purpose;
      mockDesktopState = {
        ...mockDesktopState,
        catalog: mockDesktopState.catalog.map((item) => (item.id === id ? updated : item)),
        screens: mockDesktopState.screens.map((item) => (item.id === id ? { ...item, ephemeral: false } : item)),
      };
      for (const job of Object.values(db.jobs)) {
        if (job.desktop?.mode === "ephemeral" && job.desktop.screenId === id) {
          const { destroyedAt: _destroyedAt, ...deskRest } = job.desktop;
          job.desktop = { ...deskRest, mode: "named" };
        }
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: clone(mockDesktopState) }));
      }
      return { ok: true as const, screen: clone(updated) };
    },
    deleteDesktopScreen: async (id) => {
      const target = mockDesktopState.catalog.find((item) => item.id === id);
      if (!target) throw new Error("屏幕不存在。");
      if (target.kind === "primary") throw new Error("默认主屏不能删除。");
      mockDesktopState = {
        ...mockDesktopState,
        screens: mockDesktopState.screens.filter((item) => item.id !== id),
        catalog: mockDesktopState.catalog.filter((item) => item.id !== id),
        users: Object.fromEntries(Object.entries(mockDesktopState.users ?? {}).filter(([key]) => key !== id)),
      };
      delete mockDesktopFiles[id];
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: clone(mockDesktopState) }));
      }
      return { ok: true as const, remoteDeleted: true };
    },
    setDesktopScreenKeepRunning: async (screenId, keepRunning) => {
      const delay = desktopMockKeepDelayMs();
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (desktopMockKeepError()) {
        throw new ApiError(502, "云桌面服务暂时无响应，未更改保持运行状态。");
      }
      if (!mockDesktopState.connected) {
        throw new ApiError(502, "云桌面当前未连接，请稍后重试。");
      }
      if (!mockDesktopState.capabilities?.includes("screen-keep-running")) {
        throw new ApiError(409, "当前云桌面镜像版本不支持屏幕保持运行，请升级 hob-desktop 镜像。");
      }
      const target = mockDesktopState.catalog.find((item) => item.id === screenId);
      if (!target) throw new ApiError(404, "屏幕不存在。");
      if (target.kind === "ephemeral") throw new ApiError(409, "临时屏幕不允许开启保持运行。");
      mockDesktopState = {
        ...mockDesktopState,
        catalog: mockDesktopState.catalog.map((item) =>
          item.id === screenId
            ? { ...item, ...(keepRunning ? { keepRunning: true } : { keepRunning: undefined }) }
            : item,
        ),
        screens: mockDesktopState.screens.map((item) =>
          item.id === screenId ? { ...item, keepRunning } : item,
        ),
      };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: clone(mockDesktopState) }));
      }
      return { screenId, keepRunning };
    },
    desktopScreenFiles: async (screenId, opts = {}) => {
      const exists = mockDesktopState.catalog.some((item) => item.id === screenId);
      if (!exists) throw new ApiError(404, "屏幕不存在或已销毁。");
      const all = mockDesktopFiles[screenId] ?? [];
      const dir = (opts.dir ?? "").replace(/^\/+|\/+$/g, "");
      let entries = dir
        ? all.filter((entry) => entry.path === dir || entry.path.startsWith(`${dir}/`))
        : [...all];
      if (opts.prefix) {
        entries = entries.filter((entry) =>
          dir
            ? entry.path.slice(dir.length + 1).startsWith(opts.prefix!) || entry.path.startsWith(opts.prefix!)
            : entry.path.startsWith(opts.prefix!),
        );
      }
      entries.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
      const limit = opts.limit ?? 200;
      const truncated = entries.length > limit;
      const sliced = truncated ? entries.slice(0, limit) : entries;
      const totalBytes = all.reduce((sum, entry) => sum + (entry.type === "file" ? entry.size : 0), 0);
      return {
        root: `/data/files/${screenId}`,
        dir,
        entries: clone(sliced),
        truncated,
        totalBytes,
      };
    },
    uploadDesktopScreenFile: async (screenId, file, opts = {}) => {
      const exists = mockDesktopState.catalog.some((item) => item.id === screenId);
      if (!exists) throw new ApiError(404, "屏幕不存在或已销毁。");
      const dir = (opts.dir ?? "inbox").replace(/^\/+|\/+$/g, "") || "inbox";
      const conflict = opts.conflict ?? "rename";
      const finalName = pickMockUploadName(screenId, dir, file.name, conflict);
      const relPath = `${dir}/${finalName}`;
      const now = new Date().toISOString();
      const entry = mockDesktopFileEntry(screenId, relPath, file.size, now, /\.(?:crdownload|part|tmp)$/i.test(finalName));
      const prev = mockDesktopFiles[screenId] ?? [];
      mockDesktopFiles[screenId] = [entry, ...prev.filter((item) => item.path !== relPath)];
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        mockDesktopDownloadUrls.set(`${screenId}:${relPath}`, URL.createObjectURL(file));
      }
      const uploaded = {
        path: relPath,
        desktopPath: entry.desktopPath,
        name: finalName,
        size: file.size,
        sha256: "0".repeat(64),
      };
      return { ...uploaded, file: uploaded, files: [uploaded] };
    },
    desktopScreenFileDownloadUrl: (screenId, relPath) =>
      mockDesktopDownloadUrls.get(`${screenId}:${relPath}`)
      ?? `data:text/plain;charset=utf-8,${encodeURIComponent(`Mock desktop file: /data/files/${screenId}/${relPath}\n`)}`,
    deleteDesktopScreenFile: async (screenId, relPath) => {
      const exists = mockDesktopState.catalog.some((item) => item.id === screenId);
      if (!exists) throw new ApiError(404, "屏幕不存在或已销毁。");
      const clean = relPath.replace(/^\/+|\/+$/g, "");
      if (clean === "inbox" || clean === "downloads") {
        throw new ApiError(400, `不能删除顶层目录 ${clean}。`);
      }
      const prev = mockDesktopFiles[screenId] ?? [];
      const next = prev.filter((item) => item.path !== clean);
      mockDesktopFiles[screenId] = next;
      mockDesktopDownloadUrls.delete(`${screenId}:${clean}`);
      return { deleted: next.length !== prev.length };
    },
    saveDesktop: async (body) => {
      desktop = {
        ...desktop,
        revision: desktop.revision + 1,
        url: body.url,
        enabled: body.enabled,
        tokenConfigured: desktop.tokenConfigured || Boolean(body.token),
        ...(body.defaultProxyPresetId === null ? {} : body.defaultProxyPresetId !== undefined ? { defaultProxyPresetId: body.defaultProxyPresetId } : {}),
      };
      return clone(desktop);
    },
    testDesktop: async () => {
      if (desktopMockScene() === "failed") return { ok: false, error: `无法连接 ${desktop.url}，请确认云桌面已部署并启动。` };
      if (!desktop.url) return { ok: false, error: "请先填写云桌面地址。" };
      return {
        ok: true,
        health: clone({
          ...DESKTOP_HEALTH,
          version: desktop.version ?? DESKTOP_HEALTH.version,
          needsUpdate: desktop.needsUpdate,
          screens: clone(mockDesktopState.screens),
          capabilities: mockDesktopState.capabilities ?? DESKTOP_HEALTH.capabilities,
        }),
      };
    },
    backup: async () => clone(mockBackup),
    saveBackup: async (body) => {
      const nextSecretsConfigured = {
        password: body.clearSecrets?.password ? false : mockBackup.secretsConfigured.password || Boolean(body.secrets?.password),
        sshPassword: body.clearSecrets?.sshPassword ? false : mockBackup.secretsConfigured.sshPassword || Boolean(body.secrets?.sshPassword),
        sshKey: body.clearSecrets?.sshKey ? false : mockBackup.secretsConfigured.sshKey || Boolean(body.secrets?.sshKey),
        s3AccessKey: body.clearSecrets?.s3AccessKey ? false : mockBackup.secretsConfigured.s3AccessKey || Boolean(body.secrets?.s3AccessKey),
        s3SecretKey: body.clearSecrets?.s3SecretKey ? false : mockBackup.secretsConfigured.s3SecretKey || Boolean(body.secrets?.s3SecretKey),
        webdavPassword: body.clearSecrets?.webdavPassword ? false : mockBackup.secretsConfigured.webdavPassword || Boolean(body.secrets?.webdavPassword),
      };
      if (body.backup.enabled) {
        const missing = missingBackupFields(body.backup, nextSecretsConfigured);
        if (missing.length > 0) {
          throw new Error("填好备份目标和口令后才能开启");
        }
      }
      const becameEnabled = !mockBackup.settings.enabled && body.backup.enabled;
      const nowIso = new Date().toISOString();
      const [hh = "04", mm = "00"] = body.backup.time.split(":");
      const nextRun = new Date();
      nextRun.setHours(Number(hh), Number(mm), 0, 0);
      if (nextRun.getTime() <= Date.now()) nextRun.setDate(nextRun.getDate() + 1);
      db.settings = {
        revision: db.settings.revision + 1,
        settings: { ...db.settings.settings, backup: clone(body.backup) },
      };
      mockBackup = {
        ...mockBackup,
        revision: db.settings.revision,
        settings: clone(body.backup),
        secretsConfigured: nextSecretsConfigured,
        status: {
          ...mockBackup.status,
          lastConfigChangedAt: nowIso,
          ...(becameEnabled ? { lastEnabledAt: nowIso } : {}),
          ...(body.backup.enabled ? { nextRunAt: nextRun.toISOString() } : { nextRunAt: undefined }),
        },
      };
      emit({ type: "backup" });
      return clone(mockBackup);
    },
    testBackup: async () => ({ ok: true, archiveCount: mockBackupArchives.length }),
    runBackup: async () => {
      const name = `hob-backup-${new Date().toISOString().replace(/[:.]/g, "-")}${mockBackup.settings.encrypt ? ".tar.gz.enc" : ".tar.gz"}`;
      const size = 18_500_000;
      mockBackupArchives = [{ name, size, createdAt: new Date().toISOString(), encrypted: mockBackup.settings.encrypt, preRestore: false }, ...mockBackupArchives];
      mockBackup = {
        ...mockBackup,
        status: { ...mockBackup.status, lastSuccessAt: new Date().toISOString(), lastSuccessSize: size, lastSuccessName: name, archiveCount: mockBackupArchives.length },
      };
      emit({ type: "backup" });
      return { ok: true, archiveName: name, size, deleted: [], view: clone(mockBackup) };
    },
    backupRecoveryKit: async () => "Hob Recovery Kit (Demo)\nhob restore hob-backup.tar.gz.enc\n",
    backupArchives: async () => ({ archives: clone(mockBackupArchives) }),
    inspectBackupArchive: async (archiveName) => ({
      manifest: {
        formatVersion: 1,
        hobVersion: "1.24.1",
        createdAt: mockBackupArchives.find((a) => a.name === archiveName)?.createdAt ?? new Date().toISOString(),
        categories: ["conversations", "knowledge", "avatars", "skills", "apps", "settings"],
        fileCount: 328,
        rawBytes: 48_200_000,
        includeAssistantWork: false,
        apps: [],
      },
      currentVersion: "1.24.1",
      newerVersion: false,
    }),
    restoreBackup: async (body) => {
      mockBackup = {
        ...mockBackup,
        pendingRestore: {
          archiveName: body.archiveName,
          createdAt: new Date().toISOString(),
          stagedAt: new Date().toISOString(),
          hobVersion: "1.24.1",
          categories: body.categories,
        },
      };
      emit({ type: "backup" });
      return { pending: clone(mockBackup.pendingRestore!), preRestoreArchiveName: "hob-backup-pre-restore-demo.tar.gz.enc", view: clone(mockBackup) };
    },
    cancelBackupRestore: async () => {
      delete mockBackup.pendingRestore;
      emit({ type: "backup" });
      return { view: clone(mockBackup) };
    },
    openDesktopBrowser: async () => ({ ok: true as const }),
    plugins: async () => clone({ plugins: pluginViews, migrationErrors: [], providerHost: mockHost }),
    pluginCatalog: async () => clone({
      sources: pluginSources,
      plugins: pluginCatalog.map(p => ({ ...p, source: p.source ?? "official", sourceName: p.sourceName ?? "Hob 官方", installed: pluginViews.some(v => v.plugin.id === p.id && v.plugin.source === (p.source ?? "official")) })),
      apps: pluginAppsCatalog,
    }),
    refreshPluginSources: async () => ({ ok: true }),
    addPluginSource: async url => { const source = { id: `source-${pluginSources.length}`, url, name: url }; pluginSources.push(source); return clone(source); },
    deletePluginSource: async id => { const index = pluginSources.findIndex(source => source.id === id); if (index >= 0) pluginSources.splice(index, 1); return { ok: true as const }; },
    installPlugin: async id => { const p = makePlugin(id, "official"); pluginViews.push(p); emit({ type: "plugin-updates", updates: mockPluginUpdates() }); return clone(p); },
    updatePlugin: async id => {
      const p = mockPlugin(id);
      const entry = pluginCatalog.find((item) => item.id === id && (item.source ?? "official") === p.plugin.source);
      if (entry && newerPluginVersion(entry.version, p.plugin.version)) p.plugin.version = entry.version;
      emit({ type: "plugin-updates", updates: mockPluginUpdates() });
      return clone(p);
    },
    patchPlugin: async (id, patch) => { const p = mockPlugin(id); if (patch.enabled !== undefined) p.plugin.enabled = patch.enabled; if (patch.runMode !== undefined) p.plugin.runMode = patch.runMode; if (patch.fillTotp !== undefined) p.plugin.fillTotp = patch.fillTotp; if (patch.usePasskeys !== undefined) p.plugin.usePasskeys = patch.usePasskeys; if (patch.assistants !== undefined) p.plugin.assistants = patch.assistants ?? undefined; if (patch.tools) { p.plugin.tools = patch.tools; for (const service of p.services) for (const tool of service.tools) tool.enabled = p.plugin.tools[tool.name]?.enabled !== false; } return clone(p); },
    savePluginConfig: async (id, values) => { const p = mockPlugin(id); for (const [key, value] of Object.entries(values)) { const field = p.config[key]; if (!field) throw new Error(`未声明的配置项 ${key}`); if (field.sensitive) field.configured = value !== null && value !== ""; else { field.value = value; if (value === null) delete p.plugin.config[key]; else p.plugin.config[key] = value; } } p.missing = Object.entries(p.config).filter(([, field]) => field.required && !(field.sensitive ? field.configured : field.value !== undefined && field.value !== null && field.value !== "")).map(([key]) => key); for (const service of p.services) { service.status = p.missing.length ? "pending_config" : service.oauth?.declared && !service.oauth.loggedIn ? "needs_login" : "connected"; service.missing = p.missing; } return clone(p); },
    addPluginProfile: async (id, name) => { const p = mockPlugin(id); if (!name.trim()) throw new Error("名称不能为空"); if ((p.profiles ?? []).some(profile => profile.name === name.trim())) throw new Error(`已经有叫「${name.trim()}」的配置了`); const profile = { id: `email-profile-${Date.now()}`, name: name.trim(), config: Object.fromEntries(Object.entries(p.config).map(([key, field]) => [key, { ...field, ...(field.sensitive ? { configured: false } : {}) }])), missing: Object.entries(p.config).filter(([, field]) => field.required).map(([key]) => key) }; (p.profiles ??= []).push(profile); return clone(p); },
    updatePluginProfile: async (id, profileId, name) => { const p = mockPlugin(id); const profile = p.profiles?.find(item => item.id === profileId); if (!profile) throw new Error("配置不存在"); if (!name.trim()) throw new Error("名称不能为空"); if ((p.profiles ?? []).some(item => item.id !== profileId && item.name === name.trim())) throw new Error(`已经有叫「${name.trim()}」的配置了`); profile.name = name.trim(); return clone(p); },
    deletePluginProfile: async (id, profileId) => { const p = mockPlugin(id); p.profiles = (p.profiles ?? []).filter(profile => profile.id !== profileId); return clone(p); },
    savePluginProfileConfig: async (id, profileId, values) => { const p = mockPlugin(id); const profile = p.profiles?.find(item => item.id === profileId); if (!profile) throw new Error("配置不存在"); for (const [key, value] of Object.entries(values)) { const field = mockProfileFields(p, profile)[key]; if (!field) throw new Error(`未声明的配置项 ${key}`); if (field.sensitive) field.configured = value !== null && value !== ""; else field.value = value; } profile.missing = Object.entries(profile.config).filter(([, field]) => field.required && !(field.sensitive ? field.configured : field.value !== undefined && field.value !== null && field.value !== "")).map(([key]) => key); return clone(p); },
    deletePlugin: async id => { const index = pluginViews.findIndex(p => p.plugin.id === id); if (index >= 0) pluginViews.splice(index, 1); emit({ type: "plugin-updates", updates: mockPluginUpdates() }); return { ok: true }; },
    addCustomPlugin: async id => { const p = makePlugin(id, "custom"); pluginViews.push(p); return clone(p); },
    startPluginOAuth: async (id, name) => { const service = mockPlugin(id).services.find(s => s.name === name); if (service?.oauth) { service.oauth.loggedIn = true; service.status = "connected"; } return { authorized: true, callbackUrl: `${globalThis.location?.origin ?? "http://localhost"}/api/plugins/oauth/callback` }; },
    disconnectPluginOAuth: async (id, name) => { const p = mockPlugin(id); const service = p.services.find(s => s.name === name); if (service?.oauth) { service.oauth.loggedIn = false; service.status = "needs_login"; } return clone(p); },
    pluginLoginStatus: async (id) => clone(mockPlugin(id).login?.status ?? { signedIn: false }),
    startPluginToolLogin: async () => ({
      kind: "device_code" as const,
      url: "https://codeforge.example/login/device",
      userCode: "F7K2-9QMX",
      expiresAt: new Date(Date.now() + 14 * 60_000).toISOString(),
      interval: 5,
    }),
    pollPluginToolLogin: async () => ({ state: "pending" as const }),
    logoutPluginToolLogin: async (id) => {
      const p = mockPlugin(id);
      if (p.login) p.login.status = { signedIn: false };
      return { ok: true as const, status: { signedIn: false } };
    },
    removePluginLoginAuto: async (id, host, username) => { const p = mockPlugin(id); p.autoLogins = (p.autoLogins ?? []).filter(entry => entry.host !== host || entry.username !== username); return clone(p); },
    pluginLogins: async id => { const p = mockPlugin(id); const logins = id === "vault" ? mockVaultLogins : id === "bitwarden" ? mockBitwardenLogins : []; return { service: p.services[0]?.name ?? id, logins: clone(logins), folders: [...new Set(logins.flatMap(login => login.folder ? [login.folder] : []))] }; },
    pluginLoginSecret: async (_id, loginId) => { const saved = mockVaultSecrets.get(loginId); const totp = saved?.totp ?? mockVaultTotps.get(loginId); return { username: mockVaultLogins.find(login => login.id === loginId)?.username ?? "", password: saved?.password ?? "mock-vault-secret", ...(totp ? { totp } : {}), ...(saved?.notes ? { notes: saved.notes } : {}) }; },
    savePluginLogin: async (id, body) => { const p = mockPlugin(id); const savedId = body.id ?? `vault-${mockVaultLogins.length + 1}`; if (id === "vault") { const existing = mockVaultLogins.find(login => login.id === body.id); const now = new Date().toISOString(); if (existing) { const prev = mockVaultSecrets.get(existing.id); const history = prev && prev.password && body.password && prev.password !== body.password ? [{ password: prev.password, replacedAt: now }, ...prev.history].slice(0, 10) : (prev?.history ?? []); Object.assign(existing, { name: body.name, username: body.username, uris: body.uris, folder: body.folder || undefined, updatedAt: now, hasPassword: Boolean(body.password), ...(body.totp !== undefined ? { hasTotp: Boolean(body.totp) } : {}) }); mockVaultSecrets.set(existing.id, { password: body.password, ...(body.totp !== undefined ? (body.totp ? { totp: body.totp } : {}) : prev?.totp ? { totp: prev.totp } : {}), ...(body.notes !== undefined ? (body.notes ? { notes: body.notes } : {}) : prev?.notes ? { notes: prev.notes } : {}), history }); } else { mockVaultLogins.push({ id: savedId, name: body.name, username: body.username, uris: body.uris, ...(body.folder ? { folder: body.folder } : {}), hasPassword: Boolean(body.password), hasTotp: Boolean(body.totp), createdAt: now, updatedAt: now }); mockVaultSecrets.set(savedId, { password: body.password, ...(body.totp ? { totp: body.totp } : {}), ...(body.notes ? { notes: body.notes } : {}), history: [] }); } if (body.totp !== undefined) { if (body.totp) mockVaultTotps.set(existing?.id ?? savedId, body.totp); else mockVaultTotps.delete(existing?.id ?? savedId); } } return { id: body.id ?? (id === "vault" ? savedId : `mock-${p.plugin.id}`) }; },
    deletePluginLogin: async (_id, loginId) => { const index = mockVaultLogins.findIndex(login => login.id === loginId); if (index >= 0) { const [removed] = mockVaultLogins.splice(index, 1); mockVaultDeleted.unshift({ ...removed!, deletedAt: new Date().toISOString() }); } return { ok: true as const }; },
    passwords: async () => {
      const sorted = [...mockVaultLogins].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      const folders = [...new Set(sorted.flatMap((item) => (item.folder ? [item.folder] : [])))].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
      return clone({ logins: sorted, deleted: mockVaultDeleted, folders });
    },
    savePassword: async (body: PasswordInput) => {
      const now = new Date().toISOString();
      const uris = body.uris.map((u) => u.trim()).filter(Boolean);
      const existing = body.id ? mockVaultLogins.find((item) => item.id === body.id) : undefined;
      if (existing) {
        const prev = mockVaultSecrets.get(existing.id) ?? { password: "", history: [] };
        const history = prev.password && body.password && prev.password !== body.password
          ? [{ password: prev.password, replacedAt: now }, ...prev.history].slice(0, 10)
          : prev.history;
        const nextFolder = body.folder === undefined ? existing.folder : (body.folder.trim() || undefined);
        const nextTotp = body.totp === undefined ? prev.totp : (body.totp.trim() || undefined);
        const nextNotes = body.notes === undefined ? prev.notes : (body.notes.trim() || undefined);
        Object.assign(existing, {
          name: body.name.trim(),
          username: body.username.trim(),
          uris,
          folder: nextFolder,
          hasPassword: Boolean(body.password),
          hasTotp: Boolean(nextTotp),
          updatedAt: now,
        });
        mockVaultSecrets.set(existing.id, { password: body.password, ...(nextTotp ? { totp: nextTotp } : {}), ...(nextNotes ? { notes: nextNotes } : {}), history });
        if (nextTotp) mockVaultTotps.set(existing.id, nextTotp);
        else mockVaultTotps.delete(existing.id);
        return { id: existing.id };
      }
      const savedId = `vault-${Date.now()}-${mockVaultLogins.length + 1}`;
      const folder = body.folder?.trim() || undefined;
      const totp = body.totp?.trim() || undefined;
      const notes = body.notes?.trim() || undefined;
      mockVaultLogins.push({
        id: savedId,
        name: body.name.trim(),
        username: body.username.trim(),
        uris,
        ...(folder ? { folder } : {}),
        hasPassword: Boolean(body.password),
        hasTotp: Boolean(totp),
        createdAt: now,
        updatedAt: now,
      });
      mockVaultSecrets.set(savedId, { password: body.password, ...(totp ? { totp } : {}), ...(notes ? { notes } : {}), history: [] });
      if (totp) mockVaultTotps.set(savedId, totp);
      return { id: savedId };
    },
    passwordSecret: async (id) => {
      const item = mockVaultLogins.find((entry) => entry.id === id) ?? mockVaultDeleted.find((entry) => entry.id === id);
      if (!item) throw new ApiError(404, "未找到这条密码。");
      const saved = mockVaultSecrets.get(id);
      return clone({
        username: item.username,
        password: saved?.password ?? "",
        ...(saved?.totp ? { totp: saved.totp } : {}),
        ...(saved?.notes ? { notes: saved.notes } : {}),
        history: saved?.history ?? [],
      });
    },
    passwordCode: async (id) => {
      const saved = mockVaultSecrets.get(id);
      const totp = saved?.totp ?? mockVaultTotps.get(id);
      if (!totp) throw new ApiError(400, "这条登录未保存两步验证密钥。");
      const period = 30;
      const now = Date.now();
      const step = Math.floor(now / 1000 / period);
      // 演示环境下按 30 秒周期生成稳定的 6 位数字验证码
      let hash = 2166136261;
      for (const ch of `${id}:${totp}:${step}`) {
        hash ^= ch.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
      }
      const code = String(Math.abs(hash) % 1_000_000).padStart(6, "0");
      const expiresAt = new Date((step + 1) * period * 1000).toISOString();
      return { code, period, expiresAt };
    },
    deletePassword: async (id, forever) => {
      const deletedIndex = mockVaultDeleted.findIndex((entry) => entry.id === id);
      if (deletedIndex >= 0) {
        mockVaultDeleted.splice(deletedIndex, 1);
        mockVaultSecrets.delete(id);
        mockVaultTotps.delete(id);
        return { ok: true as const };
      }
      const index = mockVaultLogins.findIndex((entry) => entry.id === id);
      if (index >= 0) {
        const [removed] = mockVaultLogins.splice(index, 1);
        if (forever) {
          mockVaultSecrets.delete(id);
          mockVaultTotps.delete(id);
        } else {
          mockVaultDeleted.unshift({ ...removed!, deletedAt: new Date().toISOString() });
        }
      }
      return { ok: true as const };
    },
    restorePassword: async (id) => {
      const index = mockVaultDeleted.findIndex((entry) => entry.id === id);
      if (index < 0) throw new ApiError(404, "最近删除中没有这条记录。");
      const [item] = mockVaultDeleted.splice(index, 1);
      const { deletedAt: _deletedAt, ...restored } = item!;
      mockVaultLogins.push({ ...restored, updatedAt: new Date().toISOString() });
      return { ok: true as const };
    },
    importPasswords: async (rows) => {
      let added = 0;
      let skipped = 0;
      const now = new Date().toISOString();
      for (const row of rows) {
        const name = row.name.trim();
        const username = row.username.trim();
        const uris = row.uris.map((u) => u.trim()).filter(Boolean);
        const dup = mockVaultLogins.some((entry) =>
          entry.name === name && entry.username === username && (uris.length === 0 ? entry.uris.length === 0 : uris.some((u) => entry.uris.includes(u))),
        );
        if (dup) { skipped += 1; continue; }
        const savedId = `vault-imp-${Date.now()}-${mockVaultLogins.length + 1}`;
        const folder = row.folder?.trim() || undefined;
        const totp = row.totp?.trim() || undefined;
        const notes = row.notes?.trim() || undefined;
        mockVaultLogins.push({ id: savedId, name, username, uris, ...(folder ? { folder } : {}), hasPassword: Boolean(row.password), hasTotp: Boolean(totp), createdAt: now, updatedAt: now });
        mockVaultSecrets.set(savedId, { password: row.password, ...(totp ? { totp } : {}), ...(notes ? { notes } : {}), history: [] });
        if (totp) mockVaultTotps.set(savedId, totp);
        added += 1;
      }
      return { added, skipped };
    },
    importPasswordsFromPlugin: async (pluginId) => {
      const source = pluginId === "bitwarden" ? mockBitwardenLogins : [];
      let added = 0;
      let skipped = 0;
      const now = new Date().toISOString();
      for (const item of source) {
        const dup = mockVaultLogins.some((entry) =>
          entry.name === item.name && entry.username === item.username && (item.uris.length === 0 ? entry.uris.length === 0 : item.uris.some((u) => entry.uris.includes(u))),
        );
        if (dup) { skipped += 1; continue; }
        const savedId = `vault-mig-${Date.now()}-${mockVaultLogins.length + 1}`;
        mockVaultLogins.push({ ...clone(item), id: savedId, createdAt: now, updatedAt: now });
        mockVaultSecrets.set(savedId, { password: "migrated-demo-password", ...(item.hasTotp ? { totp: "JBSWY3DPEHPK3PXP" } : {}), history: [] });
        if (item.hasTotp) mockVaultTotps.set(savedId, "JBSWY3DPEHPK3PXP");
        added += 1;
      }
      return { added, skipped };
    },
    exportPasswords: async () => {
      const esc = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
      const header = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp";
      const lines = mockVaultLogins.map((item) => {
        const secret = mockVaultSecrets.get(item.id);
        return [
          item.folder ?? "",
          "",
          "login",
          item.name,
          secret?.notes ?? "",
          "",
          "0",
          item.uris.join(","),
          item.username,
          secret?.password ?? "",
          secret?.totp ?? "",
        ].map(esc).join(",");
      });
      return [header, ...lines].join("\n") + "\n";
    },
    pluginProviderHost: async () => clone({ status: "running" as const, bunVersion: "1.4.2", bunInstalled: true, pid: 41234, idleMs: 600_000 }),
    approvePlugin: async (id) => {
      const p = mockPlugin(id);
      p.plugin.needsApproval = false;
      p.plugin.capabilityChanges = undefined;
      p.plugin.enabled = true;
      return clone(p);
    },
    pluginProviders: async (id) => {
      const p = mockPlugin(id);
      return clone({
        providers: p.providers ?? [],
        providerHost: p.providerHost ?? { status: "running" as const, bunVersion: "1.4.2", bunInstalled: true, pid: 41234, idleMs: 600_000 },
      });
    },
    refreshPluginModels: async (id, providerId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      return clone({ models: prov?.models ?? [], plugin: p });
    },
    setPluginModelOverride: async (id, providerId, body) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const model = prov?.models.find((item) => item.id === body.modelId);
      if (!prov || !model) throw new ApiError(400, `模型 ${body.modelId} 不在这个供应商的模型列表里。`);
      const key = `${id}/${providerId}/${model.id}`;
      if (!mockPluginModelOriginals.has(key)) mockPluginModelOriginals.set(key, clone(model));
      Object.assign(model, body.override ? { ...body.override, overridden: true } : { ...mockPluginModelOriginals.get(key), overridden: false });
      return clone({ providers: p.providers ?? [] });
    },
    pluginProviderUsage: async (id, providerId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      return clone(prov?.usage ?? { windows: [], error: "演示模式暂无实时额度数据。", fetchedAt: new Date().toISOString() });
    },
    setPluginActiveAccount: async (id, providerId, accountId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      if (prov) {
        prov.activeAccountId = accountId;
        for (const acc of prov.accounts) acc.active = acc.id === accountId;
      }
      return clone(p);
    },
    deletePluginAccount: async (id, providerId, accountId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      if (prov) {
        prov.accounts = prov.accounts.filter((acc) => acc.id !== accountId);
        if (prov.activeAccountId === accountId) {
          prov.activeAccountId = prov.accounts[0]?.id;
          if (prov.accounts[0]) prov.accounts[0].active = true;
        }
      }
      return clone(p);
    },
    pluginAuthPrompt: async () => ({ prompt: null }),
    pluginAuthApiKey: async (id, providerId, body) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const nowIso = new Date().toISOString();
      const accountId = body.accountId ?? `acc-${Date.now()}`;
      if (prov) {
        for (const acc of prov.accounts) acc.active = false;
        const existing = prov.accounts.find((acc) => acc.id === accountId);
        if (existing) {
          existing.active = true;
          existing.status = "logged_in";
          existing.lastError = undefined;
          existing.updatedAt = nowIso;
          if (body.displayName?.trim()) existing.displayName = body.displayName.trim();
        } else {
          prov.accounts.push({
            id: accountId,
            providerId,
            displayName: body.displayName?.trim() || "个人账号",
            authType: "api",
            active: true,
            status: "logged_in",
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
        prov.activeAccountId = accountId;
        prov.signIn = undefined;
      }
      return clone({ accountId, models: prov?.models ?? [], plugin: p });
    },
    pluginAuthStart: async (id, providerId, body) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      const session = {
        sessionId: `mock-signin-${Date.now()}`,
        pluginId: id,
        providerId,
        methodIndex: body.methodIndex,
        kind: (prov?.cli?.declared ? "local_cli" : id === "chatgpt" ? "loopback_paste" : id === "zcode" ? "server_poll" : "device_code") as import("../../shared/types.ts").PluginSignInKind,
        status: "waiting" as const,
        url: id === "chatgpt" ? "https://auth.example.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback" : "https://example.com/login/device",
        ...(id === "copilot" ? { userCode: "ABCD-1234" } : {}),
        ...(id === "chatgpt" ? { loopbackPasteAllowed: true } : {}),
        ...(prov?.cli?.declared ? { localCliNote: "这是运行 Hob 的那台机器上的登录，不是你当前使用的设备。" } : {}),
        createdAt: nowIso,
        expiresAt,
      };
      if (prov) prov.signIn = session;
      return clone(session);
    },
    pluginAuthSession: async (id, providerId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      if (prov?.signIn) return clone(prov.signIn);
      const nowIso = new Date().toISOString();
      return { sessionId: "none", pluginId: id, providerId, methodIndex: 0, kind: "device_code", status: "cancelled", createdAt: nowIso, expiresAt: nowIso };
    },
    pluginAuthPaste: async (id, providerId, body) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const nowIso = new Date().toISOString();
      if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(body.url.trim())) {
        throw new Error("只接受本次登录发出的本机回调地址（127.0.0.1），其他地址已拒绝。");
      }
      if (prov) {
        const accountId = `acc-${Date.now()}`;
        for (const acc of prov.accounts) acc.active = false;
        prov.accounts.push({ id: accountId, providerId, displayName: "user@example.com", authType: "oauth", active: true, status: "logged_in", plan: "Plus", createdAt: nowIso, updatedAt: nowIso });
        prov.activeAccountId = accountId;
        prov.signIn = { ...(prov.signIn ?? { sessionId: body.sessionId, pluginId: id, providerId, methodIndex: 0, kind: "loopback_paste" as const, createdAt: nowIso, expiresAt: nowIso }), status: "completed" as const, accountId };
        return clone(prov.signIn);
      }
      return { sessionId: body.sessionId, pluginId: id, providerId, methodIndex: 0, kind: "loopback_paste", status: "completed", createdAt: nowIso, expiresAt: nowIso };
    },
    pluginAuthCode: async (id, providerId, body) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const nowIso = new Date().toISOString();
      if (prov) {
        const accountId = `acc-${Date.now()}`;
        for (const acc of prov.accounts) acc.active = false;
        prov.accounts.push({ id: accountId, providerId, displayName: "user@example.com", authType: "oauth", active: true, status: "logged_in", createdAt: nowIso, updatedAt: nowIso });
        prov.activeAccountId = accountId;
        prov.signIn = { ...(prov.signIn ?? { sessionId: body.sessionId, pluginId: id, providerId, methodIndex: 0, kind: "code" as const, createdAt: nowIso, expiresAt: nowIso }), status: "completed" as const, accountId };
        return clone(prov.signIn);
      }
      return { sessionId: body.sessionId, pluginId: id, providerId, methodIndex: 0, kind: "code", status: "completed", createdAt: nowIso, expiresAt: nowIso };
    },
    pluginAuthCancel: async (id, providerId, sessionId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const nowIso = new Date().toISOString();
      const cancelled = { ...(prov?.signIn ?? { sessionId, pluginId: id, providerId, methodIndex: 0, kind: "device_code" as const, createdAt: nowIso, expiresAt: nowIso }), status: "cancelled" as const };
      if (prov) prov.signIn = undefined;
      return clone(cancelled);
    },
    pluginProviderCli: async (id, providerId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      return clone(prov?.cli ?? { declared: false });
    },
    installPluginProviderCli: async (id, providerId) => {
      const p = mockPlugin(id);
      const prov = p.providers?.find((item) => item.providerId === providerId);
      const next = { declared: true, name: prov?.cli?.name ?? "agy CLI", installed: true, installing: false };
      if (prov) prov.cli = next;
      return clone(next);
    },
    search: async () => ({
      ...(GIVEN ? { given: {} } : {}),
      providers: db.settings.settings.search.map((p) => {
        if (p.name === "openai") {
          const matched = p.providerId
            ? db.settings.settings.providers.find((mp) => mp.id === p.providerId && ((mp.kind === "builtin" && mp.id === "openai") || (mp.kind === "custom" && mp.api === "openai-responses")))
            : undefined;
          return {
            ...p,
            keyConfigured: p.providerId ? Boolean(matched) : false,
            ...(p.providerId ? { resolvedProviderMissing: !matched } : {}),
            standaloneKeyConfigured: false,
          };
        }
        return { ...p, keyConfigured: !GIVEN && (p.name === "exa" || p.name === "tavily") };
      }),
    }),
    putSearch: async (revision, providers) => {
      if (revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改，已刷新");
      db.settings = { revision: revision + 1, settings: { ...db.settings.settings, search: providers } };
      return clone(db.settings);
    },
    testSearch: async () => ({ ok: false, error: "演示模式不连接搜索服务商。" }),
    imageTest: async (): Promise<ImageTestResult> => ({
      ok: false,
      error: "演示模式不连接图像生成接口；正式运行时会实际生成图片。",
    }),
    putSettings: async (revision, patch) => {
      if (revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改，已刷新");
      const models = patch.models ?? {};
      const nextBackground = mergeBackgroundModels(db.settings.settings.models, models);
      db.settings = {
        revision: db.settings.revision + 1,
        settings: {
          general: {
            ...db.settings.settings.general,
            ...(patch.general ?? {}),
            aboutYou: { ...db.settings.settings.general.aboutYou, ...(patch.general?.aboutYou ?? {}) },
            background: { ...db.settings.settings.general.background, ...patch.general?.background },
            proactive: { ...proactiveSettings(db.settings.settings.general), ...patch.general?.proactive },
            feed: { ...feedSettings(db.settings.settings.general), ...patch.general?.feed },
          },
          models: {
            roster: models.roster ?? db.settings.settings.models.roster,
            conversation: models.conversation ?? db.settings.settings.models.conversation,
            work: models.work ?? db.settings.settings.models.work,
            ...(nextBackground?.assist ? { suggest: nextBackground.assist } : {}),
            ...(nextBackground ? { background: nextBackground } : {}),
            thinkingChoice: models.thinkingChoice ?? db.settings.settings.models.thinkingChoice,
            ...(models.compaction ? { compaction: models.compaction } : {}),
            ...(models.thinking ?? db.settings.settings.models.thinking
              ? { thinking: models.thinking ?? db.settings.settings.models.thinking }
              : {}),
          },
          providers: db.settings.settings.providers,
          image: db.settings.settings.image,
          search: db.settings.settings.search,
          skills: patch.skills ?? db.settings.settings.skills,
          usage: db.settings.settings.usage,
          work: { ...db.settings.settings.work, ...(patch.work ?? {}) },
          push: { ...db.settings.settings.push, ...(patch.push ?? {}) },
          ...(db.settings.settings.desktop ? { desktop: db.settings.settings.desktop } : {}),
          ...(db.settings.settings.claude ? { claude: db.settings.settings.claude } : {}),
          ...(db.settings.settings.knowledge ? { knowledge: db.settings.settings.knowledge } : {}),
          ...(db.settings.settings.backup ? { backup: db.settings.settings.backup } : {}),
          ...(patch.cleanup || db.settings.settings.cleanup
            ? {
                cleanup: {
                  enabled: false,
                  jobWorkDays: 7,
                  jobWorkMaxGb: 20,
                  diskFreeMinPercent: 10,
                  jobWork: true,
                  cache: true,
                  migrationBackups: true,
                  ...(db.settings.settings.cleanup ?? {}),
                  ...(patch.cleanup ?? {}),
                },
              }
            : {}),
        },
      };
      mockBackup = { ...mockBackup, revision: db.settings.revision };
      return clone(db.settings);
    },
    changePassword: async (old) => {
      if (old !== "test") throw new ApiError(403, "旧密码不正确");
    },
    about: async () => ({
      version: "1.16.0",
      home: "/var/lib/hob",
      update: clone(mockUpdate),
      desktop: clone(desktop),
    }),
    memory: async () => clone({ ...memory, revision: db.settings.revision }),
    putMemory: async (revision, provider: MemoryProvider) => {
      if (revision !== db.settings.revision) throw new ApiError(409, "设置已在别处修改，已刷新");
      if (provider === "lore" && !memory.lore.configured) {
        throw new ApiError(400, "Lore 尚未配置：请先填写服务地址和 Token 并测试连接");
      }
      if (provider === "kioku" && !memory.kioku.configured) {
        throw new ApiError(400, "Kioku 尚未配置完成：请先通过浏览器授权登录，或填写服务地址与 API Key。");
      }
      memory.provider = provider;
      memory.providerExplicit = true;
      db.settings.revision += 1;
      memory.revision = db.settings.revision;
      return clone(memory);
    },
    putLore: async (body) => {
      const baseUrl = body.baseUrl.trim().replace(/\/+$/, "");
      if (!baseUrl) throw new ApiError(400, "Lore 服务地址不能为空");
      const sameBase = memory.lore.baseUrl === baseUrl;
      memory.lore = {
        configured: sameBase ? memory.lore.tokenConfigured : Boolean(body.token),
        baseUrl,
        source: "config",
        tokenConfigured: sameBase ? memory.lore.tokenConfigured : Boolean(body.token),
      };
      return clone({ ...memory, revision: db.settings.revision });
    },
    loreTest: async (body): Promise<LoreTestResult> => {
      const baseUrl = (body.baseUrl ?? memory.lore.baseUrl ?? "").trim().replace(/\/+$/, "");
      if (!baseUrl) return { ok: false, reason: "invalid_url" };
      if (baseUrl.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.)/.test(baseUrl)) {
        return { ok: false, reason: "insecure_http" };
      }
      if (!body.token && !memory.lore.tokenConfigured) return { ok: false, reason: "missing_token" };
      return { ok: true, baseUrl };
    },
    loreImport: async () => ({
      source: MOCK_LORE_SOURCE,
      found: true,
      baseUrl: "https://api.loremem.com",
      tokenPresent: true,
    }),
    importLore: async () => {
      memory.lore = {
        configured: true,
        baseUrl: "https://api.loremem.com",
        source: "config",
        tokenConfigured: true,
      };
      return clone({ ...memory, revision: db.settings.revision });
    },
    putKioku: async (body) => {
      if (memory.kioku.deployed) throw new ApiError(400, "Kioku 由部署配置，不能在此修改。");
      const checked = validateMockKiokuUrl(body.baseUrl);
      if (!checked.ok) throw new ApiError(400, checked.message);
      const baseUrl = checked.baseUrl;
      const sameBase = memory.kioku.baseUrl === baseUrl;
      const providedKey = body.apiKey?.trim() ?? "";
      const keyConfigured = providedKey !== "" ? true : (sameBase ? memory.kioku.keyConfigured : false);
      const canWrite = providedKey === "readonly" ? false : (sameBase && providedKey === "" ? (memory.kioku.canWrite ?? true) : true);
      memory.kioku = {
        configured: keyConfigured,
        baseUrl,
        source: "config",
        deployed: false,
        keyConfigured,
        ...(keyConfigured ? {
          keyName: "Hob",
          keyPrefix: "kk_mock",
          canWrite,
          canResolveCredentials: false,
          allowedRealms: null,
          focusRealms: null,
          envs: ["prod"],
          serverVersion: "3.0.0",
          pendingDreamCount: 2,
        } : {}),
      };
      return clone({ ...memory, revision: db.settings.revision });
    },
    kiokuTest: async (body): Promise<KiokuTestResult> => {
      const checked = validateMockKiokuUrl(body.baseUrl ?? memory.kioku.baseUrl ?? "");
      if (!checked.ok) return { ok: false, reason: checked.reason };
      const baseUrl = checked.baseUrl;
      const explicitKey = body.apiKey?.trim() ?? "";
      const effectiveKey = body.baseUrl !== undefined && baseUrl !== memory.kioku.baseUrl
        ? explicitKey
        : (explicitKey || (memory.kioku.keyConfigured ? "saved" : ""));
      if (!effectiveKey) return { ok: false, reason: "missing_key" };
      const canWrite = explicitKey ? explicitKey !== "readonly" : (memory.kioku.canWrite ?? true);
      return {
        ok: true,
        baseUrl,
        serverVersion: "3.0.0",
        keyName: "Hob",
        keyPrefix: "kk_mock",
        canWrite,
        canResolveCredentials: false,
        allowedRealms: null,
        focusRealms: null,
        envs: ["prod"],
        pendingDreamCount: 2,
      };
    },
    startKiokuDeviceAuth: async (body): Promise<KiokuDeviceStartResult> => {
      if (memory.kioku.deployed) throw new ApiError(400, "Kioku 由部署配置，不能在此修改。");
      const checked = validateMockKiokuUrl(body.baseUrl);
      if (!checked.ok) throw new ApiError(400, checked.message);
      const baseUrl = checked.baseUrl;
      const id = `kd-mock-${++kiokuDeviceSeq}`;
      const expiresAtMs = Date.now() + 10 * 60_000;
      kiokuDeviceFlows.set(id, { baseUrl, polls: 0, cancelled: false, expiresAtMs });
      return {
        id,
        baseUrl,
        userCode: "HOB2-K9MX",
        verificationUrl: `${baseUrl}/device`,
        expiresAt: new Date(expiresAtMs).toISOString(),
        interval: 1,
      };
    },
    pollKiokuDeviceAuth: async (id): Promise<KiokuDevicePollResult> => {
      const flow = kiokuDeviceFlows.get(id);
      if (!flow) throw new ApiError(404, "授权流程不存在或已失效。");
      if (flow.cancelled) return { status: "cancelled" };
      if (Date.now() >= flow.expiresAtMs) {
        kiokuDeviceFlows.delete(id);
        return { status: "expired" };
      }
      flow.polls += 1;
      if (flow.polls < 2) return { status: "pending" };
      kiokuDeviceFlows.delete(id);
      memory.kioku = {
        configured: true,
        baseUrl: flow.baseUrl,
        source: "config",
        deployed: false,
        keyConfigured: true,
        keyName: "Hob",
        keyPrefix: "kk_mock",
        canWrite: true,
        canResolveCredentials: false,
        allowedRealms: null,
        focusRealms: null,
        envs: ["prod"],
        serverVersion: "3.0.0",
        pendingDreamCount: 2,
      };
      if (!memory.providerExplicit) memory.provider = "kioku";
      return { status: "approved", memory: clone({ ...memory, revision: db.settings.revision }) };
    },
    cancelKiokuDeviceAuth: async (id) => {
      const flow = kiokuDeviceFlows.get(id);
      if (flow) flow.cancelled = true;
      kiokuDeviceFlows.delete(id);
      return { ok: true };
    },
    kiokuImport: async (): Promise<KiokuImportView> => ({
      source: MOCK_KIOKU_SOURCE,
      found: true,
      items: clone(MOCK_KIOKU_PROFILES),
    }),
    importKioku: async (profile?: string) => {
      if (memory.kioku.deployed) throw new ApiError(400, "Kioku 由部署配置，不能在此修改。");
      const picked = profile
        ? MOCK_KIOKU_PROFILES.find((item) => item.profile === profile)
        : MOCK_KIOKU_PROFILES[0];
      if (!picked || !picked.keyPresent) throw new ApiError(400, "未找到可导入的配置。");
      memory.kioku = {
        configured: true,
        baseUrl: picked.baseUrl,
        source: "config",
        deployed: false,
        keyConfigured: true,
        keyName: picked.profile,
        keyPrefix: "kk_mock",
        canWrite: true,
        canResolveCredentials: false,
        allowedRealms: null,
        focusRealms: null,
        envs: ["prod"],
        serverVersion: "3.0.0",
        pendingDreamCount: 2,
      };
      return clone({ ...memory, revision: db.settings.revision });
    },
    migrateLocalMemoryToKioku: async (): Promise<LocalMemoryMigrateResult> => {
      if (!memory.kioku.configured) {
        throw new ApiError(400, "Kioku 尚未配置完成：请先通过浏览器授权登录，或填写服务地址与 API Key。");
      }
      if (memory.kioku.canWrite === false) {
        throw new ApiError(400, "当前 Kioku API Key 没有写入权限，无法导入本地记忆。");
      }
      const total = memory.localMemory.entryCount;
      const skipped = memory.localMemory.migratedCount;
      const imported = memory.localMemory.remainingCount;
      memory.localMemory = {
        hasEntries: total > 0,
        entryCount: total,
        migratedCount: total,
        remainingCount: 0,
      };
      return {
        total,
        imported,
        skipped,
        failed: 0,
        errors: [],
        localMemory: clone(memory.localMemory),
      };
    },
    items: async (assistantId, query) => {
      const { slice, hasMore, hasMoreAfter } = mockSlice(db.items[assistantId] ?? [], query, scene.startsWith("card-showcase-") ? 120 : 50);
      const pageIds = new Set(slice.map((item) => item.id));
      const starredIds = stars.filter((s) => s.conversation.kind === "assistant" && s.conversation.id === assistantId && pageIds.has(s.itemId)).map((s) => s.itemId);
      return {
        items: clone(slice),
        approvals: clone(Object.values(db.approvals)),
        jobs: clone(Object.values(db.jobs)),
        drafts: clone(Object.values(db.drafts)),
        delegations: clone(Object.values(db.delegations)),
        cards: clone(Object.values(db.cards)),
        hasMore,
        ...(hasMoreAfter !== undefined ? { hasMoreAfter } : {}),
        ...(starredIds.length ? { starredIds } : {}),
      };
    },
    exportAssistant: async (assistantId, topicId) => {
      const a = assistant(assistantId);
      if (!a) throw new ApiError(404, "助手不存在");
      const topic = topicId ? db.assistantTopics.find((item) => item.id === topicId && item.assistantId === assistantId) : undefined;
      if (topicId && !topic) throw new ApiError(404, "话题不存在");
      const key = topic ? `${assistantId}@${topic.id}` : assistantId;
      const messages = itemsToExportMessages(db.items[key] ?? [], {
        defaultAssistantName: a.name,
        assistantName: (id) => db.assistants.find((item) => item.id === id)?.name,
        formatTime: (iso) => iso.slice(0, 19).replace("T", " "),
        job: (id) => db.jobs[id],
        approval: (id) => db.approvals[id],
        card: (id) => db.cards[id],
        delegation: (id) => db.delegations[id],
        draft: (id) => db.drafts[id],
        topic: (id) => db.groups.find((item) => item.id === id) ?? db.assistantTopics.find((item) => item.id === id),
      });
      const title = topic ? `${a.name} · ${topic.name}` : a.name;
      const subtitle = topic ? (topic.closeNote || a.duty || undefined) : (a.duty || undefined);
      const now = new Date().toISOString();
      return {
        filename: safeExportFilename(title, now.slice(0, 10)),
        content: formatConversationMarkdown({
          title,
          ...(subtitle ? { subtitle } : {}),
          exportedAt: now.slice(0, 19).replace("T", " "),
          messages,
        }),
      };
    },
    profile: async (assistantId) => {
      const a = assistant(assistantId);
      if (!a) throw new Error(`没有这个助手：${assistantId}`);
      const p: Profile = {
        assistant: clone(a),
        rules: clone(db.rules[assistantId] ?? []),
        routines: clone(db.routines.filter((r) => r.assistantId === assistantId)),
        worklog: clone(db.worklog[assistantId] ?? []),
      };
      return p;
    },
    sendMessage: async (assistantId, body) => {
      // 演示「未送达」：发这句就当网络断了
      if (body.text === "模拟发送失败") throw new Error("网络连接已断开");
      const time = new Date().toISOString();
      for (const approval of Object.values(db.approvals)) {
        if (approval.assistantId !== assistantId || approval.source !== "router" || approval.status !== "pending") continue;
        approval.status = "expired";
        emit({ type: "approval", approval: clone(approval) });
      }
      const item: Item = {
        kind: "user",
        id: uid("mock-u"),
        at: time,
        text: body.text,
        quote: body.quote,
        files: body.files && body.files.length ? body.files : undefined,
      };
      pushItem(assistantId, item);
      touch(assistantId, body.text);
      setAssistant(assistantId, { busy: true, unread: 0, readAt: item.at });
      if (scene === "readme-assistant" && assistantId === "hob") {
        playReadmeJob();
        return { item };
      }
      setTimeout(() => {
        pushItem(assistantId, {
          kind: "assistant",
          id: uid("mock-a"),
          at: new Date().toISOString(),
          text: "收到。",
        });
        touch(assistantId, "收到。");
        setAssistant(assistantId, { busy: false });
      }, 320);
      return { item };
    },
    stopAssistant: async (assistantId) => setAssistant(assistantId, { busy: false }),
    compactAssistant: async (assistantId) => {
      if (!assistant(assistantId)) throw new ApiError(404, "助手不存在");
      return { ok: true, compacted: true, contextPercent: 12 };
    },
    compactAssistantTopic: async (assistantId, topicId) => {
      if (!db.assistantTopics.some((topic) => topic.assistantId === assistantId && topic.id === topicId)) throw new ApiError(404, "话题不存在");
      return { ok: true, compacted: true, contextPercent: 12 };
    },
    markRead: async (assistantId) => setAssistant(assistantId, { unread: 0, readAt: new Date().toISOString() }),
    assistantTopics: async (assistantId) => clone(db.assistantTopics.filter((t) => t.assistantId === assistantId)),
    createAssistantTopic: async (assistantId, body) => {
      const a = assistant(assistantId);
      if (!a) throw new ApiError(404, "助手不存在");
      if (!a.topics) throw new ApiError(400, "这个助手是单会话模式，先在助手设置里改成多话题");
      const rawTitle = body.title?.trim();
      if (rawTitle && [...rawTitle].length > 40) throw new ApiError(400, `话题名最多 40 字（现在 ${[...rawTitle].length} 字）`);
      const cwd = body.cwd?.trim();
      if (cwd && a.cwd) throw new ApiError(400, `助手绑定了工作目录 ${a.cwd}，话题沿用它，不能另外绑定`);
      if (cwd && !cwd.startsWith("/") && !cwd.startsWith("~") && !parseComputerPlace(cwd)) throw new ApiError(400, "工作目录必须填写绝对路径（如 /workspace/app）。");
      const text = body.text?.trim() ?? "";
      const name = rawTitle || (text ? ([...text].length > 20 ? `${[...text].slice(0, 20).join("")}…` : text) : "新话题");
      const now = new Date().toISOString();
      const topic: AssistantTopicSummary = {
        id: uid("tp-"),
        assistantId,
        name,
        ...(!rawTitle ? { nameAuto: true as const } : {}),
        ...(cwd ? { cwd } : {}),
        createdAt: now,
        createdBy: "user",
        unread: 0,
        readAt: now,
        busy: false,
        ...(text ? { last: { at: now, text } } : {}),
      };
      db.assistantTopics.push(topic);
      const key = `${assistantId}@${topic.id}`;
      db.items[key] = [];
      let item: Item | undefined;
      if (text || body.files?.length) {
        item = {
          kind: "user",
          id: uid("mock-u"),
          at: now,
          text,
          ...(body.quote ? { quote: body.quote } : {}),
          ...(body.files?.length ? { files: body.files } : {}),
        };
        db.items[key].push(item);
        topic.busy = true;
        emit({ type: "assistant_topic", topic: clone(topic) });
        setTimeout(() => {
          const reply: Item = { kind: "assistant", id: uid("mock-a"), at: new Date().toISOString(), text: "收到，已在新话题里记下。" };
          db.items[key].push(reply);
          emit({ type: "item", assistantId, topicId: topic.id, item: clone(reply) });
          topic.busy = false;
          topic.last = { at: reply.at, text: reply.text };
          emit({ type: "assistant_topic", topic: clone(topic) });
        }, 320);
      } else {
        emit({ type: "assistant_topic", topic: clone(topic) });
      }
      return { topic: clone(topic), ...(item ? { item: clone(item) } : {}) };
    },
    renameAssistantTopic: async (assistantId, topicId, title) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) throw new ApiError(404, "话题不存在");
      const trimmed = title.trim();
      if (!trimmed) throw new ApiError(400, "话题名不能为空");
      if ([...trimmed].length > 40) throw new ApiError(400, `话题名最多 40 字（现在 ${[...trimmed].length} 字）`);
      delete topic.nameAuto;
      topic.name = trimmed;
      emit({ type: "assistant_topic", topic: clone(topic) });
      return clone(topic);
    },
    closeAssistantTopic: async (assistantId, topicId, body) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) throw new ApiError(404, "话题不存在");
      topic.closedAt = topic.closedAt ?? new Date().toISOString();
      if (body?.note?.trim()) topic.closeNote = body.note.trim();
      else delete topic.closeNote;
      topic.busy = false;
      emit({ type: "assistant_topic", topic: clone(topic) });
      return clone(topic);
    },
    reopenAssistantTopic: async (assistantId, topicId) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) throw new ApiError(404, "话题不存在");
      delete topic.closedAt;
      delete topic.closeNote;
      emit({ type: "assistant_topic", topic: clone(topic) });
      return clone(topic);
    },
    assistantTopicItems: async (assistantId, topicId, query) => {
      const { slice, hasMore, hasMoreAfter } = mockSlice(db.items[`${assistantId}@${topicId}`] ?? [], query);
      const pageIds = new Set(slice.map((item) => item.id));
      const starredIds = stars.filter((s) => s.conversation.kind === "topic" && s.conversation.id === topicId && pageIds.has(s.itemId)).map((s) => s.itemId);
      return {
        items: clone(slice),
        approvals: clone(Object.values(db.approvals).filter((a) => a.assistantId === assistantId && a.topicId === topicId)),
        jobs: clone(Object.values(db.jobs).filter((j) => j.assistantId === assistantId && j.topicId === topicId)),
        drafts: [],
        delegations: [],
        cards: [],
        hasMore,
        ...(hasMoreAfter !== undefined ? { hasMoreAfter } : {}),
        ...(starredIds.length ? { starredIds } : {}),
      };
    },
    sendAssistantTopicMessage: async (assistantId, topicId, body) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) throw new ApiError(404, "话题不存在");
      if (topic.closedAt) throw new ApiError(400, "这个话题已关闭，重新打开后才能发消息");
      const time = new Date().toISOString();
      const key = `${assistantId}@${topicId}`;
      const item: Item = {
        kind: "user",
        id: uid("mock-u"),
        at: time,
        text: body.text,
        ...(body.quote ? { quote: body.quote } : {}),
        ...(body.files?.length ? { files: body.files } : {}),
      };
      (db.items[key] ??= []).push(item);
      emit({ type: "item", assistantId, topicId, item: clone(item) });
      topic.last = { at: time, text: body.text };
      topic.unread = 0;
      topic.readAt = time;
      topic.busy = true;
      emit({ type: "assistant_topic", topic: clone(topic) });
      setTimeout(() => {
        const reply: Item = { kind: "assistant", id: uid("mock-a"), at: new Date().toISOString(), text: "收到。" };
        (db.items[key] ??= []).push(reply);
        emit({ type: "item", assistantId, topicId, item: clone(reply) });
        topic.last = { at: reply.at, text: reply.text };
        topic.busy = false;
        emit({ type: "assistant_topic", topic: clone(topic) });
      }, 320);
      return { item: clone(item) };
    },
    readAssistantTopic: async (assistantId, topicId) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) return;
      topic.unread = 0;
      topic.readAt = new Date().toISOString();
      emit({ type: "assistant_topic", topic: clone(topic) });
    },
    stopAssistantTopic: async (assistantId, topicId) => {
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!topic) return;
      topic.busy = false;
      emit({ type: "assistant_topic", topic: clone(topic) });
    },
    enableAssistantTopics: async (assistantId) => {
      const a = assistant(assistantId);
      if (!a) throw new ApiError(404, "助手不存在");
      if (a.primary) throw new ApiError(400, "主助手暂不支持多话题");
      if (!a.topics) {
        const now = new Date().toISOString();
        a.topics = { enabledAt: now };
        const note: Item = { kind: "note", id: uid("mock-n"), at: now, icon: "info", text: "已开启多话题，这里是主对话" };
        pushItem(assistantId, note);
        a.last = { at: now, text: note.text };
        emit({ type: "assistant", assistant: clone(a) });
      }
      return clone(a);
    },
    assistantTopicConfig: async (assistantId, topicId): Promise<TopicConfigView> => {
      const a = assistant(assistantId);
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!a || !topic) throw new ApiError(404, "话题不存在");
      const parentRules = db.rules[assistantId] ?? [];
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      const rules: EffectiveRule[] = [
        ...parentRules.flatMap((rule): EffectiveRule[] => {
          if (Object.prototype.hasOwnProperty.call(rov.hidden, rule.id)) return [];
          const changed = Object.prototype.hasOwnProperty.call(rov.changed, rule.id) ? rov.changed[rule.id] : undefined;
          if (!changed) return [{ ...rule, from: "parent" }];
          return [{ id: rule.id, text: changed.text, changedAt: changed.changedAt, from: "parent", changed: true }];
        }),
        ...rov.own.map((rule): EffectiveRule => ({ ...rule, from: "topic" })),
      ];
      const hiddenRules = parentRules.filter((rule) => Object.prototype.hasOwnProperty.call(rov.hidden, rule.id));
      const models = db.settings.settings.models;
      const modelEntry = (key: "conversation" | "work") => {
        const topicPick = topic.overrides?.models?.[key];
        const assistantPick = a.models?.[key];
        const inheritedPick = assistantPick ?? models[key];
        const inheritedSource = assistantPick ? "assistant" : "global";
        const pick = topicPick ?? inheritedPick;
        const source: "topic" | "assistant" | "global" = topicPick ? "topic" : inheritedSource;
        return { source, pick, inherited: { source: inheritedSource, pick: inheritedPick } };
      };
      return clone({
        rules,
        hiddenRules,
        models: { conversation: modelEntry("conversation"), work: modelEntry("work") },
        ...(a.cwd ? { cwd: { path: a.cwd, source: "assistant" as const } } : topic.cwd ? { cwd: { path: topic.cwd, source: "topic" as const } } : {}),
      });
    },
    patchAssistantTopicConfig: async (assistantId, topicId, patch) => {
      const a = assistant(assistantId);
      const topic = db.assistantTopics.find((t) => t.id === topicId && t.assistantId === assistantId);
      if (!a || !topic) throw new ApiError(404, "话题不存在");
      if (patch.models) {
        const nextModels = { ...(topic.overrides?.models ?? {}) };
        for (const key of ["conversation", "work"] as const) {
          if (!(key in patch.models)) continue;
          const val = patch.models[key];
          if (val === null) delete nextModels[key];
          else if (val) nextModels[key] = val;
        }
        topic.overrides = { ...(topic.overrides ?? {}), models: nextModels };
        emit({ type: "assistant_topic", topic: clone(topic) });
      }
      const parentRules = db.rules[assistantId] ?? [];
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      const rules: EffectiveRule[] = [
        ...parentRules.flatMap((rule): EffectiveRule[] => {
          if (Object.prototype.hasOwnProperty.call(rov.hidden, rule.id)) return [];
          const changed = Object.prototype.hasOwnProperty.call(rov.changed, rule.id) ? rov.changed[rule.id] : undefined;
          if (!changed) return [{ ...rule, from: "parent" }];
          return [{ id: rule.id, text: changed.text, changedAt: changed.changedAt, from: "parent", changed: true }];
        }),
        ...rov.own.map((rule): EffectiveRule => ({ ...rule, from: "topic" })),
      ];
      const hiddenRules = parentRules.filter((rule) => Object.prototype.hasOwnProperty.call(rov.hidden, rule.id));
      const models = db.settings.settings.models;
      const modelEntry = (key: "conversation" | "work") => {
        const topicPick = topic.overrides?.models?.[key];
        const assistantPick = a.models?.[key];
        const inheritedPick = assistantPick ?? models[key];
        const inheritedSource = assistantPick ? "assistant" : "global";
        const pick = topicPick ?? inheritedPick;
        const source: "topic" | "assistant" | "global" = topicPick ? "topic" : inheritedSource;
        return { source, pick, inherited: { source: inheritedSource, pick: inheritedPick } };
      };
      return clone({
        rules,
        hiddenRules,
        models: { conversation: modelEntry("conversation"), work: modelEntry("work") },
        ...(a.cwd ? { cwd: { path: a.cwd, source: "assistant" as const } } : topic.cwd ? { cwd: { path: topic.cwd, source: "topic" as const } } : {}),
      });
    },
    addAssistantTopicRule: async (assistantId, topicId, body) => {
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      const rule: Rule = { id: uid("tp-r"), text: body.text.trim(), changedAt: new Date().toISOString() };
      rov.own.push(rule);
      emit({ type: "profile", assistantId });
      return { ok: true, rule: clone(rule) };
    },
    updateAssistantTopicRule: async (assistantId, topicId, ruleId, patch) => {
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      const now = new Date().toISOString();
      const text = patch.text.trim();
      const own = rov.own.find((r) => r.id === ruleId);
      if (own) {
        Object.assign(own, { text, changedAt: now });
        emit({ type: "profile", assistantId });
        return { ok: true, rule: clone(own) };
      }
      const parent = (db.rules[assistantId] ?? []).find((r) => r.id === ruleId);
      if (!parent) throw new ApiError(404, "规则不存在");
      rov.changed[ruleId] = { text, changedAt: now };
      emit({ type: "profile", assistantId });
      return { ok: true, rule: clone({ ...parent, ...rov.changed[ruleId] }) };
    },
    deleteAssistantTopicRule: async (assistantId, topicId, ruleId) => {
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      if (rov.own.some((r) => r.id === ruleId)) {
        rov.own = rov.own.filter((r) => r.id !== ruleId);
      } else {
        delete rov.changed[ruleId];
        rov.hidden[ruleId] = new Date().toISOString();
      }
      emit({ type: "profile", assistantId });
    },
    resetAssistantTopicRule: async (assistantId, topicId, ruleId) => {
      const rov = assistantRuleOverridesOf(assistantId, topicId);
      delete rov.changed[ruleId];
      delete rov.hidden[ruleId];
      emit({ type: "profile", assistantId });
    },
    groupProfile: async (id) => {
      const selected = db.groups.find((g) => g.id === id);
      const group = db.groups.find((g) => g.id === (selected?.parentId ?? id));
      if (!selected || !group) throw new ApiError(404, "群不存在。");
      const isTopic = Boolean(selected.parentId);
      const ov: TopicOverrides = isTopic ? (selected.overrides ?? {}) : {};
      const models = db.settings.settings.models;
      const groupDef = readGroupDefaultModel(group.models);
      const topicDef = isTopic ? readGroupDefaultModel(ov.models) : undefined;
      const defaultModel: GroupDefaultModel = topicDef
        ? { source: "topic", pick: topicDef, ...(groupDef ? { inherited: { source: "group", pick: groupDef } } : {}) }
        : groupDef
          ? { source: "group", pick: groupDef }
          : { source: "eachMember" };
      const memberModels = Object.fromEntries(group.members.map((aid) => {
        const member = db.assistants.find((a) => a.id === aid);
        const candidates: readonly (readonly [GroupMemberModel["source"], ModelPick | undefined])[] = [
          ...(isTopic ? ([["topicMember", readGroupMemberModel(ov.memberModels?.[aid])]] as const) : []),
          ["member", readGroupMemberModel(group.memberModels?.[aid])],
          ...(isTopic ? ([["topic", topicDef]] as const) : []),
          ["group", groupDef],
          ["assistant", member?.models?.conversation],
          ["global", models.conversation],
        ];
        const hit = candidates.find(([, pick]) => Boolean(pick))!;
        const inheritedHit = candidates.slice(1).find(([, pick]) => Boolean(pick))!;
        const resolved: GroupMemberModel = {
          source: hit[0],
          pick: hit[1]!,
          inherited: { source: (inheritedHit[0] === "topicMember" ? "global" : inheritedHit[0]) as InheritedGroupModel["source"], pick: inheritedHit[1]! },
        };
        return [aid, resolved];
      }));
      const parentRules = groupRules[group.id] ?? [];
      const rov = isTopic ? ruleOverridesOf(selected.id) : undefined;
      const rules: EffectiveRule[] = isTopic && rov
        ? [
          ...parentRules.flatMap((rule): EffectiveRule[] => {
            if (Object.prototype.hasOwnProperty.call(rov.hidden, rule.id)) return [];
            const changed = Object.prototype.hasOwnProperty.call(rov.changed, rule.id) ? rov.changed[rule.id] : undefined;
            if (!changed) return [{ ...rule, from: "parent" }];
            return [{ id: rule.id, text: changed.text, changedAt: changed.changedAt, from: "parent", changed: true }];
          }),
          ...rov.own.map((rule): EffectiveRule => ({ ...rule, from: "topic" })),
        ]
        : parentRules.map((rule) => ({ ...rule, from: "parent" as const }));
      const hiddenRules = isTopic && rov ? parentRules.filter((rule) => Object.prototype.hasOwnProperty.call(rov.hidden, rule.id)) : [];
      return clone({
        group: selected,
        rules,
        hiddenRules,
        replyMode: { value: selected.replyMode ?? "owner", source: isTopic && ov.replyMode !== undefined ? "topic" as const : "group" as const },
        defaultModel,
        memberModels,
      });
    },
    groupSkills: async (id) => clone(db.assistantSkills[db.groups.find((g) => g.id === id)?.parentId ?? id] ?? []),
    patchGroupSkill: async (id, name, enabled) => {
      const rootId = db.groups.find((g) => g.id === id)?.parentId ?? id;
      const skill = db.assistantSkills[rootId]?.find((s) => s.name === name);
      if (!skill) throw new ApiError(404, "技能不存在。");
      skill.enabled = enabled;
      return clone(skill);
    },
    rollbackGroupSkill: async (id, name) => {
      const rootId = db.groups.find((g) => g.id === id)?.parentId ?? id;
      const skill = db.assistantSkills[rootId]?.find((s) => s.name === name);
      if (!skill || skill.version < 2) throw new ApiError(400, "没有可回退的版本。");
      skill.version--;
      return clone(skill);
    },
    deleteGroupSkill: async (id, name) => {
      const rootId = db.groups.find((g) => g.id === id)?.parentId ?? id;
      db.assistantSkills[rootId] = (db.assistantSkills[rootId] ?? []).filter((s) => s.name !== name);
      return { ok: true };
    },
    deleteGroupRule: async (id, ruleId) => {
      const selected = db.groups.find((g) => g.id === id);
      if (selected?.parentId) {
        const rov = ruleOverridesOf(id);
        if (rov.own.some((rule) => rule.id === ruleId)) {
          rov.own = rov.own.filter((rule) => rule.id !== ruleId);
          return;
        }
        delete rov.changed[ruleId];
        rov.hidden[ruleId] = new Date().toISOString();
        return;
      }
      groupRules[id] = (groupRules[id] ?? []).filter((rule) => rule.id !== ruleId);
    },
    resetGroupRule: async (id, ruleId) => {
      const rov = ruleOverridesOf(id);
      delete rov.changed[ruleId];
      delete rov.hidden[ruleId];
    },
    groups: async () => clone(db.groups),
    createGroup: async (body) => {
      const members = [...new Set(body.members)];
      if (!body.name.trim()) throw new ApiError(400, "群名不能为空。");
      if (members.length < 1) throw new ApiError(400, "群里至少要有一个助手。");
      if (!members.includes(body.ownerId)) throw new ApiError(400, "群主必须是群里的一员。");
      const cwd = body.cwd?.trim();
      if (cwd && !cwd.startsWith("/") && !cwd.startsWith("~") && !parseComputerPlace(cwd)) throw new ApiError(400, "工作目录必须填写绝对路径（如 /workspace/app）。");
      const group: Group = {
        id: uid("g-"),
        name: body.name.trim(),
        purpose: body.purpose.trim(),
        ownerId: body.ownerId,
        members,
        ...(cwd ? { cwd } : {}),
        createdAt: new Date().toISOString(),
      };
      db.groups.push({ ...group, unread: 0, busy: [] });
      db.groupItems[group.id] = [
        { kind: "note", id: uid("g"), at: group.createdAt, icon: "split", text: `已创建群「${group.name}」：${members.map(assistantName).join("、")}`, speaker: "user" },
      ];
      emitGroup(group.id);
      return clone(group);
    },
    createTopic: async (groupId, body) => {
      const group = db.groups.find((g) => g.id === groupId);
      if (!group) throw new ApiError(404, "群不存在。");
      if (group.parentId) throw new ApiError(400, "话题里不能再开话题。");
      const title = body.title.trim();
      if (!title) throw new ApiError(400, "话题名不能为空。");
      if (title.length > 40) throw new ApiError(400, "话题名最多 40 个字。");
      const cwd = body.cwd?.trim();
      if (cwd && group.cwd) throw new ApiError(400, `所属群已绑定工作目录（${group.cwd}），话题自动沿用群目录，不支持单独指定。`);
      if (cwd && !cwd.startsWith("/") && !cwd.startsWith("~") && !parseComputerPlace(cwd)) throw new ApiError(400, "工作目录必须填写绝对路径（如 /workspace/app）。");
      const now = new Date().toISOString();
      const topic: Group = {
        id: uid("g-"),
        name: title,
        purpose: group.purpose,
        ownerId: group.ownerId,
        members: [...group.members],
        overrides: {},
        ...(group.replyMode ? { replyMode: group.replyMode } : {}),
        ...(cwd ? { cwd } : {}),
        createdAt: now,
        parentId: group.id,
        createdBy: "user",
      };
      db.groups.push({ ...topic, unread: 0, busy: [] });
      db.groupItems[topic.id] = [];
      // 综合里落一张话题卡
      const card: GroupItem = { kind: "topic", id: uid("g"), at: now, topicId: topic.id, speaker: "user" };
      (db.groupItems[group.id] ??= []).push(card);
      group.last = { at: now, speaker: "user", text: `开了话题「${title}」` };
      emit({ type: "group-item", groupId: group.id, item: clone(card) });
      emitGroup(group.id);
      emitGroup(topic.id);
      return clone(topic);
    },
    closeTopic: async (topicId, body) => {
      const topic = db.groups.find((g) => g.id === topicId);
      if (!topic?.parentId) throw new ApiError(404, "话题不存在。");
      if (topic.closedAt) throw new ApiError(400, "该话题已关闭。");
      const now = new Date().toISOString();
      topic.closedAt = now;
      delete topic.pinnedAt;
      if (body?.note?.trim()) topic.closeNote = body.note.trim();
      topic.busy = [];
      for (const routine of db.routines) {
        if (routine.groupId === topicId && routine.active) {
          routine.active = false;
          routine.pausedBy = "topicClosed";
          emit({ type: "routine", routine: clone(routine) });
        }
      }
      emitGroup(topicId);
      emitGroup(topic.parentId);
      return clone(topic);
    },
    reopenTopic: async (topicId) => {
      const topic = db.groups.find((g) => g.id === topicId);
      if (!topic?.parentId) throw new ApiError(404, "话题不存在。");
      delete topic.closedAt;
      delete topic.closeNote;
      delete topic.pinnedAt;
      for (const routine of db.routines) {
        if (routine.groupId === topicId && !routine.active && routine.pausedBy === "topicClosed") {
          routine.active = true;
          delete routine.pausedBy;
          delete routine.stoppedAt;
          delete routine.stopReason;
          emit({ type: "routine", routine: clone(routine) });
        }
      }
      emitGroup(topicId);
      emitGroup(topic.parentId);
      return clone(topic);
    },
    patchGroup: async (groupId, patch) => {
      const group = db.groups.find((g) => g.id === groupId);
      if (!group) throw new ApiError(404, "群不存在。");
      if (patch.rule) {
        const text = patch.rule.text.trim();
        if (group.parentId) {
          const rov = ruleOverridesOf(group.id);
          const now = new Date().toISOString();
          if (patch.rule.id) {
            const own = rov.own.find((r) => r.id === patch.rule?.id);
            if (own) Object.assign(own, { text, changedAt: now });
            else rov.changed[patch.rule.id] = { text, changedAt: now };
          } else if (text) {
            rov.own.push({ id: `rule-${Date.now()}`, text, changedAt: now });
          }
        } else {
          const rules = groupRules[group.id] ??= [];
          const existing = rules.find((r) => r.id === patch.rule?.id);
          if (existing) Object.assign(existing, { text, changedAt: new Date().toISOString() });
          else if (text) rules.push({ id: `rule-${Date.now()}`, text, changedAt: new Date().toISOString() });
        }
      }
      // 话题只能改名字、回应方式和置顶：成员、群主都取所属的群
      if (group.parentId && (patch.members || patch.ownerId || patch.purpose !== undefined)) {
        throw new ApiError(400, "话题只能改名字。");
      }
      if (patch.pinned !== undefined) {
        if (typeof patch.pinned !== "boolean") throw new ApiError(400, "置顶状态无效");
        if (patch.pinned && group.closedAt) throw new ApiError(400, "已关闭的话题不能置顶，请先重新打开。");
        if (patch.pinned) group.pinnedAt = group.pinnedAt ?? new Date().toISOString();
        else delete group.pinnedAt;
      }
      if (patch.members) {
        const members = [...new Set(patch.members)];
        if (members.length < 1) throw new ApiError(400, "群里至少要留一个成员。");
        if (!members.includes(patch.ownerId ?? group.ownerId)) throw new ApiError(400, "群主必须留在群里。");
        group.members = members;
        // 话题的成员跟着群走
        for (const topic of db.groups.filter((g) => g.parentId === groupId)) topic.members = [...members];
      }
      if (patch.ownerId) {
        if (!group.members.includes(patch.ownerId)) throw new ApiError(400, "群主必须是群里的一员。");
        group.ownerId = patch.ownerId;
        for (const topic of db.groups.filter((g) => g.parentId === groupId)) topic.ownerId = patch.ownerId;
      }
      
      if (patch.models !== undefined) {
        if (group.parentId) {
          const ov: TopicOverrides = { ...group.overrides };
          if (patch.models.default === null) delete ov.models;
          else if (patch.models.default) ov.models = { default: patch.models.default };
          group.overrides = ov;
          const parent = db.groups.find((g) => g.id === group.parentId);
          group.models = ov.models ?? parent?.models;
        } else {
          if (patch.models.default === null) delete group.models;
          else if (patch.models.default) group.models = { default: patch.models.default };
        }
      }
      if (patch.name !== undefined) group.name = patch.name.trim() || group.name;
      if (patch.replyMode === null && group.parentId) {
        const ov: TopicOverrides = { ...group.overrides };
        delete ov.replyMode;
        group.overrides = ov;
        const parent = db.groups.find((g) => g.id === group.parentId);
        group.replyMode = parent?.replyMode;
      } else if (patch.replyMode === "owner" || patch.replyMode === "all") {
        if (group.parentId) group.overrides = { ...group.overrides, replyMode: patch.replyMode };
        group.replyMode = patch.replyMode;
        if (!group.parentId) {
          for (const topic of db.groups.filter((g) => g.parentId === group.id)) {
            if (topic.overrides?.replyMode === undefined) { topic.replyMode = patch.replyMode; emitGroup(topic.id); }
          }
        }
      }
      if (patch.purpose !== undefined) {
        group.purpose = patch.purpose;
        for (const topic of db.groups.filter((g) => g.parentId === groupId)) topic.purpose = patch.purpose;
      }
      if (typeof patch.listOrder === "number" && Number.isFinite(patch.listOrder)) group.listOrder = Math.max(0, Math.round(patch.listOrder));
      if (typeof patch.pinOrder === "number" && Number.isFinite(patch.pinOrder)) group.pinOrder = Math.max(0, Math.round(patch.pinOrder));
      emitGroup(groupId);
      return clone(group);
    },
    patchGroupMemberModels: async (groupId, assistantId, patch) => {
      if (!("model" in patch) || "conversation" in patch || "work" in patch) throw new ApiError(400, "模型设置无效");
      const selected = db.groups.find((g) => g.id === groupId);
      if (!selected) throw new ApiError(404, "群不存在。");
      const group = selected.parentId ? db.groups.find((g) => g.id === selected.parentId) : selected;
      if (!group) throw new ApiError(404, "群不存在。");
      if (!group.members.includes(assistantId)) throw new ApiError(400, "助手不是这个群的成员。");
      if (selected.parentId) {
        const ov: TopicOverrides = { ...selected.overrides };
        const memberModels = { ...ov.memberModels };
        if (patch.model === null) delete memberModels[assistantId];
        else if (patch.model) memberModels[assistantId] = { model: patch.model };
        if (Object.keys(memberModels).length) ov.memberModels = memberModels;
        else delete ov.memberModels;
        selected.overrides = ov;
        selected.memberModels = { ...group.memberModels, ...ov.memberModels };
        emitGroup(selected.id);
        return clone(selected);
      }
      const memberModels = { ...group.memberModels };
      if (patch.model === null) delete memberModels[assistantId];
      else if (patch.model) memberModels[assistantId] = { model: patch.model };
      group.memberModels = memberModels;
      for (const topic of db.groups.filter((g) => g.parentId === group.id)) {
        topic.memberModels = { ...group.memberModels, ...topic.overrides?.memberModels };
        emitGroup(topic.id);
      }
      emitGroup(group.id);
      return clone(group);
    },
    archiveGroup: async (groupId) => {
      if (!db.groups.some((g) => g.id === groupId)) throw new ApiError(404, "群不存在。");
      const topics = db.groups.filter((g) => g.parentId === groupId).map((g) => g.id);
      db.groups = db.groups.filter((g) => g.id !== groupId);
      emit({ type: "group_removed", id: groupId });
      // 群归档，话题跟着归档：每个话题各发一个 group_removed
      for (const id of topics) emit({ type: "group_removed", id });
    },
    groupItems: async (groupId, query): Promise<GroupItemsPage> => {
      const { slice, hasMore, hasMoreAfter } = mockSlice(db.groupItems[groupId] ?? [], query);
      const pageIds = new Set(slice.map((item) => item.id));
      const starredIds = stars.filter((s) => s.conversation.kind === "group" && s.conversation.id === groupId && pageIds.has(s.itemId)).map((s) => s.itemId);
      return {
        items: clone(slice),
        approvals: clone(Object.values(db.approvals).filter((a) => a.groupId === groupId)),
        jobs: clone(Object.values(db.jobs).filter((j) => j.groupId === groupId)),
        cards: clone(Object.values(db.cards).filter((card) => card.groupId === groupId)),
        hasMore,
        ...(hasMoreAfter !== undefined ? { hasMoreAfter } : {}),
        ...(starredIds.length ? { starredIds } : {}),
      };
    },
    exportGroup: async (groupId) => {
      const g = db.groups.find((item) => item.id === groupId);
      if (!g) throw new ApiError(404, "群不存在");
      const parent = g.parentId ? db.groups.find((item) => item.id === g.parentId) : undefined;
      const ownerName = db.assistants.find((a) => a.id === g.ownerId)?.name ?? g.ownerId;
      const messages = itemsToExportMessages(db.groupItems[groupId] ?? [], {
        defaultAssistantName: ownerName,
        assistantName: (id) => db.assistants.find((item) => item.id === id)?.name,
        formatTime: (iso) => iso.slice(0, 19).replace("T", " "),
        job: (id) => db.jobs[id],
        approval: (id) => db.approvals[id],
        card: (id) => db.cards[id],
        delegation: (id) => db.delegations[id],
        draft: (id) => db.drafts[id],
        topic: (id) => db.groups.find((item) => item.id === id) ?? db.assistantTopics.find((item) => item.id === id),
      });
      const title = parent ? `${parent.name} · ${g.name}` : g.name;
      const subtitle = parent ? (g.closeNote || parent.purpose || undefined) : (g.purpose || undefined);
      const now = new Date().toISOString();
      return {
        filename: safeExportFilename(title, now.slice(0, 10)),
        content: formatConversationMarkdown({
          title,
          ...(subtitle ? { subtitle } : {}),
          exportedAt: now.slice(0, 19).replace("T", " "),
          messages,
        }),
      };
    },
    sendGroupMessage: async (groupId, body) => {
      const group = db.groups.find((g) => g.id === groupId);
      if (!group) throw new ApiError(404, "群不存在。");
      if (group.closedAt) throw new ApiError(400, "这个话题已关闭，重新打开后才能发消息");
      if (body.text === "模拟发送失败") throw new Error("网络连接已断开");
      const time = new Date().toISOString();
      const list = (db.groupItems[groupId] ??= []);
      const item: GroupItem = {
        kind: "user",
        id: uid("g"),
        at: time,
        text: body.text,
        ...(body.quote ? { quote: body.quote } : {}),
        ...(body.files?.length ? { files: body.files } : {}),
        speaker: "user",
      };
      list.push(item);
      emit({ type: "group-item", groupId, item: clone(item) });
      // 谁接：@ 了谁就是谁，没点名是群主
      const named = group.members.find((id) => {
        const name = assistantName(id);
        return name !== id && body.text.includes(`@${name}`);
      });
      const speaker = named ?? group.ownerId;
      group.last = { at: time, speaker: "user", text: body.text };
      group.busy = [speaker];
      group.activity = { [speaker]: { state: "thinking", label: "正在思考…" } };
      emitGroup(groupId);
      emit({ type: "group-activity", groupId, speaker, activity: { state: "thinking", label: "正在思考…" } });
      setTimeout(() => {
        const reply: GroupItem = { kind: "assistant", id: uid("g"), at: new Date().toISOString(), text: `收到，我看一下。`, speaker };
        list.push(reply);
        emit({ type: "group-item", groupId, item: clone(reply) });
        group.last = { at: reply.at, speaker, text: reply.text };
        group.busy = [];
        delete group.activity;
        emitGroup(groupId);
        emit({ type: "group-activity", groupId, speaker, activity: null });
      }, 700);
      return { item };
    },
    markGroupRead: async (groupId) => {
      const group = db.groups.find((g) => g.id === groupId);
      if (!group || !group.unread) return;
      group.unread = 0;
      emitGroup(groupId);
    },
    stopGroup: async (groupId) => {
      const group = db.groups.find((g) => g.id === groupId);
      if (!group) throw new ApiError(404, "群不存在。");
      const stopped = group.busy;
      group.busy = [];
      delete group.activity;
      emitGroup(groupId);
      const note: GroupItem = { kind: "note", id: uid("g"), at: new Date().toISOString(), icon: "info", text: "你叫停了群里的发言", speaker: "user" };
      (db.groupItems[groupId] ??= []).push(note);
      emit({ type: "group-item", groupId, item: clone(note) });
      for (const speaker of stopped) emit({ type: "group-activity", groupId, speaker, activity: null });
    },
    patchAssistant: async (assistantId, patch) => {
      if (!assistant(assistantId)) throw new ApiError(404, "助手不存在。");
      if (patch.rule) {
        const rules = (db.rules[assistantId] ??= []);
        const existing = patch.rule.id === undefined ? undefined : rules.find((item) => item.id === patch.rule!.id);
        if (patch.rule.id !== undefined && !existing) throw new ApiError(404, "规则不存在。");
        const text = patch.rule.text.trim();
        if (!text || text.length > 1000) throw new ApiError(400, "规则内容不能为空或超过 1000 字。");
        if (rules.some((item) => item.id !== patch.rule!.id && item.text === text)) throw new ApiError(400, "规则内容已存在。");
        const rule: Rule = { id: existing?.id ?? uid("r-"), text, changedAt: new Date().toISOString() };
        if (existing) Object.assign(existing, rule);
        else rules.push(rule);
        emit({ type: "profile", assistantId });
        return { rule: clone(rule) };
      }
      if (patch.look) {
        const { look, ...rest } = patch;
        const a = assistant(assistantId)!;
        const changed = !a.primary && writeEmblem(a, look.emblem);
        if (changed) emit({ type: "faces", faces: clone(db.faces) });
        if (Object.keys(rest).length) setAssistant(assistantId, rest);
        else emit({ type: "assistant", assistant: clone(a) });
        return;
      }
      setAssistant(assistantId, patch);
    },
    // 让模型写形象定义（演示）：假模假样等一下，按 MOCK_LOOKS 把缺的标志物填上（rewrite 换掉原有的）；主助手没有可写的
    writeAssistantLook: async (assistantId, rewrite) => {
      const a = assistant(assistantId);
      if (!a) throw new ApiError(404, "助手不存在。");
      if (a.primary) return { assistant: clone(a), written: false };
      emit({ type: "assistant-look", assistantId, writing: true });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const parsed = parseSprite(a.sprite);
      const face = faceById(parsed?.face);
      const emblem = MOCK_LOOKS[assistantId] ?? MOCK_LOOKS.default;
      const written = Boolean(rewrite) || !face?.emblem;
      if (written && writeEmblem(a, emblem, "model")) emit({ type: "faces", faces: clone(db.faces) });
      emit({ type: "assistant-look", assistantId, writing: false });
      emit({ type: "assistant", assistant: clone(a) });
      return { assistant: clone(a), written };
    },
    // 删掉一个自己做的头像（演示）：还有助手在用就拒，原因和真的接口一样
    deleteFace: async (faceId) => {
      const face = db.faces.find((item) => item.id === faceId);
      if (!face) throw new ApiError(404, "没有这个头像。");
      const users = db.assistants.filter((item) => parseSprite(item.sprite)?.face === faceId);
      if (users.length) throw new ApiError(400, `还有 ${users.length} 个助手在用这个头像，先给它们换一个再删。`);
      db.faces = db.faces.filter((item) => item.id !== faceId);
      emit({ type: "faces", faces: clone(db.faces) });
      return { ok: true as const, faces: clone(db.faces) };
    },
    // 头像生成的重试（演示）：见上面的 startAvatarGen
    avatarGenRetry: async (runId) => {
      const previous = db.avatars.runs.find((run) => run.id === runId);
      if (!previous) throw new ApiError(404, "生成记录不存在。");
      const { runs } = await startAvatarGen(previous.seriesId, [previous.face]);
      if (!runs.length) throw new ApiError(409, "这个头像已经在画了。");
      return { run: runs[0]! };
    },
    // 挑头像的面板最后一格「＋」：新做一个自定义头像、指过去，几秒后画好（演示）
    createAvatarFace: async (assistantId) => {
      const target = assistant(assistantId);
      if (!target) throw new ApiError(404, "助手不存在。");
      const face: Face = { id: uid("f-").slice(0, 8), name: `${target.name}的头像`, preset: false, createdBy: assistantId };
      db.faces = [...db.faces, face];
      setAssistant(assistantId, { sprite: `${face.id}:${parseSprite(target.sprite)?.color ?? "orange"}` });
      emit({ type: "faces", faces: clone(db.faces) });
      const seriesId = db.settings.settings.general.avatarSeries ?? "flame";
      void startAvatarGen(seriesId, [face.id]);
      return { faces: clone(db.faces), assistant: clone(assistant(assistantId)!) };
    },
    avatarNoticeDismiss: async () => ({ ok: true }),
    // 设计一系列（演示）：新建一套选角表已就绪的系列（图用 297 那套真实生成的小机器人，标「演示」）
    avatarDesignStart: async (input) => {
      const id = uid("user-").replace(/[^a-z0-9-]/g, "").toLowerCase();
      const style = avatarStyleById(input.style ?? "flat");
      const created: AvatarSeries = {
        id,
        name: input.name || input.description.slice(0, 12),
        kind: style?.grid ? "pixel" : "image",
        ...(style ? { style: style.id } : {}),
        hob: "",
        supportsProps: false,
        ...(style?.grid ? { size: 36, ink: "#3a1300", colorSlots: {} } : {}),
        origin: { source: "user" },
        background: "#ff00ff",
        characters: [],
        design: {
          status: "draft",
          description: input.description,
          refs: input.refs ?? [],
          ...(style ? { style: style.id, styleText: style.prompt } : {}),
          ...(!style && input.styleText ? { styleText: input.styleText } : {}),
          ...(input.source ? { source: input.source } : {}),
          roles: CAST_ROLES.map((role) => ({ ...role })),
          step: "cast",
          createdAt: new Date().toISOString(),
        },
      } as unknown as AvatarSeries;
      db.avatars.series = [...db.avatars.series.filter((series) => series.id !== id), created];
      return clone(db.avatars);
    },
    avatarDesignRoles: async (id, roles) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design) throw new ApiError(400, "这套系列不在设计中。");
      series.design = { ...series.design, roles };
      return clone(db.avatars);
    },
    avatarDesignCast: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design) throw new ApiError(400, "这套系列不在设计中。");
      series.design = { ...series.design, casting: false, error: undefined, roles: series.design.roles ?? CAST_ROLES.map((role) => ({ ...role })) };
      return clone(db.avatars);
    },
    avatarDesignRecast: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design) throw new ApiError(400, "这套系列不在设计中。");
      db.avatars.generated = db.avatars.generated.filter((entry) => entry.seriesId !== id);
      db.avatars.runs = db.avatars.runs.filter((run) => run.seriesId !== id);
      series.characters = [];
      series.hob = "";
      series.design = { ...series.design, roles: CAST_ROLES.map((role) => ({ ...role })), base: undefined, step: "cast", casting: false, error: undefined };
      return clone(db.avatars);
    },
    avatarDesignBase: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design?.roles?.length) throw new ApiError(400, "请先查看构思表，再开始绘制。");
      series.design = { ...series.design, step: "base", error: undefined };
      const main = db.assistants.find((assistant) => assistant.primary);
      const mainFace = parseSprite(main?.sprite ?? "")?.face ?? "hob";
      mockCastDraw(series, mainFace);
      return clone(db.avatars);
    },
    avatarDesignConfirmBase: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design) throw new ApiError(400, "这套系列不在设计中。");
      const main = db.assistants.find((assistant) => assistant.primary);
      const mainFace = parseSprite(main?.sprite ?? "")?.face ?? "hob";
      const drawn = db.avatars.generated.find((entry) => entry.seriesId === id && entry.face === mainFace);
      if (!drawn) throw new ApiError(400, "主助手的头像尚未绘制完成。");
      series.hob = drawn.id;
      series.design = { ...series.design, base: drawn.id, step: "drawing", error: undefined };
      for (const role of series.design.roles ?? []) if (!db.avatars.generated.some((entry) => entry.seriesId === id && entry.face === role.face)) mockCastDraw(series, role.face);
      return clone(db.avatars);
    },
    avatarDesignRedraw: async (id, target) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design) throw new ApiError(400, "这套系列不在设计中。");
      if (target.role) series.design = { ...series.design, roles: series.design.roles?.map((role) => role.face === target.face ? { ...role, ...target.role } : role) };
      mockCastDraw(series, target.face);
      return clone(db.avatars);
    },
    avatarDesignGenerate: async (id, face) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design?.roles) throw new ApiError(400, "这套系列还没有构思表。");
      if (!series.design.roles.some((role) => role.face === face)) {
        const role = CAST_ROLES.find((entry) => entry.face === face) ?? { face, name: "新头像", subject: "a small invented mascot", action: "", emblem: false };
        series.design = { ...series.design, roles: [...series.design.roles, role] };
      }
      mockCastDraw(series, face);
      return clone(db.avatars);
    },
    avatarDesignGenerateAll: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design?.roles) throw new ApiError(400, "这套系列还没有构思表。");
      for (const role of series.design.roles) if (!db.avatars.generated.some((entry) => entry.seriesId === id && entry.face === role.face)) mockCastDraw(series, role.face);
      return clone(db.avatars);
    },
    avatarDesignFinish: async (id) => {
      const series = db.avatars.series.find((entry) => entry.id === id);
      if (!series?.design?.base) throw new ApiError(400, "先定下基准再启用。");
      series.design = { ...series.design, status: "ready", step: undefined };
      db.settings.settings.general.avatarSeries = id;
      return clone(db.avatars);
    },
    deleteAvatarSeries: async (id) => {
      db.avatars.series = db.avatars.series.filter((series) => series.id !== id);
      db.avatars.generated = db.avatars.generated.filter((entry) => entry.seriesId !== id);
      db.avatars.runs = db.avatars.runs.filter((run) => run.seriesId !== id);
      return clone(db.avatars);
    },
    exportAvatarSeries: async () => { throw new ApiError(501, "演示模式不能导出。"); },
    // 演示里认得出应用 zip（?appShot=upload-preview）：返回预览等确认，和真后端同一个形状
    installPluginZip: async (file) => {
      if (new URLSearchParams(globalThis.location?.search ?? "").get("appShot") === "upload-preview") {
        return { appUpload: mockAppUploadPreview(file?.name ?? "club-signup.zip") };
      }
      throw new ApiError(501, "演示模式不能安装。");
    },
    archiveAssistant: async (assistantId) => {
      const target = assistant(assistantId);
      if (!target) throw new ApiError(404, "助手不存在");
      if (target.primary) throw new ApiError(400, "主助手不能归档");
      const live = Object.values(db.jobs).filter(
        (job) => job.assistantId === assistantId && (job.status === "running" || job.status === "queued" || job.status === "waiting"),
      );
      if (live.length) throw new ApiError(409, "请等任务结束后再归档");
      for (const routine of db.routines.filter((r) => r.assistantId === assistantId)) emit({ type: "routine_removed", id: routine.id });
      db.routines = db.routines.filter((r) => r.assistantId !== assistantId);
      db.assistants = db.assistants.filter((a) => a.id !== assistantId);
      emit({ type: "assistant_removed", id: assistantId });
    },
    deleteRule: async (assistantId, ruleId) => {
      db.rules[assistantId] = (db.rules[assistantId] ?? []).filter((r) => r.id !== ruleId);
      emit({ type: "profile", assistantId });
    },
    answerApproval: async (approvalId, answer) => {
      const ap = db.approvals[approvalId];
      if (!ap || ap.status !== "pending") return;
      if (answer.self && ap.login) {
        if (ap.login.fillLogin) ap.login.fillLogin.state = "self";
        if (ap.login.entry) ap.login.entry.state = "self";
        emit({ type: "approval", approval: clone(ap) });
        return;
      }
      ap.status = "answered";
      if (ap.questions?.length) {
        ap.answers = answer.answers ?? [];
        if (answer.text?.trim()) ap.answerText = answer.text.trim();
      } else if (answer.key) ap.chosen = answer.key;
      else ap.answerText = (answer.text ?? "").trim();
      ap.answeredAt = new Date().toISOString();
      if (ap.login?.fillLogin && ap.login.fillLogin.state !== "self") {
        const fill = ap.login.fillLogin;
        if (answer.candidateId) fill.chosenId = answer.candidateId;
        else if (!fill.chosenId && fill.candidates.length === 1) fill.chosenId = `${fill.candidates[0]!.provider}:${fill.candidates[0]!.id}`;
        if (answer.key === "A") {
          fill.state = "rejected";
          fill.result = "已拒绝";
        } else if (fill.passkey?.register) {
          fill.state = "filled";
          fill.result = "认证器已挂上 · 等网站创建通行密钥";
        } else if (fill.passkey) {
          fill.state = "filled";
          fill.result = "通行密钥已挂上 · 等网站验证";
        } else {
          fill.state = "filled";
          fill.result = answer.key === "C" ? "已登录 · 以后都允许" : "已登录 · 这次允许";
        }
      }
      const option = ap.options.find((o) => o.key === answer.key);
      if (option?.always && ap.ruleText) {
        const rules = (db.rules[ap.assistantId] ??= []);
        const ruleText = allowAlwaysRuleText(ap.ruleText);
        const existing = rules.find((rule) => matchesRememberRule(rule.text, ap.ruleText!));
        if (existing) {
          existing.text = ruleText;
          existing.changedAt = ap.answeredAt;
        } else {
          rules.push({ id: uid("rule"), text: ruleText, changedAt: ap.answeredAt });
        }
        pushItem(ap.assistantId, {
          kind: "note",
          id: uid("mock-n"),
          at: ap.answeredAt,
          icon: "rule",
          text: `已记入${assistant(ap.assistantId)?.name ?? ""}的规则 · ${ruleText}`,
        });
        emit({ type: "profile", assistantId: ap.assistantId });
      }
      emit({ type: "approval", approval: clone(ap) });
      // README 动图（票 334）：演示里答完这张卡助手再接着说一句，流程才走得通；真实后端由模型回话
      if (scene === "readme-interactive-cards" && ap.questions?.length) {
        const reply = ap.answers?.[0]?.key === "B"
          ? L("好，直接全量切换。回滚只要一条命令，错误率我盯着。", "OK — full switch. Rollback is one command away and I'll watch the error rate.")
          : L("好，先灰度 10% 半小时。我盯着错误率和延迟，稳了就全量。", "OK — canary 10% for 30 minutes. I'll watch the error rate and latency, then take it to 100%.");
        setTimeout(() => pushItem(ap.assistantId, { kind: "assistant", id: "readme-answer-reply", at: new Date().toISOString(), text: reply, lead: true }), 700);
      }
      for (const delegation of Object.values(db.delegations)) {
        if (!delegation.reportedAt && ((delegation.approvalIds ?? []).includes(ap.id) || (ap.jobId && delegation.jobIds.includes(ap.jobId)))) {
          delegation.status = "running";
          if (ap.jobId && db.jobs[ap.jobId]?.status === "waiting") {
            db.jobs[ap.jobId].status = "running";
            emit({ type: "job", job: clone(db.jobs[ap.jobId]) });
          }
          emit({ type: "delegation", delegation: clone(delegation) });
        }
      }
    },
    answerLoginCapture: async (approvalId, answer) => {
      const ap = db.approvals[approvalId];
      const capture = ap?.login?.capture;
      if (!ap || ap.status !== "pending" || !capture) return {};
      if (answer.action === "dismiss") capture.state = "dismissed";
      else {
        capture.state = "saved";
        capture.provider = answer.provider;
        capture.providerName = capture.providers.find((item) => item.provider === answer.provider)?.providerName;
        capture.result = L(`已存进${capture.providerName ?? ""}`, `Saved to ${capture.providerName ?? ""}`);
      }
      emit({ type: "approval", approval: clone(ap) });
      return { approval: clone(ap) };
    },
    retryDelegation: async (id) => {
      const original = db.delegations[id];
      if (!original || original.status !== "interrupted") throw new ApiError(400, "只有已中断的委派可以重新转交");
      const next: Delegation = { ...original, id: uid("dg-"), status: "running", createdAt: new Date().toISOString(), jobIds: [], approvalIds: [], reportedAt: undefined, endedAt: undefined };
      db.delegations[next.id] = next;
      emit({ type: "delegation", delegation: clone(next) });
      pushItem("hob", { kind: "delegation", id: uid("item-"), at: next.createdAt, delegationId: next.id });
      pushItem(next.to, { kind: "user", id: uid("item-"), at: next.createdAt, text: next.text, from: { assistantId: "hob", name: "Hob", delegationId: next.id } });
    },
    saveCardValues: async (cardId, values) => {
      const card = db.cards[cardId];
      if (!card) throw new ApiError(404, "卡片不存在");
      if (card.owner.type !== "assistant" || card.secret || card.appInstall || card.appEnv || card.setup || card.confirm) throw new ApiError(400, "这张卡片不支持保存字段值");
      if (card.status !== "open") throw new ApiError(409, "这张卡片已操作");
      if (saveFail === "1" || (saveFail === "once" && !saveFailedOnce.has(cardId))) {
        saveFailedOnce.add(cardId);
        throw new ApiError(0, "演示：存值没发出去");
      }
      const now = new Date().toISOString();
      card.version = (card.version ?? 1) + 1;
      card.values = { ...(card.values ?? {}), ...clone(values) };
      card.valuesUpdatedAt = now;
      card.updatedAt = now;
      storeCardValues(scene, cardId, values);
      emit({ type: "card", card: clone(card) });
      return { card: clone(card) };
    },
    answerCard: async (cardId, action) => {
      const card = db.cards[cardId];
      if (!card) throw new ApiError(404, "卡片不存在");
      if (card.status !== "open") throw new ApiError(409, "这张卡片已操作");
      if (cardId.includes("processing")) await new Promise((resolve) => setTimeout(resolve, 5_000));
      if (card.setup?.kind === "channel") {
        Object.assign(card, { version: (card.version ?? 1) + 1, status: "done", setup: { ...card.setup, outcome: "cancelled" } });
        emit({ type: "card", card: clone(card) });
        return { card: clone(card) };
      }
      if (card.setup) {
        const renew = action.action.kind === "renew";
        const rawAddr = typeof (action.action as { address?: unknown }).address === "string"
          ? (action.action as { address: string }).address
          : undefined;
        const nextAddr = rawAddr ?? card.setup.address ?? demoAddresses[0]!.url;
        Object.assign(card, {
          version: (card.version ?? 1) + 1,
          ...(renew
            ? {
                setup: {
                  ...card.setup,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  ...(card.setup.addresses ? { address: nextAddr, ...demoCommandsFor(nextAddr) } : {}),
                },
              }
            : { status: "done", setup: { ...card.setup, outcome: "cancelled" } }),
        });
        emit({ type: "card", card: clone(card) });
        return { card: clone(card) };
      }
      if (card.appInstall) {
        const spec = card.appInstall;
        const kind = typeof action.action?.kind === "string" ? action.action.kind : "";
        const now = new Date().toISOString();
        if (kind === "cancel") {
          card.version = (card.version ?? 1) + 1;
          card.status = "done";
          card.updatedAt = now;
          card.appInstall = { ...spec, outcome: "cancelled" };
          delete card.feedback;
          emit({ type: "card", card: clone(card) });
          return { card: clone(card) };
        }
        const form = (action.form_value && typeof action.form_value === "object" ? action.form_value : {}) as {
          config?: Record<string, unknown>;
          start?: boolean;
        };
        const cfg = form.config && typeof form.config === "object" ? form.config : {};
        const errors: Record<string, string> = {};
        for (const { key, field } of spec.fields) {
          const val = cfg[key] ?? (!field.sensitive ? field.default : undefined);
          if (field.required && (val === undefined || val === null || val === "")) {
            errors[key] = "此项为必填";
          }
        }
        if (Object.keys(errors).length) {
          card.version = (card.version ?? 1) + 1;
          card.feedback = { errors };
          card.updatedAt = now;
          emit({ type: "card", card: clone(card) });
          return { card: clone(card) };
        }
        const start = typeof form.start === "boolean" ? form.start : spec.defaultStart;
        const frozenFields: import("../../shared/types.ts").AppInstallFrozenField[] = spec.fields.map(({ key, field }) => {
          const hasVal = cfg[key] !== undefined && cfg[key] !== null && cfg[key] !== "";
          const title = field.title?.trim() || key;
          if (field.sensitive) return { key, title, sensitive: true, configured: hasVal };
          return { key, title, sensitive: false, ...(hasVal ? { displayValue: String(cfg[key]) } : {}) };
        });
        card.version = (card.version ?? 1) + 1;
        card.status = "done";
        card.updatedAt = now;
        delete card.feedback;
        card.appInstall = {
          ...spec,
          outcome: "installed",
          installedAppId: spec.appId,
          startedAfterInstall: start,
          resultSummary: start ? "已安装并运行" : "已安装（未启动）",
          frozenFields,
        };
        if (!appList.some((a) => a.id === spec.appId)) {
          const newApp: AppSummary = {
            id: spec.appId,
            name: spec.appName,
            summary: spec.description,
            assistantId: spec.assistantId,
            status: start ? "running" : "stopped",
            since: now,
            autostart: spec.autostart,
            ...(spec.web ? { web: { access: "private" as const }, url: `${MOCK_APPS_BASE}/${spec.appId}/` } : {}),
            source: { sourceId: spec.sourceId, sourceName: spec.sourceName, appId: spec.appId, version: spec.version, ...(spec.run ? { run: spec.run } : {}), ...(spec.setup ? { setup: spec.setup } : {}) },
          };
          appList.push(newApp);
          emit({ type: "app", app: clone(newApp) });
        }
        emit({ type: "card", card: clone(card) });
        return { card: clone(card) };
      }
      if (card.appEnv) {
        const spec = card.appEnv;
        const kind = typeof action.action?.kind === "string" ? action.action.kind : "";
        const now = new Date().toISOString();
        if (kind === "cancel") {
          card.version = (card.version ?? 1) + 1;
          card.status = "done";
          card.updatedAt = now;
          card.appEnv = { ...spec, outcome: "cancelled" };
          delete card.feedback;
          emit({ type: "card", card: clone(card) });
          return { card: clone(card) };
        }
        const form = (action.form_value && typeof action.form_value === "object" ? action.form_value : {}) as {
          values?: Record<string, unknown>;
          cleared?: string[];
          startAfterSave?: boolean;
        };
        const vals = form.values && typeof form.values === "object" ? form.values : {};
        const cleared = new Set(Array.isArray(form.cleared) ? form.cleared : []);
        const targetApp = appList.find((a) => a.id === spec.appId);
        const liveRunning = targetApp ? targetApp.status === "running" : spec.wasRunning;
        const startAfterSave = !liveRunning && form.startAfterSave === true;
        const errors: Record<string, string> = {};
        const frozenFields: import("../../shared/types.ts").AppEnvFrozenField[] = [];
        for (const item of spec.fields) {
          const isCleared = cleared.has(item.key);
          const rawVal = vals[item.key];
          const hasVal = rawVal !== undefined && rawVal !== null && rawVal !== "";
          if (isCleared) {
            if (item.kind === "declared" && item.field.required && (liveRunning || startAfterSave)) {
              errors[item.key] = "此项为必填";
            } else {
              frozenFields.push({ kind: item.kind, key: item.key, title: item.title, sensitive: Boolean(item.field.sensitive), state: "cleared" });
            }
          } else if (hasVal) {
            frozenFields.push({
              kind: item.kind,
              key: item.key,
              title: item.title,
              sensitive: Boolean(item.field.sensitive),
              state: "saved",
              ...(!item.field.sensitive ? { displayValue: String(rawVal) } : {}),
            });
          } else if (item.field.sensitive && item.configured) {
            frozenFields.push({ kind: item.kind, key: item.key, title: item.title, sensitive: true, state: "kept" });
          } else if (item.field.required) {
            errors[item.key] = "此项为必填";
          } else {
            frozenFields.push({ kind: item.kind, key: item.key, title: item.title, sensitive: Boolean(item.field.sensitive), state: "unchanged_empty" });
          }
        }
        if (Object.keys(errors).length) {
          card.version = (card.version ?? 1) + 1;
          card.feedback = { errors };
          card.updatedAt = now;
          emit({ type: "card", card: clone(card) });
          return { card: clone(card) };
        }
        if (targetApp && startAfterSave) {
          targetApp.status = "running";
          delete targetApp.missingConfig;
          targetApp.since = now;
          emit({ type: "app", app: clone(targetApp) });
        }
        card.version = (card.version ?? 1) + 1;
        card.status = "done";
        card.updatedAt = now;
        delete card.feedback;
        card.appEnv = {
          ...spec,
          outcome: "saved",
          restarted: liveRunning,
          started: startAfterSave,
          resultSummary: liveRunning ? "配置已保存并重启" : startAfterSave ? "配置已保存并启动" : "配置已保存",
          frozenFields,
        };
        emit({ type: "card", card: clone(card) });
        return { card: clone(card) };
      }
      if (card.owner.type === "assistant" && !card.secret) {
        const tag = typeof action.action?.tag === "string" ? action.action.tag : "";
        if (tag !== "button" && !(tag === "select_static" && cardIsQuickChoice(card.card))) {
          throw new ApiError(400, "卡片操作类型无效");
        }
      }
      const merged = { ...(card.values ?? {}), ...(action.form_value ? clone(action.form_value) : {}) };
      card.version = (card.version ?? 1) + 1;
      card.status = "done";
      card.updatedAt = new Date().toISOString();
      if (Object.keys(merged).length) card.values = merged;
      card.result = {
        action: clone(action.action),
        ...(action.action_id ? { actionId: action.action_id } : {}),
        ...(action.button_text ? { buttonText: action.button_text } : {}),
        ...(Object.keys(merged).length ? { fields: merged, values: merged } : {}),
      };
      emit({ type: "card", card: clone(card) });
      return { card: clone(card) };
    },
    createDraft: async (draftId, options) => {
      const d = db.drafts[draftId];
      if (!d) return;
      const topicsEnabled = options?.topics ?? d.topics === true;
      d.topics = topicsEnabled;
      d.status = "created";
      d.createdAssistantId = "bird";
      if (topicsEnabled) {
        const bird = assistant("bird");
        if (bird && !bird.topics) {
          bird.topics = { enabledAt: new Date().toISOString() };
          emit({ type: "assistant", assistant: clone(bird) });
        }
      }
      emit({ type: "draft", draft: clone(d) });
      pushItem(d.assistantId, {
        kind: "note",
        id: uid("mock-n"),
        at: new Date().toISOString(),
        icon: "split",
        text: `专属助手已创建 · ${d.name}`,
      });
    },
    dismissDraft: async (draftId) => {
      const d = db.drafts[draftId];
      if (!d) return;
      d.status = "dismissed";
      emit({ type: "draft", draft: clone(d) });
    },
    webhooks: async () => {
      const pendingByAssistant: Record<string, number> = {};
      for (const item of mockWebhooks) {
        pendingByAssistant[item.assistantId] = (pendingByAssistant[item.assistantId] ?? 0) + item.pendingRuns;
      }
      for (const id of Object.keys(mockWebhookAssistantLimits)) {
        pendingByAssistant[id] = pendingByAssistant[id] ?? 0;
      }
      return {
        webhooks: clone(mockWebhooks),
        attempts: clone(mockWebhookAttempts),
        assistantLimits: clone(mockWebhookAssistantLimits),
        assistantPendingRuns: pendingByAssistant,
        defaultAssistantMaxPendingRuns: 3,
        baseUrl: "http://127.0.0.1:30148",
        maxBodyBytes: 256 * 1024,
        rateLimit: 10,
      };
    },
    createWebhook: async (body) => {
      const secret = `whsec_${uid("demo")}`;
      const webhook: WebhookView = {
        id: uid("wb-"),
        endpointId: `wh_${uid("demo")}`,
        name: body.name,
        assistantId: body.assistantId,
        instruction: body.instruction ?? "",
        delivery: body.delivery ?? "job",
        ...(body.groupId ? { groupId: body.groupId } : {}),
        ...(body.topicId ? { topicId: body.topicId } : {}),
        auth: body.auth ?? "bearer",
        enabled: body.enabled ?? true,
        ...(body.eventTypes?.length ? { eventTypes: body.eventTypes } : {}),
        ...(body.payloadFilter ? { payloadFilter: body.payloadFilter } : {}),
        ...(body.maxPendingRuns ? { maxPendingRuns: body.maxPendingRuns } : {}),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        deliveryCount: 0,
        secretMasked: `whsec_••••${secret.slice(-4)}`,
        endpointPath: "",
        pendingRuns: 0,
      };
      webhook.endpointPath = `/api/webhooks/in/${webhook.endpointId}`;
      mockWebhooks.push(webhook);
      emit({ type: "webhooks" });
      return demoCredential(webhook, secret);
    },
    patchWebhook: async (id, patch) => {
      const webhook = mockWebhooks.find((item) => item.id === id);
      if (!webhook) throw new ApiError(404, "没有这条 Webhook");
      const authChanged = patch.auth !== undefined && patch.auth !== webhook.auth;
      Object.assign(webhook, patch, { updatedAt: new Date().toISOString() });
      if (patch.delivery === "job") {
        delete webhook.groupId;
        delete webhook.topicId;
      }
      let credential: WebhookCredential | undefined;
      if (authChanged) {
        const secret = `whsec_${uid("rotated")}`;
        webhook.secretMasked = `whsec_••••${secret.slice(-4)}`;
        credential = demoCredential(webhook, secret);
      }
      emit({ type: "webhooks" });
      return { webhook: clone(webhook), ...(credential ? { credential } : {}) };
    },
    deleteWebhook: async (id) => {
      const index = mockWebhooks.findIndex((item) => item.id === id);
      if (index >= 0) mockWebhooks.splice(index, 1);
      emit({ type: "webhooks" });
    },
    rotateWebhookSecret: async (id) => {
      const webhook = mockWebhooks.find((item) => item.id === id);
      if (!webhook) throw new ApiError(404, "没有这条 Webhook");
      const secret = `whsec_${uid("rotated")}`;
      webhook.secretMasked = `whsec_••••${secret.slice(-4)}`;
      emit({ type: "webhooks" });
      return demoCredential(webhook, secret);
    },
    testWebhook: async () => {
      emit({ type: "webhooks" });
      return { runId: uid("t-") };
    },
    patchWebhookAssistantLimit: async (assistantId, maxPendingRuns) => {
      if (maxPendingRuns === null || maxPendingRuns === 3) {
        delete mockWebhookAssistantLimits[assistantId];
      } else {
        mockWebhookAssistantLimits[assistantId] = maxPendingRuns;
      }
      const pendingRuns = mockWebhooks
        .filter((item) => item.assistantId === assistantId)
        .reduce((sum, item) => sum + item.pendingRuns, 0);
      emit({ type: "webhooks" });
      return {
        assistantId,
        maxPendingRuns: mockWebhookAssistantLimits[assistantId] ?? 3,
        customized: Object.prototype.hasOwnProperty.call(mockWebhookAssistantLimits, assistantId),
        pendingRuns,
      };
    },
    ...channelMock,
    ...computerMock,
    remoteAccess: async () => clone(remoteState),
    setRemoteAccess: async (mode: RemoteAccessMode) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (remotePreset === "denied" && mode !== "off") {
        remoteState = {
          state: "ready",
          mode: "off",
          problem: {
            text: L("当前系统用户没有权限修改 Tailscale 设置。", "The current system user doesn't have permission to change Tailscale settings."),
            command: "sudo tailscale set --operator=alice",
          },
        };
        return clone(remoteState);
      }
      remoteState = mode === "off"
        ? { state: "ready", mode: "off" }
        : { state: "ready", mode, url: remoteDemoUrl };
      return clone(remoteState);
    },
    ...mockMultiUser(),
    createRoutine: async (body) => {
      const r: Routine = {
        ...body,
        assistantId: body.groupId ? db.groups.find((group) => group.id === body.groupId)?.ownerId ?? body.assistantId : body.assistantId,
        id: uid("r"),
        createdAt: new Date().toISOString(),
        runs: [],
      };
      db.routines.push(r);
      emit({ type: "routine", routine: clone(r) });
      return { routine: clone(r) };
    },
    patchRoutine: async (routineId, patch) => {
      const r = db.routines.find((x) => x.id === routineId);
      if (!r) return;
      if (r.groupId && patch.assistantId !== undefined) throw new Error("群的定时由群主处理");
      if (patch.active === true && r.groupId && db.groups.find((g) => g.id === r.groupId)?.closedAt) {
        throw new ApiError(400, "话题已关闭");
      }
      Object.assign(r, patch);
      if (patch.active !== undefined) delete r.pausedBy;
      emit({ type: "routine", routine: clone(r) });
    },
    deleteRoutine: async (routineId) => {
      db.routines = db.routines.filter((r) => r.id !== routineId);
      emit({ type: "routine_removed", id: routineId });
    },
    runRoutine: async (routineId) => {
      const r = db.routines.find((x) => x.id === routineId);
      if (!r) return;
      const time = new Date().toISOString();
      if (r.groupId) {
        const group = db.groups.find((item) => item.id === r.groupId);
        if (!group) throw new Error("群不存在");
        if (group.closedAt) throw new ApiError(400, "话题已关闭");
        const item: GroupItem = { kind: "note", icon: "routine", id: uid("g-"), at: time, speaker: group.ownerId, text: `定时任务「${r.name}」开始本次运行` };
        (db.groupItems[group.id] ??= []).push(item);
        r.runs = [{ at: time, status: "handed" as const }, ...r.runs].slice(0, 20);
        emit({ type: "group-item", groupId: group.id, item });
        emit({ type: "routine", routine: clone(r) });
        return { outcome: "handed" as const };
      }
      const job: Job = {
        id: uid("t-"),
        assistantId: r.assistantId,
        title: `${r.name}（立即运行）`,
        instruction: r.instruction,
        status: "running",
        createdAt: time,
        startedAt: time,
        stats: { reads: 0, commands: 0, edits: 0 },
        routineId: r.id,
        activity: [{ at: time, verb: "$", text: `立即运行 ${r.name}` }],
      };
      db.jobs[job.id] = job;
      const run: RoutineRun = { jobId: job.id, at: time, status: "running" };
      r.runs = [run, ...r.runs].slice(0, 20);
      pushItem(r.assistantId, { kind: "job", id: uid("mock-j"), at: time, jobId: job.id });
      emit({ type: "job", job: clone(job) });
      emit({ type: "routine", routine: clone(r) });
      touch(r.assistantId, `运行定时任务：${r.name}`);
      return { outcome: "job" as const, job: clone(job) };
    },
    replyJob: async (jobId, text) => {
      const job = db.jobs[jobId];
      if (!job) return;
      job.activity = [...job.activity, { at: new Date().toISOString(), verb: "说", text }];
      emit({ type: "activity", jobId, line: job.activity[job.activity.length - 1], stats: clone(job.stats) });
      // 和真服务器一样：先出「等待读取」，当前这一步做完（这里等 4 秒）再换成正式的一行
      const at = new Date().toISOString();
      emit({ type: "job_step", jobId, step: { id: `q${Date.now()}`, kind: "text", at, from: "user", text, queued: true } });
      setTimeout(() => emit({ type: "job_step", jobId, step: { id: `u${Date.now()}`, kind: "text", at: new Date().toISOString(), from: "user", text } }), 4000);
    },
    transcript: async (jobId) => {
      const job = db.jobs[jobId];
      if (!job) throw new Error(`没有这个任务：${jobId}`);
      return { job: clone(job), steps: clone(db.runSteps?.[jobId] ?? stepsOf(job)), ...clone(db.jobContext[jobId] ?? {}) };
    },
    turnTranscript: async (assistantId, itemId, place) => {
      const key = place?.groupId
        ? `group:${place.groupId}:${assistantId}:${itemId}`
        : `${assistantId}:${place?.topicId ?? ""}:${itemId}`;
      const found = db.turns[key] ?? (place?.groupId && !assistantId
        ? Object.entries(db.turns).find(([k]) => k.startsWith(`group:${place.groupId}:`) && k.endsWith(`:${itemId}`))?.[1]
        : undefined);
      if (!found) throw new Error("找不到这一轮的记录");
      return clone(found);
    },
    jobs: async (query = {}) => {
      let list = Object.values(db.jobs).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (query.assistantId) list = list.filter((job) => job.assistantId === query.assistantId);
      if (query.groupId) list = list.filter((job) => matchesGroup(job.groupId, query.groupId!, query.exact));
      if (query.topicId) list = list.filter((job) => job.topicId === query.topicId);
      if (query.status) list = list.filter((job) => job.status === query.status);
      if (query.before) {
        const index = list.findIndex((job) => job.id === query.before);
        if (index !== -1) list = list.slice(index + 1);
      }
      const limit = query.limit ?? 30;
      const page: JobsPage = { jobs: clone(list.slice(0, limit)), hasMore: list.length > limit };
      return page;
    },
    stopJob: async (jobId) => {
      const job = db.jobs[jobId];
      if (!job) return;
      job.status = "stopped";
      job.endedAt = new Date().toISOString();
      emit({ type: "job", job: clone(job) });
    },
    upload: async (file) => {
      // 和真服务器一样存成 u-xxxxxx-原名；图片在浏览器里直接用本地地址显示
      await new Promise((resolve) => setTimeout(resolve, 1200)); // 像真的上传一样要等一会儿
      const path = `/mock/uploads/u-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}-${file.name}`;
      mockUploads.set(path, URL.createObjectURL(file));
      return path;
    },
    fileUrl: (path, opts) =>
      path === "/mock/readme-page.html" || (scene === "readme-knowledge" && path === "/mock/knowledge/团队资料整理方案.html") ? appUrl("mock/readme-page.html") : mockUploads.get(path) ?? (path === "/srv/example/reports/stats.csv" ? `data:text/plain;charset=utf-8,${encodeURIComponent('项目,大小\n旧日志,2.1GB\n服务,正常')}` : path === "/srv/example/reports/log-cleanup-1031.md" ? `data:text/plain;charset=utf-8,${encodeURIComponent('# 清理报告\n\n已清理旧日志，服务运行正常。')}` : path.startsWith("/mock/assistants/") ? `data:text/plain;charset=utf-8,${encodeURIComponent('# 每日行业简报\n\n整理值得关注的行业动态。')}` : path.startsWith("blob:") ? path : path.startsWith("/mock/knowledge/") ? (path.endsWith(".png") ? `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#d5e3d4"/><circle cx="430" cy="110" r="55" fill="#f5d599"/><path d="M0 380L190 150 340 330 430 220 600 400" fill="#83a392"/></svg>')}` : path.endsWith(".html") ? `data:text/html;charset=utf-8,${encodeURIComponent('<h1>产品设计页面</h1><p>这是模拟模式中的项目资料。</p>')}` : `data:text/plain;charset=utf-8,${encodeURIComponent('模拟模式中的项目资料。')}`) : path.startsWith("/mock/") ? appUrl(path) : `data:text/plain;charset=utf-8,${encodeURIComponent(`mock 模式没有真实文件。\n\n${path}`)}`),
    fileMeta: async (path) => {
      const name = path.split("/").pop() ?? path;
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
      const kind: FileMeta["kind"] =
        [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext) ? "image" : ext === ".md" ? "markdown" : ext === ".csv" ? "csv" : ext === ".html" ? "html" : ext === ".json" ? "json" : "text";
      return {
        path,
        name,
        size: 2048,
        modifiedAt: new Date().toISOString(),
        mime: kind === "image" ? `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}` : "text/plain; charset=utf-8",
        kind,
        ...(path === "/mock/readme-page.html" ? { page: true } : {}),
        text: kind !== "image",
      };
    },
    jobFiles: async (jobId, path) => {
      const job = db.jobs[jobId];
      if (!job) throw new ApiError(404, "任务不存在");
      const base = "/srv/example/reports";
      const file = (rel: string): JobFilesView["files"][number] => ({ type: "file", path: `${base}/${rel}`, rel, name: rel.split("/").pop()!, size: 2048, modifiedAt: job.createdAt, kind: rel.endsWith(".md") ? "markdown" : rel.endsWith(".csv") ? "csv" : "code" });
      const roster = (rel: string, size: number): JobFilesView["files"][number] => ({ type: "file", path: `/srv/roster-desk/${rel}`, rel, name: rel.split("/").pop()!, size, modifiedAt: job.createdAt, kind: rel.endsWith(".md") ? "markdown" : rel.endsWith(".csv") ? "csv" : "code" });
      const files: JobFilesView["files"] = jobId === "t-run-done" ? (!path ? [
        { type: "directory", path: "/srv/roster-desk/data", rel: "data", name: "data", count: 3 },
        { type: "directory", path: "/srv/roster-desk/out", rel: "out", name: "out", count: 3 },
        { type: "directory", path: "/srv/roster-desk/scripts", rel: "scripts", name: "scripts", count: 2 },
        roster("README.md", 1830), roster("notes.md", 4210),
      ] : path === "data" ? [roster("data/school-east.csv", 48_200), roster("data/school-north.csv", 39_900), roster("data/school-west.csv", 52_700)]
        : path === "out" ? [roster("out/roster-report.md", 6300), roster("out/duplicates.csv", 11_400), roster("out/check-roster.mjs", 2900)]
        : path === "scripts" ? [roster("scripts/merge.mjs", 3400), roster("scripts/match.mjs", 5100)] : []) : jobId !== "t-0927" ? [] : !path ? [
        { type: "directory", path: `${base}/src`, rel: "src", name: "src", count: 2 },
        file("log-cleanup-1031.md"), file("stats.csv"), file("notes.txt"),
      ] : path === "src" ? [
        { type: "directory", path: `${base}/src/checks`, rel: "src/checks", name: "checks", count: 1 }, file("src/main.ts"),
      ] : path === "src/checks" ? [file("src/checks/logs.ts")] : [];
      const directoryCount = files.filter((entry) => entry.type === "directory").length;
      return { files, total: files.length, directoryCount, fileCount: files.length - directoryCount };
    },
    setJobKeepWork: async (jobId, keepWork) => {
      const job = db.jobs[jobId];
      if (!job) throw new ApiError(404, "任务不存在");
      if (keepWork && job.workCleaned) throw new ApiError(400, "这个任务的工作目录已经清理过了。");
      const next = { ...job };
      if (keepWork) next.keepWork = true;
      else delete next.keepWork;
      db.jobs[jobId] = next;
      emit({ type: "job", job: clone(next) });
      return { job: clone(next) };
    },
    storage: async () => ({
      stats: {
        computedAt: minsAgo(3),
        diskTotalBytes: 256 * 1024 * 1024 * 1024,
        diskFreeBytes: 118 * 1024 * 1024 * 1024,
        categories: [
          { key: "conversations", bytes: 86 * 1024 * 1024, autoClean: false },
          { key: "knowledge", bytes: 410 * 1024 * 1024, autoClean: false },
          { key: "avatars", bytes: 18 * 1024 * 1024, autoClean: false },
          { key: "skills", bytes: 12 * 1024 * 1024, autoClean: false },
          { key: "apps", bytes: 320 * 1024 * 1024, autoClean: false },
          { key: "settings", bytes: 24 * 1024 * 1024, autoClean: false },
          { key: "assistantWork", bytes: 1.8 * 1024 * 1024 * 1024, autoClean: false },
          { key: "jobWork", bytes: 4.2 * 1024 * 1024 * 1024, autoClean: true },
          { key: "cache", bytes: 640 * 1024 * 1024, autoClean: true },
          { key: "backups", bytes: 180 * 1024 * 1024, autoClean: true },
          { key: "other", bytes: 41 * 1024 * 1024, autoClean: false },
        ],
        lastCleanup: {
          at: at(0, 9, 0),
          trigger: "auto",
          jobsCleaned: 2,
          jobBytesFreed: 520 * 1024 * 1024,
          cacheEntriesRemoved: 1,
          cacheBytesFreed: 48 * 1024 * 1024,
          backupsRemoved: 0,
          backupBytesFreed: 0,
          totalBytesFreed: 568 * 1024 * 1024,
        },
      } satisfies StorageStats,
      refreshing: false,
    }),
    refreshStorage: async () => ({
      stats: {
        computedAt: new Date().toISOString(),
        diskTotalBytes: 256 * 1024 * 1024 * 1024,
        diskFreeBytes: 118 * 1024 * 1024 * 1024,
        categories: [
          { key: "conversations", bytes: 86 * 1024 * 1024, autoClean: false },
          { key: "knowledge", bytes: 410 * 1024 * 1024, autoClean: false },
          { key: "avatars", bytes: 18 * 1024 * 1024, autoClean: false },
          { key: "skills", bytes: 12 * 1024 * 1024, autoClean: false },
          { key: "apps", bytes: 320 * 1024 * 1024, autoClean: false },
          { key: "settings", bytes: 24 * 1024 * 1024, autoClean: false },
          { key: "assistantWork", bytes: 1.8 * 1024 * 1024 * 1024, autoClean: false },
          { key: "jobWork", bytes: 4.2 * 1024 * 1024 * 1024, autoClean: true },
          { key: "cache", bytes: 640 * 1024 * 1024, autoClean: true },
          { key: "backups", bytes: 180 * 1024 * 1024, autoClean: true },
          { key: "other", bytes: 41 * 1024 * 1024, autoClean: false },
        ],
      } satisfies StorageStats,
    }),
    runCleanup: async () => {
      const result: CleanupRunResult = {
        at: new Date().toISOString(),
        trigger: "manual",
        jobsCleaned: 3,
        jobBytesFreed: 1.4 * 1024 * 1024 * 1024,
        cacheEntriesRemoved: 2,
        cacheBytesFreed: 140 * 1024 * 1024,
        backupsRemoved: 1,
        backupBytesFreed: 180 * 1024 * 1024,
        totalBytesFreed: Math.round(1.72 * 1024 * 1024 * 1024),
      };
      const stats: StorageStats = {
        computedAt: new Date().toISOString(),
        diskTotalBytes: 256 * 1024 * 1024 * 1024,
        diskFreeBytes: 120 * 1024 * 1024 * 1024,
        categories: [
          { key: "conversations", bytes: 86 * 1024 * 1024, autoClean: false },
          { key: "knowledge", bytes: 410 * 1024 * 1024, autoClean: false },
          { key: "avatars", bytes: 18 * 1024 * 1024, autoClean: false },
          { key: "skills", bytes: 12 * 1024 * 1024, autoClean: false },
          { key: "apps", bytes: 320 * 1024 * 1024, autoClean: false },
          { key: "settings", bytes: 24 * 1024 * 1024, autoClean: false },
          { key: "assistantWork", bytes: 1.8 * 1024 * 1024 * 1024, autoClean: false },
          { key: "jobWork", bytes: 2.8 * 1024 * 1024 * 1024, autoClean: true },
          { key: "cache", bytes: 500 * 1024 * 1024, autoClean: true },
          { key: "backups", bytes: 0, autoClean: true },
          { key: "other", bytes: 41 * 1024 * 1024, autoClean: false },
        ],
        lastCleanup: result,
      };
      return { result, stats };
    },
    push: async () => pushView(),
    subscribePush: async (subscription: PushSubscriptionJson, label: string) => {
      const rest = devices.filter((device) => device.endpoint !== subscription.endpoint);
      devices.splice(0, devices.length, ...rest, {
        endpoint: subscription.endpoint,
        label: label.trim() || "本机",
        createdAt: new Date().toISOString(),
      });
      return pushView();
    },
    unsubscribePush: async (endpoint: string) => {
      const i = devices.findIndex((device) => device.endpoint === endpoint);
      if (i >= 0) devices.splice(i, 1);
      return pushView();
    },
    testPush: async () => ({ sent: 1, removed: 0 }),
    visibility: async () => {},
    events: (handlers) => {
      listeners.add(handlers.onEvent);
      const timers: ReturnType<typeof setTimeout>[] = [];
      if (scene === "provider-install-progress") {
        timers.push(setTimeout(() => emit({
          type: "plugin-install",
          pluginId: "copilot",
          stage: "downloading_bun",
          package: "@magpie-community/opencode-copilot-auth",
          downloadedBytes: Math.round(28.4 * 1024 * 1024),
          totalBytes: Math.round(42.0 * 1024 * 1024),
          percent: 68,
        }), 30));
      }
      if (scene === "provider-install-done") {
        timers.push(setTimeout(() => emit({
          type: "plugin-install",
          pluginId: "copilot",
          stage: "done",
          package: "@magpie-community/opencode-copilot-auth",
          downloadedBytes: Math.round(42.0 * 1024 * 1024),
          totalBytes: Math.round(42.0 * 1024 * 1024),
          percent: 100,
        }), 30));
      }
      if (scene === "act-demo") {
        timers.push(setTimeout(() => emit({ type: "router-activity", assistantId: "hob", activity: { state: "tool", label: "搜索：最新 AI 动态" } }), 2500));
        timers.push(setTimeout(() => {
          emit({ type: "router-activity", assistantId: "hob", activity: null });
          emit({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "act-answer", at: new Date().toISOString(), text: "正在整理搜索结果…", streaming: true } });
        }, 5500));
        timers.push(setTimeout(() => {
          emit({ type: "item", assistantId: "hob", item: { kind: "assistant", id: "act-answer", at: new Date().toISOString(), text: "已整理好最新动态。" } });
          emit({ type: "assistant", assistant: { ...db.assistants.find((a) => a.id === "hob")!, busy: false, activity: null } });
        }, 7500));
      }
      return () => {
        timers.forEach(clearTimeout);
        listeners.delete(handlers.onEvent);
      };
    },
  };
}
