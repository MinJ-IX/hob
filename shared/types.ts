// Hob 前后端共用的契约。改这里 = 两边一起改。说明见 docs/architecture.md。
import type { SearchSettings } from "./search.ts";
import type { LocalMemoryIssueInfo } from "./local-memory.ts";
import type { Locale } from "./i18n.ts";
import type { CardRecord } from "./cards.ts";
import type { AvatarSeries, GeneratedAvatarCharacter } from "./avatar-series.ts";
import type { AvatarRole } from "./avatar-roles.ts";
import type { AppIconPresetName, AppIconTint } from "./app-icons.ts";
import type { Face } from "./faces.ts";
import type { PluginHookView } from "./plugin-hooks.ts";
export type { Face };
export type {
  AppCardOutcome,
  AppEnvCardField,
  AppEnvCardSpec,
  AppEnvFrozenField,
  AppInstallCardSpec,
  AppInstallFrozenField,
  AppInstallSnapshot,
  Card,
  CardActionDescriptor,
  CardActionRequest,
  CardActionResult,
  CardBadge,
  CardBadgeTone,
  CardBadgeValue,
  CardBehavior,
  CardButton,
  CardButtonType,
  CardCallout,
  CardCalloutTone,
  CardChecker,
  CardCollapsiblePanel,
  CardColumn,
  CardColumnSet,
  CardDatePicker,
  CardDateTimePicker,
  CardDiv,
  CardElement,
  CardFeedback,
  CardForm,
  CardHeader,
  CardImg,
  CardInlineSource,
  CardInput,
  CardInputType,
  CardInteractiveContainer,
  CardItem,
  CardMarkdown,
  CardMultiSelectStatic,
  CardOwner,
  CardOwnerAssistant,
  CardOwnerPlugin,
  CardOverflow,
  CardOverflowOption,
  CardPendingDelivery,
  CardProgress,
  CardProgressStep,
  CardProgressStepStatus,
  CardRecord,
  CardSelectOption,
  CardSelectStatic,
  CardShare,
  CardShareItem,
  CardShareStyle,
  CardStat,
  CardStatTone,
  CardTable,
  CardTableColumn,
  CardText,
  CardTimePicker,
  CardValidationError,
  CardValidationMode,
  CardValidationResult,
  CardValuesRequest,
  ValidatedCard,
} from "./cards.ts";

export type PluginServiceStatus = "pending_config" | "connecting" | "idle" | "connected" | "needs_login" | "needs_relogin" | "error";
export type PluginCredentialRole = "list" | "secret" | "generate" | "save" | "delete";
export type PluginLoginRole = "status" | "start" | "poll" | "logout";
export interface PluginToolLoginStatus {
  signedIn: boolean;
  /** 不登录插件也能用（比如已经填了令牌）：登录只是附加选项，不提示「未登录」 */
  optional?: boolean;
  /** 登录按钮上的字，比如「改用 xx 登录」；不给就是「登录」 */
  startLabel?: string;
  account?: string;
  detail?: string;
  error?: string;
}
export type PluginToolLoginStartResult =
  | { kind: "device_code"; url: string; userCode: string; expiresAt?: Iso; interval?: number }
  | { kind: "done" };
export interface PluginToolLoginPollResult {
  state: "pending" | "done" | "error";
  message?: string;
}
export interface PluginToolLoginView {
  service: string;
  roles: PluginLoginRole[];
  status?: PluginToolLoginStatus;
}
export interface PluginToolView {
  name: string;
  toolName: string;
  enabled: boolean;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}
export interface PluginServiceView { pluginId: string; name: string; status: PluginServiceStatus; missing?: string[]; error?: string; toolErrors?: { name: string; reason: string }[]; tools: PluginToolView[]; oauth?: { declared: boolean; loggedIn: boolean } }
export interface PluginProfilesDeclaration {
  title?: string;
}

export interface PluginProfileView {
  id: string;
  name: string;
  config: Record<string, Record<string, unknown>>;
  missing: string[];
}

/** plugin.json 中 extensions["com.hob.plugins"].providers 的一项。 */
export interface PluginProviderSpec {
  package: string;
  version: string;
  integrity: string;
  /** 可选：非 npm 包（如 magpie-community dist 分支）的固定 tarball 地址 */
  tarball?: string;
}

/** 共享 Bun 宿主进程的状态。 */
export type ProviderHostStatus = "stopped" | "starting" | "running" | "error";

export interface ProviderHostStatusView {
  status: ProviderHostStatus;
  bunVersion: string;
  bunInstalled: boolean;
  pid?: number;
  idleMs: number;
  lastError?: string;
}

/** 供应商插件声明的登录方式里的表单问题。 */
export interface PluginAuthPromptOption {
  label: string;
  value: string;
  hint?: string;
  labels?: Record<string, string>;
  hints?: Record<string, string>;
}

export interface PluginAuthPromptView {
  type: "text" | "password" | "select";
  key: string;
  message: string;
  messages?: Record<string, string>;
  placeholder?: string;
  options?: PluginAuthPromptOption[];
}

/** 供应商插件声明的一种登录方式。 */
export interface PluginAuthMethodView {
  index: number;
  type: "oauth" | "api";
  label: string;
  labels?: Record<string, string>;
  keyless?: boolean;
  placeholder?: string;
  hasPrompts?: boolean;
  /** 该方式是否声明了 authorize 函数：api + prompts 有 authorize 时凭据由 prompts 收集，不再另要通用 API Key 输入框。 */
  hasAuthorize?: boolean;
}

/** 供应商插件的一个已登录账号（不含任何密钥或令牌）。 */
export type PluginProviderAccountStatus = "logged_in" | "needs_relogin" | "expired" | "error";

export interface PluginProviderAccountView {
  id: string;
  providerId: string;
  displayName: string;
  authType: "oauth" | "api";
  active: boolean;
  status: PluginProviderAccountStatus;
  plan?: string;
  hint?: string;
  lastError?: string;
  expiresAt?: Iso;
  createdAt: Iso;
  updatedAt: Iso;
}

/** 进行中或已结束的供应商插件登录会话。 */
export type PluginSignInKind = "api" | "keyless" | "device_code" | "server_poll" | "loopback_paste" | "code" | "local_cli";
export type PluginSignInStatus = "pending" | "waiting" | "completed" | "failed" | "cancelled" | "expired";

export interface PluginSignInSessionView {
  sessionId: string;
  pluginId: string;
  providerId: string;
  methodIndex: number;
  kind: PluginSignInKind;
  status: PluginSignInStatus;
  url?: string;
  userCode?: string;
  instructions?: string;
  opened?: boolean;
  /** 是否允许提交浏览器停住的本机回调地址（仅限本次登录发出的 loopback 端口） */
  loopbackPasteAllowed?: boolean;
  /** 本机 CLI 登录时的提示：明确说明检测和登录发生在跑 Hob 的那台机器 */
  localCliNote?: string;
  error?: string;
  accountId?: string;
  createdAt: Iso;
  expiresAt: Iso;
}

/** 供应商插件声明的本机 CLI 检测状态（如 agy CLI）。 */
export interface PluginCliStatusView {
  declared: boolean;
  name?: string;
  manual?: string;
  installed?: boolean;
  installing?: boolean;
  error?: string;
}

/** 供应商插件提供的单个模型视图。 */
export interface PluginProviderModelView {
  id: string;
  apiId: string;
  name: string;
  api: ProviderApi;
  reasoning: boolean;
  /** 插件显式声明的思考档名（variants）；未声明则按 reasoning 判定 */
  variants: string[];
  thinkingLevels: ThinkingLevel[];
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost?: { input: number; output: number };
  free?: boolean;
  /** 用户在插件页改过这个模型的参数（可以恢复插件给的） */
  overridden?: boolean;
  /** 思考档（插件页编辑思考档用，和设置 → 服务商里的一样） */
  thinking?: ModelThinkingView;
}

