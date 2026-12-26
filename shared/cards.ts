/** Hob-specific card record types extending the generic card schema from simple-intelligent-ui. */
import { cardNeedsRecord, inlineCardRecordMatches, type Card, type CardState } from "simple-intelligent-ui";
import type { ComputerSetup } from "./computers.ts";
import type { AppConfigFieldView, AppConfigValue, ChannelSetup } from "./types.ts";

export type {
  Card,
  CardActionDescriptor,
  CardActionRequest,
  CardActionResult,
  CardBadge,
  CardBadgeTone,
  CardBadgeValue,
  CardBarItem,
  CardBars,
  CardBarsSort,
  CardBehavior,
  CardButton,
  CardButtonType,
  CardCallout,
  CardCalloutTone,
  CardChecker,
  CardCollapsiblePanel,
  CardColumn,
  CardColumnSet,
  CardConfirm,
  CardDatePicker,
  CardDateTimePicker,
  CardDiv,
  CardElement,
  CardElementBase,
  CardFeedback,
  CardForm,
  CardHeader,
  CardHr,
  CardImg,
  CardInlineSource,
  CardInput,
  CardInputType,
  CardInteractiveContainer,
  CardItem,
  CardMarkdown,
  CardMultiSelectStatic,
  CardOverflow,
  CardOverflowOption,
  CardProgress,
  CardProgressStep,
  CardProgressStepStatus,
  CardSelectOption,
  CardSelectStatic,
  CardShare,
  CardShareItem,
  CardShareStyle,
  CardStat,
  CardStatTone,
  CardState,
  CardTable,
  CardTableColumn,
  CardText,
  CardTextWithBadges,
  CardTimePicker,
  CardTimeline,
  CardTimelineEvent,
  CardTrend,
  CardTrendPoint,
  CardTrendSeries,
  CardTrendStyle,
  CardValidationError,
  CardValidationMode,
  CardValidationResult,
  CardValuesRequest,
  ValidatedCard,
} from "simple-intelligent-ui";

export interface CardOwnerAssistant {
  type: "assistant";
  assistantId: string;
}

export interface CardOwnerPlugin {
  type: "plugin";
  pluginId: string;
  assistantId: string;
}

export type CardOwner = CardOwnerAssistant | CardOwnerPlugin;

/** 卡片答案已保存、等待确认进入目标助手会话的待投递事件。 */
export interface CardPendingDelivery {
  id: string;
  text: string;
  createdAt: string;
}

export type AppCardOutcome = "installed" | "saved" | "failed" | "cancelled" | "expired";

/** 安装确认卡中每个声明配置项的定格展示态（绝不含敏感明文）。 */
export interface AppInstallFrozenField {
  key: string;
  title: string;
  sensitive: boolean;
  /** 非敏感项存格式化后的公开展示值；敏感项恒省略 */
  displayValue?: string;
  /** 敏感项是否已填写（true → 界面展示 ••••••；false → 展示「未填写」） */
  configured?: boolean;
}

/** 防 TOCTOU 快照：仅存服务端校验所需不可变摘要（publicCardRecord 下发前端前剥离）。 */
export interface AppInstallSnapshot {
  sourceId: string;
  sourceUrl: string;
  appId: string;
  version: string;
  run?: string;
  setup?: string;
  web: boolean;
  autostart: boolean;
  /** JSON.stringify(manifest.config ?? {}) 的 SHA-256 */
  configDigest: string;
  /** 应用源码目录全量非符号链接文件（排序路径+大小+内容）的 SHA-256 */
  treeSha256: string;
}

/** 市场应用安装确认卡（install_market_app）。 */
export interface AppInstallCardSpec {
  appId: string;
  appName: string;
  description: string;
  version: string;
  license: string;
  homepage?: string;
  sourceId: string;
  sourceName: string;
  sourceSubtitle?: string;
  sourceUrl: string;
  official: boolean;
  assistantId: string;
  assistantName: string;
  web: boolean;
  autostart: boolean;
  run?: string;
  setup?: string;
  minHobVersion?: string;
  reason?: string;
  /** 经 publicFieldView 过滤的声明字段列表（按必填优先排序；敏感项省略 default） */
  fields: Array<{ key: string; field: AppConfigFieldView }>;
  /** 助手预填的非敏感值（经后端校验，绝不含任何 sensitive: true 键） */
  prefill?: Record<string, AppConfigValue>;
  /** 初始「安装后立即启动」开关状态 */
  defaultStart: boolean;
  /** 仅服务端使用，publicCardRecord 下发前端前剥离 */
  snapshot?: AppInstallSnapshot;
  /** 若由 Worker 发起则记录 jobId，便于任务结束时自动作废并唤醒等待中的 Worker */
  jobId?: string;
  // ---- 定格态字段（仅 status === "done" 时填充，全量脱敏） ----
  outcome?: AppCardOutcome;
  installedAppId?: string;
  startedAfterInstall?: boolean;
  resultSummary?: string;
  frozenFields?: AppInstallFrozenField[];
}

