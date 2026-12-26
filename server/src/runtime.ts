import { join } from "node:path";
import { applyEngineEnv } from "./boot.ts";
import { createUserContext, currentUserContext, type UserContext } from "./user-context.ts";
import { AppHost } from "./apps.ts";
import { appScriptTools } from "./apps-tools.ts";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { settlePluginCard } from "./actions.ts";
import { watchLoginCaptures } from "./login-capture.ts";
import { PluginHost } from "./plugin-host.ts";
import type { OfficialMarketCache } from "./plugin-sources.ts";
import { ProviderPluginManager, type ProviderPluginManagerOptions } from "./provider-plugins.ts";
import { ScriptToolCredentials } from "./script-tools.ts";
import { setLocale, type Locale } from "../../shared/i18n.ts";
import "./i18n/en/index.ts";
import type { Bus } from "./bus.ts";
import { DesktopService } from "./desktop.ts";
import { createMemoryManager, type MemoryManager } from "./memory/registry.ts";
import { KnowledgeStore } from "./knowledge.ts";
import { DesktopControl } from "./desktop-control.ts";
import { DesktopEvents } from "./desktop-events.ts";
import { DesktopScreenManager } from "./desktop-screens.ts";
import { DelegationManager } from "./delegations.ts";
import type { GroupManager } from "./groups.ts";
import type { AssistantTopicManager } from "./assistant-topics.ts";
import { systemDir, type HobConfig } from "./config.ts";
import { ModelCatalog } from "./models.ts";
import type { PiHost } from "./pi.ts";
import type { ProviderService } from "./providers.ts";
import type { RouterManager } from "./router.ts";
import type { JobManager } from "./jobs.ts";
import type { WebhookManager } from "./webhooks.ts";
import type { RoutineScheduler } from "./routines.ts";
import type { ProactiveService } from "./proactive.ts";
import type { FeedService } from "./feed.ts";
import type { HomeSuggestionsService } from "./home-suggestions.ts";
import { sandboxFor } from "./sandbox/index.ts";
import type { LegacyModels } from "./settings.ts";
import type { SettingsStore } from "./settings.ts";
import type { Store } from "./store.ts";
import type { PushDefer, PushSender, PushService } from "./push.ts";
import type { UsageService } from "./usage.ts";
import { Bus as BusImpl } from "./bus.ts";
import { seedDevTeam, seedHacker, migrateProductOwnerDuty } from "./dev-team.ts";
import { GroupManager as GroupManagerImpl } from "./groups.ts";
import { AssistantTopicManager as AssistantTopicManagerImpl } from "./assistant-topics.ts";
import { JobManager as JobManagerImpl } from "./jobs.ts";
import { PushService as PushServiceImpl } from "./push.ts";
import { ProviderService as ProviderServiceImpl } from "./providers.ts";
import { relocate } from "./relocate.ts";
import { RouterManager as RouterManagerImpl } from "./router.ts";
import { RoutineScheduler as RoutineSchedulerImpl } from "./routines.ts";
import { WebhookManager as WebhookManagerImpl } from "./webhooks.ts";
import { deliverWebhook } from "./webhook-delivery.ts";
import { ProactiveService as ProactiveServiceImpl } from "./proactive.ts";
import { FeedService as FeedServiceImpl } from "./feed.ts";
import { HomeSuggestionsService as HomeSuggestionsServiceImpl } from "./home-suggestions.ts";
import { SettingsStore as SettingsStoreImpl } from "./settings.ts";
import { Store as StoreImpl } from "./store.ts";
import { UsagePrices as UsagePricesImpl } from "./usage-prices.ts";
import { UsageService as UsageServiceImpl } from "./usage.ts";
import { UpdateChecker } from "./update-check.ts";
import type { MultiUser } from "./auth/multi-user.ts";
import { BackupService } from "./backup.ts";
import { PluginUpdateChecker } from "./plugin-updates.ts";
import { CleanupService } from "./cleanup.ts";
import { hasActiveDesktopSessions } from "./desktop-tools.ts";
import { AppUpdateChecker } from "./app-market.ts";
import { applyNetworkProxy } from "./network-proxy.ts";
import { AvatarStore } from "./avatars.ts";
import { FaceStore, migrateFaces } from "./faces.ts";
import { migrateFacePictures } from "./avatar-faces-migrate.ts";
import { migrateCastDesign } from "./avatar-cast-design-migrate.ts";
import { AvatarGenManager } from "./avatar-gen.ts";
import { AvatarSeriesRegistry } from "./avatar-series-registry.ts";
import { AvatarSeriesDesigner } from "./avatar-design.ts";
import { AssistantLookManager } from "./assistant-look.ts";
import { ChannelManager, type ChannelManagerOptions } from "./channels/manager.ts";
import { ComputerManager } from "./computers/manager.ts";
import { Tailscale, type TailscaleOptions } from "./tailscale.ts";
import { watchChannels, watchComputers } from "./setup-cards.ts";
import { registeredAvatarSeries } from "../../shared/avatar-series.ts";