/** 供应商插件里一个模型手动改的参数；没写的项用插件给的。 */
export interface PluginModelOverride {
  input?: ("text" | "image")[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

/** PUT /api/plugins/:id/providers/:providerId/model：改一个模型的参数，override 为 null 恢复插件给的。 */
export interface PluginModelOverridePatch {
  modelId: string;
  override: PluginModelOverride | null;
}

/** 供应商插件额度窗口（来自 Magpie 扩展 auth.usage）。 */
export interface PluginUsageWindowView {
  name: string;
  used: number | null;
  resetsAt?: Iso;
  resetSecs?: number;
  display?: string;
  amount?: number;
  limit?: number;
  unit?: string;
  span?: number;
  model?: string;
  models?: string[];
  aside?: boolean;
  balance?: number | null;
}

export interface PluginProviderUsageView {
  plan?: string;
  user?: string;
  until?: Iso;
  renew?: "auto" | "off" | "";
  balance?: string;
  error?: string;
  resets?: {
    count: number;
    until?: Iso;
    byWindow?: boolean;
    fiveHour?: number;
    weekly?: number;
    team?: boolean;
  } | null;
  windows: PluginUsageWindowView[];
  fetchedAt: Iso;
}

/** 插件详情页里一个供应商（模型提供者）的完整视图。 */
export interface PluginProviderView {
  /** 注册进 Hob / 引擎的服务商 id，如 plugin-zen-free */
  hobProviderId: string;
  /** 插件内部声明的 provider id，如 opencode-zen-free */
  providerId: string;
  name: string;
  icon?: string;
  single: boolean;
  methods: PluginAuthMethodView[];
  accounts: PluginProviderAccountView[];
  activeAccountId?: string;
  models: PluginProviderModelView[];
  modelsCachedAt?: Iso;
  modelsError?: string;
  modelsFellBack?: boolean;
  usageSupported: boolean;
  usage?: PluginProviderUsageView;
  cli?: PluginCliStatusView;
  signIn?: PluginSignInSessionView;
  error?: string;
}

/** 安装或更新带模型插件时的实时进度（通过 SSE 推送）。 */
export type PluginInstallStage =
  | "downloading_bun"
  | "verifying_bun"
  | "extracting_bun"
  | "installing_package"
  | "verifying_package"
  | "done"
  | "error";

export interface PluginInstallProgress {
  pluginId: string;
  stage: PluginInstallStage;
  package?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  message?: string;
  error?: string;
}

export type PluginRunMode = "resident" | "idle";

export interface PluginView {
  /** fillTotp：凭据插件的「代填两步验证码」开关（默认关）；usePasskeys：凭据插件的「使用通行密钥」开关（默认关）；supportsPasskeys：插件按凭据协议声明了能存取通行密钥（有这一项的凭据插件才显示那个开关） */
  plugin: { id: string; version: string; source: string; sourceName?: string; enabled: boolean; runMode?: PluginRunMode; fillTotp?: boolean; usePasskeys?: boolean; assistants?: string[]; tools: Record<string, { enabled?: boolean }>; config: Record<string, unknown>; profiles?: { id: string; name: string; config: Record<string, unknown> }[]; needsApproval?: boolean; capabilityChanges?: string[]; updateError?: string };
  canSleep?: boolean;
  manifest: Record<string, unknown>;
  config: Record<string, Record<string, unknown>>;
  profiles?: PluginProfileView[];
  missing: string[];
  credentialRoles?: PluginCredentialRole[];
  /** 这个凭据插件的 list / secret / save 都声明了 passkeys: true：能存取通行密钥 */
  supportsPasskeys?: boolean;
  /** 工具插件通过 _meta["hob/login"] 声明的登录能力与状态 */
  login?: PluginToolLoginView;
  skills?: string[];
  services: PluginServiceView[];
  autoLogins?: LoginAutoEntry[];
  /** 插件声明的模型供应商（有 providers 贡献时存在） */
  providers?: PluginProviderView[];
  /** 共享 Bun 宿主状态（有 providers 贡献时存在） */
  providerHost?: ProviderHostStatusView;
  /** 插件声明的头像系列：每个一份，合格时 errors 为空 */
  avatarSeries?: PluginAvatarSeriesView[];
  /** 插件声明的钩子（「自动运行」）：每条什么时候运行、能做什么、最近一次失败的原因 */
  hooks?: PluginHookView[];
}
export interface PluginAvatarSeriesView { id: string; name: string; errors: string[] }
export interface PluginsView { plugins: PluginView[]; migrationErrors: string[]; providerHost?: ProviderHostStatusView }
export interface PluginSourceView { id: string; name: string; subtitle?: string; url: string; updatedAt?: string; error?: string; refreshing?: boolean; git?: boolean; official?: boolean }
export type AppConfigValue = string | number | boolean | (string | number | boolean)[];
export interface AppConfigFieldView {
  type: "string" | "number" | "boolean" | "file" | "directory";
  title?: string;
  description?: string;
  required?: boolean;
  default?: AppConfigValue;
  options?: (string | number | boolean)[];
  multiple?: boolean;
  sensitive?: boolean;
  min?: number;
  max?: number;
}
export interface AppConfigFieldState extends AppConfigFieldView {
  /** 对应环境变量名（app.json config 的键） */
  key: string;
  /** 非敏感项已存值；未设置或 sensitive: true 时恒省略 */
  value?: AppConfigValue;
  /** 敏感项是否已设置（仅 sensitive: true 时存在，绝不返回明文） */
  configured?: boolean;
}
export interface AppCustomEnvItem {
  key: string;
  sensitive: boolean;
  /** 非敏感项值；sensitive: true 时恒省略 */
  value?: string;
  /** 敏感项是否已在 secrets.json 中设置 */
  configured?: boolean;
  /** 若 app.json 后续新增了同名键，标记此历史自定义项已被配置项覆盖 */
  conflictWithConfig?: boolean;
}
export interface AppConfigView {
  appId: string;
  /** app.json 声明的结构化配置项（按声明顺序） */
  fields: AppConfigFieldState[];
  /** 当前缺失的必填配置项 key */
  missing: string[];
  /** 自定义环境变量（按 key 排序） */
  customEnv: AppCustomEnvItem[];
  /** app.json 存在但解析/校验失败时的可读提示 */
  schemaError?: string;
}
export interface AppCustomEnvInput {
  key: string;
  sensitive?: boolean;
  /** 敏感项省略表示保留 secrets.json 现值；普通项升级为敏感项且省略表示迁移现值 */
  value?: string;
}
export interface AppConfigUpdateRequest {
  /** 声明配置增量更新：省略=不变，null=清空，具体值=校验后写入 */
  config?: Record<string, AppConfigValue | null>;
  /** 自定义环境变量目标全量列表（省略表示不修改自定义 env） */
  customEnv?: AppCustomEnvInput[];
  /** 运行中应用保存后是否自动重启（默认 true；未运行时忽略，不会自动启动） */
  restart?: boolean;
}
export interface AppConfigUpdateResponse {
  app: AppSummary;
  config: AppConfigView;
  restarted: boolean;
  /** 配置已落盘，但重启未就绪/失败时的脱敏报错（不回滚已保存配置） */
  restartError?: string;
}
export interface AppManifestView {
  id: string;
  version: string;
  name: string;
  description: string;
  icon?: string;
  run?: string;
  setup?: string;
  web: boolean;
  autostart: boolean;
  config?: Record<string, AppConfigFieldView>;
  minHobVersion?: string;
  license: string;
  homepage?: string;
}
export interface CatalogAppItem {
  id: string;
  version: string;
  manifest: AppManifestView;
  source: string;
  sourceName: string;
  sourceSubtitle?: string;
  official: boolean;
  installedAssistants: string[];
  /** 目录与清单的防 TOCTOU 快照摘要（与 install_market_app 确认卡复用同一快照函数） */
  snapshot?: string;
  error?: string;
}
/** 上传的应用 zip 暂存预览（POST /api/plugins/upload 认出应用时返回）：确认前只解压和校验，不运行任何东西。 */
export interface AppUploadPreview {
  /** 暂存 id：确认安装（POST /api/apps/install-local）和取消（DELETE /api/apps/staging/:id）都用它 */
  id: string;
  filename: string;
  /** 暂存目录内容与清单的快照摘要，确认时核对 */
  snapshot: string;
  files: number;
  totalBytes: number;
  manifest: AppManifestView;
}
export interface PluginCatalogView {
  plugins: { id: string; version: string; manifest: Record<string, unknown>; installed: boolean; hasProviders?: boolean; source?: string; sourceName?: string; sourceSubtitle?: string; error?: string }[];
  apps?: CatalogAppItem[];
  sources?: PluginSourceView[];
}
export interface PluginLoginView {
  id: string;
  name: string;
  username: string;
  uris: string[];
  folder?: string;
  hasPassword: boolean;
  hasTotp: boolean;
  /** 这条登录存了通行密钥（只是有没有）和它们所属的网站（rpId）；私钥不进列表 */
  hasPasskey?: boolean;
  rpIds?: string[];
}
export interface PluginLoginsView { service: string; logins: PluginLoginView[]; folders: string[] }

/** 「密码」页（自带密码库）里的一条。列表不带密码、两步验证密钥和备注。 */
export interface PasswordView extends PluginLoginView {
  createdAt?: Iso;
  updatedAt?: Iso;
  /** 在「最近删除」里：什么时候删的；满 30 天真的删掉 */
  deletedAt?: Iso;
}
export interface PasswordsView { logins: PasswordView[]; deleted: PasswordView[]; folders: string[] }
/** 打开一条时才取。history 是换下来的旧密码，新的在前。通行密钥的私钥不给界面。 */
export interface PasswordSecret { username: string; password: string; totp?: string; notes?: string; history: { password: string; replacedAt: Iso }[] }
/** 当前的两步验证码，到 expiresAt 为止有效；period 是一轮多少秒 */
export interface PasswordCode { code: string; period: number; expiresAt: Iso }
/** 保存：有 id 是改，没有是新加。uris 是整份网址；totp、notes、folder 不给就保留原来的，给空字符串是清掉。 */
export interface PasswordInput { id?: string; name: string; uris: string[]; username: string; password: string; folder?: string; totp?: string; notes?: string }
/** 导入：已经有的跳过，怎么算已经有见 shared/passwords.ts */
export interface PasswordImportResult { added: number; skipped: number }

/**
 * 凭据协议里的一条通行密钥（字段名对齐 Bitwarden 登录条目的 fido2Credentials，方便外部插件直接映射）：
 * credentialId、userHandle 是 base64，keyValue 是 PKCS#8 的 ECDSA P-256 私钥（base64），counter 是签名计数（每次验证加一，存回密码管理器），
 * rpId 是这把钥匙属于哪个网站，discoverable 是不是可发现（驻留）密钥，userName 是注册时网站记的用户名。
 */
export interface PasskeyCredential {
  credentialId: string;
  rpId: string;
  userHandle: string;
  keyValue: string;
  counter: number;
  discoverable: boolean;
  userName?: string;
}

export interface PluginPatch { enabled?: boolean; runMode?: PluginRunMode; fillTotp?: boolean; usePasskeys?: boolean; assistants?: string[] | null; tools?: Record<string, { enabled?: boolean }> }

export interface LoginAutoEntry {
  /** 旧记录不含提交许可。 */
  scope?: LoginApprovalScope;
  provider: string;
  itemId: string;
  host: string;
  username: string;
  at: Iso;
}

export type Iso = string; // ISO 8601 时间

/** 思考档，和 pi 的 ThinkingLevel 一致。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * 一个模型的自定义思考档：档位 → 发给服务商的字符。
 * 字符串 = 用户指定的字符；空串 = 这一档开着，但按服务商协议的默认（不写给引擎）；null = 这一档不要。
 * 没写的键按默认规则算（见 shared/thinking.ts）。
 */
export type ThinkingLevelMapSetting = Partial<Record<ThinkingLevel, string | null>>;

/** 一个能被 Hob 用的模型：来自引擎的模型注册表（有凭据的聊天模型）。 */
export interface ModelInfo {
  ref: string; // "provider/id"
  provider: string;
  id: string;
  name: string; // 显示名，注册表里没有名字时等于 id
  reasoning: boolean; // 会推理（有思考档）
  thinkingLevels: ThinkingLevel[]; // 这个模型能用的思考档（Hob 按设置里的自定义档位 / 默认规则算出来的）
  input: ("text" | "image")[]; // 能吃什么；含 image 才能看图
  contextWindow: number; // 上下文窗口（token）
  maxTokens: number; // 单次最多输出
  cost: { input: number; output: number }; // 每百万 token 的价格，货币由服务商决定
  /** 服务方给共用模型写的用途；用户自己填过的优先（shared/model-note.ts） */
  note?: string;
  scores?: ModelScores;
}

/** 模型 + 思考档。 */
export interface ModelPick {
  ref: string; // "provider/id"
  thinking: ThinkingLevel;
}

export interface ModelScores { smart: number; cost: number; speed: number }

/** 设置 → 模型：名单里的一项。 */
export interface RosterEntry {
  ref: string;
  note: string; // 可选的补充说明
  scores?: ModelScores; // 旧数据没有分数时按模型信息推测
  scoresConfirmed?: boolean; // 推测的分数是否已确认
  thinking?: ThinkingLevel; // 这个模型的默认思考档
}

/** 能单独选模型的后台功能分类：辅助、动态、整理、主动联系。 */
export type BackgroundModelCategory = "assist" | "feed" | "upkeep" | "proactive";

/** 对话压缩方式：smart 为 Hob 自己的一套（提前触发、先瘦身、自建摘要）；basic 与引擎原生行为一致。 */
export type CompactionMode = "smart" | "basic";

/** 各后台分类单独选的模型：未设或 ref 为空则跟随默认模型（辅助、主动联系跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型）。 */
export type BackgroundModelSettings = Partial<Record<BackgroundModelCategory, ModelPick>>;

/** 设置 → 模型。 */
export interface ModelSettings {
  roster: RosterEntry[]; // Hob 能用的模型
  conversation: ModelPick; // 对话（助手本身）
  work: ModelPick; // 任务执行（分派任务不指定就用它）
  /** 旧版推荐提问模型字段：并入 background.assist，保留兼容旧设置文件 */
  suggest?: ModelPick;
  /** 各后台分类单独选的模型：未设时辅助、主动联系跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型 */
  background?: BackgroundModelSettings;
  /** 视图模型：主模型（对话或任务）不能看图时，先把图片交给它转成文字描述；不设表示不启用 */
  vision?: ModelPick;
  thinkingChoice?: "auto" | "fixed"; // 缺省 auto：助手按任务选择；fixed：使用模型默认档
  /** 压缩方式：缺省（旧设置文件没有这个字段）按智能压缩；每次判断要不要压缩时现读，切换对已打开的会话生效。 */
  compaction?: CompactionMode;
  /** 每个模型的自定义思考档，键是模型 ref（"服务商/模型"）；没存就用 Hob 的默认规则 */
  thinking?: Record<string, ThinkingLevelMapSetting>;
  /** 放进过可用模型的共用模型：后来新加的才自动放进来，用户自己移除的不再放回去 */
  sharedSeen?: string[];
}

/** 设置 → 生图：关闭 / OpenAI 兼容接口。 */
/** given：管理员提供的，自己没配时就是它；只读出来，不存盘 */
export type ImageSettings = { source: "off" } | { source: "given" } | { source: "openai"; baseUrl: string; model: string; size?: string };

/** GET /api/image：生图接口的 Key 配没配（Key 永不回显）。 */
export interface ImageKeyView {
  keyConfigured: boolean;
}

/** PUT /api/image：保存生图配置，返回整份设置和 Key 状态。 */
export interface ImageSettingsSaved {
  settings: SettingsFile;
  keyConfigured: boolean;
}

/** POST /api/image/test：生成测试图片。失败也是 200，原因在这里。 */
export type ImageTestResult = { ok: true; path: string } | { ok: false; error: string };

/** GET /api/models：可用模型 + 名单里的模型当前是否还可用。 */
export interface ModelsView {
  models: ModelInfo[]; // 现在有凭据可用的聊天模型
  roster: (RosterEntry & { unavailable?: boolean })[]; // 名单（unavailable 表示服务商删了或者没有 Key）
}

/** 兼容接口的常用协议（界面预设选项）；完整协议由 pi 引擎决定，允许透传任意字符串。 */
export type KnownProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type ProviderApi = KnownProviderApi | (string & {});

/** 兼容接口里的一个模型；extra 原样透传给引擎的模型配置（compat、thinkingLevelMap 之类）。 */
export interface ProviderModelSetting {
  id: string;
  name?: string;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  extra?: Record<string, unknown>;
}

/** 设置 → 服务商：引擎自带的服务商，只填 Key。 */
export interface BuiltinProviderSettings {
  kind: "builtin";
  id: string; // 引擎里的服务商 id，如 anthropic
}

/** 设置 → 服务商：兼容接口（地址 + 协议 + Key + 模型列表）。 */
export interface CustomProviderSettings {
  kind: "custom";
  id: string; // slug；模型 ref 是 "<id>/<模型 id>"
  name: string;
  api: ProviderApi;
  baseUrl: string;
  models: ProviderModelSetting[];
  /** 服务商级字段（compat、headers、authHeader 等）原样透传给引擎，界面不编辑 */
  extra?: Record<string, unknown>;
}

export type ProviderSettings = BuiltinProviderSettings | CustomProviderSettings;

/** OAuth 状态错误码（供前端按语言本地化展示）。 */
export type ProviderOAuthErrorCode =
  | "refresh_failed"
  | "refresh_revoked"
  | "refresh_network"
  | "refresh_missing_fields"
  | "expired_no_refresh"
  | "expiring_soon_no_refresh"
  | "blocked_provider"
  | "binding_mismatch";

/** 服务商的 OAuth 凭据状态（不含令牌明文，只展示登录状态与过期时间）。 */
export interface ProviderOAuthStatus {
  loggedIn: boolean;
  /** 过期时间（ISO 8601）；无固定过期时间时省略 */
  expiresAt?: Iso;
  /** 最早不可用时间（ISO 8601）：不可自动刷新凭据对齐 SDK 5 分钟刷新阈值 */
  usableUntil?: Iso;
  /** 当前是否已过期 / 进入不可刷新失效窗口 */
  expired: boolean;
  /** 服务端判定的真实自动刷新能力（纯自定义、静态凭据或缺少刷新必要字段为 false） */
  canRefresh?: boolean;
  /** 最近一次尝试刷新失败（需要重新登录并重新导入或检查网络） */
  refreshFailed?: boolean;
  /** 结构化错误码（不含令牌明文） */
  errorCode?: ProviderOAuthErrorCode;
  /** 最近一次刷新失败的提示（不含令牌明文） */
  error?: string;
}

/** 已配的服务商（Key 只报配没配，OAuth 只报登录状态与过期时间，永不回显明文）。 */
export type ProviderView = ProviderSettings & {
  keyConfigured: boolean;
  /** 已存凭据与当前目标/协议/类型绑定不符或缺失，旧凭据已禁用，需重新填写或重新导入 */
  credentialReconfirmRequired?: boolean;
  oauth?: ProviderOAuthStatus;
};

/** 一个模型现在的思考档：档位 + 发给服务商的字符（自定义或默认，Hob 算出来的）。 */
export interface ModelThinkingView {
  ref: string; // "服务商/模型"
  id: string;
  name: string; // 显示名
  reasoning: boolean; // 会推理才有思考档
  input?: ("text" | "image")[];
  contextWindow?: number;
  levels: { level: ThinkingLevel; text: string }[]; // 从低到高；text 空串 = 没改过，按服务商协议的默认
  custom: boolean; // 存过自定义档位（可以恢复默认）
}

export interface ClaudeCodeSettings {
  enabled: boolean;
  plan: "pro" | "max";
  executable: string;
}

export interface ClaudeCodeView {
  settings: SettingsFile;
  status: ClaudeCodeStatus;
}

/** 本机 Claude Code 状态，不包含凭据或程序原始输出。 */
export interface ClaudeCodeStatus {
  found: boolean;
  executable?: string;
  version?: string;
  loggedIn: boolean;
  email?: string;
  plan?: string;
  error?: string;
}

/** 设置 → 服务商页里来自插件的服务商一行（只读展示，点击跳到插件页）。 */
export interface PluginProviderSummary {
  id: string; // Hob 服务商 id，如 plugin-copilot
  pluginId: string;
  pluginName: string;
  providerId: string;
  name: string;
  enabled: boolean;
  loggedIn: boolean;
  activeAccount?: string;
  modelCount: number;
  error?: string;
}

/** GET /api/providers：已配的服务商、引擎自带的服务商目录、跟着一起回的整份设置（前端要新 revision）。 */
export interface ProvidersView {
  providers: ProviderView[];
  /** 来自插件的模型服务商（不在 settings.providers 中编辑） */
  pluginProviders?: PluginProviderSummary[];
  /** 服务方提供的那一家，普通用户才有：只读，没有地址和 Key，模型在 models["hob-shared"]，一个都没有就是暂不可用 */
  given?: { name: string };
  builtin: { id: string; name: string; supportsApiKey?: boolean; supportsOAuth?: boolean }[];
  settings: SettingsFile;
  /** 每个已配置服务商的模型和思考档，键是服务商 id；服务商详情里列模型、编辑思考档 */
  models: Record<string, ModelThinkingView[]>;
  /** 本次批量导入的逐项结果（仅 POST /api/providers/import 返回） */
  importResults?: ProviderImportResultItem[];
}

/** PUT /api/models/thinking：存一个模型的自定义思考档。 */
export interface ModelThinkingPatch {
  ref: string; // "服务商/模型"
  /** 完整的档位表；null = 恢复默认（只用 Hob 的默认规则） */
  levels: ThinkingLevelMapSetting | null;
}

/** PUT /api/models/thinking：存完的整份设置（新 revision）+ 这个模型现在的思考档。 */
export interface ModelThinkingSaved {
  settings: SettingsFile;
  thinking: ModelThinkingView;
}

/** POST /api/providers/discover：从兼容接口拉到的模型列表。 */
export interface DiscoveredModels {
  models: { id: string; name?: string }[];
}

/** 导入时 Key / 凭据怎么来：字面值 / 环境变量 / 命令（不执行）/ OAuth 登录 / 没有。 */
export type ProviderImportKey = "literal" | "env" | "command" | "oauth" | "none";

/** 导入条目的结构化说明码（前端可按语言渲染）。 */
export type ProviderImportNoteCode =
  | "command_key"
  | "env_consent_required"
  | "env_not_allowed"
  | "env_stripped_on_boot"
  | "env_missing"
  | "oauth_blocked_subscription"
  | "oauth_subscription_disabled"
  | "oauth_unsupported_builtin"
  | "oauth_only_builtin_key"
  | "oauth_invalid"
  | "oauth_expired_no_refresh"
  | "oauth_custom_no_refresh"
  | "oauth_builtin_missing_refresh"
  | "oauth_rotation"
  | "oauth_expired_rotation"
  | "oauth_static_copy"
  | "id_conflict_builtin"
  | "id_conflict_plugin"
  | "invalid_id"
  | "missing_api"
  | "unsupported_custom_api"
  | "missing_base_url"
  | "invalid_base_url"
  | "cross_origin_model_url"
  | "missing_models"
  | "unsupported_credential_type";

/** 导入条目的附加结构化告警（例如多条被跳过的请求头原因，避免互相覆盖或被主 noteCode 吞掉）。 */
export type ProviderImportWarningCode =
  | "header_command_skipped"
  | "header_env_consent_required"
  | "header_env_not_allowed"
  | "header_env_stripped_on_boot"
  | "header_env_missing"
  | "model_api_key_ignored"
  | "insecure_http_credentials"
  | "config_only_overwrite";

export interface ProviderImportWarning {
  code: ProviderImportWarningCode;
  /** 涉及的请求头名或模型 ID（不含任何秘密值） */
  name?: string;
  /** 涉及的环境变量名列表（不含任何值） */
  vars?: string[];
}

/** GET /api/providers/import：本机配置里能导入的一个服务商（不带 Key/令牌明文）。 */
export interface ProviderImportItem {
  id: string;
  kind: "custom" | "builtin";
  api?: ProviderApi;
  baseUrl?: string;
  /** 规范化目标源（scheme + host + port），用于覆盖前核对接收方 */
  targetOrigin?: string;
  /** 现有同 id 服务商的安全目标地址（仅 exists=true 且为 custom 时存在，便于覆盖前比对变化） */
  existingBaseUrl?: string;
  /** 现有同 id 服务商的规范化目标源 */
  existingTargetOrigin?: string;
  models: number;
  key: ProviderImportKey;
  /** 引用的环境变量名（预览仅返回引用名，不读取宿主 process.env） */
  envVars?: string[];
  /** 在独立白名单内、允许逐项同意读取的环境变量名 */
  allowedEnvVars?: string[];
  /** OAuth 条目的登录状态与过期时间（不含令牌明文） */
  oauth?: ProviderOAuthStatus;
  /** 非本地 HTTP 目标且将携带凭据：需用户显式告警确认 */
  insecureHttpWarning?: boolean;
  /** 覆盖已有已认证服务商但导入项不含可用凭据（或需显式选择仅配置覆盖） */
  configOnlyOverwrite?: boolean;
  exists: boolean; // 已经配置过，导入会覆盖
  selectable: boolean; // 不可选时 note 写原因
  noteCode?: ProviderImportNoteCode;
  note?: string;
  /** 多条附加告警（请求头跳过、模型 apiKey 忽略、非本地 HTTP 等） */
  warnings?: ProviderImportWarning[];
}

/** POST /api/providers/import：逐项导入结果。 */
export interface ProviderImportResultItem {
  id: string;
  ok: boolean;
  status: "imported" | "skipped" | "failed";
  targetOrigin?: string;
  error?: string;
}

/** GET /api/providers/import：本机能导入的服务商 + 来源目录 + 短期一次性预览 ID（界面显示用）。 */
export interface ProviderImportView {
  previewId: string;
  expiresAt: Iso;
  source: string;
  items: ProviderImportItem[];
  /** 来源文件存在损坏、超限、不可读或路径冲突时的安全告警摘要（不含绝对路径和秘密） */
  sourceErrors?: string[];
}

/** GET /api/memory/lore/import：本机的 Lore 连接（不带 Token 明文）。 */
export interface LoreImportView {
  source: string;
  found: boolean;
  baseUrl?: string;
  tokenPresent: boolean;
}

/** 本机 ~/.config/kioku 中的单个配置文件条目（永不带明文 API Key）。 */
export interface KiokuImportItem {
  profile: string;
  baseUrl: string;
  keyPresent: boolean;
}

/** GET /api/memory/kioku/import：本机的 Kioku 配置探测结果（不带明文 Key）。 */
export interface KiokuImportView {
  source: string;
  found: boolean;
  items: KiokuImportItem[];
}

/** 头像：「头像 id」或「头像 id:颜色」，如 "server"、"wifi:green"、"f-ab12cd:teal"（头像见 shared/faces.ts，旧数据里的 custom 会迁移掉） */
export type SpriteId = string;

/** 写标志物的那一段（PATCH /api/assistants/:id 的 look）：写在助手指向的头像上，不在助手上另存。 */
export interface LookPatch {
  emblem?: string;
  emblemBy?: "model" | "user";
}

/** AI 画的自定义道具：画法格式和 PROPS 里的一项相同，从第 0 行起逐行盖在火苗上，`.` 不动，其它字符查 pal。 */
export interface CustomProp {
  art: string[]; // 最多 16 行、每行 16 字符；字符只能是 `.`、`k`（描边色，固定）或 pal 里的键
  pal: Record<string, string>; // 单个小写字母 → #rrggbb；不能用火苗自己的 o y e 和描边 k，最多 6 种
  dx: 0 | 1 | 2; // 火苗在 16×16 里的横向位置（2 = 居中）
}

export interface Assistant {
  id: string; // 主助手固定 "hob"；其余为 slug（小写字母数字连字符）
  name: string; // 显示名，如 "写作"
  duty: string; // 一句话职责，左栏大头像下的小字，如 "周报和文章"；主助手为 "主助手"
  dutyLong?: string; // 详细职责
  instructions?: string; // 用户写的说明
  /** 助手指向的头像（shared/faces.ts）：冒号前面是头像 id，后面是代表色。标志物跟着头像走，不另存 */
  sprite: SpriteId;
  /**
   * 上一次让模型选标志物失败的原因（标志物本身在头像上）；设置页显示、能重试；写过内容就清掉。
   * 只在画头像和设置页用：不进系统提示词、助手名单、工具返回和任务说明。
   */
  faceError?: string;
  primary: boolean; // 只有 hob 为 true
  pinned: boolean; // 左栏顶部大头像
  /** 置顶区里的位置：小的在前，拖动头像换位置时改它；没排过的排在排过的后面，再按创建时间 */
  pinOrder?: number;
  hidden: boolean; // 收起的助手
  notify: boolean; // 需要回答或做完时通知我
  /** 首页助手/群列表的固定顺序：小的在前；没排过的排在后面。 */
  listOrder?: number;
  /** 这个助手用哪些模型；缺省全部跟随设置 → 模型 */
  models?: {
    conversation?: ModelPick; // 不填 = 跟随全局的对话模型
    work?: ModelPick; // 不填 = 跟随全局的任务模型
    allowed?: string[]; // 可分派的模型 ref；缺省 = 名单全部
  };
  /** 派出去的活能用的能力；缺省全开（读总是有） */
  abilities?: { exec: boolean; write: boolean; image: boolean };
  /** 知识库二期：绑定的用户知识库 id。缺省 = 没绑定：不自动查，也没有 search_knowledge */
  knowledge?: string[];
  /** 可选工作目录（主助手不支持；普通助手仅创建时可绑定，创建后不可修改） */
  cwd?: string;
  /** 多话题模式：有它就是多话题，enabledAt 是打开的时间；没有就是单会话。只能打开、不能关；主助手不支持。 */
  topics?: { enabledAt: Iso };
  createdAt: Iso;
  splitFrom?: { from: string; at: Iso; readonly conversations?: number }; // conversations 仅供读取旧数据
}

/* ---------------- 头像生成（设置 → 外观 → 头像系列详情页） ---------------- */

/** 生成流程里的一项检查：通过与否，原因要能直接拿去改提示词重画。 */
export interface AvatarGenCheck {
  /** eyes：找到一对眼睛；eyeReach：四个方向能动；colors：颜色数；frame：头在圆框里；contrast：浅色深色底上都看得清；format：整体过系列格式校验 */
  key: "eyes" | "eyeReach" | "colors" | "frame" | "contrast" | "format";
  ok: boolean;
  text: string;
}

/** 一次出图（含它的规整和检查）。不通过就带着原因重画，一个 run 里最多三次。 */
export interface AvatarGenAttempt {
  /** 第几次生成，从 1 起；每次都是一次图像生成调用，失败也算 */
  n: number;
  /** 出图的原图（服务端提供的路径） */
  image?: { path: string; width: number; height: number };
  /** 规整后的结果：像素系列是网格数据（放大显示），图片系列是 256×256 圆形 webp 的路径 */
  result?: PixelAvatarResult | { kind: "image"; src: string };
  checks?: AvatarGenCheck[];
  /** 出图或规整这一步失败的原因 */
  error?: string;
}

export interface PixelAvatarResult {
  kind: "pixel";
  art: string[];
  pal: Record<string, string>;
  eyeBg?: string;
  eyeColor?: string;
  ink: string;
}

/** 一个头像在一个系列里生成图片的整个过程；生成在服务端跑，和页面开没开无关。 */
export interface AvatarGenRun {
  id: string;
  seriesId: string;
  /** 画的是哪个头像（头像 id）：一个头像在一个系列里最多一张图，重画就换掉 */
  face: string;
  /** 开始画时用这个头像的其中一个助手；没人用时为空 */
  assistantId: string;
  assistantName: string;
  status: "running" | "done" | "failed";
  /** 正在跑的那一步 */
  step?: "image" | "normalize" | "check";
  /** 这次画的那个角色（长什么样、动作、带不带标志物）：选角表里的一行 */
  role?: AvatarRole;
  attempts: AvatarGenAttempt[];
  /** 成功后生成的那张图 */
  characterId?: string;
  /** 最终失败的原因 */
  error?: string;
  /** 生成好自动换上（缺图自动补画、设计新系列时的样图） */
  auto?: boolean;
  startedAt: Iso;
  endedAt?: Iso;
}

/** 一套系列没进登记表的原因：文件坏了、过不了格式校验。在插件详情或系列列表里说清哪里不对。 */
export interface AvatarSeriesError {
  id: string;
  source: "user" | "plugin";
  pluginId?: string;
  /** 文件里写的名字（有就带） */
  name?: string;
  errors: string[];
}

export interface AvatarGenView {
  generated: GeneratedAvatarCharacter[];
  runs: AvatarGenRun[];
  /** 登记表里自己设计的、插件装的系列（自带的在前端代码里）；含还在设计中的 */
  series: AvatarSeries[];
  /** 没进登记表的系列和原因 */
  seriesErrors: AvatarSeriesError[];
  /** 当前用的系列被删掉或插件被卸载、退回火苗时的一句说明（看过就没了） */
  notice?: string;
}

export type RouterActivity = {
  state: "thinking" | "tool" | "compacting";
  label: string;
  /** 这一轮开始的时间 */
  startedAt?: Iso;
  /** 当前做到第几步 */
  step?: number;
  /** 最近一步推进的时间 */
  lastStepAt?: Iso;
};

export interface AssistantSummary extends Assistant {
  last?: { text: string; at: Iso }; // 对话最后一条（列表第二行）
  unread: number; // 未读条数（>0 时大头像右上角橙点）
  readAt?: Iso; // 上次看这个助手的时间：之前结束的任务不再挂完成/受阻标记
  busy: boolean; // Router 正在回复（在跑的任务不算，任务状态看任务卡）
  activity?: RouterActivity | null;
  todos?: TodoItem[]; // 这个助手单聊里的待办，按做的先后
  suggestions?: string[]; // 最近一轮生成的推荐提问，落在 system/suggestions.json，重启后读回来
  channel?: ChannelSummaryBadge; // 绑了线路或跟随线路时显示平台图标
}

/**
 * 助手的话题：助手名下一段独立的对话，只谈一件事。
 * 主对话就是助手原来那条对话（router.jsonl），不在这里。
 */
export interface AssistantTopic {
  id: string; // "tp-" + 6 位（"c-" 已被卡片占用）
  assistantId: string;
  name: string; // 最多 40 字
  nameAuto?: true; // 名字是自动起的；用户或助手改过名就去掉，之后不再自动改
  cwd?: string; // 助手没绑工作目录时，创建话题时可以绑；创建后不可修改
  overrides?: TopicOverrides; // 话题自己改过的模型；规则的改动另存 rule-overrides.json
  createdAt: Iso;
  createdBy: string; // "user" 或助手 id
  closedAt?: Iso; // 关了的时间；关了不能再发消息，能重新打开
  closeNote?: string; // 关的时候写的结论或原因
}

/** 二级页、对话页用的一行话题；首页助手行的汇总也从这里算。 */
export interface AssistantTopicSummary extends AssistantTopic {
  last?: { text: string; at: Iso };
  unread: number;
  readAt?: Iso; // 上次看这个话题的时间：之前结束的任务不再挂完成/受阻标记
  busy: boolean; // 这个话题的会话正在回复
  activity?: RouterActivity | null;
  todos?: TodoItem[];
  suggestions?: string[]; // 同 AssistantSummary.suggestions
  channel?: ChannelSummaryBadge; // 绑了线路或跟随线路时显示平台图标
}

/**
 * 群：多个助手和用户一起说话的地方，长期留着，用户点「结束这个群」才归档。
 * 话题是挂在群下面的群（有 parentId）：一件事一条时间线，成员在每个话题里各有一份会话；
 * 群自己的那条时间线就是「综合」。话题的成员、群主、负责什么都取所属的群。
 */
export type GroupReplyMode = "owner" | "all";

export interface Group {
  id: string; // "g-" + 短 id；话题也是
  name: string; // 话题：话题名
  purpose: string; // 负责什么，一句话
  ownerId: string; // 群主，必须在 members 里
  members: string[]; // assistantId，含群主，顺序就是成员列表的顺序
  /** 用户没点名的消息谁来回应：缺省为 owner（群主回应）；all 为全员依次回应。话题继承群，可单独覆盖。 */
  replyMode?: GroupReplyMode;
  models?: { default?: ModelPick; readonly conversation?: ModelPick; readonly work?: ModelPick }; // 本群成员默认模型（conversation/work 仅供读取旧数据）
  memberModels?: Record<string, { model?: ModelPick; readonly work?: ModelPick }>; // 各成员在本群的模型覆盖（work 仅供读取旧数据）
  overrides?: TopicOverrides; // 只有群话题有：话题自己改过的配置
  /** 首页助手/群列表的固定顺序：小的在前；没排过的按最近活跃排。 */
  listOrder?: number;
  /** 可选工作目录（创建时绑定，不可修改；群绑定时其下所有话题沿用） */
  cwd?: string;
  createdAt: Iso;
  parentId?: string; // 有它的是话题：所属的群
  createdBy?: string; // 话题：谁开的，"user" 或成员 assistantId
  pinnedAt?: Iso; // 置顶时间；话题关闭时清掉
  /** 群在置顶区里的位置：和助手的 pinOrder 用同一条数轴，混在一起排 */
  pinOrder?: number;
  closedAt?: Iso; // 话题：关了的时间；关了不能再发消息，能重新打开
  closeNote?: string; // 话题：关的时候写的结论或原因
  handover?: TopicHandover; // 主助手交来的话题：谁交的，关的时候要送回给它的结论
}

/**
 * 主助手把一件事交给群：话题上记着是它交来的，关话题时要送回一条结论。
 * 先记下 result 再送，送到了记 deliveredAt；重新打开再关不再送。
 */
export interface TopicHandover {
  by: string; // 交给群的主助手
  at: Iso;
  fromTopicId?: string; // 从助手话题交给群时记下来，结论回这个话题
  result?: string; // 关话题时送回给主助手的那句话
  resultFiles?: string[]; // 话题关闭时已交付的文件，和结论一起补送
  deliveredAt?: Iso; // 送到主助手的对话的时间；没有就是还没送到
  externalDriven?: boolean; // 由外部/Webhook 驱动轮次转交，回流结论时保持 externalDriven
}

/** 一份待办里的一项：做什么，做到哪儿。 */
export interface TodoItem {
  text: string;
  status: "todo" | "doing" | "done";
}

/**
 * 一份待办收起的原因：全做完了、模型清掉了、话题关了、搁久了。
 * 收起时把当时那份清单记进时间线，当前这份清空。
 */
/** 收起的一份待办为什么收的。老数据里还有这种时间线条目；现在已经不再写入、界面也不显示。 */
export type TodoArchiveWhy = "done" | "cleared" | "topicClosed" | "stale";

/** 话题自己改过的配置。没写的项跟随上级（群或助手），上级改了跟着变。 */
export interface TopicOverrides {
  models?: { default?: ModelPick; conversation?: ModelPick; work?: ModelPick }; // 群话题只用 default（conversation/work 供读旧数据与助手话题）
  memberModels?: Record<string, { model?: ModelPick; readonly work?: ModelPick }>; // 只有群话题有；成员只单设一个模型（work 仅供读取旧数据）
  replyMode?: GroupReplyMode; // 只有群话题有
}

/** 话题对规则的改动，存在话题目录的 rule-overrides.json。 */
export interface RuleOverrides {
  own: Rule[]; // 只在本话题的规则
  changed: Record<string, { text: string; changedAt: Iso }>; // 改了上级的某条，只在本话题生效
  hidden: Record<string, Iso>; // 本话题不用的上级规则：id → 停用时间
}

/** 话题里实际生效的一条规则；界面据此标「跟随群 / 跟随助手」「本话题改过」「本话题的」。 */
export interface EffectiveRule extends Rule {
  from: "parent" | "topic";
  changed?: true;
}

export type InheritedGroupModel = { source: "member" | "topic" | "group" | "assistant" | "global"; pick: ModelPick };
export type GroupMemberModel = { source: "topicMember" | InheritedGroupModel["source"]; pick: ModelPick; inherited: InheritedGroupModel };
export type GroupDefaultModel =
  | { source: "topic"; pick: ModelPick; inherited?: { source: "group"; pick: ModelPick } }
  | { source: "group"; pick: ModelPick }
  | { source: "eachMember" };
export interface GroupProfile {
  group: Group;
  rules: EffectiveRule[];
  hiddenRules?: Rule[];
  replyMode?: { value: GroupReplyMode; source: "topic" | "group" };
  defaultModel?: GroupDefaultModel;
  memberModels: Record<string, GroupMemberModel>;
}

/** 助手话题的配置视图：保留对话模型和任务模型两项。 */
export interface TopicConfigView {
  rules: EffectiveRule[];
  hiddenRules: Rule[];
  models: Record<
    "conversation" | "work",
    {
      source: "topic" | "group" | "assistant" | "global";
      pick: ModelPick;
      inherited: { source: string; pick: ModelPick };
    }
  >;
  memberModels?: GroupProfile["memberModels"];
  replyMode?: { value: GroupReplyMode; source: "topic" | "group" };
  cwd?: { path: string; source: "group" | "assistant" | "topic" };
}

/** 左栏里的一行群，或者群里的一个话题。 */
export interface GroupSummary extends Group {
  last?: { at: Iso; speaker?: string | "user"; text: string }; // 左栏预览「发言人：…」（系统消息无发言人）
  unread: number;
  busy: string[]; // 正在这个群（话题）里说话、或者有任务在跑的成员
  todos?: TodoItem[]; // 这个会话（综合、话题）的待办，按做的先后
  suggestions?: string[]; // 同 AssistantSummary.suggestions
  activity?: Record<string, RouterActivity>; // 正在说话的成员现在在做什么：页面刚打开时用，之后跟 group-activity 事件
  channel?: ChannelSummaryBadge; // 绑了线路或跟随线路时显示平台图标
}

/**
 * 群里的条目：在 Item 上加发言人。user 条目的 speaker 是 "user"。id 是 "g-<序号>"。
 * forwardedFrom：转进话题的用户消息，记着原来那条在哪——综合里的哪一条，或者主助手对话里的哪一条。
 */
export type GroupItem = Item & { speaker: string | "user"; forwardedFrom?: { groupId: string; itemId?: string; assistantId?: string } | { assistantId: string; itemId?: string; fromTopicId?: string } };

export interface GroupItemsPage extends Omit<ItemsPage, "items" | "drafts"> {
  items: GroupItem[]; // 旧 → 新
}

export interface Rule {
  id: string;
  text: string; // 规则内容，一行完整的话
  changedAt: Iso; // 24 小时内变过 → 设置页显示 "最近修改"
}


export interface WorklogEntry {
  at: Iso;
  text: string; // 如 "每日简报：今天 6 条" / "完成任务：查页面卡顿"
  jobId?: string;
}

export interface RoutineRun {
  jobId?: string;
  at: Iso;
  status: JobStatus | "handed";
  durationMs?: number; // 技能二期：这次用时
  tools?: number; // 技能二期：工具调用次数
  tokens?: number; // 技能二期：输入加输出 token
}

export interface RoutineCheck {
  script: string; // 到点先跑的 bash 脚本：没有输出就跳过这一次
  then: "notify" | "job"; // 有输出时：notify 把输出作为提醒发到对话；job 带着输出开始任务
  computer?: string; // 在用户的哪台电脑上运行，填电脑的 id；没有就在 Hob 这边
}

export interface RoutineChecks {
  total: number; // 检查了几次
  hits: number; // 触发了几次
  failing?: string; // 最近一次失败的原因，下次成功就清掉
  away?: string; // 上次到执行时间时所在的电脑离线、没有检查：给用户看的说明，下次检查了就清掉
  lastAt?: Iso; // 上次检查的时间
  history?: { at: Iso; outcome: "quiet" | "hit" | "failed"; tools: string[]; delivered?: boolean }[]; // 每次检查的工具调用
}

/** 定时到点（或点「立即运行」）这一次的结果。 */
export interface RoutineTick {
  outcome: "job" | "notify" | "quiet" | "failed" | "handed";
  job?: Job;
  reason?: string; // failed 时的原因
}

export interface Routine {
  id: string;
  assistantId: string; // 谁来做
  groupId?: string; // 结果发到的群或话题
  topicId?: string; // 结果发到的助手话题
  name: string; // 如 "每日简报"
  instruction: string; // 要做什么
  instructionBy?: string; // 「要做的事」是谁写的："user" 是用户自己写的；助手写的存助手 id；旧数据没有
  schedules: string[]; // cron 表达式（如 "0 9 * * *"）或具体时间（如 "2026-11-08T09:00"）；可多个（"再加一个"）
  active: boolean;
  pausedBy?: "topicClosed"; // 因话题关闭而暂停；重新打开时只恢复这种，用户自己暂停的不动
  createdAt: Iso;
  runs: RoutineRun[]; // 最近 20 次，新的在前
  check?: RoutineCheck; // 到点先跑脚本，多数时候没变化就不开任务
  checks?: RoutineChecks; // 检查计数和最近一次失败的原因
  once?: boolean; // 做成一次就停：没有检查脚本的跑完就停，有检查的第一次有输出就停
  stoppedAt?: Iso; // 上次停下的时间
  stopReason?: "hit" | "finished" | "expiredWhileClosed"; // hit=按 once 停了；finished=所有执行时间都跑完了；expiredWhileClosed=执行时间在话题关闭期间已过，没有运行
}

export interface Delegation {
  id: string;
  from: string;
  to: string;
  text: string;
  files?: string[];
  createdAt: Iso;
  status: "running" | "waiting" | "done" | "stuck" | "interrupted" | "returned" | "takenOver";
  jobIds: string[];
  reply?: string;
  returnedText?: string; // 退回时补充的用户要求
  endedAt?: Iso;
  approvalIds?: string[];
  fromGroupId?: string;
  fromTopicId?: string;
  toTopicId?: string;
  turnFinished?: boolean;
  turnFailed?: boolean;
  reportedAt?: Iso;
}

export type JobStatus =
  | "queued"
  | "running"
  | "waiting" // 待确认（Worker 的 ask_user 未答）
  | "done" // 已完成
  | "stuck" // 受阻
  | "failed"
  | "stopped";

export interface ActivityLine {
  at: Iso;
  verb: "$" | "读" | "跑" | "改" | "写" | "搜" | "说";
  text: string;
}

/** 任务的 token 和花费（pi 消息里有的就汇总）。 */
export interface JobUsage {
  input: number;
  output: number;
  cost: number; // 美元
}

/**
 * 任务过程的一步：说明文字、模型思考摘要、一次工具调用。
 * 同 id 替换（工具输出流式更新用它），顺序就是时间顺序。
 */
export interface JobStep {
  id: string; // 工具调用用 toolCallId，文字用消息时间戳 + 序号
  kind: "text" | "thinking" | "tool";
  at: Iso;
  /** 文字是谁说的：助手回复 / 你补的那句 / Hob 送进去的提醒（如超过预计时间） */
  from?: "assistant" | "user" | "hob";
  /** text / thinking 的正文 */
  text?: string;
  /** tool：工具名（bash / read / edit / write / grep / find / ls / report / ask_user） */
  name?: string;
  /** tool：在哪台电脑上执行的；id 为 desktop 是云桌面。在 Hob 这边执行的没有 */
  computer?: { id: string; name: string };
  /** tool：语义分类（由后端记忆注册表等填充，避免前端硬编码工具名前缀正则） */
  toolCategory?: "memory";
  /** tool：一行中文，如 跑 `npm test` / 改 server/src/jobs.ts */
  title?: string;
  /** tool：参数（bash 的 command、read 的 path 和行范围、edit 的 path 和 edits） */
  args?: Record<string, unknown>;
  /** tool：结果文本（transcript 最多 20KB，实时事件最多 4KB） */
  output?: string;
  /** tool：结果太长被截断，全文在这个文件里 */
  outputPath?: string;
  isError?: boolean;
  durationMs?: number;
  /**
   * 发出这一步的那次回复，模型从开始到写完用的时间。工具本身常常只跑几毫秒，时间多花在模型想下一步上；
   * 一次回复里有几个工具调用时只记在第一个上，没有工具调用的回复记在那段话上，加起来不重复。
   */
  modelMs?: number;
  /** tool：还在跑 */
  running?: boolean;
  /** 你补的那句已经交给任务，但任务还在做当前这一步，做完才会读到 */
  queued?: boolean;
}

/** GET /api/jobs/:id/transcript */
export interface JobTranscript {
  job: Job;
  steps: JobStep[];
  /** 任务会话当前用掉的上下文窗口比例（0–100 整数）；任务没在跑或拿不到用量时不带 */
  contextPercent?: number;
  /** 任务会话正在压缩上下文 */
  compacting?: boolean;
}

/** 这一轮对话在回复气泡上附带的轻量过程摘要（只在用过工具的最后一回复上带） */
export interface TurnSummary {
  tools: number;
  durationMs?: number;
  /** 群聊里对应成员会话中的助手消息 id（如 "a-6"），用于按轮切步骤时精确定位 */
  sessionItemId?: string;
}

/** GET /api/assistants/:id/turns/:itemId（含 topic、群聊与正在跑的 current） */
export interface TurnTranscript {
  assistantId: string;
  groupId?: string;
  topicId?: string;
  /** 这一轮最后一条助手消息的 item id；正在跑时为空 */
  itemId?: string;
  running: boolean;
  startedAt: Iso;
  endedAt?: Iso;
  durationMs?: number;
  toolCount: number;
  /** 最近一步推进的时间（正在跑时显示「上一步 x 分钟前」） */
  lastStepAt?: Iso;
  cwd?: string;
  /** 这段会话当前用掉的上下文窗口比例（0–100 整数）；拿不到用量时不带，不显示假数字 */
  contextPercent?: number;
  /** 这一轮用的模型（"provider/id"）：取这一轮最后一条助手消息记的模型，还没回出消息时用会话现在的模型 */
  model?: string;
  steps: JobStep[];
}

/** GET /api/jobs?assistantId&status&before&limit（工作记录） */
export interface JobsPage {
  jobs: Job[]; // 新的在前
  hasMore: boolean;
}

export interface SavedSkill { name: string; title: string; version: number; updated: boolean }

export type SedimentStatus =
  | { status: "running"; saved?: SavedSkill[] }
  | { status: "saved"; name: string; title: string; version: number; updated: boolean }
  | { status: "empty"; reason: string }
  | { status: "failed"; reason: string };

export interface JobAppPublish {
  appId: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  notes?: string;
  exportedVersion?: string;
  exportDir?: string;
}

export interface Job {
  origin?: "proactive";
  id: string; // "t-" + 4 位以上
  assistantId: string;
  assistantName?: string; // 建任务时的助手名：助手归档后，任务详情里照样显示
  title: string; // 如 "查页面卡顿"
  instruction: string;
  status: JobStatus;
  statusReason?: string; // stuck/failed 的原因
  createdAt: Iso;
  startedAt?: Iso;
  endedAt?: Iso;
  usage?: JobUsage; // 输入/输出 token 和花费
  durationMs?: number; // 用时（结束时间 − 开始时间）
  contextPercent?: number; // 结束时任务会话用掉的上下文窗口比例（0–100 整数）；拿不到用量时不带
  expect?: { minutes: number; source: "assistant" | "routine" | "default"; runs?: number };
  stats: { reads: number; commands: number; edits: number };
  summary?: string; // report 的完整结果
  reportPath?: string; // 完整报告
  files?: string[]; // 产出文件（绝对路径）
  cwd?: string; // 工作目录（缺省为 HOB_HOME/jobs/<id>/work）
  model?: string; // 这个任务用的模型（"provider/id"）
  thinking?: ThinkingLevel; // 这个任务的思考档
  modelReason?: string; // 换了模型的原因，如「需要看图，换成了 X」
  inputs?: string[]; // 交给任务的附件（绝对路径）
  routineId?: string; // 由定时触发
  webhookId?: string; // 由入站 Webhook 触发（哪一条）
  externalDriven?: boolean; // 由外部/Webhook 驱动轮次派生，回流时保持 externalDriven
  after?: string[]; // 前置任务：这些都做完了才开始，有一个没做成它就不开始
  sediment?: SedimentStatus; // 在原任务中沉淀技能，不改变任务状态
  skillsUsed?: string[]; // 这次读过的沉淀技能（AssistantSkill.name：助手自己的和群里沉淀的）
  delegationId?: string; // 转交回合创建的任务
  groupId?: string; // 在群里开的任务：卡片进群的时间线，结果回到这个成员在群里的会话
  topicId?: string; // 在助手话题里开的任务：卡片进话题，结果回话题
  startedBy?: string; // 群里派给别的成员时，派活的那个助手：结果和提问回到它，不回执行人的单聊
  /** 续做前每一轮结束时的样子（第 0 轮起）。任务详情里切换着看前几轮；对话里只留最新一轮那张卡，跟着任务实时变 */
  rounds?: JobRound[];
  /** 用户钉住，定期清理时保留工作目录（含水位兜底） */
  keepWork?: boolean;
  /** 工作目录已被定期清理过 */
  workCleaned?: { at: Iso; reason: "age" | "disk"; bytes: number };
  /** 发布应用到市场任务的参数与已导出信息 */
  appPublish?: JobAppPublish;
  /** 本任务使用的云桌面屏幕配置（缺省使用助手主屏） */
  desktop?: JobDesktopConfig;
  activity: ActivityLine[]; // 最近 200 行
}

export interface JobRound {
  summary?: string;
  files?: string[];
  usage?: JobUsage;
  reportPath?: string;
  followUp?: string;
  status: JobStatus;
  statusReason?: string;
  startedAt?: Iso;
  endedAt?: Iso;
  durationMs?: number;
  contextPercent?: number; // 这一轮结束时的上下文比例
  sediment?: SedimentStatus; // 这一轮沉淀出来什么了（续做后回头看这一轮时用）
}

export interface ApprovalOption {
  key: "A" | "B" | "C";
  label: string; // 如 "以后同类内容直接发布，无需确认"
  always?: boolean; // 选中后写一条 allow 规则
}

export type ApprovalQuestionInput = "text" | "multiline" | "number" | "date" | "time";

/** 一张卡里的一个问题（ask_user 的 questions）：选择题选项 key 照旧 A、B、C；填空题带 input、options 为空数组。 */
export interface ApprovalQuestion {
  title: string; // 问题
  why?: string; // 为什么要定它
  options: ApprovalOption[]; // 选择题 2 到 3 个；填空题为空数组
  recommended?: ApprovalOption["key"]; // 推荐哪个选项（仅选择题）
  input?: ApprovalQuestionInput; // 填空题类型
  placeholder?: string; // 填空题的提示文字；选择题是「自己写」那一格的提示
}

/** 一个问题答了什么：选了选项（key），或者自己写了一句（text）。 */
export interface ApprovalAnswer {
  key?: ApprovalOption["key"];
  text?: string;
}

/**
 * 凭据条目的网址匹配方式（沿用 Bitwarden 取值）：
 * 0 基础域名、1 主机（主机名加端口）、2 开始于、3 精确、4 正则、5 从不。
 */
export type UriMatchMode = 0 | 1 | 2 | 3 | 4 | 5;

/** 凭据服务商返回的网址条目：可以是字符串（老插件），也可以带按条匹配方式。 */
export type CredentialUri = string | { uri: string; match?: UriMatchMode | null };

export interface FillLoginCandidateCapabilities {
  canSecret: boolean;
  canSave: boolean;
  fillTotp: boolean;
  usePasskeys: boolean;
  supportsPasskeys: boolean;
}

export interface FillLoginCandidate {
  provider: string;
  providerName: string;
  /** 来源服务名（插件含多个服务时区分具体来源） */
  service?: string;
  id: string;
  name: string;
  username: string;
  folder?: string;
  /** 账号用途标签（仅接受非敏感元数据，绝不读取备注 notes） */
  purpose?: string;
  uris: CredentialUri[];
  /**
   * 这条登录是否存了密码（凭据插件 list 返回的 hasPassword）：
   * true 明确有密码，false 明确无密码（如仅通行密钥/仅动态口令），undefined 表示老插件未声明（未知）。
   */
  hasPassword?: boolean;
  /** 这条登录存了两步验证密钥（凭据插件 list 返回的 hasTotp） */
  hasTotp?: boolean;
  /** 这条登录存了通行密钥（凭据插件 list 返回的 hasPasskey）和它们属于哪些网站（rpIds） */
  hasPasskey?: boolean;
  rpIds?: string[];
  /** 按当前真实页面匹配到的网址作用域与匹配模式（用于排序、去重和后续 UI 展示） */
  matchScope?: string;
  matchMode?: UriMatchMode;
  /** 所属凭据提供者的公开能力开关快照（不含任何凭据或私钥） */
  capabilities?: FillLoginCandidateCapabilities;
}

/** 单个凭据提供者在本次查询中的状态分类（仅含脱敏状态，绝不披露当前助手无权访问的库）。 */
export type CredentialProviderStatus =
  | "ok"
  | "empty"
  | "unconfigured"
  | "unauthorized"
  | "needs_login"
  | "locked"
  | "disabled"
  | "timeout"
  | "failed"
  | "unavailable";

/** 整体查询完整性：complete=所有已启用库均返回确定结果，partial=至少一个成功且至少一个未就绪/失败，unknown=无确定结果。 */
export type CredentialQueryCompleteness = "complete" | "partial" | "unknown";

export interface CredentialProviderCapabilities extends FillLoginCandidateCapabilities {
  canList: boolean;
}

export interface CredentialProviderReport {
  provider: string;
  providerName: string;
  service?: string;
  status: CredentialProviderStatus;
  /** 该提供者命中的可用候选数（仅查询成功时填写，失败或未就绪时省略以区分未知） */
  matchedCount?: number;
  /** 该提供者中存在但对当前页面或方式不适用的条数 */
  inapplicableCount?: number;
  capabilities?: CredentialProviderCapabilities;
  /** 脱敏后的简短状态原因或可执行建议（不含密码、密钥、令牌） */
  reason?: string;
  durationMs?: number;
}

/** 按用户名分组后的候选视图（仅供展示分组，绝不合并不同来源的密码、验证码、通行密钥或授权状态）。 */
export interface FillLoginCandidateGroup {
  key: string;
  label: string;
  candidates: FillLoginCandidate[];
  multiProvider: boolean;
}

export type PasswordCharacter = "lowercase" | "uppercase" | "numbers" | "symbols";

export interface FillNewPasswordApproval {
  host: string;
  pageUrl: string;
  username: string;
  mode: "register" | "change";
  provider: string;
  providerName: string;
  length: number;
  characters: PasswordCharacter[];
  name: string;
  origin: string;
  folders: string[];
  folder?: string;
  candidate?: FillLoginCandidate;
  state?: "pending" | "filled" | "rejected" | "failed";
  result?: string;
}
/** 本次登录批准明确授权的认证方式（写明后才允许对应连续步骤，不静默扩权）。 */
export type LoginAuthorizedMethod = "password" | "totp" | "passkey";

/** 登录批准卡或录入卡明确覆盖的执行范围元数据（供卡片展示与服务端执行守卫共用）。 */
export interface LoginApprovalScope {
  methods: LoginAuthorizedMethod[];
  /** 是否允许在已核对的目标登录页内自动点击明确的下一步/登录/验证按钮并推进连续步骤 */
  autoSubmit?: boolean;
}

/** 单次登录流程的有限阶段：区分已批准、已提交、仍需验证、待助手检查、需人工介入、完成与失败/取消。 */
export type LoginFlowPhase =
  | "approved"
  | "submitted"
  | "needs_verification"
  | "needs_assistant"
  | "needs_user"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

/** 脱敏后的单次登录流程原因码（不包含密码、验证码、私钥或页面敏感正文）。 */
export type LoginFlowReason =
  | "ok"
  | "filled_only"
  | "username_submitted"
  | "password_submitted"
  | "totp_submitted"
  | "passkey_mounted"
  | "passkey_asserted"
  | "user_reported_done"
  | "still_on_login_page"
  | "still_needs_otp"
  | "site_rejected"
  | "origin_changed"
  | "page_blank_or_loading"
  | "submit_not_found"
  | "submit_disabled"
  | "unsafe_action"
  | "totp_not_allowed"
  | "totp_missing_secret"
  | "otp_source_not_totp"
  | "no_progress"
  | "user_takeover"
  | "screen_changed"
  | "approval_expired"
  | "user_rejected"
  | "job_stopped"
  | "passkey_timeout"
  | "passkey_disconnected"
  | "passkey_save_failed"
  | "passkey_created_instead"
  | "identity_unconfirmed"
  | "account_mismatch"
  | "target_changed"
  | "recheck_unavailable";

/** 审批出卡或执行起点采集的脱敏目标上下文（绑定页签、文档、登录区域 frame、表单与账号，绝不含地址参数或凭据）。 */
export interface LoginTargetBinding {
  /** 本次快照内的表单节点引用，跨文档失效。 */
  form?: string;
  usernameField?: string;
  codeField?: string;
  submitter?: string;
  fillOnly?: boolean;
  targetId?: string;
  pageOrigin?: string;
  pagePath?: string;
  pageDocId?: string;
  pageUrlHash?: string;
  frameId?: string;
  frameOrigin?: string;
  framePath?: string;
  frameOrdinal?: number;
  inSubframe?: boolean;
  frameDocId?: string;
  frameUrlHash?: string;
  formSignature?: string;
  pageAccountHash?: string;
  expectedKind?: "password" | "totp" | "password_totp" | "passkey" | "passkey_register";
  /** 若目标页是由跨源原站（如内嵌 IdP 按钮的 RP 页）通过真实 opener 打开的顶层弹窗，绑定脱敏原站与 opener frame 证据，防止原站或内嵌 frame 变更/失联后复用旧授权。 */
  openerTargetId?: string;
  openerPageOrigin?: string;
  openerPageDocId?: string;
  openerFrameId?: string;
  openerFrameOrigin?: string;
  openerFrameDocId?: string;
}

/** 脱敏后的单次登录流程状态（挂在 Approval.login.flow 上，供回查、恢复与追踪）。 */
export interface LoginFlowState {
  phase: LoginFlowPhase;
  reason: LoginFlowReason;
  host?: string;
  pageUrl?: string;
  username?: string;
  steps?: string[];
  siteError?: string;
  updatedAt: Iso;
}

export interface FillLoginApproval {
  host: string;
  pageUrl?: string;
  currentHost?: string;
  candidates: FillLoginCandidate[];
  chosenId?: string;
  /** 本次批准明确覆盖的方法与自动推进范围；缺省时仅允许填写，不静默扩权。 */
  scope?: LoginApprovalScope;
  /** 出卡时采集的脱敏目标页签、文档、表单与账号上下文（用于批准后执行核对，绝不含地址参数或凭据）。 */
  target?: LoginTargetBinding;
  /** 用通行密钥登录的批准卡（不是填密码）：批准后 Hob 把这条登录的通行密钥挂到云桌面的浏览器上，等网站发起验证；register 是 add_passkey 的批准卡：挂上空的认证器等网站创建新钥匙，再存进这条登录 */
  passkey?: { rpIds: string[]; register?: boolean };
  /** 脱敏的凭据提供者状态报告（供后续 UI 展示部分库离线/锁定/超时，不披露无权访问的库） */
  providerReports?: CredentialProviderReport[];
  /** 本次候选查询完整性（complete / partial / unknown） */
  queryCompleteness?: CredentialQueryCompleteness;
  /** 同名候选按用户名分组视图（不合并不同库的条目） */
  groups?: FillLoginCandidateGroup[];
  /** self：用户在卡上点了「我自己登录」，卡换成「自己登录」卡的样子，等用户登完 */
  state?: "pending" | "filled" | "rejected" | "mismatch" | "failed" | "self";
  result?: string;
}
export interface LoginEntryProvider {
  provider: string;
  providerName: string;
}
/** 登录录入卡：密码管理器里没有这个网站的账号，用户在卡上填一次，Hob 存进密码管理器再填进页面。密码不进这张记录。 */
export interface LoginEntryApproval {
  host: string;
  pageUrl?: string;
  account?: string; // 预填的用户名（助手给的 account）
  providers: LoginEntryProvider[]; // 带 save 角色的提供者，第一个是默认（自带密码库）
  provider?: string; // 用户选的提供者 id
  username?: string; // 提交后记下的用户名，收起后显示
  /** 录入并登录时明确覆盖的执行范围；缺省时仅允许填写，不静默扩权。 */
  scope?: LoginApprovalScope;
  /** 出卡时采集的脱敏目标页签、文档、表单与账号上下文（用于提交后执行核对，绝不含地址参数或凭据）。 */
  target?: LoginTargetBinding;
  /** self：用户在卡上点了「我自己登录」 */
  state?: "pending" | "filled" | "rejected" | "failed" | "self";
  /** 保存失败时只在当前卡片上显示一次，重试成功后清掉；不包含密码。 */
  error?: string;
  /** 录入卡存好后是否只填了用户名，下一步再调用 login 填密码 */
  twoStep?: boolean;
  result?: string; // 收起后那一行：填写失败的原因
}

/** 用户自己登录时 Hob 在页面里抓到的登录：只有主机名、用户名和能存的提供者，密码只在服务端内存里。 */
export interface LoginCapture {
  host: string;
  username: string;
  providers: LoginEntryProvider[];
  /** 密码管理器里已经有这个主机、这个用户名的条目：按钮是「更新密码」，不给就是新存一条 */
  existing?: { provider: string; providerName: string; id: string; name: string; uris: string[] };
  state?: "pending" | "saved" | "failed" | "dismissed";
  provider?: string;
  providerName?: string;
  /** 保存失败的原因（不含密码），可以重试 */
  error?: string;
  result?: string;
}
/** 卡上这一块的操作：存进密码管理器（可改用户名、备注、提供者）或不用。密码不在请求里。 */
export interface LoginCaptureAnswer {
  action: "save" | "dismiss";
  username?: string;
  notes?: string;
  provider?: string;
}

export interface AppReleaseFileEntry {
  path: string;
  size: number;
}

export interface AppReleaseExcludeGroup {
  category: string;
  count: number;
}

export interface AppReleaseWarning {
  kind: "hob_home" | "user_home" | "email" | "private_ip";
  file: string;
  line: number;
  label: string;
}

export interface AppReleaseApproval {
  jobId: string;
  appId: string;
  appName: string;
  version: string;
  sourceId: string;
  sourceName: string;
  official?: boolean;
  notes?: string;
  files: AppReleaseFileEntry[];
  totalBytes: number;
  excluded: AppReleaseExcludeGroup[];
  warnings: AppReleaseWarning[];
  exportDir?: string;
  invalidReason?: string;
}

export interface DesktopScreenDeleteApproval {
  screenId: string;
  name: string;
  loginIsolation: DesktopLoginIsolation;
}

export type BrowserPermissionName =
  | "notifications"
  | "geolocation"
  | "camera"
  | "microphone"
  | "clipboard-read"
  | "clipboard-write";

export interface BrowserNativeUiFedCmAccount {
  index: number;
  accountId: string;
  name: string;
  email: string;
  idpConfigUrl?: string;
  idpLoginUrl?: string;
  loginState?: string;
}

/** 浏览器原生界面（FedCM 联合登录、网页权限授权、HTTP 基本认证）的用户批准卡信息；密码不进此记录。 */
export interface BrowserNativeUiApproval {
  kind: "fedcm" | "permission" | "http_auth";
  screenId?: string;
  origin: string;
  pageUrl?: string;
  reason: string;
  fedcm?: {
    dialogId?: string;
    dialogType: "AccountChooser" | "AutoReauthn" | "ConfirmIdpLogin" | "Error";
    title: string;
    subtitle?: string;
    accounts: BrowserNativeUiFedCmAccount[];
    chosenAccountId?: string;
  };
  permission?: {
    permissions: BrowserPermissionName[];
    setting: "granted" | "denied";
  };
  httpAuth?: {
    url: string;
    scheme: string;
    realm?: string;
    candidates?: FillLoginCandidate[];
    chosenId?: string;
    username?: string;
  };
  state?: "pending" | "done" | "rejected" | "failed" | "self";
  result?: string;
}

/** 通用「在浏览器打开」交接卡：请用户在云桌面浏览器里亲手做一件事（过验证、选账号、点允许、确认付款页、原生弹窗自处理等）。 */
export interface BrowserHandoffApproval {
  /** 要用户在浏览器里完成的事（一句话） */
  task: string;
  /** 可选：点击「在浏览器打开」时先在目标屏幕浏览器里打开该网址 */
  url?: string;
  /** 可选：目标屏幕 id；省略时使用该助手主屏 */
  screenId?: string;
  /** 可选：来源于无候选 HTTP 认证交接时，用户点「完成」前核实该网址已离开 401 */
  verifyHttpAuthUrl?: string;
}

export interface Approval {
  id: string;
  assistantId: string; // 提问的助手
  title: string; // 如 "发到公众号吗？"；有 questions 时是整张卡的标题
  detail?: string; // 如 "发出去就撤不回了。你选之前我不会发。"
  /** 单问题卡的选项；有 questions 时是空数组 */
  options: ApprovalOption[];
  recommended?: ApprovalOption["key"]; // 单问题卡推荐哪个选项
  /** 一张卡问几个问题（ask_user 的 questions）；每个问题的选项 key 照旧 A、B、C */
  questions?: ApprovalQuestion[];
  /** 多问题卡的答案，和 questions 一一对应 */
  answers?: ApprovalAnswer[];
  status: "pending" | "answered" | "expired";
  chosen?: ApprovalOption["key"];
  /** 用户没选选项、而是自己写的那句（走 chosen 时没有这个字段） */
  answerText?: string;
  source: "router" | "job";
  jobId?: string;
  groupId?: string; // 在群里提的问题：卡片进群的时间线
  topicId?: string; // 在助手话题里提的问题：答案回话题
  ruleText?: string; // always 选项要写进规则的文字，如 "发布公众号"
  login?: { site: string; reason: string; screenId?: string; fillLogin?: FillLoginApproval; entry?: LoginEntryApproval; fillNewPassword?: FillNewPasswordApproval; capture?: LoginCapture; flow?: LoginFlowState }; // login 工具的交接信息：自己登录卡、批准卡、录入卡、新密码批准卡、抓到的登录，或单次登录流程状态
  app?: { id: string; access?: AppAccess }; // 谁能打开的确认卡：选 A 才把这个应用改成 access（没写就是公开）
  appRelease?: AppReleaseApproval; // 发布应用确认卡：选 A 核对哈希导出并继续推送，选 B 取消
  desktopScreenDelete?: DesktopScreenDeleteApproval; // 删除长期云桌面屏幕确认卡：选 A 确认删除，选 B 保留
  browserUi?: BrowserNativeUiApproval; // 浏览器原生界面批准卡（FedCM / 权限 / HTTP 认证）
  browserHandoff?: BrowserHandoffApproval; // 通用「在浏览器打开」交接卡（过验证、选账号、点允许、确认付款页、原生弹窗自处理等）
  createdAt: Iso;
  answeredAt?: Iso;
}

export interface Draft {
  id: string;
  assistantId: string; // 提议者（hob）
  status: "pending" | "created" | "dismissed";
  name: string;
  sprite: SpriteId;
  duty: string; // 一句话职责
  dutyLong: string; // 草稿卡 "职责" 行
  instructions?: string; // 用户写的说明
  /** 可选工作目录（创建后不可修改） */
  cwd?: string;
  /** 草稿要建成多话题助手 */
  topics?: boolean;
  routines: { name: string; instruction: string; schedule: string }[]; // 草稿卡 "定时任务" 行
  routinesText: string; // 草稿卡 "定时任务" 行的展示文字
  askFirst: string[]; // 执行前确认的事项
  readonly carry?: { readonly conversations?: number }; // 仅供读取旧数据，未实际迁移对话
  createdAssistantId?: string;
  createdAt: Iso;
}

export type NoteIcon = "memory" | "rule" | "routine" | "split" | "info" | "skill" | "webhook";

export type Item = (
  | { kind: "user"; id: string; at: Iso; text: string; quote?: { itemId: string; text: string }; files?: string[]; from?: { assistantId: string; name: string; delegationId: string }; forwardedFrom?: { groupId: string; itemId?: string; assistantId?: string } | { assistantId: string; itemId?: string; fromTopicId?: string }; reactions?: { by: string; emoji: string }[] }
  | { kind: "assistant"; id: string; at: Iso; text: string; streaming?: boolean; routine?: { id: string; name: string; jobId?: string }; quote?: { itemId: string; text: string }; cards?: (string | null)[]; holdCards?: number[]; turn?: TurnSummary } // holdCards：这几张卡片（从 0 数）写坏了正在后台重写，界面照「还在写」的样子显示，只在推送里带、不落盘；cards：回复正文里的卡片按顺序对应，交互卡片是它的记录 id（CardRecord），展示卡片为 null；回复写完时由服务端解析并追加（hob.item.update）；turn：这一轮用过工具时附带的轻量摘要
  | { kind: "note"; id: string; at: Iso; icon: NoteIcon; text: string; request?: string; routineId?: string; handbackId?: string; path?: string; targetGroupId?: string; targetTopicId?: string; detail?: string; files?: string[] } // request：定时任务到点时交给群主的全文，界面不显示，转进话题、派任务时带上 // path：点了预览这个文件（如技能的 SKILL.md） // detail：点开才看的原因（工具报错的原文）或较长的汇报正文 // 居中灰色一行，如 "记忆已更新 · 不看融资新闻"
  | { kind: "todos"; id: string; at: Iso; items: TodoItem[]; why: TodoArchiveWhy } // 老数据：以前收起的一份待办。现在不再写入，界面不显示（对话里只放用户需要看的东西）
  | { kind: "question"; id: string; at: Iso; approvalId: string }
  | { kind: "job"; id: string; at: Iso; jobId: string; round?: number } // 第几轮（续做一次 +1），缺省是第 0 轮
  | { kind: "delegation"; id: string; at: Iso; delegationId: string }
  | { kind: "draft"; id: string; at: Iso; draftId: string }
  | { kind: "image"; id: string; at: Iso; prompt: string; size?: string; startedAt: Iso; status: "pending" | "done" | "failed"; path?: string; error?: string }
  | { kind: "file"; id: string; at: Iso; path: string; name: string; meta?: string } // meta 如 "3200 字 · 4 张图"
  | { kind: "topic"; id: string; at: Iso; topicId: string } // 综合时间线里的话题卡：开了话题、立事项开的话题
  | { kind: "card"; id: string; at: Iso; cardId: string } // 通用卡片，卡片正文由服务端按引用提供
  | { kind: "app"; id: string; at: Iso; appId: string } // 助手启动的应用，卡片内容按 appId 从应用列表实时取
) & {
  /** 这条开启新的一组，前端在它上面拉开间距：事件触发的新一轮回复，或任务直接发进对话的图片、提问卡 */
  lead?: true;
  /** 从 IM 渠道发来的用户消息，或已发到 IM 渠道的条目（存平台 id，如 "telegram"）。 */
  via?: string;
};

export type ConversationRef = { kind: "assistant" | "group" | "topic" | "feed"; id: string };

/** 动态里一条的链接块：网页自己声明的网站名、标题和分享图，由 Hob 取，不让模型填。 */
export interface FeedLink {
  site: string;
  title: string;
  url: string;
  /** 网页声明的分享图（og:image），没有就是没有。给界面的是 Hob 代取的地址（`api/feed/<id>/cover`），取不到时 404 */
  image?: string;
}

/** 首页动态的一条（GET /api/feed）：哪个助手找来的、正文，可以带一个链接块或一张图。 */
export interface FeedPost {
  kind?: "done";
  jobId?: string;
  id: string;
  assistantId: string;
  at: Iso;
  text: string;
  link?: FeedLink;
  image?: string;
  /** 用户标了「不感兴趣」；下一轮作为事实带给模型 */
  reaction?: "less" | "useful" | "stop";
  /** 用户收藏了（收藏里是 kind "feed" 的一条，itemId 就是这条动态的 id） */
  starred?: boolean;
  /** 用户还没看过；划进画面一半算看过 */
  unread?: boolean;
}

/** 关注清单里一项盯的是什么：GitHub 仓库、RSS、会更新的网页，或者搜索词。 */
export type FeedWatchKind = "github" | "rss" | "page" | "search";

/** 设置里只读显示的关注项：不含巡查用的指纹和正文快照。 */
export interface FeedWatchItem {
  id: string;
  kind: FeedWatchKind;
  /** github 是 owner/repo，rss 和 page 是 http(s) 地址，search 是搜索词 */
  target: string;
  /** 为什么盯它，引用用户说过的话 */
  why: string;
  createdAt: Iso;
  /** 最近一次巡查的时间 */
  checkedAt?: Iso;
  /** 最近一次查到新东西的时间 */
  foundAt?: Iso;
  /** 最近一次巡查失败的原因；成功后清掉 */
  error?: string;
  /** 最近一次巡查失败的时间；成功后清掉 */
  failedAt?: Iso;
  /** 两次「不感兴趣」后暂停巡查，用户可恢复。 */
  paused?: boolean;
  /** 这个关注项当前累计的「不感兴趣」次数。 */
  lessCount?: number;
}

/** 设置 → 后台功能 → 动态里「正在关注」的一组：一个助手和它的清单。 */
export interface FeedWatchGroup {
  assistantId: string;
  assistantName: string;
  items: FeedWatchItem[];
}

export interface FeedWatchView {
  groups: FeedWatchGroup[];
}

/** 应用的状态：运行中、自己停下或被用户停下、出错退出。 */
export type AppStatus = "running" | "stopped" | "failed";

/** 谁能打开一个带网页的应用：private 只有登录 Hob 的用户；key 有访问密钥的人（点带密钥的链接）；public 任何拿到地址的人。 */
export type AppAccess = "private" | "key" | "public";

/**
 * 应用在列表、卡片和打开的应用上的图标（服务端算好）：设过的图片、设过的预设，或者应用自带的图片，
 * 都没有时是通用的「应用」预设。预设的名字和底色见 shared/app-icons.ts。
 */
export type AppIcon =
  | { kind: "image"; url: string }
  | { kind: "preset"; name: AppIconPresetName; color: AppIconTint };

/**
 * 一个用户或助手设过的图标（AppRecord.icon）：一个预设，或者一张图片。
 * 用户上传或助手交来的图片存在应用数据里（upload 为真，path 是那里的文件名）；应用目录里的图片按相对路径引用。
 * by 记着谁设的：用户在界面上设过的不会被 start_app 重启应用时覆盖（set_app_icon 是明确要换，会换掉）。
 */
export type AppIconChoice =
  | { kind: "preset"; name: AppIconPresetName; color: AppIconTint; by: "user" | "assistant" }
  | { kind: "image"; path: string; upload?: true; by: "user" | "assistant" };

/**
 * 一个应用（GET /api/apps）：助手替用户挂着的一个后台进程。
 * 带网页的（web 有值）从 url 打开，这个地址由启动配置里的应用方式决定（见 AppsSettings）；web.access 说谁能打开。
 * 访问密钥不在这里（模型的上下文会发给模型服务商）：只有登录的用户从 GET /api/apps/:id/key 拿。
 * since 是这次启动（运行中）或停下（已停止、出错）的时间；itemId 是对话里启动它的那条卡片；last 是最近一行输出。
 * place 是创建它的会话（没有就是助手的主对话）：右栏的「应用」页签按它分，卡片和出错事件也回到那里。
 * autostart：Hob 重启后要不要自动把它拉起来；为假的应用重启后是「已停止」，要用的时候手动启动。
 */
/** 从市场安装的应用的来源与版本信息（记在 apps.json 和 AppSummary 里，不含任何敏感配置）。 */
export interface AppSourceRef {
  sourceId: string;
  sourceName?: string;
  appId: string;
  version: string;
  previousVersion?: string;
  run?: string;
  setup?: string;
  modified?: boolean;
  updateError?: string;
}

export interface AppPublishedRef {
  sourceId: string;
  sourceName?: string;
  version: string;
  url: string;
  at: Iso;
}

export interface AppSummary {
  id: string;
  name: string;
  summary: string;
  assistantId: string;
  status: AppStatus;
  since: Iso;
  web?: { access: AppAccess };
  place?: Place;
  autostart: boolean;
  itemId?: string;
  last?: AppLogLine;
  /** 对外地址（带网页的）；算不出来时没有，原因写在 unavailable 里 */
  url?: string;
  /** 地址打不开或算不出来的原因：应用端口被占用、没配 apps.url 却在反代后面、所在的电脑离线等，界面照这句说 */
  unavailable?: string;
  /** 程序在用户的哪台电脑上运行；没有就是在 Hob 这边 */
  computer?: { name: string; online: boolean };
  /** 今天打开了几次页面（带网页的应用才有）；没有访问时不带，免得每次推送都带一堆 0 */
  visitsToday?: number;
  /** 列表和卡片上的图标：设过的 > 应用自带的（index.html、manifest、favicon）> 通用的「应用」预设 */
  icon?: AppIcon;
  /** 从市场安装时的来源与版本信息 */
  source?: AppSourceRef;
  /** 最近一次发布到市场的记录 */
  published?: AppPublishedRef;
  /** app.json 声明为 required: true 但当前缺失的配置项 key（不含任何值） */
  missingConfig?: string[];
}

/**
 * 应用某一天的访问数据：assistants/<助手 id>/app-stats/<应用 id>.json 里的一条。
 * 只记次数和访客 id 的哈希，不记 IP 和 User-Agent；访客 id 的哈希每天最多 5000 个。
 */
export interface AppDayStats {
  /** 设置时区下的日期 YYYY-MM-DD */
  date: string;
  /** 打开页面的次数：GET 且浏览器要的是网页（见 docs/architecture.md「应用」） */
  visits: number;
  /** 转给应用的请求数（页面、接口、图片、脚本都算） */
  requests: number;
  /** 应用回了 5xx 或者连不上的次数 */
  errors: number;
  /** 这一天重启了几次 */
  restarts: number;
  /** 访客 id 的哈希（跨天去重用） */
  visitors: string[];
  /** 这一天最后一次访问的时间 */
  lastVisitAt?: Iso;
}

/** 一段时间里应用的访问合计；visitors 是这段时间里按访客 id 去重后的人数。 */
export interface AppStatsRange {
  visits: number;
  visitors: number;
  requests: number;
  errors: number;
}

/** 打开一个应用时的数据（GET /api/apps/:id/stats）。 */
export interface AppStats {
  /** 今天、最近 7 天、最近 30 天（都含今天） */
  today: AppStatsRange;
  week: AppStatsRange;
  month: AppStatsRange;
  /** 最近一次访问的时间；还没有人访问过就没有 */
  lastVisitAt?: Iso;
  /** 最近 14 天每天的访问次数，从早到晚（最后一个是今天） */
  days: { date: string; visits: number }[];
  /** 最近 7 天重启过几次 */
  restartsWeek: number;
}

/** 应用从哪个地址提供：独立端口、另一个域名、子域名（每个应用一个）、同源（不隔离）。 */
export type AppsMode = "port" | "domain" | "subdomain" | "same";

/**
 * 应用地址的设置（GET /api/apps/settings）：只读，改的话在启动配置 config.json 的 apps 段里改，改完重启 Hob。
 * url 和 probe 取第一个带网页的应用的地址；一个都没有时不给，页面上说明有了应用才能检测。
 */
export interface AppsSettings {
  mode: AppsMode;
  /** 应用端口；这个方式下不开端口时没有 */
  port?: number;
  /** 启动配置里填的应用地址模板（apps.url），带 {app} 时每个应用一个子域名；不填时按打开 Hob 的地址算 */
  template?: string;
  /** 现在用的对外地址：第一个带网页的应用的地址 */
  url?: string;
  /** 探测地址：<应用地址>/.hob/ping（打开设置页时浏览器探一下它） */
  probe?: string;
  /** 地址算不出来的原因 */
  unavailable?: string;
  /** 应用端口没能打开的原因（被占用等） */
  portError?: string;
}

/** 应用输出的一行（GET /api/apps/:id/log），err 是标准错误。 */
export interface AppLogLine {
  at: Iso;
  text: string;
  err?: true;
}

/** 收藏保存消息快照，原消息消失后仍可查看。 */
export interface StarredMessage {
  conversation: ConversationRef;
  itemId: string;
  speaker: string;
  at: Iso;
  starredAt: Iso;
  text: string;
}

export interface HistoryMatch {
  conversation: ConversationRef;
  conversationName: string;
  itemId: string;
  speaker: string;
  speakerName: string;
  at: Iso;
  snippet: string;
  starred: boolean;
}
export interface HistorySearchResult { results: HistoryMatch[]; total: number }

export interface StarRequest { conversation: ConversationRef; itemId: string }

/** 对话导出为 Markdown 的接口响应。 */
export interface ExportedMarkdown {
  filename: string;
  content: string;
}

export interface ItemsPage {
  items: Item[]; // 旧 → 新
  approvals: Approval[];
  jobs: Job[];
  drafts: Draft[];
  cards?: CardRecord[];
  delegations?: Delegation[];
  hasMore: boolean;
  /** 使用 around= 定位某条时，表示目标之后（更新方向）是否还有更多条目。 */
  hasMoreAfter?: boolean;
  /** 本页条目中已被用户收藏的条目 id。 */
  starredIds?: string[];
}

export interface Profile {
  assistant: AssistantSummary;
  rules: Rule[];
  routines: Routine[];
  worklog: WorklogEntry[]; // 最近 30 条，新的在前
}

export type MemoryProvider = "local" | "kioku" | "lore" | "off";

/** Lore 连接信息（永远不带 Token，只有 "配没配"）。 */
export interface LoreConnectionInfo {
  configured: boolean; // 地址和 Token 都有
  baseUrl: string | null;
  source: "config" | "none"; // 地址从哪来：Hob 自己的 lore/config.json / 没有
  tokenConfigured: boolean;
}

/** Kioku 连接信息（永远不带明文 API Key，只含状态与非敏感元数据）。 */
export interface KiokuConnectionInfo {
  configured: boolean; // 地址和有效 API Key 都有
  baseUrl: string | null;
  source: "env" | "config" | "none"; // 部署环境变量 / system/kioku/config.json / 未配置
  deployed: boolean; // 是否由部署环境变量接管（HOB_KIOKU_URL + HOB_KIOKU_API_KEY/_FILE）
  keyConfigured: boolean;
  keyName?: string;
  keyPrefix?: string;
  canWrite?: boolean;
  canResolveCredentials?: boolean;
  allowedRealms?: string[] | null;
  focusRealms?: string[] | null;
  envs?: string[];
  serverVersion?: string;
  pendingDreamCount?: number;
}

/** 本地 pi-memory 的 MEMORY.md 摘要（供切换到 Kioku 后提示一键迁入）。 */
export interface LocalMemorySummary extends LocalMemoryIssueInfo {
  hasEntries: boolean;
  entryCount: number;
  migratedCount: number;
  remainingCount: number;
  incomplete?: boolean;
}

/** GET /api/memory：记忆提供者 + Lore / Kioku 连接状态 + 本地记忆摘要。 */
export interface MemoryConfig {
  revision: number;
  provider: MemoryProvider;
  providerExplicit: boolean; // 用户在设置里明确选过（没选过就是按部署/配置自动推出的）
  lore: LoreConnectionInfo;
  lorePlugin: string; // Hob 自带的 Lore 插件版本（Lore 正式版的版本号）
  kioku: KiokuConnectionInfo;
  localMemory: LocalMemorySummary;
}

/** POST /api/memory/lore-test：测试失败也是 200，原因在这里。 */
export type LoreTestResult =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: "invalid_url" | "insecure_http" | "missing_token" | "unauthorized" | "unreachable" };

/** POST /api/memory/kioku-test：测试失败也是 200，原因在这里。 */
export type KiokuTestResult =
  | {
      ok: true;
      baseUrl: string;
      serverVersion?: string;
      keyName?: string;
      keyPrefix?: string;
      canWrite: boolean;
      canResolveCredentials: boolean;
      allowedRealms: string[] | null;
      focusRealms: string[] | null;
      envs: string[];
      pendingDreamCount?: number;
    }
  | {
      ok: false;
      reason:
        | "invalid_url"
        | "insecure_http"
        | "missing_key"
        | "invalid_key"
        | "unauthorized"
        | "database_unavailable"
        | "database_failed"
        | "incompatible_api"
        | "redirect"
        | "unreachable";
      detail?: string;
    };

/** POST /api/memory/kioku/device/start：浏览器设备授权发起结果（不含 deviceCode）。 */
export interface KiokuDeviceStartResult {
  id: string;
  baseUrl: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: Iso;
  interval: number;
}

/** GET /api/memory/kioku/device/:id：设备授权轮询结果（批准后 Key 仅由服务端落盘，永不发给浏览器）。 */
export type KiokuDevicePollResult =
  | { status: "pending" }
  | { status: "approved"; memory: MemoryConfig }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "cancelled" }
  | { status: "failed"; error: string };