/** 应用安全配置卡中的单个待填项定义。 */
export interface AppEnvCardField {
  kind: "declared" | "custom";
  key: string;
  title: string;
  description?: string;
  /** declared 字段完整公开定义（敏感项省略 default）；custom 固定按 string 敏感项处理 */
  field: AppConfigFieldView;
  /** 当前是否已在服务端保存过值（仅状态，绝无明文） */
  configured: boolean;
  /** 非敏感声明项（随缺项一并带入时）的当前值 */
  currentValue?: AppConfigValue;
  /** custom 项原先是否为非敏感普通变量（提交后单向升级为敏感项） */
  upgradingFromPlain?: boolean;
}

export interface AppEnvFrozenField {
  kind: "declared" | "custom";
  key: string;
  title: string;
  sensitive: boolean;
  state: "saved" | "kept" | "cleared" | "unchanged_empty";
  /** 仅非敏感项填公开展示值；敏感项恒省略 */
  displayValue?: string;
}

/** 应用敏感环境变量安全填写卡（request_app_secrets）。 */
export interface AppEnvCardSpec {
  appId: string;
  appName: string;
  assistantId: string;
  assistantName: string;
  reason: string;
  /** 发卡时应用的运行态，用于默认文案（提交时以服务端实时状态为准） */
  wasRunning: boolean;
  /** 未运行且本次表单覆盖了全部缺失必填项时，默认勾选「保存后启动应用」 */
  defaultStartAfterSave: boolean;
  fields: AppEnvCardField[];
  jobId?: string;
  // ---- 定格态字段（仅 status === "done" 时填充，全量脱敏） ----
  outcome?: AppCardOutcome;
  restarted?: boolean;
  started?: boolean;
  resultSummary?: string;
  restartError?: string;
  frozenFields?: AppEnvFrozenField[];
}

export interface CardRecord extends CardState {
  id: string;
  owner: CardOwner;
  /** 插件卡的回调目标，只在服务端使用，不展示给模型。 */
  plugin?: { service: string; callbackTool?: string; pluginName: string; elicitation?: true };
  /** 密钥填写卡（request_secret）：用户输入直接写进服务端凭据，不进入对话。 */
  secret?: { area: string; field: string; label: string };
  /** 市场应用安装确认卡（install_market_app）：用户输入直连后端写入配置与密钥。 */
  appInstall?: AppInstallCardSpec;
  /** 应用敏感环境变量安全填写卡（request_app_secrets）：敏感值直写 secrets.json。 */
  appEnv?: AppEnvCardSpec;
  /** 接入卡（connect_computer）：用户自己动手的那一步在卡上做，接好了卡自己变成完成。 */
  setup?: ComputerSetup | ChannelSetup;
  /** 确认卡：用户点了同意，服务端才做；做什么见 setup-cards.ts。 */
  confirm?: { action: string; args: Record<string, unknown> };
  groupId?: string;
  topicId?: string;
  /** 答案已保存但尚未确认进入目标会话的待投递事件（确认送达后由服务端清掉）。 */
  pendingDelivery?: CardPendingDelivery;
  createdAt: string;
}

/** 按卡片来源摘要优先对齐记录（兼顾同回复重复卡片与无 source 的旧记录）。 */
export function resolveInlineCardRecord(
  lookup: (id: string) => CardRecord | undefined,
  cardIds: readonly (string | null)[] | undefined,
  card: Card,
  expected: { itemId: string; cardIndex: number; digest: string },
): CardRecord | undefined {
  if (!cardIds?.length) return undefined;
  const records: CardRecord[] = [];
  for (const id of cardIds) {
    if (!id) continue;
    const rec = lookup(id);
    if (rec) records.push(rec);
  }
  const exact = records.find((rec) => inlineCardRecordMatches(rec, expected));
  if (exact) return exact;
  const byDigest = records.find((rec) => rec.source && rec.source.itemId === expected.itemId && rec.source.digest === expected.digest);
  if (byDigest) return byDigest;
  const positionalId = cardIds[expected.cardIndex];
  const positional = positionalId ? lookup(positionalId) : undefined;
  if (positional && !positional.source && cardNeedsRecord(card)) return positional;
  return undefined;
}

/** 为 `replyPlainText(text, records)` 构造按卡片来源摘要对齐的记录表（旧无 source 或同回复有重复摘要时退回按位置数组）。 */
export function inlineCardRecordsForPlainText(
  itemId: string,
  cardIds: readonly (string | null)[] | undefined,
  lookup: (id: string) => CardRecord | undefined,
): Record<string, CardRecord> | Array<CardRecord | undefined> | undefined {
  if (!cardIds?.length) return undefined;
  const byDigest: Record<string, CardRecord> = {};
  let canUseDigestMap = true;
  const positional: Array<CardRecord | undefined> = [];
  for (const id of cardIds) {
    const rec = id ? lookup(id) : undefined;
    positional.push(rec);
    if (!rec) continue;
    const digest = rec.source?.itemId === itemId ? rec.source.digest : undefined;
    if (!digest || Object.prototype.hasOwnProperty.call(byDigest, digest)) {
      canUseDigestMap = false;
    } else {
      byDigest[digest] = rec;
    }
  }
  return canUseDigestMap && Object.keys(byDigest).length > 0 ? byDigest : positional;
}