/**
 * 进程内的全部服务。构造时先建 store/bus/pi，再把 router / jobs / routines 挂上去
 * （它们互相需要：任务结束要推 Router 事件，Router 工具要开任务，定时要开任务）。
 */
export interface HobRuntime {
  /** 这个用户的上下文：从外面（请求、连接、别的用户的代码）进来替他办事，先用 runInUserContext 切进来 */
  context: UserContext;
  /** 设置里的「多用户」页；只有自己部署的多用户服务器上、主人的那份才有（gateway.ts 装上） */
  multiUser?: MultiUser;
  /** 本机技能与导入来源的用户主目录（生产默认 homedir()，测试可注入隔离目录）。 */
  userHome: string;
  scriptTools: ScriptToolCredentials;
  home: string;
  config: HobConfig;
  store: Store;
  bus: Bus;
  knowledge: KnowledgeStore;
  /** 本机生成的头像角色（avatars/<系列 id>/）和它们的登记表 */
  avatars: AvatarStore;
  /** 自己做的头像（avatars/faces/）：助手指向的就是其中一个 */
  faces: FaceStore;
  /** 头像系列登记表：自带的 + 自己设计的 + 插件装的 */
  avatarSeries: AvatarSeriesRegistry;
  /** 自己设计一整套系列：写画风 → 样图 → 给所有助手生成 */
  avatarDesign: AvatarSeriesDesigner;
  /** 为映射不上的助手生成头像：写主体 → 出图 → 规整 → 检查 → 重画 */
  avatarGen: AvatarGenManager;
  /** 助手的形象定义：标志物缺的时候让模型选一个（新建助手后的后台选、设置页上的「让模型写」） */
  assistantLook: AssistantLookManager;
  pi: PiHost;
  plugins: PluginHost;
  /** 带模型的插件：共享 Bun 宿主、账号凭据、五种登录流程、模型缓存与内部代理 */
  providerPlugins: ProviderPluginManager;
  /** 界面可改的设置（settings.json），每次现读所以改完立即生效 */
  settings: SettingsStore;
  /** 统一记忆管理器（off / local / kioku / lore 及可扩展适配器的注册与会话生命周期） */
  memory: MemoryManager;
  desktop: DesktopService;
  desktopControl: DesktopControl;
  desktopScreens: DesktopScreenManager;
  desktopEvents: DesktopEvents;
  /** 服务商：设置里存不敏感的，Key 存 secrets.json，变动套进引擎 */
  providers: ProviderService;
  /** 引擎注册表里现在能用的模型（设置页、派任务时看） */
  models: ModelCatalog;
  /** Create language-dependent defaults when the interface language is first selected. */
  initializeLocale: (locale: Locale) => void;
  router: RouterManager;
  /** 群：时间线、成员会话、轮到谁 */
  groups: GroupManager;
  /** 助手话题：多话题助手的独立对话与生命周期 */
  assistantTopics: AssistantTopicManager;
  jobs: JobManager;
  delegations: DelegationManager;
  routines: RoutineScheduler;
  /** 入站 Webhook：别的程序往一个固定地址发一条就起任务或投消息 */
  webhooks: WebhookManager;
  /** 主动看一眼（按间隔、忙时和每天上限）、安静时段的推迟 */
  proactive: ProactiveService;
  /** 首页动态：每个助手的动态这一轮、存储和用户反应 */
  feed: FeedService;
  /** 首页推荐：从手上正在发生的事里想，后台生成、落盘 */
  homeSuggestions: HomeSuggestionsService;
  /** Web Push：VAPID 密钥和订阅在 HOB_HOME/push.json，可见性只在内存里 */
  push: PushService;
  /** 停掉实时活动的计时和订阅（startRuntime 装上） */
  stopLiveActivity?: () => void;
  /** 消耗：从会话记录统计用量，单价从 models.dev 拉 */
  usage: UsageService;
  /** 版本检查：查 npm 上 hob-bot 最新版本，结果只放内存，定时由 main.ts 启动 */
  update: UpdateChecker;
  /** 应用：进程、记录和对外地址（见 apps.ts） */
  apps: AppHost;
  /** 插件更新检查：定时拉插件源并比对已安装插件版本，定时由 main.ts 启动 */
  pluginUpdates: PluginUpdateChecker;
  /** 定期备份与恢复（调度由 main.ts 启动） */
  backup: BackupService;
  /** 定期清理任务工作目录、缓存、迁移备份与存储空间统计 */
  cleanup: CleanupService;
  /** 市场应用更新检查：随来源刷新比对已安装市场应用版本 */
  appUpdates: AppUpdateChecker;
  /** 聊天渠道：线路、绑定，对话和聊天软件之间的收发 */
  channels: ChannelManager;
  /** 用户接进来的电脑：助手在那里执行命令、读写文件 */
  computers: ComputerManager;
  /** 远程访问：通过本机 Tailscale serve / funnel 暴露 Hob */
  tailscale: Tailscale;
}