/** POST /api/memory/kioku/migrate-local：将本地 MEMORY.md 幂等迁入 Kioku 的结果。 */
export interface LocalMemoryMigrateResult {
  /** 变更时进度和 localMemory 仍属于原目标，刷新配置后才能发起下一批。 */
  stopReason?: "configuration_changed";
  unattempted?: number;
  total: number;
  imported: number;
  skipped: number;
  failed: number;
  errors: string[];
  localMemory: LocalMemorySummary;
}

export type Theme = "system" | "light" | "dark";

/**
 * 主动联系：由主助手隔一段时间主动看一眼的次数、每天上限、安静时段和总开关。
 * 时间都是设置时区里的钟点（"HH:MM"）；安静时段跨午夜时从开始到第二天结束。
 * 设置页在 设置 → 后台功能 → 主动联系。
 */
export interface ProactiveSettings {
  enabled: boolean; // 主动看一眼的开关
  intervalMinutes: number; // 多久看一眼（分钟）：30、60、120、240
  dailyLimit: number; // 每天最多主动找用户几次：1、2、3、5，0 = 不限
  actionLimit?: number; // 每天主动做：0（关闭）、1、2、4；旧设置默认 2
  quietStart: string; // 安静时段开始
  quietEnd: string; // 安静时段结束
}