export interface CreateRuntimeOptions {
  home: string;
  /** 测试注入的用户主目录，避免扫描本机真实的 ~/.agents/skills。 */
  userHome?: string;
  config: HobConfig;
  pi: PiHost;
  /** config.json 里还没搬走的模型设置 */
  legacyModels?: LegacyModels;
  /** 测试注入的推送发送器（不碰网络） */
  pushSender?: PushSender;
  /** 测试注入的延迟推送计时（不真等两分钟） */
  pushDefer?: PushDefer;
  /** 测试注入假的服务商接口（拉模型列表用）和价格表接口（价格用） */
  fetchImpl?: typeof fetch;
  /** 几个人共用一台服务器时，单价表整台一份（user-pool.ts） */
  prices?: UsagePricesImpl;
  /** 几个人共用一台服务器时，官方插件市场索引、图标与包整台一份（user-pool.ts） */
  officialMarket?: OfficialMarketCache;
  /** 测试用：覆盖官方源退回的 git 地址 */
  officialFallbackUrl?: string;
  /** 测试用：覆盖插件源请求 fetch（不影响服务商模型与隔离测试的 globalThis.fetch） */
  pluginFetchImpl?: typeof fetch;
  /** 可注入隔离的环境变量（供记忆部署态/导入隔离测试） */
  env?: NodeJS.ProcessEnv;
  /** 可注入自定义记忆管理器实例 */
  memory?: MemoryManager;
  /** 测试用：覆盖供应商插件的 Bun 下载地址、闲置超时等 */
  providerPlugins?: Pick<ProviderPluginManagerOptions, "bunOptions" | "hostIdleMs" | "hostScriptPath">;
  /** 测试用：假的聊天平台和时钟 */
  channels?: ChannelManagerOptions;
  /** 测试用：假的 tailscale 命令执行器与环境探测 */
  tailscale?: TailscaleOptions;
}