/**
 * 首页动态：每天所有助手一共发几条、总开关。
 * 巡查跟着自己的 15 分钟节拍；搜索词按每天的搜索预算摊到醒着的时段里轮流查，安静时段不搜。
 * 设置页在 设置 → 后台功能 → 动态。
 */
export interface FeedSettings {
  enabled: boolean;
  dailyLimit: number; // 每天最多发几条：3、5、10
  searchBudget: number; // 巡查每天最多搜几次（所有助手合计）：10、30、60、120
}

/**
 * 后台功能：不用用户开口、自己调用模型的功能开关。设置 → 后台功能一处管全部。
 * 每个开关在调用模型之前判断，关掉就一次都不调；旧设置缺的字段按「开」补（见 shared/background.ts）。
 */
export interface BackgroundSettings {
  /** 推荐提问：每轮结束后输入框上方那几句 */
  followUp: boolean;
  /** 首页推荐：首页输入框下面那排胶囊 */
  homeSuggestions: boolean;
  /** 任务结束后在结果里提示助手回顾、沉淀技能 */
  sedimentHint: boolean;
  /** 话题没写标题时，用第一条消息自动起名 */
  topicName: boolean;
  /** 新建助手时让模型选一个头像标志物 */
  lookEmblem: boolean;
}

/** 设置 → 通用。 */
export interface GeneralSettings {
  /** 装了别的密码管理器时，新登录默认存到哪个插件；不写是自带的密码库 */
  passwordsSaveTo?: string;
  /** 头像带不带彩色圆底；旧设置缺省为带。 */
  avatarBackground?: boolean;
  /** 当前启用的头像系列 id；缺省为 "flame"（火苗系列）。 */
  avatarSeries?: string;
  /** 新建的助手在当前系列里挑不到角色时自动生成头像；旧设置没有这个字段按开。 */
  avatarAutoGenerate?: boolean;
  theme: Theme;
  locale?: Locale;
  timezone: string; // IANA 时区名，默认系统时区
  /** 出站 HTTP(S) 连接使用的代理；空字符串 = 不使用 Hob 设置的代理。 */
  proxy: string;
  /** 逗号分隔的 NO_PROXY 主机列表。 */
  noProxy: string;
  aboutYou: { name: string; language: string; notes: string }; // 空字符串 = 没填，提示词里就不出这一节
  /** 主动联系；旧设置没有这个字段时按默认值（开、每小时一次、每天最多 3 次、安静时段 22:00–08:00） */
  proactive?: ProactiveSettings;
  /** 首页动态；旧设置没有这个字段时按默认值（开、每天最多 5 条） */
  feed?: FeedSettings;
  /** 后台功能开关；旧设置没有的字段按开（见 shared/background.ts） */
  background?: Partial<BackgroundSettings>;
}

/** 设置 → 工作。 */
export interface WorkSettings {
  maxJobs: number; // 最大并行任务数，1–8
  jobStallMinutes: number; // 任务多久无响应视为受阻
  routerStallMinutes: number; // 助手回复多久无响应视为受阻
}

/** 设置 → 通知。 */
export interface PushSettings {
  /** VAPID subject 用的邮箱；空就用 mailto:hob@localhost */
  email: string;
}

/** 设置 → 存储与备份：定期清理配置。 */
export interface CleanupSettings {
  enabled: boolean; // 自动清理开关，默认关
  jobWorkDays: number; // 任务工作目录保留天数（1–90，默认 7）
  jobWorkMaxGb: number; // 工作目录合计上限（GB，默认 20）
  diskFreeMinPercent: number; // 磁盘剩余下限（%，默认 10）
  jobWork: boolean; // 清理任务工作目录（默认开）
  cache: boolean; // 清理缓存（默认开）
  migrationBackups: boolean; // 清理迁移留下的旧备份（默认开）
}

export type StorageCategoryKey =
  | "conversations"
  | "knowledge"
  | "avatars"
  | "skills"
  | "apps"
  | "settings"
  | "assistantWork"
  | "jobWork"
  /** 服务器给他开的云桌面 */
  | "desktop"
  | "cache"
  | "backups"
  | "other";