const SHARED_HOB_ENV = new Set([
  "HOB_PLUGIN_OFFICIAL_URL", "HOB_NPM_REGISTRY", "HOB_BUN_PATH", "HOB_BUN_BASE_URL", "HOB_ALLOWED_SUBSCRIPTION_OAUTH",
  "HOB_PLUGIN_IDLE_MS", "HOB_PROVIDER_HOST_IDLE_MS", "HOB_BROWSER_MONITOR_IDLE_MS", "HOB_PERMISSION_HOLD_MS", "HOB_PASSKEY_WAIT_MS", "HOB_PW_TIMING",
]);

/** 别人的环境变量只带这些，和上面那几项。机器上的其他变量可能是主人的模型 Key 或部署用的密码，一律不给。 */
const SHARED_ENV = /^(PATH|SHELL|LANG|LANGUAGE|LC_\w+|TZ|TMPDIR|NODE_ENV|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/;

/**
 * 一台服务器上某个用户（不是机器主人）的上下文。这个用户的 PiHost 和 createRuntime 都要在里面建。
 * 引擎、记忆和家目录都换成他自己的；「从本机导入」要读的目录指到一个不存在的地方，免得读到这台机器主人的配置。
 */
export function userContextFor(home: string): UserContext {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (SHARED_ENV.test(key) || SHARED_HOB_ENV.has(key)) env[key] = value;
  env.HOME = env.HOB_HOME = home;
  for (const key of ["HOB_LOCAL_PI_DIR", "HOB_LOCAL_LORE_HOME", "HOB_LOCAL_KIOKU_CONFIG_DIR"]) env[key] = join(systemDir(home), "no-local-import");
  applyEngineEnv(env, home);
  return createUserContext(env, { guestHome: home });
}

/** 建出全部服务（不包含 HTTP 和定时器启动），测试和 startHob 共用。建在哪个用户上下文里，就是哪个用户的。 */
export function createRuntime(options: CreateRuntimeOptions): HobRuntime {
  let settings: SettingsStoreImpl | undefined;
  const memory: MemoryManager = options.memory ?? createMemoryManager({
    home: options.home,
    getProvider: () => (settings ? settings.memory().provider : memory.resolveProvider(undefined, options.home)),
    getLocale: () => settings?.settings.general.locale ?? "zh-CN",
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  // 记忆提供者环境变量统一对齐到 options.home（启动入口已经指过一次，测试单独建运行时也要对）
  memory.applyBootEnv(options.home, options.env ?? process.env);
  // 统一实例注入：PiHost / Store / SettingsStore / PluginHost 共用同一份 runtime.memory
  options.pi.home = options.home;
  options.pi.memory = memory;
  relocate(options.home);
  const store = new StoreImpl(options.home, memory);
  store.init();
  store.validate();
  store.ensurePrimary();
  store.migrateInstructions();
  store.migrateTopicOverrides();
  store.migrateAssistantDuties();
  migrateProductOwnerDuty(store);
  const bus = new BusImpl();
  const faces = new FaceStore(options.home);
  faces.load();
  // 自画的道具、单独写的标志物从助手上搬到头像表（只跑一次，迁之前备份）
  migrateFaces(options.home, store, faces);
  const avatars = new AvatarStore(options.home);
  avatars.load();
  // 登记表要在读设置之前建好：设置里指着一套自己设计的或插件装的系列时才认得，不会被当成无效退回火苗
  const avatarSeries = new AvatarSeriesRegistry(options.home, avatars, faces);
  avatarSeries.refresh();
  settings = new SettingsStoreImpl(options.home, {
    ...(options.legacyModels ? { legacyModels: options.legacyModels } : {}),
    memory,
    ...(options.env ? { env: options.env } : {}),
  });
  applyNetworkProxy(settings.settings.general.proxy, settings.settings.general.noProxy);
  const sandbox = sandboxFor(options.home);
  if (sandbox.kind === "container") sandbox.timezone = () => settings.settings.general.timezone;
  // 思考档只看 Hob 自己的设置（默认规则 + 每个模型的自定义档位），不看引擎注册表里自带的映射
  const models = new ModelCatalog(options.pi, () => settings.settings.models);
  const providers = new ProviderServiceImpl({
    home: options.home,
    settings,
    pi: options.pi,
    catalog: models,
    // 有的网关在模型名前面带上厂商。没拉过那份表就等一下，拉不到不耽误保存
    outputLimit: async (id) => {
      const find = () => prices.limitsOf(id) ?? prices.limitsOf(id.split("/").at(-1)!);
      if (!find()) await Promise.race([prices.ensure(), sleep(3000, undefined, { ref: false })]);
      return find()?.output || undefined;
    },
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  // 引擎建好、拿到之前把服务商套进去（内置的设 Key、兼容接口注册成 provider）
  options.pi.configure = (runtime) => providers.applyTo(runtime);
  options.pi.setCredentialAuthorizer((providerId, credential) =>
    providers.authorizeStoredCredential(providerId, credential),
  );
  options.pi.getIdentityGeneration = (providerId) => providers.getIdentityGeneration(providerId);
  options.pi.collectKnownSecrets = (providerId) => providers.collectKnownSecrets(providerId);
  options.pi.verifyRequestTarget = (model) => providers.verifyRequestTarget(model);
  options.pi.onOAuthRefreshFailure = (providerId, message, errorCode, generation) =>
    providers.recordOAuthRefreshFailure(providerId, message, errorCode, generation);
  options.pi.onOAuthRefreshSuccess = (providerId, generation) =>
    providers.clearOAuthRefreshFailure(providerId, generation);
  models.providerUsability = () => providers.providerUsabilityDeadlines();
  const envIdleMs = Number(process.env.HOB_PLUGIN_IDLE_MS);
  const plugins = new PluginHost(
    options.home,
    () => {
      const { proxy, noProxy } = settings.settings.general;
      return { proxy, noProxy };
    },
    Number.isFinite(envIdleMs) && envIdleMs > 0 ? envIdleMs : undefined,
    undefined,
    undefined,
    undefined,
    {
      ...(options.officialMarket ? { officialMarket: options.officialMarket } : {}),
      ...(options.officialFallbackUrl ? { fallbackUrl: options.officialFallbackUrl } : {}),
      ...(options.pluginFetchImpl ? { fetchImpl: options.pluginFetchImpl } : {}),
    },
  );
  plugins.memory = memory;
  try { plugins.migrationErrors = plugins.store.migrateLegacy(); plugins.store.migrateEmailService(); plugins.migrationErrors.push(...plugins.store.migrateProfiles()); }
  catch (error) { plugins.migrationErrors = [error instanceof Error ? error.message : String(error)]; }
  // models.dev 的价格和模型上限：消耗页算钱，供应商插件没给上下文/输出上限时也从这里补
  const prices = options.prices ?? new UsagePricesImpl({ home: options.home, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  const providerPlugins = new ProviderPluginManager({
    catalogLimits: (modelId) => prices.limitsOf(modelId),
    home: options.home,
    store: plugins.store,
    bus,
    proxy: () => {
      const { proxy, noProxy } = settings.settings.general;
      return { proxy, noProxy };
    },
    getThinkingSettings: () => settings.settings.models.thinking,
    onProvidersChanged: () => providers.apply(),
    hasConflictingProvider: (hobProviderId) => providers.hasConflictingConfiguredProvider(hobProviderId),
    ...(options.providerPlugins ?? {}),
  });
  providers.setProviderPlugins(providerPlugins);
  const runtime = {
    context: currentUserContext(),
    userHome: options.userHome ?? homedir(),
    scriptTools: new ScriptToolCredentials(options.home),
    home: options.home,
    config: options.config,
    store,
    bus,
    avatars,
    faces,
    avatarSeries,
    knowledge: new KnowledgeStore(options.home, bus, store, undefined, () => settings.settings.knowledge?.embedding ?? { source: "off" }),
    pi: options.pi,
    plugins,
    providerPlugins,
    settings,
    memory,
    desktop: new DesktopService(options.home, settings, options.env),
    providers,
    models,
  } as HobRuntime;
  runtime.channels = new ChannelManager(runtime, options.channels);
  runtime.computers = new ComputerManager(options.home, bus, (id) => store.assistant(id)?.name ?? id);
  runtime.computers.onToolsChanged = () => runtime.router.releaseSessions();
  watchComputers(runtime);
  watchChannels(runtime);
  runtime.desktopControl = new DesktopControl(runtime);
  runtime.desktopScreens = new DesktopScreenManager(runtime, options.env ?? process.env);
  runtime.desktopEvents = new DesktopEvents(runtime);
  runtime.desktop.onWake = () => runtime.desktopEvents.nudge();
  runtime.router = new RouterManagerImpl(runtime);
  runtime.apps = new AppHost(runtime, (app) => appScriptTools(runtime, app));
  runtime.tailscale = new Tailscale({
    host: () => options.config.host,
    hobPort: () => runtime.apps.hobPort,
    appsPort: () => (!options.config.apps.sameOrigin && !options.config.apps.url ? runtime.apps.appsPort : false),
    savedMode: () => settings.own.tailscale ?? "off",
    saveMode: (mode) => {
      const saved = settings.setTailscale(mode);
      bus.emit({ type: "settings", settings: saved });
    },
  }, options.tailscale);
  plugins.onToolsChanged = (assistantIds) => runtime.router.releaseSessions(assistantIds);
  plugins.settleCard = (cardId, settlement) => settlePluginCard(runtime, cardId, settlement);
  runtime.groups = new GroupManagerImpl(runtime);
  runtime.assistantTopics = new AssistantTopicManagerImpl(runtime);
  runtime.initializeLocale = (locale) => {
    runtime.store.initializeDefaults(locale);
    // 敏捷团队和 Hacker 给自己部署的人用；同一台服务器上的其他账号只从主助手开始，要什么助手自己建
    if (runtime.context.guestHome) return;
    seedDevTeam(runtime.store, (input) => runtime.groups.create(input), locale);
    seedHacker(runtime.store, locale);
  };
  // 服务端给用户看的文字（接口错误、对话里的提示行、推送）跟着设置里的界面语言
  setLocale(settings.settings.general.locale ?? "zh-CN");
  // 当前用的系列被删了、插件卸载了：退回火苗，外观里说一句为什么
  avatarSeries.onChange = () => {
    bus.emit({ type: "avatar-gen", ...avatarSeries.view() });
  };
  avatarSeries.ensureCurrent(settings);
  // 图按头像取：迁一次（旧图带 owner、每个形象各存一份选角），迁完助手只指向头像
  migrateFacePictures(options.home, store, faces, avatars, settings.settings.general.avatarSeries ?? "flame");
  // 给头像画图的输入收到 castDesign、生成模板退役：迁一次自己设计的系列（插件里的文件是只读的，不动）
  migrateCastDesign(options.home, avatars);
  avatarSeries.refresh();
  if (settings.settings.general.locale) runtime.initializeLocale(settings.settings.general.locale);
  runtime.jobs = new JobManagerImpl(runtime);
  runtime.avatarGen = new AvatarGenManager(runtime, { ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  runtime.avatarGen.recover();
  runtime.assistantLook = new AssistantLookManager(runtime);
  runtime.avatarDesign = new AvatarSeriesDesigner(runtime, avatars);
  runtime.avatarDesign.recover();
  runtime.delegations = new DelegationManager(runtime);
  runtime.routines = new RoutineSchedulerImpl(runtime);
  const configuredWebhookBase = (): string | undefined => {
    const raw = (options.env ?? runtime.context.env ?? process.env).HOB_WEBHOOK_BASE_URL?.trim() ?? "";
    const configured = URL.parse(raw);
    if (configured && (configured.protocol === "http:" || configured.protocol === "https:")) {
      return `${configured.origin}${configured.pathname}`;
    }
    return undefined;
  };
  runtime.webhooks = new WebhookManagerImpl({
    home: options.home,
    fixedBaseUrl: configuredWebhookBase,
    baseUrl: (requestBase) => {
      const configured = configuredWebhookBase();
      if (configured) return configured;
      // 开着 funnel 且没有单独配 HOB_WEBHOOK_BASE_URL 时，用公网 funnel 地址；serve 只能内网打开，不改这里
      const funnel = runtime.tailscale.funnelUrl;
      if (funnel) return funnel;
      // 工具没有当前请求，跟随最近一次已登录的访问。没有访问记录时才用监听地址。
      return requestBase ?? (runtime.apps.hobOrigin ? runtime.apps.hobBase() : `http://${options.config.host}:${options.config.port}`);
    },
    // 起任务走 Hob 现有的 job 机制；投消息就用 Hob 现有的会话时间线，不另造执行器
    deliver: async (trigger, event, text, opts) => deliverWebhook(runtime, trigger, event, text, opts),
    assistantExists: (assistantId) => Boolean(runtime.store.assistant(assistantId)),
    topicExists: (assistantId, topicId) => Boolean(runtime.store.assistantTopic(assistantId, topicId)),
    groupMember: (assistantId, groupId) => Boolean(runtime.store.group(groupId)?.members.includes(assistantId)),
    pendingRuns: (webhookId) => runtime.store.jobs().filter((job) => job.webhookId === webhookId && (job.status === "queued" || job.status === "running" || job.status === "waiting")).length,
    pendingRunsForAssistant: (assistantId) => runtime.store.jobs().filter((job) => job.assistantId === assistantId && Boolean(job.webhookId) && (job.status === "queued" || job.status === "running" || job.status === "waiting")).length,
    onChange: () => runtime.bus.emit({ type: "webhooks" }),
  });
  runtime.proactive = new ProactiveServiceImpl(runtime);
  runtime.feed = new FeedServiceImpl(runtime);
  runtime.homeSuggestions = new HomeSuggestionsServiceImpl(runtime);
  runtime.push = new PushServiceImpl({
    home: options.home,
    email: () => runtime.settings.settings.push.email,
    ...(options.pushSender ? { sender: options.pushSender } : {}),
    ...(options.pushDefer ? { defer: options.pushDefer } : {}),
    suppressTarget: (target) => runtime.channels.takesPush(target),
  });
  runtime.usage = new UsageServiceImpl({
    home: options.home,
    store,
    settings,
    prices,
    onPricesLoaded: () => providers.apply(),
  });
  runtime.update = new UpdateChecker({
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onChange: (update) => bus.emit({ type: "update", update }),
  });
  runtime.pluginUpdates = new PluginUpdateChecker({
    store: plugins.store,
    onChange: (updates) => bus.emit({ type: "plugin-updates", updates }),
  });
  runtime.appUpdates = new AppUpdateChecker({
    apps: runtime.apps,
    sources: plugins.store.sources,
    onChange: (updates) => bus.emit({ type: "app-updates", updates }),
  });
  plugins.hooks.watch(bus, store);
  plugins.store.onChanged = () => {
    runtime.pluginUpdates.refresh();
    runtime.channels.pluginsChanged();
  };
  plugins.store.sources.onChanged = () => {
    runtime.pluginUpdates.refresh();
    runtime.appUpdates.refresh();
  };
  runtime.cleanup = new CleanupService({
    home: options.home,
    store,
    settings,
    bus,
    isJobActive: (jobId) => runtime.jobs.isActive(jobId),
    isCacheBusy: (name) => {
      if (name === "plugin-sources") return plugins.store.sources.list().some((s) => plugins.store.sources.isRefreshing(s.id));
      if (name === "playwright") return hasActiveDesktopSessions(runtime);
      return false;
    },
    appDirs: () => runtime.apps.list().map((rec) => rec.dir),
  });
  // 自己登录卡挂着的时候盯着浏览器，抓用户手动登录的密码（只放内存）
  watchLoginCaptures(runtime);
  runtime.backup = new BackupService(runtime, options.env ?? process.env);
  return runtime;
}