export interface StorageCategory {
  key: StorageCategoryKey;
  bytes: number;
  autoClean: boolean;
}

export interface CleanupRunResult {
  at: Iso;
  trigger: "manual" | "auto";
  jobsCleaned: number;
  jobBytesFreed: number;
  cacheEntriesRemoved: number;
  cacheBytesFreed: number;
  backupsRemoved: number;
  backupBytesFreed: number;
  totalBytesFreed: number;
}

export interface StorageStats {
  computedAt: Iso;
  diskTotalBytes: number;
  diskFreeBytes: number;
  diskError?: string;
  categories: StorageCategory[];
  lastCleanup?: CleanupRunResult;
  lastError?: string;
  lastErrorAt?: Iso;
  lastConfigChangedAt?: Iso;
  lastEnabledAt?: Iso;
  cleaning?: boolean;
}

/** 每百万 token 的单价（美元），四项。 */
export interface TokenPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 设置 → 消耗：按模型改过的单价，键是模型 id（服务商 id 是用户自己起的，价格按模型 id 对）。 */
export interface UsageSettings {
  prices: Record<string, TokenPrice>;
}

/**
 * 用量的来源：助手自己的对话、任务的会话，以及后台功能自己调模型的那几种。
 * 对话、任务、沉淀技能、定时任务、会话压缩和动态从会话文件统计；主动联系按轮次标记统计；
 * 推荐提问、首页推荐、话题起名、头像标志物、头像构思和视图模型描述图片记在 system/background-usage.jsonl。
 */
export type UsageSource =
  | "chat"
  | "job"
  | "sediment"
  | "routine"
  | "compaction"
  | "feed"
  | "proactive"
  | "follow-up"
  | "home"
  | "topic-name"
  | "look"
  | "avatar-cast"
  | "vision";

export type UsageRange = "today" | "week" | "month" | "all";
export type UsageGranularity = "day" | "month";

/** 热力图的一天合计：近一年内每天的请求、token 和按当前价格估算的花费。 */
export interface UsageHeatmapDay {
  day: string; // YYYY-MM-DD
  requests: number;
  tokens: number;
  cost: number;
}

/** GET /api/usage 的一行：按天（或按月，见 granularity）× 助手 × 来源 × 服务商 × 模型汇总；day 是设置时区下的日期。 */
export interface UsageRow {
  day: string; // 2026-11-06 或 2026-11（按月时）
  assistantId: string;
  source: UsageSource;
  provider: string;
  model: string;
  requests: number; // assistant 消息条数
  input: number; // 没命中缓存的输入 token
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 有会话文件的助手（归档的也算），「按助手」一节用它的名字。 */
export interface UsageAssistant {
  id: string;
  name: string;
  archived: boolean;
}

/** 一个模型现在的单价：改过的是自定，default 是价格表里的默认值（恢复默认和对比用）。 */
export interface UsageModelPrice {
  price: TokenPrice;
  custom: boolean;
  default?: TokenPrice;
}

/** 价格表：默认单价从 models.dev 拉，一天最多更新一次。 */
export interface UsagePrices {
  updatedAt: Iso | null; // 价格表拉到的时间；从没拉到过为 null
  error: string | null; // 这次更新价格表失败的原因；成功为 null
  models: Record<string, UsageModelPrice>; // 键是模型 id
}

/** GET /api/usage：按请求时间范围汇总的明细 + 用到的单价；前端自己按维度二次汇总。 */
export interface UsageView {
  timezone: string;
  range?: UsageRange;
  granularity?: UsageGranularity;
  rows: UsageRow[];
  assistants: UsageAssistant[];
  prices: UsagePrices;
  /** 最近 365 天每日合计（热力图始终显示近一年，不随 range 裁掉） */
  heatmap?: UsageHeatmapDay[];
  /** 上一个等长时段的请求数（range 为 today / week / month 时返回，用于对比） */
  previousRequests?: number;
  /** 全部记录里最早一天的日期（YYYY-MM-DD，range 为 all 时用来算日均天数） */
  firstDay?: string;
}

/** PUT /api/usage/price：改一个模型的单价，price 为 null 就恢复默认。 */
export interface UsagePricePatch {
  revision: number;
  model: string;
  price: TokenPrice | null;
}

/** PUT /api/usage/price：新 revision 的整份设置 + 这个模型现在的单价（既没价格表也没自定时为 null）。 */
export interface UsagePriceSaved {
  settings: SettingsFile;
  price: UsageModelPrice | null;
}

export interface Settings {
  general: GeneralSettings;
  /** 服务商（Key 在 secrets.json，这里只放不敏感的） */
  providers: ProviderSettings[];
  models: ModelSettings;
  image: ImageSettings;
  search: SearchSettings;
  /** 云桌面令牌与出口代理凭据保存在 secrets.json，不包含在设置中。 */
  /** off：服务器给每个人开云桌面时，他自己关掉了 */
  desktop?: { url: string; enabled: boolean; off?: boolean; proxyPresets?: DesktopProxyPreset[]; defaultProxyPresetId?: string };
  claude?: ClaudeCodeSettings;
  /** 停用的技能，键为来源和技能名。 */
  skills?: { disabled: string[] };
  work: WorkSettings;
  push: PushSettings;
  /** 定期清理；缺省用默认值（见 shared/cleanup.ts） */
  cleanup?: CleanupSettings;
  /** 知识库二期：向量模型（Key 在 secrets.json 的 embedding）；缺省 = 关闭，只按关键词查 */
  knowledge?: { embedding: EmbeddingSettings };
  /** 消耗：按模型改过的单价；没改过的模型用 models.dev 的价格 */
  usage?: UsageSettings;
  /** 定期备份：计划、加密、目标与保留策略（口令和密钥存在 secrets.json） */
  backup?: BackupSettings;
  /** 远程访问：通过 Tailscale serve / funnel 暴露 Hob（没有就是关闭） */
  tailscale?: "serve" | "funnel";
}

export type RemoteAccessMode = "off" | "serve" | "funnel";

export interface RemoteAccessProblem {
  text: string;
  link?: string;
  command?: string;
}

/** 设置 → 远程访问 */
export interface RemoteAccessView {
  /** missing 没找到 Tailscale；container 在容器里，够不着主机上的；offline 没登录或没连上 */
  state: "ready" | "missing" | "container" | "offline";
  mode: RemoteAccessMode;
  /** 开着时 Hob 的地址 */
  url?: string;
  /** 上一次没有开成的原因和解决办法 */
  problem?: RemoteAccessProblem;
  /** 容器里：要在主机上运行的命令 */
  hostCommands?: string[];
}

/** 设置 → 知识库：向量模型，照图像生成的做法（兼容接口的地址 + 模型，Key 单独存）。 */
/** given：管理员提供的，model 只用来认出换没换过，不是模型名 */
export type EmbeddingSettings = { source: "off" } | { source: "given"; model: string } | { source: "openai"; baseUrl: string; model: string };

/** GET /api/knowledge/embedding：Key 配没配（永不回显）。 */
export interface EmbeddingKeyView {
  keyConfigured: boolean;
}

/** PUT /api/knowledge/embedding 的返回：整份设置和 Key 状态。 */
export interface EmbeddingSettingsSaved {
  settings: SettingsFile;
  keyConfigured: boolean;
}

/** POST /api/knowledge/embedding/test：失败也是 200，原因在这里。 */
export type EmbeddingTestResult = { ok: true; dims: number } | { ok: false; error: string };

export type DesktopProxyProtocol = "http" | "https" | "socks5";

export type DesktopScreenProxySource = "default" | "screen" | "direct";

/** 脱敏后的代理展示信息：类型层面就不包含 username / password / 完整含密 URL */
export interface DesktopScreenProxyInfo {
  protocol: DesktopProxyProtocol;
  host: string;
  port: number;
  hasAuth: boolean;
  /** 若引用了「设置 → 云桌面」中的命名代理预设，记录预设 id 与名称 */
  presetId?: string;
  presetName?: string;
}

/** 设置 → 云桌面 中的命名出口代理预设（非敏感部分存 settings.json，凭据存 secrets.json） */
export interface DesktopProxyPreset {
  id: string;
  name: string;
  protocol: DesktopProxyProtocol;
  host: string;
  port: number;
  hasAuth: boolean;
  /** 可选默认建议：选用该预设建屏时，若未显式填 timezone/lang 可自动带出 */
  defaultTimezone?: string;
  defaultLang?: string;
}

/** 设置视图返回的代理预设摘要（仅标明凭据是否已配置，永不含明文） */
export interface DesktopProxyPresetView extends DesktopProxyPreset {
  credentialsConfigured: boolean;
}

/** HOB_HOME/settings.json：界面可改的设置，写入走 revision 比对（CAS）。 */
export interface DesktopView {
  revision: number;
  url: string;
  enabled: boolean;
  deployed: boolean;
  /** 服务器给每个人开的云桌面，不用填地址和令牌。allowed 是管理员让不让他用；后面几项只有设置页那个接口给 */
  managed?: { allowed: boolean; open?: boolean; starting?: boolean; used?: number; max?: number; /** 上次为什么被停 */ reason?: string };
  tokenConfigured: boolean;
  /** 最近一次健康检查读到的 desktopd 版本；未连接或旧镜像缺字段时省略。 */
  version?: string;
  /** 健康检查已成功时存在；版本缺失或低于 Hob 所需版本时为 true。 */
  needsUpdate?: boolean;
  proxyPresets?: DesktopProxyPresetView[];
  defaultProxyPresetId?: string;
}

/**
 * 一件事所在的会话。都不填：助手的主对话（单会话助手就是单聊）；
 * groupId：群的综合或群话题；topicId：助手自己的话题。两个不会同时有。
 */
export interface Place { groupId?: string; topicId?: string }

export type DesktopScreenKind = "primary" | "named" | "ephemeral";
export type DesktopLoginIsolation = "shared" | "isolated";

export type DesktopScreenOwner =
  | { kind: "job"; jobId: string; title?: string }
  | { kind: "session"; sessionKey: string; place: Place };

export interface DesktopScreenMeta {
  id: string;
  assistantId: string;
  kind: DesktopScreenKind;
  name?: string;
  purpose?: string;
  loginIsolation: DesktopLoginIsolation;
  keepRunning?: boolean;
  owner?: DesktopScreenOwner;
  instanceId?: string;
  proxy?: DesktopScreenProxyInfo;
  proxySource?: DesktopScreenProxySource;
  timezone?: string;
  lang?: string;
  createdAt?: Iso;
}

export interface DesktopScreen {
  id: string;
  running: boolean;
  browserRunning: boolean;
  viewers: number;
  lastActiveAt: string | null;
  isolated?: boolean;
  ephemeral?: boolean;
  keepRunning?: boolean;
  proxy?: Pick<DesktopScreenProxyInfo, "protocol" | "host" | "port" | "hasAuth">;
  proxySource?: DesktopScreenProxySource;
  timezone?: string;
  lang?: string;
  managedAppsRunning?: number;
  managedAppsTotal?: number;
  managedAppNames?: string[];
}

export interface DesktopScreenKeepRunningResult {
  screenId: string;
  keepRunning: boolean;
}

export type DesktopAppRestartPolicy = "on-failure" | "always" | "never";
export type DesktopAppStatus = "running" | "restarting" | "stopped" | "failed";

export interface DesktopAppLogLine {
  at: Iso;
  stream: "stdout" | "stderr";
  text: string;
}

export interface DesktopAppSummary {
  id: string;
  name: string;
  screenId: string;
  command: string;
  cwd: string;
  autostart: boolean;
  restartPolicy: DesktopAppRestartPolicy;
  desiredState: "running" | "stopped";
  status: DesktopAppStatus;
  pid: number | null;
  startedAt: Iso | null;
  restartCount: number;
  lastExitCode: number | null;
  lastSignal: string | null;
  lastError: string | null;
  createdAt: Iso;
  updatedAt: Iso;
}

export interface DesktopScreenUser { assistantId: string; jobId?: string; place: Place }

export interface DesktopAgentActivity {
  active: boolean;
  at: number;
  action?: "move" | "click" | "drag" | "scroll" | "navigate" | "reload" | "back" | "forward" | "type" | "read" | "other";
  /** Browser content bounds in screen coordinates; reading theatrics stay inside this rectangle. */
  content?: { x: number; y: number; width: number; height: number };
  x?: number;
  y?: number;
  screenWidth?: number;
  screenHeight?: number;
}

/** GET /api/desktop/screens：返回运行态快照、主屏映射与全量屏幕元数据，connected 是 Hob 当刻有没有连着 desktopd。 */
export interface DesktopScreensView {
  agentActivity?: Record<string, DesktopAgentActivity>;
  screens: DesktopScreen[];
  profiles: Record<string, string>;
  catalog: DesktopScreenMeta[];
  users?: Record<string, DesktopScreenUser[]>;
  connected: boolean;
  maxScreens?: number;
  capabilities?: string[];
}

export interface JobDesktopConfig {
  mode: "primary" | "ephemeral" | "named";
  screenId?: string;
  loginIsolation?: DesktopLoginIsolation;
  proxy?: DesktopScreenProxyInfo;
  proxySource?: DesktopScreenProxySource;
  timezone?: string;
  lang?: string;
  destroyedAt?: Iso;
}

export type DesktopTestResult =
  | {
      ok: true;
      health: {
        version?: string;
        needsUpdate?: boolean;
        display: { width: number; height: number };
        screens: DesktopScreen[];
        maxScreens?: number;
        capabilities?: string[];
      };
    }
  | { ok: false; error: string };

export interface SettingsFile {
  revision: number;
  settings: Settings;
}

/** PUT /api/settings：按节合并，没给的项保持原样。 */
export interface SettingsPatch {
  general?: Omit<Partial<GeneralSettings>, "aboutYou" | "proactive" | "feed"> & {
    aboutYou?: Partial<GeneralSettings["aboutYou"]>;
    proactive?: Partial<ProactiveSettings>;
    feed?: Partial<FeedSettings>;
  };
  models?: Partial<ModelSettings>;
  skills?: { disabled: string[] };
  work?: Partial<WorkSettings>;
  push?: Partial<PushSettings>;
  cleanup?: Partial<CleanupSettings>;
}

/** 一台订阅了推送的设备（密钥只存服务端，不回给页面）。 */
export interface PushDevice {
  endpoint: string;
  label: string; // 设备名，如 "iPhone" / "Chrome"
  createdAt: Iso;
}

/** GET /api/push：浏览器订阅要的 publicKey + 已订阅设备。 */
export interface PushView {
  publicKey: string; // VAPID 公钥（base64url）
  email: string; // subject 用的邮箱（设置 → 通知）
  devices: PushDevice[]; // 新的在前
}

/** 浏览器 PushSubscription.toJSON() 的形状（POST /api/push/subscribe 回传）。 */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** 客户端上报的可见状态：target 为正在查看的会话标识（"assistant:<id>"、"assistant:<id>@<tid>" 或 "group:<id>"），未在看具体对话时为 null。 */
export interface ClientVisibility {
  clientId: string;
  visible: boolean;
  target?: string | null;
}

/** 版本更新检查结果（服务端查 npm registry，只放内存）。 */
export type UpdateCheck =
  | { status: "available"; latest: string }
  | { status: "up-to-date"; latest: string }
  | { status: "error"; error: string };

/** 插件源里有比已安装版本更新的插件。 */
export interface PluginUpdate {
  id: string;
  source: string;
  current: string;
  latest: string;
}

/** 市场源里有比已安装版本更新的应用。 */
export interface AppUpdate {
  id: string;
  appId: string;
  source: string;
  current: string;
  latest: string;
  run?: string;
  setup?: string;
  runChanged?: boolean;
  setupChanged?: boolean;
  /** 新版本目录与清单的防 TOCTOU 快照摘要 */
  snapshot?: string;
  /** 升级到新版本前必须补填或重填的配置项定义（仅公开 schema，不含任何现有值或密钥） */
  missingConfig?: Record<string, AppConfigFieldView>;
}

/** GET /api/about：设置 → 关于 里显示的那几项。 */
export interface AboutInfo {
  version: string; // Hob 的版本（package.json）
  home: string; // 数据目录
  update?: UpdateCheck; // 最近一次版本检查结果（尚未检查完成时省略）
  desktop?: Pick<DesktopView, "version" | "needsUpdate">; // 最近一次云桌面健康检查结果
}

/** 文件预览的种类（按扩展名判定，见 shared/files.ts）；不认识的扩展名服务端嗅探内容后归成 code/text/other。 */
export type FileKind =
  | "image"
  | "svg"
  | "pdf"
  | "audio"
  | "video"
  | "markdown"
  | "json"
  | "csv"
  | "html"
  | "xml"
  | "code"
  | "text"
  | "other";

/** GET /api/files/meta：预览面板要的文件信息（文件必须在这个任务的目录范围内）。 */
export interface FileMeta {
  path: string; // 真实路径（符号链接已解开）
  name: string;
  size: number; // 字节
  modifiedAt: Iso;
  mime: string;
  kind: FileKind;
  text: boolean; // 按文本预览（二进制 false）
  page?: boolean; // 展示页面目录中的渲染产物
}

/** 工作目录中的一项，目录的 count 是其下一层可见项数。 */
export type JobFileEntry = { path: string; rel: string; name: string } & (
  | { type: "file"; size: number; modifiedAt: Iso; kind: FileKind }
  | { type: "directory"; count: number }
);

/** 一层最多返回 200 项，total 为截断前的总数。 */
export interface JobFilesView {
  files: JobFileEntry[];
  total: number;
  fileCount: number;
  directoryCount: number;
}

/** 首页推荐胶囊的一颗：说给哪个助手（点一下原样发给它的主对话）、说什么。 */
export interface HomeSuggestion {
  assistantId: string;
  text: string;
}

/** 首页推荐最多几颗：和对话里的一轮推荐一样，多了挤不下一行，用户也看不完。 */
export const HOME_SUGGESTIONS_MAX = 4;

export interface Bootstrap {
  /** 已有线路时才加载对话面板里的渠道选择。 */
  hasChannels?: true;
  assistants: AssistantSummary[];
  assistantTopics: AssistantTopicSummary[];
  jobs: Job[]; // 在跑的 + 最近 24 小时结束的
  routines: Routine[];
  approvals: Approval[]; // pending
  settings: SettingsFile;
  delegations?: Delegation[];
  desktop?: DesktopView;

  update?: UpdateCheck;
  pluginUpdates?: PluginUpdate[];
  appUpdates?: AppUpdate[];
  /** 本机生成出来的头像角色和最近的生成过程（详情页刷新后能接着看） */
  avatars?: AvatarGenView;
  /** 自己做的头像（预设头像在前端代码里）：火苗下挑头像用 */
  faces?: Face[];
  /** 从手上的事里想出来的首页推荐；后台生成，变了才重来 */
  homeSuggestions?: HomeSuggestion[];
  /** 当前静态网页版本指纹（dist/web 切换后供前端重连比对） */
  webVersion?: string;
  /** 动态未读数（侧栏/标签栏红点用，启动时不拉全量动态列表） */
  feedUnreadCount?: number;
}

export type HobEvent =
  | { type: "stars" }
  | { type: "web-update"; version: string }
  | { type: "feed"; unreadCount?: number } // 动态有新的，或者用户反应变了；只推未读数，打开着的动态页才重拉列表
  | { type: "feed-watch" } // 关注清单或某一项的巡查结果变了
  | { type: "rules" }
  | { type: "desktop-control"; screen: string; taken: boolean }
  | ({ type: "desktop-agent-activity"; screen: string } & DesktopAgentActivity)
  | {
      type: "desktop-screens";
      screens: DesktopScreen[];
      catalog?: DesktopScreenMeta[];
      users?: Record<string, DesktopScreenUser[]>;
      connected?: boolean;
      maxScreens?: number;
      capabilities?: string[];
      version?: string;
      needsUpdate?: boolean;
    }
  | { type: "assistant"; assistant: AssistantSummary } // 新建或变化
  | { type: "assistant_removed"; id: string }
  | { type: "assistant-look"; assistantId: string; writing: boolean } // 正在用模型写这个助手的形象定义（新建助手后的后台写、设置页上的「让模型写」）；写完写失败都再发一条 writing: false，结果在 assistant 事件里
  | { type: "assistant_topic"; topic: AssistantTopicSummary } // 助手话题新建或变化
  | { type: "group"; group: GroupSummary } // 新建或变化
  | { type: "group_removed"; id: string }
  | { type: "group-item"; groupId: string; item: GroupItem } // 新条目，或按 id 替换
  | { type: "group-delta"; groupId: string; itemId: string; text: string } // 流式追加
  | { type: "group-activity"; groupId: string; speaker: string; activity: RouterActivity | null }
  | { type: "item"; assistantId: string; topicId?: string; item: Item } // 新条目，或按 id 替换
  | { type: "delta"; assistantId: string; topicId?: string; itemId: string; text: string } // 流式追加到 assistant 条目
  | { type: "job"; job: Job }
  | { type: "delegation"; delegation: Delegation }
  | { type: "job_step"; jobId: string; step: JobStep } // 新的一步，或按 id 替换（输出流式更新、跑完补结果）
  | { type: "router-activity"; assistantId: string; topicId?: string; activity: RouterActivity | null }
  | { type: "activity"; jobId: string; line: ActivityLine; stats: Job["stats"] }
  | { type: "job-context"; jobId: string; contextPercent?: number; compacting?: boolean } // 任务会话的上下文比例和压缩态：工具推进、压缩开始和结束时推
  | { type: "approval"; approval: Approval }
  | { type: "app"; app: AppSummary } // 新建或变化（地址、状态、谁能打开）
  | { type: "app_removed"; id: string }
  | { type: "card"; card: CardRecord }
  | { type: "draft"; draft: Draft }
  | { type: "routine"; routine: Routine }
  | { type: "routine_removed"; id: string }
  | { type: "webhooks" } // 入站 Webhook 或投递记录变了（设置页重拉）
  | { type: "computers" } // 接入的电脑变了：增减、改名、谁能用、上线离线（设置页重拉）
  | { type: "channels" } // IM 渠道线路、状态或绑定变了（设置页重拉）
  | { type: "profile"; assistantId: string } // rules/memories/worklog 变了，前端重拉 profile
  | { type: "knowledge" } // 知识库有变化，打开着的知识库页面重拉
  | { type: "skills"; assistantId: string } // 这个助手的技能有变化，打开着的技能列表重拉
  | { type: "update"; update: UpdateCheck } // 版本检查结果变化
  | { type: "plugin-updates"; updates: PluginUpdate[] } // 插件源里有新版本的已安装插件变化
  | { type: "app-updates"; updates: AppUpdate[] } // 市场源里有新版本的已安装应用变化
  | ({ type: "plugin-install" } & PluginInstallProgress) // 安装/更新带模型插件时的 Bun/包进度
  | { type: "plugin-providers"; pluginId?: string; providerId?: string; host?: ProviderHostStatusView; signIn?: PluginSignInSessionView } // 供应商插件宿主、账号、登录或模型有变化
  | { type: "avatar-gen"; run?: AvatarGenRun; generated?: GeneratedAvatarCharacter[]; series?: AvatarSeries[]; seriesErrors?: AvatarSeriesError[]; notice?: string } // 头像生成的过程有变化（run），本机生成的图增减（换整份 generated），登记表变了（series / seriesErrors / notice，换整份）
  | { type: "faces"; faces: Face[] } // 自己做的头像增减（换整份）
  | { type: "home-suggestions"; items: HomeSuggestion[] } // 首页推荐重新生成（换整份）
  | { type: "backup" } // 备份状态或待恢复状态变化
  | { type: "storage"; stats: StorageStats } // 存储空间占用或定期清理结果变化
  | { type: "settings"; settings: SettingsFile }; // 设置（含主题、语言、模型、各能力配置）变化

/** POST /api/assistants/:id/messages 的请求体 */
export interface SendMessageBody {
  text: string;
  quote?: { itemId: string; text: string };
  files?: string[]; // /api/uploads 返回的路径
  /** 服务端内部用：消息来源平台 id（HTTP 接口不接收此字段）。 */
  via?: string;
}

/** POST /api/assistants/:id/compact 和 /api/assistants/:id/topics/:tid/compact 的结果 */
export interface CompactContextResponse {
  ok: true;
  /** 实际写入了新的压缩记录（内容过少等没有可压缩内容时为 false） */
  compacted: boolean;
  /** 压缩后会话当前的上下文占用比例（拿不到用量时不带） */
  contextPercent?: number;
}

/** POST /api/approvals/:id 的请求体：选一个选项（key），或者用户自己写的一段（text）。 */
export interface AnswerApprovalBody {
  key?: ApprovalOption["key"];
  candidateId?: string;
  folder?: string;
  /** 单问题卡：用户自己写的一段；多问题卡：整张卡的补充说明（可选） */
  text?: string;
  /** 多问题卡：每个问题的答案，和 questions 一一对应 */
  answers?: ApprovalAnswer[];
  /** 登录卡：用户点了「我自己登录」，卡就地换成自己登录卡的样子，这一轮不回模型 */
  self?: boolean;
  /** 登录录入卡「保存并登录」：用户填的用户名、密码、备注和存到哪个提供者。密码只在这一次请求里经过 */
  username?: string;
  password?: string;
  provider?: string;
  notes?: string;
}

/* ---------------- 定期备份与恢复 ---------------- */

export type BackupTargetType = "local" | "sftp" | "s3" | "webdav";

export type BackupCategory =
  | "conversations"
  | "knowledge"
  | "avatars"
  | "skills"
  | "apps"
  | "settings";

export interface BackupLocalTarget {
  path: string;
}

export interface BackupSftpTarget {
  host: string;
  port: number;
  user: string;
  remoteDir: string;
  auth: "key" | "password";
  /** 已由用户确认的 SSH 主机指纹（例如 SHA256:...） */
  hostFingerprint?: string;
  /** 已确认的主机公钥（用于写入临时 known_hosts 做严格校验） */
  hostKey?: string;
}

export interface BackupS3Target {
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
}

export interface BackupWebdavTarget {
  url: string;
  user: string;
  /** 用户确认过的自签名证书 SHA-256 指纹 */
  certFingerprint?: string;
}

export interface BackupRetentionSettings {
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
}

export interface BackupSettings {
  enabled: boolean;
  /** 每天在设置时区的几点备份（"HH:MM"，默认 "04:00"） */
  time: string;
  /** 是否加密备份包（默认开） */
  encrypt: boolean;
  /** 要备份的数据类别（默认六类全选；"其他"始终备份） */
  categories: BackupCategory[];
  /** 是否包含 assistants/asterisk/work（默认关） */
  includeAssistantWork: boolean;
  /** 是否包含任务工作目录（默认关；任务交付的文件随对话和任务记录始终备份） */
  includeJobWork: boolean;
  targetType: BackupTargetType;
  local: BackupLocalTarget;
  sftp: BackupSftpTarget;
  s3: BackupS3Target;
  webdav: BackupWebdavTarget;
  retention: BackupRetentionSettings;
}

export interface BackupAppManifestEntry {
  id: string;
  assistantId: string;
  name: string;
  dir: string;
  archivePrefix: string;
}

export interface BackupDeliverableEntry {
  assistantId: string;
  jobId: string;
  originalPath: string;
  archivePath: string;
  archived?: boolean;
  archiveFolder?: string;
}

export interface BackupManifest {
  formatVersion: 1;
  hobVersion: string;
  createdAt: Iso;
  categories: BackupCategory[];
  fileCount: number;
  rawBytes: number;
  includeAssistantWork: boolean;
  includeJobWork?: boolean;
  /** 未加密备份默认排除导入凭据（system/engine/auth.json 与 system/secrets.json） */
  credentialsExcluded?: boolean;
  apps: BackupAppManifestEntry[];
  deliverables?: BackupDeliverableEntry[];
}

export interface BackupArchiveInfo {
  name: string;
  size: number;
  createdAt: Iso;
  encrypted: boolean;
  preRestore: boolean;
}

export interface BackupPendingRestore {
  archiveName: string;
  createdAt: Iso;
  stagedAt: Iso;
  hobVersion: string;
  categories: BackupCategory[];
}

export interface BackupLastRestore {
  archiveName: string;
  restoredAt: Iso;
  hobVersion: string;
  categories: BackupCategory[];
  displacedAppDirs?: { from: string; to: string }[];
}

export interface BackupStatus {
  running: boolean;
  lastSuccessAt?: Iso;
  lastSuccessSize?: number;
  lastSuccessName?: string;
  lastErrorAt?: Iso;
  lastError?: string;
  lastConfigChangedAt?: Iso;
  lastEnabledAt?: Iso;
  nextRunAt?: Iso;
  archiveCount?: number;
}

export interface BackupView {
  revision: number;
  settings: BackupSettings;
  envOverrides: {
    target: boolean;
    path: boolean;
    password: boolean;
  };
  secretsConfigured: {
    password: boolean;
    sshPassword: boolean;
    sshKey: boolean;
    s3AccessKey: boolean;
    s3SecretKey: boolean;
    webdavPassword: boolean;
  };
  status: BackupStatus;
  workDirBytes: number;
  pendingRestore?: BackupPendingRestore;
  lastRestore?: BackupLastRestore;
}

export interface BackupSaveBody {
  revision: number;
  backup: BackupSettings;
  secrets?: {
    password?: string;
    sshPassword?: string;
    sshKey?: string;
    s3AccessKey?: string;
    s3SecretKey?: string;
    webdavPassword?: string;
  };
  clearSecrets?: {
    password?: boolean;
    sshPassword?: boolean;
    sshKey?: boolean;
    s3AccessKey?: boolean;
    s3SecretKey?: boolean;
    webdavPassword?: boolean;
  };
}

export type BackupTestResult =
  | { ok: true; message?: string; uploadMode?: "chunked" | "buffered"; archiveCount?: number }
  | {
      ok: false;
      error: string;
      needsHostTrust?: { fingerprint: string; hostKey: string };
      needsCertTrust?: { fingerprint: string };
    };

export interface BackupInspectResult {
  manifest: BackupManifest;
  currentVersion: string;
  newerVersion: boolean;
}

export interface BackupRestoreBody {
  archiveName: string;
  password?: string;
  categories: BackupCategory[];
  confirmNewerVersion?: boolean;
}

/* ---------------- IM 渠道 ---------------- */

/** 归属树上的对话节点引用（前后端与持久化共用）。 */
export type OwnerNodeRef =
  | { kind: "assistant"; assistantId: string }
  | { kind: "assistantTopic"; assistantId: string; topicId: string }
  | { kind: "group"; groupId: string }
  | { kind: "groupTopic"; topicId: string };

export interface ChannelConfigFieldView {
  key: string;
  title: string;
  description?: string;
  sensitive?: boolean;
  required?: boolean;
}

export interface ChannelPlatformView {
  id: string;
  name: string;
  config: ChannelConfigFieldView[];
  /** 要填的东西怎么弄到（Markdown） */
  setup?: string;
  /** 要扫码或验证码登录才能加线路；没有必填项的先给登录，另有一个入口自己填 */
  hasLogin?: true;
  /** 有话题串：Hob 的话题在平台上各有一个串 */
  threads?: true;
  /** 插件带了图标：api/plugins/<id>/icon */
  icon?: true;
}

export interface ChannelStatusView {
  state: "connecting" | "online" | "error" | "disabled";
  /** 出错原因 */
  detail?: string;
  /** 要提醒用户的，例如平台上有个开关没开 */
  notes?: string[];
}

export interface ChannelLineView {
  id: string;
  platform: string;
  /** 用户自己起的名字，没起就显示机器人名 */
  name?: string;
  config: Record<string, string>;
  /** 各敏感配置项是否已填写（永不返回原文）。 */
  secrets: Record<string, boolean>;
  botName?: string;
  owner?: { userId: string; name?: string; chatId: string };
  /** url：点开就直接配对的网址，平台有这种办法时才有；qrSvg 是同一个网址的二维码 */
  pairing?: { code: string; expiresAt: Iso; url?: string; qrSvg?: string };
  node?: OwnerNodeRef;
  createdAt: Iso;
  disabled?: boolean;
  threads?: true;
  /** 要在平台后台填的网址；空串是平台需要但 Hob 还没有能从外面打开的地址 */
  webhook?: string;
  /** 还有几条没发出去；连着却发不出去时，waitingFor 是平台说的原因 */
  waiting?: number;
  waitingFor?: string;
  status: ChannelStatusView;
}

export interface ChannelSummaryBadge {
  platform: string;
  lineId: string;
  follow?: true;
}

export interface ChannelTakeoverTopic {
  node: OwnerNodeRef;
  topicId: string;
  name: string;
  lineId: string;
  platform: string;
  botName?: string;
}

export interface ChannelsView {
  /** 用户填的 Hob 网址 */
  publicUrl?: string;
  /** 网址由服务器的管理员定，用户改不了（多用户） */
  fixedUrl?: true;
  /** 现在实际用的：没填时是上次打开 Hob 的地址；都没有就没有 */
  baseUrl?: string;
  platforms: ChannelPlatformView[];
  lines: ChannelLineView[];
}

export type ChannelTestResult =
  | { ok: true; botName: string; notes?: string[] }
  | { ok: false; error: string };

export interface ChannelLoginStepView {
  kind: "qr" | "code" | "done" | "error";
  qrSvg?: string;
  message?: string;
  needsInput?: { key: string; label: string };
  botName?: string;
}

/** 对话里的接入卡：填凭据或扫码 → 配对 → 接好以后卡自己完成。填的凭据直接交给服务端，这里没有。 */
export interface ChannelSetup {
  kind: "channel";
  platform: string;
  /** 平台名，插件卸掉以后也显示得出来 */
  platformName: string;
  /** 接到谁：助手或群 */
  node: OwnerNodeRef;
  /** 接好时一个对话都没接上就是空的 */
  nodeName: string;
  /** 建好的线路。有了它还没完成，就是在等配对，或者还没连上 */
  line?: string;
  /** 接好时的机器人名 */
  botName?: string;
  /** removed：还没接好，线路就在设置里被删了 */
  outcome?: "joined" | "cancelled" | "replaced" | "removed";
}

export interface ChannelLoginResult {
  sessionId: string;
  step: ChannelLoginStepView;
  /** 登好了才有 */
  line?: ChannelLineView;
}
