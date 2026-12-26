import { setImmediate as nextTurn } from "node:timers/promises";
import { guardProactiveTools, proactiveContactReason, proactiveToolGate } from "./proactive-tools.ts";
import { pluginCommandToolsForAssistant, pluginToolDisplayNames, pluginToolsForAssistant, type PluginElicitationHandler } from "./plugin-host.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";
import { mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { newId } from "./ids.ts";
import { placeFields, placeOf, samePlace, sessionKey } from "./place.ts";
import type { AgentSession, AgentSessionEvent, ProjectedSessionEntry, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import { ownKeysOf } from "./quota.ts";
import { letOthersRun } from "./bounds.ts";
import { isHostHome } from "./user-context.ts";
import { readTodos, releaseIdleTodos, todosBusy } from "./todos.ts";
import { assistantTodos, assistantWorkDir, engineDir } from "./config.ts";
import type { SessionLog } from "./session-log.ts";
import { userDb } from "./db.ts";
import type {
  Approval,
  Assistant,
  AssistantSummary,
  Bootstrap,
  CardRecord,
  Group,
  Iso,
  GroupItem,
  Item,
  ItemsPage,
  Job,
  JobStatus,
  JobStep,
  NoteIcon,
  Place,
  Profile,
  BackgroundModelCategory,
  SendMessageBody,
  RouterActivity,
  TurnSummary,
  TurnTranscript,
} from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { refreshSystemPrompt } from "./pi.ts";
import { backgroundModelPick, compactionSummaryOptions, conversationPick, assistantForPlace, defaultWorkRef, jobModel, nameOf, noteOf, thinkingForPick, thinkingLevelsOf, fitThinking, usableRefs, isShared, noModelNote, NoModelError, SHARED_PROVIDER } from "./models.ts";
import { ensureWorkDir } from "./sandbox/workspace.ts";
import { scriptToolList } from "./script-tools.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import { buildRouterTools } from "./router-tools.ts";
import { isInPagesDir, lookupFile } from "./files.ts";
import { boundKnowledge, formatKnowledge, KNOWLEDGE_INTRO } from "./knowledge-tools.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import type { MemoryBootPayload, MemoryTurnContext } from "./memory/types.ts";
import { buildSystemPrompt, type PromptModel } from "./prompt.ts";
import { visibleSkills } from "./skills.ts";
import { activityLabel } from "./router-activity.ts";
import { publicCardRecord } from "./cards.ts";
import { imageContents } from "./jobs.ts";
import { describeImages, formatVisionDescription } from "./vision.ts";
import { nowBlock } from "./now.ts";
import { canSearch } from "./search.ts";
import { hobRootsOf } from "./computers/session-tools.ts";
import { allowedWorkspaceDirs, loadWorkspaceAgentsFile, localCwd, resolveWorkspaceCwd, validateWorkspaceCwd } from "./workspace.ts";

import { pushApproval, pushAssistantTurnEnd, pushInteractiveCard } from "./push.ts";
import { cardCalculations, cardFieldLabel, formatBoundedCardValue, formatCardFieldValue } from "./actions.ts";
import { cardInteractive, cardIsInteractive, cardNeedsRecord, cardSegmentCanActivate, cardSummary, cardTitle, formatCardIssues, inlineCardStopIssue, isAbnormalStopReason, mayHaveInlineCards, parseReply, prepareCardActions, recoverInlineCards, replyPlainText, validateCard, type ReplySegment } from "simple-intelligent-ui";
import { browserTools } from "./browser-tool.ts";
import { browserShellEnv, DesktopToolSession } from "./desktop-tools.ts";
import { disposePasskeySessionByKey, passkeysAvailable } from "./passkey.ts";
import { stopLoginCaptureForApproval } from "./login-capture.ts";
import { cancelLoginFlowForApproval } from "./login-flow.ts";
import { contextPercentOf, deriveTurnTranscript, textOfContent } from "./transcript.ts";
import { resolveMovedPath } from "./layout.ts";
import { degradedCards, repairCards } from "./card-repair.ts";
import {
  modelCallFailureText,
  overflowCompactionFailureText,
  overflowCompactionModelNote,
  sanitizeErrorSummary,
  sanitizeModelErrorMessage,
  truncatedReplyText,
} from "./text.ts";
import { mayBeNoReply, saysNoReply, stripNoReply } from "../../shared/no-reply.ts";
import { createStreamRedactor, redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { openHandedOverTopics, reactionsList, type AssistantState } from "./store.ts";
import {
  countAssistantMessages,
  errorEcho,
  EVENT_TYPE,
  hasPossibleInterruptionFromTail,
  ITEM_TYPE,
  ITEM_UPDATE_TYPE,
  readGroupWindowFromLog,
  readSessionHeadFromTail,
  readSessionTailSliceFromEntries,
  countAssistantMessagesGently,
  readLead,
  readRecentGroupItems,
  readRecentItems,
  recentItemsSteps,
  readSessionTailSliceFromLog,
  readSessionWindowFromEntries,
  readSessionWindowFromLog,
  summarizeHeadFromEntryList,
  TAIL_CHUNK_BYTES,
  USER_TYPE,
  walkSessionEntries,
  type SessionHeadInfo,
} from "./session-tail.ts";
import { TOPIC_CLOSED } from "./groups.ts";
import { groupNodeOf, nodeOf, resolveCwd } from "./ownership.ts";
import { plainText } from "../../shared/plain-text.ts";
import { assertAssistantTopic, TopicError } from "./assistant-topics.ts";
import type { Destination } from "./channels/store.ts";
import { generateFollowUpSuggestions, groupHistory, MAX_FOLLOW_UP_HISTORY_CHARS, routerHistory } from "./follow-up.ts";
import { backgroundSettings, compactionModeOf } from "../../shared/background.ts";
import {
  briefCompactionError,
  compactionStartActivityLabel,
  computeCompactionThreshold,
  decideCompactionNotice,
  READ_TOOL_OUTPUT_TOOL_NAME,
  shouldTriggerCompaction,
  type CompactionFailureInfo,
  type CompactionGuard,
} from "./compaction/index.ts";

export const IDLE_COMPACTION_IDLE_MS = 6 * 60 * 60 * 1000;
const IDLE_COMPACTION_INTERVAL_MS = 10 * 60 * 1000;
/** 群会话里记录已送达卡片答案事件的自定义条目类型（与单聊 hob.event details.deliveryId 一同作为去重依据）。 */
const CARD_DELIVERY_TYPE = "hob.card.delivery";
const CARD_DELIVERY_RETRY_BASE_MS = 150;
const CARD_DELIVERY_RETRY_MAX_MS = 30_000;
/**
 * 重启后自动接着做的用户消息时间窗（1 小时）：
 * 足够覆盖升级/部署/崩溃重启期间用户刚交代的长活，又避免把几小时或几天前已搁置的会话意外拉起。
 */
export const INTERRUPTED_RESUME_WINDOW_MS = 60 * 60 * 1000;
/** 启动 recover() 仅扫描最近 24 小时改过的会话（配合 state.inFlight 与 shutdown 列表）。 */
const RECOVER_RECENT_WINDOW_MS = 24 * 3600 * 1000;

export { EVENT_TYPE, ITEM_TYPE, ITEM_UPDATE_TYPE, USER_TYPE };
/** 只给助手知道、不开一轮的事（用户直接对任务说的话）。 */
const CONTEXT_TYPE = "hob.context";
/** 内部重启恢复标记（不进上下文、不显示在界面），防止非续跑会话在多次重启时重复写提示行。 */
const RESTART_TYPE = "hob.restart";
/** 群成员会话回合来源标记（不进上下文、不显示在界面），供重启恢复准确还原 userInitiated / externalDriven。 */
const TURN_ORIGIN_TYPE = "hob.turn_origin";
/** 闲置整理失败标记（不进上下文、不显示在界面），防止同一轮同一模型每 10 分钟重复白试。 */
const COMPACTION_FAILED_TYPE = "hob.compaction.failed";
const SHUTDOWN_TURNS_FILE = "system/interrupted-turns.json";
const SUGGESTIONS_FILE = "system/suggestions.json";

/** 执行成功后会通过 pi 的 terminate 直接结束本轮的工具（最后停在它们的 toolResult 属于正常结束）。 */
const TERMINATING_TOOLS = new Set([
  "start_job",
  "ask_user",
  "login",
  "fill_new_password",
  "request_secret",
  "message_assistant",
  "message_group",
  "hand_back",
  "open_topic",
  "close_topic",
  "manage_topic",
]);

/**
 * 判断一条助手消息里有没有要等用户回应的卡片（问题卡或快捷提问，且已完整闭合、未损坏、非异常结束）。
 * 有的话返回卡片标题列表（可能为空数组）；没有返回 null。
 */
function waitingCardTitles(message: unknown): string[] | null {
  if (!message || typeof message !== "object") return null;
  const msg = message as { role?: unknown; stopReason?: string; errorMessage?: string; content: unknown };
  if (msg.role !== "assistant") return null;
  if (isAbnormalStopReason(msg.stopReason)) return null;
  const raw = errorEcho(msg) ? "" : messageText(msg.content).trim();
  const clean = stripNoReply(redactWebhookSecrets(raw));
  if (!clean || !mayHaveInlineCards(clean)) return null;
  const parsed = parseReply(clean);
  const waiting = parsed.segments.filter(
    (seg): seg is Extract<ReplySegment, { type: "card" }> =>
      seg.type === "card" && cardSegmentCanActivate(seg, msg.stopReason) && cardIsInteractive(seg.card),
  );
  if (!waiting.length) return null;
  return waiting.map((seg) => cardTitle(seg.card)).filter(Boolean);
}

/** 会话条目的 id 和 at 由会话记录给出，写卡片时不用传。 */
/** 事件附带的信息，落在会话的事件条目上：routine 给回复挂「⏱ 名字」，cont 见 walk。 */
export type EventText = string | (() => string);

export type JobReopenKind = "result" | "question" | "timeout" | "sediment";

/** 任务事件触发已关闭话题自动重开时的时间线说明文字。 */
export function jobReopenNote(title: string, kind: JobReopenKind = "result"): string {
  switch (kind) {
    case "question":
      return t("任务「{title}」有问题要问，话题已重新打开", { title });
    case "timeout":
      return t("任务「{title}」触发了超时提醒，话题已重新打开", { title });
    case "sediment":
      return t("任务「{title}」沉淀失败，话题已重新打开", { title });
    default:
      return t("任务「{title}」有了结果，话题已重新打开", { title });
  }
}

export interface EventDetails {
  routine?: { id: string; name: string; jobId?: string };
  routineTrigger?: { id: string; name: string };
  cont?: true;
  returnedDelegationId?: string;
  delegationId?: string;
  files?: string[];
  /** 主助手交来的话题关了：送结论的会话条目按这个 id 去重 */
  handoverTopicId?: string;
  handoverAt?: string;
  /** 任务事件按真正投递时的任务状态改写；同一任务排队时只留最新一条 */
  job?: { id: string; round: number; kind?: "result" | "question" | "timeout" };
  /** 本轮是否面向用户推送（默认 true；仅任务提问/超时提醒等纯后台维护事件显式传 false） */
  workDone?: boolean;
  /** 本轮是否由用户主动触发（发消息、插话、答复审批/交互卡、直接交回） */
  userInitiated?: boolean;
  /** 本轮是否包含外部/Webhook 触发内容（禁止读取密钥或篡改 Webhook） */
  externalDriven?: boolean;
  /** 触发或回流自哪条 Webhook（自动等价 externalDriven） */
  webhookId?: string;
  /** 本轮是否需要越过“仍有在跑任务/转交”抑制（如任务失败/受阻、转交中断） */
  urgent?: boolean;
  /** 主动看一眼的事实清单 */
  proactive?: true;
  proactiveFacts?: string[];
  proactiveSilent?: true;
  /** 卡片答案事件的稳定投递 id（用于接收端按 id 去重与确认入会话后清掉待投递标记） */
  deliveryId?: string;
  /** 同群或同助手话题自动转交链路（用户新发消息触发时清零） */
  topicHandoffChain?: string[];
}

/** 一轮结束时的推送判定结果：单聊由 Router 直接发，群会话交给 GroupManager 按波次收口判定。 */
export interface TurnOutcome {
  text?: string;
  error?: string;
  workDone: boolean;
  dispatched: boolean;
  silent: boolean;
  userInitiated: boolean;
  externalDriven: boolean;
  bypassBusy: boolean;
  delegation: boolean;
}

/** 成功调用这些工具代表把活继续交出去异步执行，本轮收尾不推过渡语。 */
const DISPATCH_TOOLS = new Set(["start_job", "message_assistant", "message_group", "open_topic", "hand_back", "reply_job"]);
/** 这些工具在出审批/登录卡并结束本轮时已独立推送专用通知，本轮收尾不再重复推。 */
const APPROVAL_TOOLS = new Set(["ask_user", "login", "fill_new_password", "request_secret", "install_market_app", "request_app_secrets", "connect_computer", "connect_channel"]);

interface PendingEvent {
  text: string;
  details?: EventDetails;
  knowledgeQuery?: string;
  jobId?: string;
  /** 这一轮收尾时把结果交回去；不放进 details，details 要随会话条目落盘 */
  onOutcome?: (outcome: TurnOutcome) => void;
  waiters: ((success: boolean) => void)[];
}

export type NewItem = Item extends infer T ? (T extends Item ? Omit<T, "id" | "at"> : never) : never;

/** 自定义消息不会经过普通用户输入的图片缩放。无法内联的文件仍以路径交给接手助手。 */
async function eventContent(runtime: HobRuntime, assistantId: string, text: string, files: string[] | undefined, model: AgentSession["model"], inlineFiles?: string[]) {
  if (!files?.length) return text;
  const prompt = `${text}\n附件：${files.join("、")}`;
  if (!model?.input.includes("image")) {
    const described = await describeImages(runtime, assistantId, imageContents(runtime.home, inlineFiles ?? files));
    return described ? `${prompt}\n\n${formatVisionDescription(described)}` : prompt;
  }
  const images = [];
  for (const file of imageContents(runtime.home, inlineFiles ?? files)) {
    const image = await resizeImage(Buffer.from(file.data, "base64"), file.mimeType, model.inputLimits?.images?.resize).catch(() => null);
    if (image) images.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  }
  return images.length ? [{ type: "text" as const, text: prompt }, ...images] : prompt;
}

/**
 * 群里给做事、沟通和管理本群规则、定时、技能的工具；页面按助手存，进群要另做。
 */
const GROUP_TOOL_NAMES = new Set([
  "read", "read_tool_output", "bash", "desktop_app", "edit", "write", "search_history", "search_plugins", "search_market_apps", "check_job", "start_job", "reply_job", "stop_job", "ask_user", "send_file", "react", "save_skill", "review_job", "set_rule", "remove_rule", "create_routine", "update_routine", "delete_routine", "show_webhook", "create_webhook", "update_webhook", "delete_webhook", "delete_skill", "update_todos", "start_app", "stop_app", "show_app", "delete_app", "install_market_app", "show_app_env", "update_app_env", "request_app_secrets",
  "find_knowledge", "search_knowledge", "web_search", "web_fetch", "generate_image", "login", "fill_new_password", "desktop_screen",
  "browser", "desktop_window", "desktop_screenshot", "desktop_action", "desktop_browser_ui",
  "open_topic", "close_topic", "report_back",
]);

/**
 * 群里另外只给主助手的：管助手、群和话题的工具。
 * 别的成员在群里还是拿不到它们。
 */
const GROUP_PRIMARY_TOOL_NAMES = new Set([
  "show_assistant", "show_group", "create_assistant", "update_assistant", "create_group", "update_group", "manage_topic",
]);

/** 群里另外给群主的工具：非主助手当群主时也需要查本群历史话题、把归群外管的事转交给群外助手。 */
const GROUP_OWNER_TOOL_NAMES = new Set(["show_group", "message_assistant"]);

function groupTool(name: string, primary: boolean, groupOwner = false, memory: MemoryRegistry = memoryRegistry): boolean {
  return GROUP_TOOL_NAMES.has(name) || (primary && GROUP_PRIMARY_TOOL_NAMES.has(name)) || (groupOwner && GROUP_OWNER_TOOL_NAMES.has(name)) ||
    memory.isMemoryTool(name);
}

interface RouterState {
  /** 会话键：单聊就是 assistantId，群会话是 `<assistantId>@<gid>`，助手话题是 `<assistantId>@<tid>` */
  key: string;
  assistantId: string;
  place: Place;
  session?: AgentSession;
  manager?: SessionManager;
  opening?: Promise<void>;
  idleTimer?: NodeJS.Timeout;
  /** 还有几轮在跑（事件那一轮也要算），用来判断忙闲和等空闲 */
  running: number;
  activity?: RouterActivity | null;
  activityJson?: string;
  activityLast?: number;
  /** 这一轮开始的时间（展示用时） */
  turnStartedAt?: string;
  /** 这一轮已经推进的步数（工具调用累计） */
  turnStepCount?: number;
  /** 这一轮最近一步推进的时间（判断多久无新动作） */
  turnLastStepAt?: string;
  /** 这一轮模型已经回过消息：之后再来的触发消息（中途插话、排在后面的事件）开始新的一轮 */
  turnAnswered?: boolean;
  /** 这次思考到目前为止的原文：只用来取最后一段给状态行 */
  thinkingText?: string;
  /** 正在流式的助手消息：条目 id 和 GET /items 推导出来的一致；shown 表示已经在对话里露过面 */
  streaming?: { itemId: string; shown: boolean; text?: string; redactor: ReturnType<typeof createStreamRedactor> };
  /** 事件那一轮（到用户消息为止）：文字照常边写边出，回了 NO_REPLY 的那一段整段收起 */
  eventTurn?: boolean;
  /** 这一轮最后一次有动静的时间，看门狗用它判断“没响应” */
  lastEventAt: number;
  /** 上一轮结束的时间；重启后从最后一条 assistant 会话条目恢复 */
  lastTurnEndedAt?: number;
  /** 闲置整理正在进行时，新消息等它完成再进入模型 */
  compactionPromise?: Promise<void>;
  /** 本次 manual 整理是否由后台闲置整理触发（用于区分用户提示策略） */
  idleCompacting?: boolean;
  /** 用户在界面里主动触发的压缩正在进行：与后台闲置整理区分提示，且并发时拒绝 */
  manualCompacting?: boolean;
  /** 同一会话在模型摘要恢复成功前是否已展示过常规兜底提示，避免连续失败刷屏 */
  fallbackNoticeShown?: boolean;
  /** 已向用户发过断路器告警的冷却截止时间，避免同一冷却期内重复刷屏 */
  lastBreakerNoticeUntil?: number;
  /** 本会话的压缩防反复与失败状态机 */
  compactionGuard?: CompactionGuard;
  /** 最近一次成功整理对应的回合结束时间；真实会话重启后由 compaction 条目判断 */
  compactedTurnAt?: number;
  /** 最近一次失败的闲置整理（同一轮、同一模型不反复重试） */
  compactionFailed?: { turnAt: number; model?: string; reason: string };
  stallTimer?: NodeJS.Timeout;
  /** 这一轮已经被叫停（没响应，或用户按了停止）：之后的报错不再写「没能回复」 */
  stalled: boolean;
  /** 这一轮是用户停的：没回出来不算失败 */
  stoppedByUser?: boolean;
  /** 这一轮最后一条模型回复是出错（连重试也放弃了）：这一轮收尾时写成一行给用户看 */
  turnError?: string;
  /** 这一轮出错时用的模型显示名 */
  turnErrorModel?: string;
  /** 这一轮触发上下文溢出自动整理，但整理也失败了：收尾时给出明确处理建议而不是提示重发 */
  overflowCompactionError?: string;
  /** 与 overflowCompactionError 对应的结构化失败分类 */
  overflowCompactionKind?: CompactionFailureInfo["kind"];
  /** 这一轮最后一条模型回复因输出长度上限被截断、内容为空或极短：收尾时给出提示 */
  turnTruncated?: boolean;
  /** 这一轮最后一条可见回复，用于完成通知正文 */
  turnLastText?: string;
  /** 这一轮最后一段以 NO_REPLY 收尾：助手决定不出声，没有新内容给用户看，不推「做完了」 */
  turnSilent?: boolean;
  /** 这一轮成功点过表情回应：只点表情没出文字时不推「做完了」 */
  turnReacted?: boolean;
  /** 这一轮收到的用户消息（单聊）：以 NO_REPLY 收尾时替助手在它上面挂 👀 */
  turnUserItem?: string;
  /** 模型读到的最近一条用户消息来自哪，回复就发去哪；还在排队的下一条不影响这次。 */
  turnDestination?: Destination;
  /** agent_settled 捕获的失败原因，reportTurnFailure 会清掉 turnError */
  turnFailure?: string;
  /** 本轮是否已分派任务或已发送专用交互推送（为 true 时 finishTurn 不再重复推） */
  turnDispatched: boolean;
  /** 本轮发出的纯展示卡片标题兜底（模型没附文字时作推送正文） */
  turnCardTitle?: string;
  turnWorkDone: boolean;
  /** 本轮是否由用户主动触发（或中途被用户插话） */
  turnUserInitiated: boolean;
  /** 本轮是否混入了外部/Webhook 事件（一旦为 true，整轮结束前不可清除，即便同队列合并或被插话） */
  turnProactive?: boolean;
  turnProactiveSilent?: boolean;
  turnExternalDriven: boolean;
  /** 本轮是否可跳过“仍有其他在跑任务/转交”抑制（用户主动、失败/受阻任务回流、定时汇报） */
  turnBypassBusy: boolean;
  turnDelegation: boolean;
  /** 当前轮次经历过的自动话题转交源话题 ID 链路（用户新发消息清零）。 */
  turnHandoffChain?: string[];
  /** 这一轮收尾时把结果交回去的回调（主动看一眼计数用） */
  turnOnOutcome?: (outcome: TurnOutcome) => void;
  releaseAfterTurn?: boolean;
  /** 还在跑的记忆写入工具：参数只在 tool_execution_start 里有，按 toolCallId 存着给 note 用 */
  currentDelegationId?: string;
  turnRoutine?: { id: string; name: string };
  pendingDelivery?: Promise<void>;
  /** 用户已经发出、模型还没读到的消息条数：这时先不出需要用户点的卡（presentApproval） */
  unreadUserMessages?: number;
  /** 等会话空下来再送的事件。排着的每一条都记在 running 里：这一轮的收尾（完成通知、释放会话）等它们送完再做 */
  pendingEvents?: PendingEvent[];
  eventDispatch?: Promise<void>;
  /** 正在判断这一轮停没停下来（abortOrForget）：这期间排着的事件先不送 */
  stopping?: number;
  knowledgeNames?: string[];
  delegationReply?: string[];
  terminatingTools?: Set<string>;
  /** 本轮已经查看过的任务快照，用于无变化时压缩 check_job 返回。 */
  checkJobSnapshots?: Map<string, string>;
  /** 同一条消息里因发出等待用户回应的卡片而被代码拦下的工具调用，不当作失败提示给用户 */
  cardBlockedTools?: Set<string>;
  /** 进程退出释放中：禁止再往对话写错误提示或发推送。 */
  disposed?: boolean;
  scriptRevokes?: Set<() => void>;
  desktop?: DesktopToolSession;
  /** 这个会话装的工具在界面上叫什么名字（只盯 Hob 自己装的那批） */
  toolLabels?: Map<string, string>;
  mcpServers?: Record<string, string>;
  /** 工具调用的对象（toolCallId → 「工具 + 对象」），有副作用的才记 */
  callSubjects?: Map<string, string>;
  /** 这一轮有副作用、还没办成的调用：对象 → 提示行要写的名字和原因 */
  turnCalls?: Map<string, string>;
  /** 当前记忆提供者的稳态启动快照与首轮动态上下文状态（initialContext 严禁进 systemPrompt） */
  memoryBoot?: MemoryBootPayload & { initialInjected: boolean };
  /** 仅显式绑定外部工作目录时记录，供记忆提供者关联项目上下文 */
  memoryBoundCwd?: string;
  /** 压缩后正在重拉记忆 boot 的异步任务 */
  memoryBootRefresh?: Promise<void>;
  /** 单聊记忆回合追踪：按单条用户消息/事件边界隔离，防止 steer/followUp 串台并保留多段回复 */
  memoryTurn?: {
    userText?: string;
    replyParts: string[];
    skip: boolean;
    silent?: boolean;
    aborted?: boolean;
    reported?: boolean;
  };
  /** 送入 session.prompt/steer 的单聊用户原话队列（按 promptText 精确匹配出队，防止 steer+stop 错位） */
  pendingMemoryUsers?: Array<{ promptText: string; text?: string }>;
  /** 会话压缩代数（用于单聊记忆 sessionId：hob:dm:<aid>:e<N>） */
  compactEpoch: number;
  /** 已知已统计的条目数和 assistant 消息数（增量维护，避免每次从头扫 getEntries） */
  knownEntryCount?: number;
  knownAssistantCount?: number;
}

type InterruptedReason = "tool_call" | "after_tool" | "user_message" | "event" | "shutdown";

interface UndeliveredUser {
  text: string;
  quote?: { itemId: string; text: string };
  files?: string[];
  timestamp: number;
}

interface InterruptedInspection {
  danglingTools: { id: string; name: string }[];
  interruptedReason?: InterruptedReason;
  interruptedToolNames: string[];
  eventDetails?: EventDetails;
  turnOrigin: { userInitiated: boolean; externalDriven: boolean };
  undeliveredUsers: UndeliveredUser[];
  lastUserMessageAt?: number;
  alreadyNoted: boolean;
  alreadyDeclinedResume: boolean;
}

interface ShutdownTurnRecord {
  assistantId: string;
  place: Place;
  stoppedAt: string;
  userInitiated?: boolean;
  externalDriven?: boolean;
}

interface ResumeTask {
  key: string;
  assistantId: string;
  place: Place;
  inspection: InterruptedInspection;
  token: { assistantId: string; place: Place; cancelled: boolean; userInitiated?: boolean; externalDriven?: boolean };
}

function danglingToolCallResultText(toolName: string): string {
  const base = "Hob 重启，这次调用被中断，没有结果。";
  return toolName === "bash" ? `${base}命令可能跑到一半，要用到它的结果就重跑。` : base;
}

function parseEntryTimestamp(iso: unknown, fallbackMs?: unknown): number | undefined {
  if (typeof iso === "string") {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof fallbackMs === "number" && Number.isFinite(fallbackMs) && fallbackMs > 0) return fallbackMs;
  return undefined;
}


function entryUsageTokens(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  return u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/**
 * 打开会话前从文件末尾快速判断该会话是否可能满足闲置压缩条件（距最后一条助手消息 >= 6h、
 * 之后没有紧跟着压缩条目、且最后一次有效模型调用的 token 数超过该模型的统一触发阈值）。
 */
function needsIdleCompactionFromTail(log: SessionLog, now: number, thresholdTokens: number): boolean {
  if (!(thresholdTokens > 0)) return false;
  const stat = log.stat();
  if (!stat || now - stat.mtimeMs < IDLE_COMPACTION_IDLE_MS) return false;
  let needed = false;
  let sawAssistant = false;
  // 返回 false 就是有结论了，不再往回读
  const inspect = (line: string): boolean => {
    const entry = JSON.parse(line) as { type?: string; timestamp?: string; message?: { role?: string; timestamp?: number; stopReason?: string; usage?: unknown } };
    // 压缩条目之后没有任何有效助手用量，说明不需要再压缩
    if (entry.type === "compaction") return false;
    if (entry.type !== "message" || entry.message?.role !== "assistant") return true;
    if (!sawAssistant) {
      const endedAt = parseEntryTimestamp(entry.timestamp, entry.message.timestamp);
      if (endedAt === undefined || now - endedAt < IDLE_COMPACTION_IDLE_MS) return false;
      sawAssistant = true;
    }
    if (entry.message.stopReason === "aborted" || entry.message.stopReason === "error") return true;
    const tokens = entryUsageTokens(entry.message.usage);
    if (!(tokens > 0)) return true;
    needed = tokens > thresholdTokens;
    return false;
  };
  log.chunksBackward(TAIL_CHUNK_BYTES, (lines) => lines.reverse().every(inspect));
  return needed;
}

/** 和上次一样就是没变过；没有这份记录就没有。 */
function logVersion(log: SessionLog): string | undefined {
  const stat = log.stat();
  return stat && `${stat.size}:${stat.mtimeMs}`;
}

function openExistingSessionManager(log: SessionLog, cwd: string): SessionManager | undefined {
  try {
    return log.openExisting(cwd);
  } catch (error) {
    return unreadable(log, error);
  }
}

function unreadable(log: SessionLog, error: unknown): undefined {
  console.error(`读取会话失败，跳过恢复检查（${log.path}）：`, error);
}

/**
 * 检查一个会话当前分支是否停在被打断的回合上：
 * 1. 助手最后一条消息带 toolCall 却缺少对应 toolResult；
 * 2. 工具已返回结果但还没等到助手下一句回复（非终止类工具）；
 * 3. 最后是用户消息（含 steer）或事件通知，还没有助手回复；
 * 4. 用户刚发的 hob.user 还没来得及写进模型消息队列；
 * 5. 正常关机记录（interrupted-turns.json）表明关机时该会话仍在运行。
 */
function inspectInterruptedSession(
  branch: SessionEntry[],
  projectionEntries: ProjectedSessionEntry[],
  fromShutdown: boolean,
  options: { isGroup?: boolean; shutdownRecord?: ShutdownTurnRecord } = {},
): InterruptedInspection {
  let lastUserMessageAt: number | undefined;
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "user") {
      const ts = parseEntryTimestamp(entry.timestamp, entry.message.timestamp);
      if (ts !== undefined) lastUserMessageAt = Math.max(lastUserMessageAt ?? 0, ts);
    } else if (entry.type === "custom" && entry.customType === USER_TYPE && !(entry.data as { from?: unknown } | undefined)?.from) {
      const ts = parseEntryTimestamp(entry.timestamp);
      if (ts !== undefined) lastUserMessageAt = Math.max(lastUserMessageAt ?? 0, ts);
    }
  }

  let alreadyNoted = false;
  let alreadyDeclinedResume = false;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i]!;
    if (
      (entry.type === "message" && entry.message.role !== "system") ||
      entry.type === "compaction" ||
      entry.type === "branch_summary" ||
      (entry.type === "custom_message" && entry.customType === EVENT_TYPE) ||
      (entry.type === "custom" && entry.customType === USER_TYPE)
    ) {
      break;
    }
    if (entry.type === "custom" && entry.customType === RESTART_TYPE) {
      const data = entry.data as { resumed?: boolean } | undefined;
      if (data?.resumed === false) alreadyDeclinedResume = true;
      else if (data?.resumed === true) alreadyNoted = true;
    }
  }

  // 还没开成回合的用户消息（发出后被打断在送模型之前）：逐条按顺序找
  const undeliveredUsers: UndeliveredUser[] = [];
  for (let i = 0; i < branch.length; i += 1) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== USER_TYPE) continue;
    const data = entry.data as { text?: string; quote?: { itemId: string; text: string }; files?: string[]; from?: unknown; forwardedFrom?: unknown } | undefined;
    if (!data || data.from || data.forwardedFrom) continue;
    const trailing = branch.slice(i + 1);
    const handled = trailing.some((item) =>
      (item.type === "message" && item.message.role === "user") ||
      item.type === "compaction" ||
      item.type === "branch_summary" ||
      (item.type === "custom" && item.customType === ITEM_TYPE && (item.data as { kind?: string } | undefined)?.kind === "note"),
    );
    if (handled) continue;
    undeliveredUsers.push({
      text: typeof data.text === "string" ? data.text : "",
      ...(data.quote ? { quote: data.quote } : {}),
      ...(data.files?.length ? { files: data.files } : {}),
      timestamp: parseEntryTimestamp(entry.timestamp) ?? Date.now(),
    });
  }

  const isTurnEntry = (proj: ProjectedSessionEntry): boolean => {
    const src = proj.sourceEntry;
    if (src.type === "message") return src.message.role === "user" || src.message.role === "assistant" || src.message.role === "toolResult";
    return src.type === "custom_message" && src.customType === EVENT_TYPE;
  };
  let lastAssistantIdx = -1;
  let lastTurnIdx = -1;
  for (let i = 0; i < projectionEntries.length; i += 1) {
    const proj = projectionEntries[i]!;
    if (proj.messages.some((msg) => msg.role === "assistant")) lastAssistantIdx = i;
    if (isTurnEntry(proj)) lastTurnIdx = i;
  }

  let danglingTools: { id: string; name: string }[] = [];
  let interruptedReason: InterruptedReason | undefined;
  let interruptedToolNames: string[] = [];
  let eventDetails: EventDetails | undefined;

  const afterAssistant = lastAssistantIdx >= 0 ? projectionEntries.slice(lastAssistantIdx + 1) : [];
  const hasNonResultAfterAssistant = afterAssistant.some((proj) =>
    proj.messages.some((msg) => msg.role === "user" || msg.role === "compactionSummary" || msg.role === "branchSummary") ||
    (proj.sourceEntry.type === "custom_message" && proj.sourceEntry.customType === EVENT_TYPE),
  );

  if (lastAssistantIdx >= 0 && !hasNonResultAfterAssistant) {
    const assistantMsg = projectionEntries[lastAssistantIdx]!.messages.findLast((msg) => msg.role === "assistant");
    if (assistantMsg && assistantMsg.role === "assistant") {
      const blocks = Array.isArray(assistantMsg.content) ? assistantMsg.content : [];
      const toolCalls = blocks.flatMap((part) =>
        part && typeof part === "object" && part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string"
          ? [{ id: part.id, name: part.name }]
          : [],
      );
      const toolResults = afterAssistant.flatMap((proj) => proj.messages.filter((msg) => msg.role === "toolResult"));
      const answeredIds = new Set(toolResults.map((msg) => msg.toolCallId));
      danglingTools = toolCalls.filter((tc) => !answeredIds.has(tc.id));
      if (danglingTools.length > 0) {
        if (fromShutdown || (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "aborted")) {
          interruptedReason = "tool_call";
          interruptedToolNames = [...new Set(danglingTools.map((tc) => tc.name))];
        }
      } else if (toolCalls.length > 0) {
        const terminatedNormally =
          (toolResults.length > 0 && toolResults.every((res) => TERMINATING_TOOLS.has(res.toolName) && !res.isError))
          || Boolean(waitingCardTitles(assistantMsg));
        if (fromShutdown || !terminatedNormally) {
          interruptedReason = "after_tool";
          interruptedToolNames = [...new Set(toolResults.map((res) => res.toolName))];
        }
      } else if (fromShutdown) {
        interruptedReason = "shutdown";
      }
    }
  } else if (lastTurnIdx > lastAssistantIdx) {
    const lastProj = projectionEntries[lastTurnIdx]!;
    const lastMsg = lastProj.messages.at(-1);
    if (lastMsg?.role === "user") {
      interruptedReason = "user_message";
    } else if (lastProj.sourceEntry.type === "custom_message" && lastProj.sourceEntry.customType === EVENT_TYPE) {
      interruptedReason = "event";
      eventDetails = lastProj.sourceEntry.details as EventDetails | undefined;
    }
  }

  // 关机记录说明这个回合在 stoppedAt 那一刻还活着：事件回合里可能一条用户消息都没有，
  // 拿记录的时间当「最近活动」的依据，续跑的新近性判断才有的算
  if (fromShutdown) {
    const recordAt = parseEntryTimestamp(options.shutdownRecord?.stoppedAt);
    if (recordAt !== undefined) lastUserMessageAt = Math.max(lastUserMessageAt ?? 0, recordAt);
  }

  const hasInterruptedExistingTurn = Boolean(interruptedReason);
  if (!interruptedReason && (undeliveredUsers.length > 0 || fromShutdown)) {
    interruptedReason = undeliveredUsers.length > 0 ? "user_message" : "shutdown";
  }

  if (undeliveredUsers.length > 0 && !hasInterruptedExistingTurn && !fromShutdown) {
    // 待续跑的是已结束回合之后的独立新用户消息，跳过旧已完成回合回溯，避免被上轮 Webhook 误降权
    return {
      danglingTools,
      interruptedReason,
      interruptedToolNames,
      eventDetails,
      turnOrigin: { userInitiated: true, externalDriven: false },
      undeliveredUsers,
      lastUserMessageAt,
      alreadyNoted,
      alreadyDeclinedResume,
    };
  }

  // 向上回溯至最近一条回合边界（用户消息或 EVENT_TYPE），还原被打断回合的真实来源（防重启洗白 externalDriven / 非用户事件）
  const branchIndexById = new Map<string, number>();
  for (let i = 0; i < branch.length; i += 1) {
    branchIndexById.set(branch[i]!.id, i);
  }
  const groupOriginBefore = (entryId: string): { userInitiated: boolean; externalDriven: boolean } | undefined => {
    const idx = branchIndexById.get(entryId);
    if (idx === undefined) return undefined;
    for (let j = idx - 1; j >= 0; j -= 1) {
      const prev = branch[j]!;
      if (prev.type === "custom" && prev.customType === TURN_ORIGIN_TYPE) {
        const data = prev.data as { userInitiated?: boolean; externalDriven?: boolean } | undefined;
        return { userInitiated: Boolean(data?.userInitiated), externalDriven: Boolean(data?.externalDriven) };
      }
      if (
        prev.type === "message" ||
        prev.type === "custom_message" ||
        prev.type === "compaction" ||
        prev.type === "branch_summary"
      ) {
        break;
      }
    }
    return undefined;
  };

  let sawTrigger = false;
  let sawUserTrigger = false;
  let eventUserInitiated = false;
  let eventExternalDriven = false;
  let latestEventDetails: EventDetails | undefined;
  let pendingToolResultsAfterTrigger: Array<{ toolName: string; isError?: boolean }> = [];

  for (let i = lastTurnIdx; i >= 0; i -= 1) {
    const proj = projectionEntries[i]!;
    if (proj.messages.some((msg) => msg.role === "compactionSummary" || msg.role === "branchSummary")) break;
    const src = proj.sourceEntry;
    if (src.type === "custom_message" && src.customType === EVENT_TYPE) {
      const details = src.details as EventDetails | undefined;
      if (!latestEventDetails) latestEventDetails = details;
      sawTrigger = true;
      if (details?.externalDriven || details?.webhookId) eventExternalDriven = true;
      if (details?.userInitiated) eventUserInitiated = true;
      pendingToolResultsAfterTrigger = [];
      continue;
    }
    if (src.type === "message" && src.message.role === "user") {
      if (options.isGroup) {
        const recorded = groupOriginBefore(src.id);
        if (recorded) {
          if (recorded.userInitiated) sawUserTrigger = true;
          if (recorded.externalDriven) eventExternalDriven = true;
        } else {
          const text = messageText(src.message.content);
          if (text.includes("[hob-event]")) {
            if (/Webhook/i.test(text)) eventExternalDriven = true;
          } else {
            sawUserTrigger = true;
          }
        }
      } else {
        sawUserTrigger = true;
      }
      sawTrigger = true;
      pendingToolResultsAfterTrigger = [];
      continue;
    }
    if (src.type === "message" && src.message.role === "toolResult") {
      if (sawTrigger) {
        pendingToolResultsAfterTrigger.push({ toolName: src.message.toolName, isError: src.message.isError });
      }
      continue;
    }
    if (src.type === "message" && src.message.role === "assistant") {
      if (!sawTrigger) continue;
      const blocks = Array.isArray(src.message.content) ? src.message.content : [];
      const hasToolCalls = blocks.some((part) => part && typeof part === "object" && part.type === "toolCall");
      if (!hasToolCalls) break;
      const terminatedPreviousTurn =
        (pendingToolResultsAfterTrigger.length > 0 &&
          pendingToolResultsAfterTrigger.every((res) => TERMINATING_TOOLS.has(res.toolName) && !res.isError))
        || Boolean(waitingCardTitles(src.message));
      if (terminatedPreviousTurn) break;
      if (pendingToolResultsAfterTrigger.length === 0 && (src.message.stopReason === "error" || src.message.stopReason === "aborted")) {
        break;
      }
    }
  }

  if (!eventDetails && latestEventDetails) eventDetails = latestEventDetails;
  const externalDriven = Boolean(eventExternalDriven || options.shutdownRecord?.externalDriven);
  let userInitiated = false;
  if (!externalDriven) {
    if (undeliveredUsers.length > 0) {
      userInitiated = true;
    } else if (sawTrigger) {
      userInitiated = (sawUserTrigger || eventUserInitiated) && options.shutdownRecord?.userInitiated !== false;
    } else if (options.shutdownRecord) {
      userInitiated = Boolean(options.shutdownRecord.userInitiated);
    }
  }

  return {
    danglingTools,
    interruptedReason,
    interruptedToolNames,
    eventDetails,
    turnOrigin: { userInitiated, externalDriven },
    undeliveredUsers,
    lastUserMessageAt,
    alreadyNoted,
    alreadyDeclinedResume,
  };
}

function buildResumePrompt(inspection: InterruptedInspection): string {
  const names = inspection.interruptedToolNames.join("、");
  switch (inspection.interruptedReason) {
    case "tool_call":
      return `Hob 刚刚重启，你上一轮在调用工具（${names || "工具"}）时被打断，中断的调用已补上失败结果。请结合上面的上下文和用户最后交代的事继续完成（如需中断前工具的结果，请重新执行）。`;
    case "after_tool":
      return `Hob 刚刚重启，你上一轮在执行完工具（${names || "工具"}）等待继续回复时被打断。请结合上面的上下文和工具结果，继续把用户交代的事做完。`;
    case "event":
      return "Hob 刚刚重启，你上一轮在处理刚收到的事件通知时被打断。请结合上面的上下文继续处理并向用户交代结果。";
    case "user_message":
    case "shutdown":
    default:
      return "Hob 刚刚重启，你上一轮在回复用户消息时被打断。请结合上面的上下文，接着把用户交代的事做完。";
  }
}

function messageText(content: unknown): string {
  return textOfContent(content).trim();
}

/**
 * 输出被长度上限截断且正文为空或极短（如 max_tokens 被压成 1 时的空回复）。
 * 只看正文：不少兼容接口在流式回复里不报用量，output 记成 0，按用量判断会把写出了大段正文的截断回复也算成没回出来。
 */
function isTinyLengthReply(message: { stopReason?: string; content: unknown }): boolean {
  return message.stopReason === "length" && messageText(message.content).length <= 2;
}

/**
 * 只读的工具失败了不留提示行：模型看得见，接着说就行，用户不需要知道这次没读到。
 * 其余工具都算有副作用，以后新加的也照样算。
 */
const READ_ONLY_TOOLS = new Set(["read", "read_tool_output", "search_history", "search_plugins", "check_job", "overview", "show_assistant", "show_group", "find_knowledge", "search_knowledge", "web_search", "web_fetch", "tool_search"]);

function countCompactions(entries: readonly SessionEntry[]): number {
  let count = 0;
  for (const entry of entries) if (entry.type === "compaction") count += 1;
  return count;
}

function hasTurnsSinceLastCompaction(entries: readonly SessionEntry[]): boolean {
  const lastCompact = entries.findLastIndex((entry) => entry.type === "compaction");
  const tail = lastCompact === -1 ? entries : entries.slice(lastCompact + 1);
  return tail.some((entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"));
}

/**
 * 有副作用的调用按「工具 + 对象」分开算：转交看助手，交给群看群，其余看工具本身。
 * 同一个对象后来成功过就算办成了，所以只留最后没办成的那几条。
 */
function callSubject(name: string, args: unknown, memory: MemoryRegistry = memoryRegistry): string | undefined {
  if (READ_ONLY_TOOLS.has(name) || memory.isReadOnlyTool(name)) return undefined;
  const fields = (args ?? {}) as Record<string, unknown>;
  const object = name === "message_assistant" ? fields.assistantId : name === "message_group" ? fields.groupId : undefined;
  return `${name}:${object === undefined ? "" : String(object)}`;
}

export function deriveItems(entries: SessionEntry[]): Item[] {
  return walkSessionEntries(entries).items;
}

/**
 * 尾部条目缓存上限：只保留最近访问的 16 个会话、每个最多末尾 500 条可见条目。
 * 按单条平均 ~1 KB 估算，缓存常驻内存控制在 10 MB 以内；被淘汰或翻到更早页时走尾部读取器。
 */
export const MAX_ITEM_CACHE_SESSIONS = 16;
/** 界面一页最多要 200 条；再往前翻从记录里另外读 */
export const MAX_ITEM_CACHE_ITEMS = 200;
const PENDING_IMAGE_NEEDLE = '"pending"';

interface CachedTail {
  manager?: SessionManager;
  version: string;
  items: Item[];
  hasMoreBefore: boolean;
  lead: boolean;
  positions: Map<string, number>;
  assistantTimes: string[];
  last?: { text: string; at: Iso };
}

export class RouterManager {
  private routers = new Map<string, RouterState>();
  private itemCache = new Map<string, CachedTail>();
  /** 各处最近的条目（recentItems）：对话没有新内容就不重读 */
  private recentCache = new Map<string, { version: string; since: number; items: Item[] | GroupItem[] }>();
  private idleCompactionTimer?: NodeJS.Timeout;
  private suggestions = new Map<string, string[]>();
  private suggestionEpoch = new Map<string, number>();
  /** 不在内存里的会话：上次查过的会话最后写入时间，没再写过就不再打开 */
  private idleChecked = new Map<string, number>();
  private disposed = false;
  /** 启动后正在排队的自动续跑会话（键 → 任务令牌，供 isBusy / waitIdle / cancelPendingResume 使用）。 */
  private pendingResumes = new Map<string, { assistantId: string; place: Place; cancelled: boolean; userInitiated?: boolean; externalDriven?: boolean }>();
  private resumeQueue: Promise<void> = Promise.resolve();
  private recoveringPromise?: Promise<void>;
  /** 卡片答案事件的投递回调与重试状态（按 deliveryId / cardId 管理，disposeAll 时统一清理）。 */
  private deliveredCardEventIds = new Set<string>();
  /** 会话 → 因为用户发来新消息而失效、还没告诉助手的卡片标题 */
  private lapsedCards = new Map<string, string[]>();
  private cardDeliveryInFlight = new Set<string>();
  private cardDeliveryCallbacks = new Map<string, { onDelivered: () => void; onFailed: () => void }>();
  private cardDeliveryTimers = new Map<string, NodeJS.Timeout>();
  private cardDeliveryAttempts = new Map<string, number>();

  /** 测试可改小：不给就看设置里的“回复多久无响应视为受阻” */
  stallOverrideMs?: number;

  constructor(private readonly runtime: HobRuntime) {
    this.idleCompactionTimer = setInterval(() => { void this.compactIdleSessions().catch((error) => console.error("闲置会话检查失败：", error)); }, IDLE_COMPACTION_INTERVAL_MS);
    this.idleCompactionTimer.unref?.();
    for (const assistant of runtime.store.assistants()) {
      const places: { place?: Place; log: SessionLog }[] = [
        { log: runtime.store.routerLog(assistant.id) },
        ...runtime.store.assistantTopics(assistant.id).map((topic) => ({
          place: { topicId: topic.id },
          log: runtime.store.assistantTopicLog(assistant.id, topic.id),
        })),
      ];
      for (const { place, log } of places) {
        if (!log.tail(TAIL_CHUNK_BYTES).some((line) => line.includes(PENDING_IMAGE_NEEDLE))) continue;
        const pending = readSessionTailSliceFromLog(log, 100, 0).items.filter(
          (item) => item.kind === "image" && item.status === "pending",
        );
        if (!pending.length) continue;
        const manager = log.open(runtime.home);
        for (const item of pending) manager.appendCustomEntry(ITEM_UPDATE_TYPE, { id: item.id, status: "failed", error: "生成被中断" });
        this.syncSessionHead(assistant.id, place);
      }
    }
    this.loadSuggestions();
    // 开关关着的时候不留旧推荐：重新打开时从新材料重新想，不把关之前的拿回来
    if (!backgroundSettings(runtime.settings.settings.general).followUp && this.suggestions.size) {
      this.suggestions.clear();
      this.saveSuggestions();
    }
  }

  private get store() {
    return this.runtime.store;
  }

  private get bus() {
    return this.runtime.bus;
  }

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  private assistant(assistantId: string): Assistant {
    const assistant = this.store.assistant(assistantId);
    if (!assistant) throw new Error(`助手不存在：${assistantId}`);
    return assistant;
  }

  private entries(assistantId: string, place?: Place): SessionEntry[] {
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state?.manager) return state.manager.getEntries();
    return this.sessionLog(assistantId, place).entries<SessionEntry>().filter((entry) => (entry.type as string) !== "session");
  }

  /** 读取某个助手（或助手话题）的完整派生日记条目，不分页（不撑大有界缓存）。整段对话从头读完，几十 MB 是常事：只看近况用 recentItems。 */
  allItems(assistantId: string, place?: Place): Item[] {
    const cached = this.tailCache(assistantId, place);
    if (!cached.hasMoreBefore) return cached.items;
    return walkSessionEntries(this.entries(assistantId, place)).items;
  }

  /** 单聊或话题最近的条目：since（毫秒）以后的都在，再早的至少留到最后几句话（RECENT_TALK）。 */
  recentItems(assistantId: string, place: Place | undefined, since: number): Item[] {
    const log = this.sessionLog(assistantId, place);
    return this.recent(sessionKey(assistantId, place), log, since, () => readRecentItems(log, since, this.assistantCount(assistantId, place)));
  }

  /** 同上，一个群（或群话题）的时间线。 */
  recentGroupItems(groupId: string, since: number): GroupItem[] {
    const log = this.store.groupTimeline(groupId);
    return this.recent(`group:${groupId}`, log, since, () => readRecentGroupItems(log, since));
  }

  private recent<T extends Item | GroupItem>(key: string, log: SessionLog, since: number, read: () => T[]): T[] {
    const version = logVersion(log), hit = this.recentCache.get(key);
    if (!version) return [];
    if (hit?.version === version && hit.since <= since) return hit.items as T[];
    const items = read();
    this.recentCache.set(key, { version, since, items });
    return items;
  }

  /** 先把各处最近的条目读好，一处一处、一段一段来，中间让别的请求先跑；接着同步地看各处近况就不用再读。 */
  async warmRecent(since: number): Promise<void> {
    const places = this.store.assistants().flatMap(({ id }) => [{ id, place: undefined }, ...this.store.assistantTopics(id).filter((topic) => !topic.closedAt).map((topic) => ({ id, place: { topicId: topic.id } }))]);
    for (const { id, place } of places) {
      await this.settleAssistantCount(id, place);
      if (this.disposed) return;
      const key = sessionKey(id, place), log = this.sessionLog(id, place), version = logVersion(log), hit = this.recentCache.get(key);
      if (!version || (hit?.version === version && hit.since <= since)) continue;
      const steps = recentItemsSteps(log, since, this.assistantCount(id, place));
      let step = steps.next();
      while (!step.done) {
        await nextTurn();
        if (this.disposed) return;
        step = steps.next();
      }
      // 读的途中又有新的一条：这份不记，用到时再读
      if (logVersion(log) === version) this.recentCache.set(key, { version, since, items: step.value });
    }
    for (const group of this.store.groups()) {
      if (group.closedAt) continue;
      await nextTurn();
      if (this.disposed) return;
      this.recentGroupItems(group.id, since);
    }
    await letOthersRun();
  }

  /** 助手总条数（条目 id 里的序号）从来没数过的，先数好记下：从别处搬来的对话第一次要整份数，一口气数完会让别人一直等着。 */
  private async settleAssistantCount(assistantId: string, place?: Place): Promise<void> {
    await nextTurn();
    if (this.disposed) return;
    const head = this.ensureSessionHead(assistantId, place);
    if (head.assistantCount !== undefined) return;
    const log = this.sessionLog(assistantId, place), assistantCount = await countAssistantMessagesGently(log, () => this.disposed), stat = assistantCount === undefined ? undefined : log.stat();
    // 数的时候又有新的一条：这次不记，用到时再数
    if (stat?.size === head.size && stat.mtimeMs === head.mtimeMs) this.saveStateOf(assistantId, { head: { ...head, assistantCount } }, place);
  }

  private cacheVersion(assistantId: string, place?: Place): { key: string; manager?: SessionManager; log: SessionLog; version: string } {
    const key = sessionKey(assistantId, place);
    const manager = this.routers.get(key)?.manager;
    const log = this.sessionLog(assistantId, place);
    if (manager) return { key, manager, log, version: String(manager.getEntryCount()) };
    const stat = log.stat();
    return { key, log, version: stat ? `${stat.size}:${stat.mtimeMs}` : "missing" };
  }

  private getCachedTailHit(key: string, manager: SessionManager | undefined, version: string): CachedTail | undefined {
    const cached = this.itemCache.get(key);
    if (!cached || cached.manager !== manager || cached.version !== version) return undefined;
    // LRU 刷新：移到 Map 末尾
    this.itemCache.delete(key);
    this.itemCache.set(key, cached);
    return cached;
  }

  private setCachedTail(key: string, next: CachedTail): void {
    if (this.itemCache.has(key)) {
      this.itemCache.delete(key);
    } else if (this.itemCache.size >= MAX_ITEM_CACHE_SESSIONS) {
      const oldest = this.itemCache.keys().next().value;
      if (oldest !== undefined) this.itemCache.delete(oldest);
    }
    this.itemCache.set(key, next);
  }

  private getKnownAssistantCount(state: RouterState): number {
    const manager = state.manager;
    if (!manager) return 0;
    const count = manager.getEntryCount();
    if (state.knownEntryCount === count && state.knownAssistantCount !== undefined) {
      return state.knownAssistantCount;
    }
    const entries = manager.getEntries();
    let total: number;
    if (state.knownEntryCount !== undefined && state.knownAssistantCount !== undefined && entries.length >= state.knownEntryCount) {
      total = state.knownAssistantCount;
      for (let i = state.knownEntryCount; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.type === "message" && entry.message.role === "assistant") total += 1;
      }
    } else {
      total = 0;
      for (const entry of entries) {
        if (entry.type === "message" && entry.message.role === "assistant") total += 1;
      }
    }
    state.knownEntryCount = count;
    state.knownAssistantCount = total;
    return total;
  }

  private ensureSessionHead(assistantId: string, place?: Place, needAssistantCount = false): SessionHeadInfo {
    const log = this.sessionLog(assistantId, place);
    const stat = log.stat();
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state?.manager) {
      const entries = state.manager.getEntries();
      if (!stat) {
        if (entries.length === 0) {
          return { size: 0, mtimeMs: 0, assistantCount: 0, recentAssistantTimes: [] };
        }
        return summarizeHeadFromEntryList(entries, 0, 0, this.getKnownAssistantCount(state));
      }
      if (!place?.groupId) {
        const stored = this.stateOf(assistantId, place).head;
        if (stored && stored.size === stat.size && stored.mtimeMs === stat.mtimeMs) {
          if (!needAssistantCount || stored.assistantCount !== undefined) return stored;
        }
      }
      const assistantCount = this.getKnownAssistantCount(state);
      const head = summarizeHeadFromEntryList(entries, stat.size, stat.mtimeMs, assistantCount);
      if (!place?.groupId) this.saveStateOf(assistantId, { head }, place);
      return head;
    }
    if (!stat) return { size: 0, mtimeMs: 0, assistantCount: 0, recentAssistantTimes: [] };
    const stored = place?.groupId ? undefined : this.stateOf(assistantId, place).head;
    if (stored && stored.size === stat.size && stored.mtimeMs === stat.mtimeMs) {
      if (!needAssistantCount || stored.assistantCount !== undefined) return stored;
      const assistantCount = countAssistantMessages(log);
      const updated: SessionHeadInfo = { ...stored, assistantCount };
      this.saveStateOf(assistantId, { head: updated }, place);
      return updated;
    }
    const head = readSessionHeadFromTail(log, needAssistantCount, stored);
    if (!place?.groupId) {
      this.saveStateOf(assistantId, { head }, place);
    }
    return head;
  }

  private syncSessionHead(assistantId: string, place?: Place): void {
    if (place?.groupId) return;
    const log = this.sessionLog(assistantId, place);
    const stat = log.stat();
    if (!stat) return;
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state?.manager) {
      const assistantCount = this.getKnownAssistantCount(state);
      const head = summarizeHeadFromEntryList(state.manager.getEntries(), stat.size, stat.mtimeMs, assistantCount);
      this.saveStateOf(assistantId, { head }, place);
      return;
    }
    this.saveStateOf(assistantId, { head: readSessionHeadFromTail(log, false, this.stateOf(assistantId, place).head) }, place);
  }

  private tailCache(assistantId: string, place?: Place): CachedTail {
    const { key, manager, log, version } = this.cacheVersion(assistantId, place);
    const hit = this.getCachedTailHit(key, manager, version);
    if (hit) return hit;

    let slice;
    if (version === "missing") {
      slice = { items: [] as Item[], hasMoreBefore: false, lead: false, assistantTimes: [] as Iso[] };
    } else if (manager) {
      slice = readSessionTailSliceFromEntries(manager.getEntries(), MAX_ITEM_CACHE_ITEMS);
    } else {
      const head = this.ensureSessionHead(assistantId, place, true);
      slice = readSessionTailSliceFromLog(log, MAX_ITEM_CACHE_ITEMS, head.assistantCount ?? 0);
    }

    const positions = new Map<string, number>();
    slice.items.forEach((item, index) => positions.set(item.id, index));
    const next: CachedTail = {
      manager,
      version,
      items: slice.items,
      hasMoreBefore: slice.hasMoreBefore,
      lead: slice.lead,
      positions,
      assistantTimes: slice.assistantTimes,
      ...(slice.last ? { last: slice.last } : {}),
    };
    this.setCachedTail(key, next);
    return next;
  }

  private tailLead(assistantId: string, place?: Place): boolean {
    const { key, manager, log, version } = this.cacheVersion(assistantId, place);
    return manager ? this.tailCache(assistantId, place).lead : this.getCachedTailHit(key, manager, version)?.lead ?? readLead(log);
  }

  async ensure(assistantId: string, place?: Place): Promise<RouterState> {
    if (this.recoveringPromise) await this.recoveringPromise;
    const assistant = this.assistant(assistantId);
    const normalized = placeOf(place);
    if (normalized.topicId) {
      assertAssistantTopic(this.store, assistantId, normalized.topicId);
    }
    const key = sessionKey(assistantId, normalized);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let state = this.routers.get(key);
      if (state?.disposed) {
        this.routers.delete(key);
        state = undefined;
      }
      if (!state) {
        state = {
          key,
          assistantId,
          place: normalized,
          running: 0,
          lastEventAt: Date.now(),
          stalled: false,
          turnDispatched: false,
          turnWorkDone: false,
          turnUserInitiated: false,
          turnExternalDriven: false,
          turnBypassBusy: false,
          turnDelegation: false,
          compactEpoch: 0,
        };
        this.routers.set(key, state);
      }
      if (state.session && state.manager) {
        await this.compactIfIdle(state);
        if (state.session && state.manager && this.routers.get(key) === state && !state.disposed) {
          return state;
        }
        continue;
      }
      state.opening ??= this.openSession(state, assistant).catch((error: unknown) => {
        state!.opening = undefined;
        if (state!.desktop && !state!.session) {
          void state!.desktop.dispose();
          state!.desktop = undefined;
        }
        throw error;
      });
      await state.opening;
      if (state.session && state.manager && this.routers.get(key) === state && !state.disposed) {
        return state;
      }
    }
    throw new Error(`无法打开会话：${key}`);
  }

  /** 这个会话的记录：群里的跟着群和成员走，助手话题各有一份，单聊一份。 */
  private sessionLog(assistantId: string, place?: Place): SessionLog {
    if (place?.groupId) return this.store.groupMemberLog(place.groupId, assistantId);
    if (place?.topicId) return this.store.assistantTopicLog(assistantId, place.topicId);
    return this.store.routerLog(assistantId);
  }

  private stateOf(assistantId: string, place?: Place): AssistantState {
    return place?.topicId ? this.store.assistantTopicState(assistantId, place.topicId) : this.store.state(assistantId);
  }

  private saveStateOf(assistantId: string, patch: AssistantState, place?: Place): void {
    if (place?.topicId) this.store.saveAssistantTopicState(assistantId, place.topicId, patch);
    else this.store.saveState(assistantId, patch);
  }

  private isInFlight(assistantId: string, place?: Place): boolean {
    if (place?.groupId) return Boolean(this.store.groupState(place.groupId).inFlight?.[assistantId]);
    return Boolean(this.stateOf(assistantId, place).inFlight);
  }

  private setInFlight(assistantId: string, place: Place | undefined, value: boolean): void {
    if (place?.groupId) {
      const current = this.store.groupState(place.groupId).inFlight ?? {};
      if (Boolean(current[assistantId]) === value) return;
      const next = { ...current };
      if (value) next[assistantId] = true;
      else delete next[assistantId];
      this.store.saveGroupState(place.groupId, { inFlight: next });
      return;
    }
    const current = Boolean(this.stateOf(assistantId, place).inFlight);
    if (current === value) return;
    this.saveStateOf(assistantId, { inFlight: value }, place);
  }

  private clearInFlightIfIdle(state: RouterState): void {
    if (state.running === 0 && !state.pendingEvents?.length) {
      this.setInFlight(state.assistantId, state.place, false);
    }
  }

  private emitItem(assistantId: string, item: Item, place?: Place): void {
    this.bus.emit({ type: "item", assistantId, ...(place?.topicId ? { topicId: place.topicId } : {}), item: redactDeep(item) });
  }

  private emitDelta(assistantId: string, itemId: string, text: string, place?: Place): void {
    this.bus.emit({ type: "delta", assistantId, ...(place?.topicId ? { topicId: place.topicId } : {}), itemId, text: redactWebhookSecrets(text) });
  }

  private publishPlaceSummary(assistantId: string, place?: Place): void {
    if (place?.groupId) {
      this.runtime.groups?.publish(place.groupId);
      return;
    }
    if (place?.topicId) {
      this.runtime.assistantTopics?.publish(assistantId, place.topicId);
      return;
    }
    const assistant = this.store.assistant(assistantId);
    if (assistant) this.bus.emit({ type: "assistant", assistant: this.summary(assistant) });
  }

  private async openSession(state: RouterState, assistant: Assistant): Promise<void> {
    // 提示词里要写模型的显示名和定位，所以先把注册表拉一遍
    await this.runtime.models.get();
    const place = state.place;
    const effectiveAssistant = assistantForPlace(this.store, assistant, place, this.runtime.models, this.runtime.settings.settings.models);
    const pick = conversationPick(this.runtime.settings.settings.models, effectiveAssistant);
    state.knowledgeNames = (await boundKnowledge(this.runtime, assistant.id)).map((collection) => collection.name);
    const abilities = assistant.abilities ?? { exec: true, write: true, image: true };
    const directToolNames = ["read", ...(abilities.exec ? ["bash"] : []), ...(abilities.write ? ["edit", "write"] : [])];
    const hookScope = { assistantId: assistant.id, place };
    const hookCards = { onElicitation: (payload: Parameters<PluginElicitationHandler>[0]) => this.addPluginCard(assistant.id, place, payload) };
    const ownWorkDir = assistantWorkDir(this.runtime.home, assistant.id);
    ensureWorkDir(this.runtime.home, ownWorkDir);
    const desktop = this.runtime.desktop.view();
    const desktopEnabled = desktop.enabled && !!desktop.url && desktop.tokenConfigured;
    if (desktopEnabled) {
      const screenId = this.runtime.desktopScreens.sessionScreen(state.key, assistant.id);
      const canSeeImages = () => {
        const liveModel = state.session?.model;
        if (liveModel) return Boolean(liveModel.input?.includes("image"));
        const currentAssistant = this.store.assistant(assistant.id) ?? assistant;
        const effective = assistantForPlace(this.store, currentAssistant, place, this.runtime.models, this.runtime.settings.settings.models);
        const currentPick = conversationPick(this.runtime.settings.settings.models, effective);
        return Boolean(this.runtime.models.current(currentPick.ref)?.input.includes("image"));
      };
      state.desktop = new DesktopToolSession(
        this.runtime,
        assistant.id,
        canSeeImages,
        undefined,
        true,
        join(ownWorkDir, "screenshots"),
        { place },
        {
          screenId,
          allowExec: () => {
            const current = this.store.assistant(assistant.id);
            return current ? current.abilities?.exec !== false : abilities.exec !== false;
          },
        },
      );
      await state.desktop.preparePlaywrightCli();
    }
    const resolved = resolveWorkspaceCwd(this.store, this.runtime.home, assistant.id, place);
    let sessionCwd = resolved.sessionCwd;
    let workspacePrompt: { cwd: string; source: "topic" | "group" | "assistant"; ownDir: string } | undefined;
    let workspaceWarning: string | undefined;
    let agentsFiles: Array<{ path: string; content: string }> = [];
    if (resolved.computer && resolved.source !== "default") {
      workspacePrompt = { cwd: resolved.bound!, source: resolved.source, ownDir: ownWorkDir };
      agentsFiles = await this.runtime.computers.agentsFiles(assistant.id, resolved.computer);
    } else if (resolved.bound && resolved.source !== "default") {
      try {
        sessionCwd = validateWorkspaceCwd(resolved.bound, this.runtime.home);
        workspacePrompt = { cwd: sessionCwd, source: resolved.source, ownDir: ownWorkDir };
        agentsFiles = loadWorkspaceAgentsFile(sessionCwd);
      } catch {
        sessionCwd = ownWorkDir;
        workspaceWarning = resolved.bound;
      }
    }
    const log = this.sessionLog(state.assistantId, place);
    // 在调用 onSessionOpen / getCustomTools 之前先从既有会话恢复真实压缩代数，并把这份 SessionManager 交给 pi.open 复用，避免同一份读两遍
    const existingManager = await log.openExistingGently(sessionCwd, () => Boolean(state.disposed)).catch((error: unknown) => unreadable(log, error));
    if (state.disposed) throw new Error(`会话已经关了：${state.key}`);
    state.compactEpoch = existingManager ? countCompactions(existingManager.getEntries()) : 0;
    const memoryProvider = this.runtime.settings.memory().provider;
    state.memoryBoundCwd = workspacePrompt && !resolved.computer ? sessionCwd : undefined;
    const openMemoryCtx = this.memoryContext(state);
    const openedBoot = await this.runtime.memory.onSessionOpen(openMemoryCtx);
    state.memoryBoot = openedBoot && (openedBoot.stablePrompt || openedBoot.initialContext)
      ? { ...openedBoot, initialInjected: false }
      : undefined;
    const writeRoots = () => [
      ...new Set([
        sessionCwd,
        ownWorkDir,
        ...this.store.jobs().filter((job) => job.assistantId === assistant.id).map((job) => localCwd(job.cwd) ?? this.store.workDirPath(job.id, job.assistantId)),
      ]),
    ];
    const customTools = buildRouterTools(this.runtime, assistant.id, place, sessionCwd, ownWorkDir, state.desktop);
    if (state.desktop) {
      if (abilities.exec !== false) {
        customTools.push(...state.desktop.tools());
        customTools.push(...browserTools(this.runtime, state.desktop, { assistantId: assistant.id, cwd: sessionCwd, ...(resolved.computer ? { bound: resolved.computer } : {}), ...(place.groupId ? { group: this.store.group(place.groupId) } : {}) }));
        customTools.push(state.desktop.appTool());
      }
    }
    const memoryTools = await this.runtime.memory.getCustomTools(openMemoryCtx);
    const existingNames = new Set([...directToolNames, ...customTools.map(tool => tool.name), ...memoryTools.map(tool => tool.name), "tool_search", READ_TOOL_OUTPUT_TOOL_NAME]);
    const pluginTools = pluginToolsForAssistant(this.runtime.plugins, assistant.id, existingNames, {
      onCard: async (payload) => { await this.addPluginCard(assistant.id, place, payload); },
      onCardError: (pluginId, message) => this.addPluginCardError(assistant.id, place, message),
      onElicitation: (payload) => this.addPluginCard(assistant.id, place, payload),
    });
    const availableToolNames = [...new Set([...directToolNames, ...customTools.map((tool) => tool.name), ...memoryTools.map((tool) => tool.name), READ_TOOL_OUTPUT_TOOL_NAME])];
    const isGroupOwner = this.isGroupOwner(place.groupId, assistant.id);
    const allowedTools = place.groupId ? availableToolNames.filter((name) => groupTool(name, assistant.primary, isGroupOwner, this.runtime.memory)) : availableToolNames;
    const tools = [
      ...customTools.filter((tool) => allowedTools.includes(tool.name)),
      ...memoryTools.filter((tool) => allowedTools.includes(tool.name)),
      ...pluginTools,
    ];
    allowedTools.push(...pluginTools.map(tool => tool.name));
    const toolSearch = pluginTools.some(tool => tool.exposure === "deferred");
    if (toolSearch) allowedTools.push("tool_search");
    await this.runtime.scriptTools.start();
    const groupId = place.groupId;
    const computers = this.runtime.computers.session(assistant.id, hobRootsOf(this.runtime, assistant.id, groupId ? this.store.group(groupId) : undefined), resolved.computer, state.desktop);
    // Hob 这边的 bash 和电脑上的命令发同一种凭据：清单、限制、作废时机一样
    const issueToolsToken = () => {
      const credential = this.runtime.scriptTools.issue({
        tools: async () => {
          const reserved = new Set(existingNames);
          const livePlugins = pluginToolsForAssistant(this.runtime.plugins, assistant.id, reserved, {
            onElicitation: (payload) => this.addPluginCard(assistant.id, place, payload),
          });
          for (const tool of livePlugins) reserved.add(tool.name);
          const commandTools = pluginCommandToolsForAssistant(this.runtime.plugins, assistant.id, reserved);
          return guardProactiveTools(this.runtime, assistant.id, place, undefined, this.runtime.plugins.hooks.guardTools(hookScope, scriptToolList(tools, !!(await boundKnowledge(this.runtime, assistant.id)).length, livePlugins, commandTools), hookCards));
        },
        onCall: (tool) => this.setActivity(state, { state: "tool", label: tool.label }),
      });
      (state.scriptRevokes ??= new Set()).add(credential.revoke);
      return credential.token;
    };
    if (computers) computers.environment = (link) => this.runtime.scriptTools.commandEnvironment(link, issueToolsToken);
    const opened = await this.runtime.pi.open({
      log,
      ...(existingManager ? { sessionManager: existingManager } : {}),
      spillDir: join(log.dir, groupId ? `${assistant.id}-spill` : "spill"),
      turnProgressFact: {},
      isSessionClosed: () => state.disposed || this.disposed,
      onBeforeCompact: async (payload) => {
        await this.runtime.memory.onBeforeCompact(this.memoryContext(state), payload);
      },
      ...compactionSummaryOptions(this.runtime),
      cwd: sessionCwd,
      ...(computers ? { computers } : {}),
      agentsFiles,
      writeGuard: {
        home: this.runtime.home,
        roots: writeRoots,
      },
      model: pick.ref,
      thinking: thinkingForPick(pick, this.runtime.models),
      memory: memoryProvider,
      systemPrompt: () => {
        const { timezone, aboutYou, locale } = this.runtime.settings.settings.general;
        const desktop = this.runtime.desktop.view();
        const currentMemory = this.runtime.settings.memory().provider;
        // 群名、成员、负责什么改了下一条消息就用新的
        const group = groupId ? this.store.group(groupId) : undefined;
        return buildSystemPrompt(this.store, assistant.id, {
          timezone,
          locale,
          aboutYou,
          memory: currentMemory,
          memoryPromptLines: this.runtime.memory.promptLines(currentMemory),
          ...(currentMemory === memoryProvider && state.memoryBoot?.stablePrompt ? { memoryBoot: state.memoryBoot.stablePrompt } : {}),
          searchEnabled: canSearch(this.runtime.home, this.runtime.settings.settings.search),
          imageEnabled: tools.some((tool) => tool.name === "generate_image"),
          desktopEnabled: desktopEnabled,
          ...(state.desktop ? { desktopFiles: `/data/files/${state.desktop.screenId}` } : {}),
          credentialsEnabled: desktopEnabled && this.runtime.plugins.hasCredentialProvider(assistant.id),
          // 和工具清单一致：有 save_2fa_secret 才讲开启两步验证怎么做
          totpSetupEnabled: tools.some((tool) => tool.name === "save_2fa_secret"),
          passkeysEnabled: desktopEnabled && passkeysAvailable(this.runtime, assistant.id),
          models: this.promptModels(assistant.id, place),
          skills: visibleSkills(this.runtime, assistant.id, group),
          thinkingChoice: this.runtime.settings.settings.models.thinkingChoice,
          abilities,
          knowledgeNames: state.knowledgeNames,
          // 「## 应用」一节和 show_app 不填参数时列的是同一批
          apps: this.runtime.apps.manageable(assistant.id),
          ...(group ? { group } : {}),
          ...(!group && place.topicId ? { topicId: place.topicId } : {}),
          ...(workspacePrompt ? { workspace: workspacePrompt } : {}),
          ...(computers ? { computers: computers.list, ...(computers.bound ? { defaultComputer: computers.bound.computer } : {}) } : {}),
          ...(workspaceWarning ? { workspaceWarning } : {}),
        });
      },
      tools: allowedTools,
      customTools: tools,
      hooks: this.runtime.plugins.hooks.extensions(hookScope, hookCards),
      toolSearch,
      stall: { milliseconds: () => this.stallMs(), onRetry: () => this.setActivity(state, { state: "thinking", label: t("模型没有响应，正在重试") }) },
      bashSpawnHook: ({ command, cwd, env }) => {
        const token = issueToolsToken();
        const binDirs = [join(engineDir(this.runtime.home), "bin"), ...this.runtime.plugins.binDirsForAssistant(assistant.id)];
        const cliEnvironment = state.desktop?.cliEnvironment();
        return { command, cwd, env: this.runtime.scriptTools.environment(proxyEnvironment(browserShellEnv(env, cliEnvironment, this.runtime.memory), this.runtime.settings.settings.general), token, binDirs) };
      },
    });
    state.toolLabels = new Map(tools.map((tool) => [tool.name, tool.label]));
    state.mcpServers = pluginToolDisplayNames(this.runtime.plugins);
    const agent = opened.session.agent;
    const prevBeforeToolCall = agent.beforeToolCall;
    agent.beforeToolCall = async (context, signal) => {
      const waiting = waitingCardTitles(context.assistantMessage);
      if (waiting) {
        (state.cardBlockedTools ??= new Set()).add(context.toolCall.id);
        const titles = waiting.length ? `「${waiting.join("」「")}」` : "";
        return {
          block: true,
          reason: `这一轮的回复里已经发出等待用户回应的卡片${titles}，所以这次「${context.toolCall.name}」调用没有执行。等用户回应后再继续。`,
          terminate: true,
        };
      }
      const reason = proactiveToolGate(this.runtime, assistant.id, place, undefined, context.toolCall.name);
      if (reason) return { block: true, reason };
      return prevBeforeToolCall?.(context, signal);
    };
    const prevFinishTurn = agent.finishTurn;
    agent.finishTurn = async (turn, signal) => {
      if (waitingCardTitles(turn.message)) {
        await prevFinishTurn?.(turn, signal);
        return { action: "end" as const };
      }
      const decision = await prevFinishTurn?.(turn, signal);
      return decision ?? undefined;
    };
    state.session = opened.session;
    state.compactionGuard = opened.compactionGuard;
    if (!state.knowledgeNames.length) refreshSystemPrompt(opened.session, opened.session.getActiveToolNames().filter((name) => name !== "search_knowledge"));
    state.manager = opened.manager;
    const existingEntries = opened.manager.getEntries();
    state.compactEpoch = countCompactions(existingEntries);
    state.knownEntryCount = existingEntries.length;
    state.knownAssistantCount = existingEntries.filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;
    if (state.memoryBoot && hasTurnsSinceLastCompaction(existingEntries)) {
      state.memoryBoot.initialInjected = true;
    }
    state.opening = undefined;
    opened.session.subscribe((event) => this.onSessionEvent(state, assistant.id, event));
    state.lastTurnEndedAt ??= this.lastTurnEndedAt(state);
    await this.compactIfIdle(state);
    this.touch(state);
  }

  private isGroupOwner(groupId: string | undefined, assistantId: string): boolean {
    if (!groupId) return false;
    const current = this.store.group(groupId);
    const host = current?.parentId ? this.store.group(current.parentId) : current;
    return host?.ownerId === assistantId;
  }

  private async refreshTools(state: RouterState): Promise<void> {
    state.knowledgeNames = (await boundKnowledge(this.runtime, state.assistantId)).map((collection) => collection.name);
    const primary = this.store.assistant(state.assistantId)?.primary === true;
    const isGroupOwner = this.isGroupOwner(state.place.groupId, state.assistantId);
    const names = state.session!.getActiveToolNames().filter((name) => name !== "search_knowledge" && (!state.place.groupId || name === "tool_search" || state.toolLabels?.has(name) || groupTool(name, primary, isGroupOwner, this.runtime.memory)));
    if (state.knowledgeNames.length) names.push("search_knowledge");
    refreshSystemPrompt(state.session!, names);
  }

  private memorySessionId(state: RouterState): string {
    if (state.place.groupId) {
      const group = this.store.group(state.place.groupId);
      return group?.parentId ? `hob:gtopic:${group.parentId}:${group.id}` : `hob:group:${state.place.groupId}`;
    }
    if (state.place.topicId) {
      return `hob:topic:${state.assistantId}:${state.place.topicId}`;
    }
    return `hob:dm:${state.assistantId}:e${state.compactEpoch}`;
  }

  private memoryContext(state: RouterState): MemoryTurnContext {
    return {
      sessionId: this.memorySessionId(state),
      place: state.place,
      role: state.place.groupId ? "group" : "router",
      assistantId: state.assistantId,
      ...(state.memoryBoundCwd ? { boundCwd: state.memoryBoundCwd } : {}),
      chatType: state.place.groupId ? "group" : "direct",
    };
  }

  private async automaticMemoryRecall(state: RouterState, query: string): Promise<string> {
    const text = await this.runtime.memory.onBeforeTurn(this.memoryContext(state), query);
    return text ? `\n\n${text}` : "";
  }

  private peekMemoryInitialContext(state: RouterState): string {
    if (!state.memoryBoot?.initialContext || state.memoryBoot.initialInjected) return "";
    return `\n\n${state.memoryBoot.initialContext}`;
  }

  private markMemoryInitialInjected(state: RouterState): void {
    if (state.memoryBoot) state.memoryBoot.initialInjected = true;
  }

  /** 结算当前单聊记忆片段并上报 turn.end（多段助手文本按换行合并，跳过静默/报错/中止/非用户事件）。 */
  private flushMemoryTurn(state: RouterState, error?: string): void {
    const turn = state.memoryTurn;
    state.memoryTurn = undefined;
    if (!turn || turn.reported || state.place.groupId) return;
    turn.reported = true;
    if (error || state.stalled || turn.aborted || turn.skip || turn.silent) return;
    const user = turn.userText?.trim();
    const reply = turn.replyParts.join("\n").trim();
    if (!user || !reply) return;
    void this.runtime.memory.onTurnEnd(this.memoryContext(state), { user, reply });
  }

  /** 压缩完成后递增 compactEpoch，通知记忆提供者失效缓存并重拉稳态 Boot（重新允许首轮注入一次动态上下文）。 */
  private scheduleMemoryCompactionRefresh(state: RouterState): Promise<void> {
    if (state.memoryBootRefresh) return state.memoryBootRefresh;
    const session = state.session;
    const entries = state.manager?.getEntries() ?? [];
    const compactions = countCompactions(entries);
    state.compactEpoch = compactions > state.compactEpoch ? compactions : state.compactEpoch + 1;
    const ctx = this.memoryContext(state);
    const task = (async () => {
      const hadStable = Boolean(state.memoryBoot?.stablePrompt);
      await this.runtime.memory.onSessionCompacted(ctx);
      const boot = await this.runtime.memory.onSessionOpen(ctx);
      // 若期间会话已关闭或重开，丢弃过期刷新结果，严禁覆盖新会话状态
      if (!session || state.session !== session) return;
      state.memoryBoot = boot && (boot.stablePrompt || boot.initialContext)
        ? { ...boot, initialInjected: false }
        : undefined;
      if (hadStable || state.memoryBoot?.stablePrompt) {
        refreshSystemPrompt(session);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (state.memoryBootRefresh === task) state.memoryBootRefresh = undefined;
      });
    state.memoryBootRefresh = task;
    return task;
  }

  private async automaticKnowledge(state: RouterState, query: string): Promise<string> {
    const ids = this.store.assistant(state.assistantId)?.knowledge ?? [];
    if ([...query.trim()].length < 4 || !ids.length || (this.runtime.settings.settings.knowledge?.embedding.source ?? "off") === "off") return "";
    this.setActivity(state, { state: "tool", label: t("正在搜索知识库") });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([
        this.runtime.knowledge.search(query, ids, { limit: 3, gate: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("知识库检索超时")), 3000); }),
      ]);
      const text = formatKnowledge(results, 2400 - [...KNOWLEDGE_INTRO].length - 1);
      return text ? `\n\n${KNOWLEDGE_INTRO}\n${text}` : "";
    } catch {
      return "";
    } finally {
      if (timer) clearTimeout(timer);
      if (state.activity?.label === t("正在搜索知识库")) this.setActivity(state, null);
    }
  }

  /** 这个助手能派、当前可用的模型（提示词里那一节）。 */
  private promptModels(assistantId: string, place?: Place): PromptModel[] {
    const found = this.store.assistant(assistantId);
    if (!found) return [];
    const assistant = assistantForPlace(this.store, found, place, this.runtime.models, this.runtime.settings.settings.models);
    const settings = this.runtime.settings.settings.models;
    const catalog = this.runtime.models;
    const def = defaultWorkRef(settings, assistant, catalog);
    return usableRefs(settings, assistant, catalog).map((ref) => {
      const entry = settings.roster.find((item) => item.ref === ref);
      return {
        name: nameOf(ref, catalog),
        ref,
        note: entry ? noteOf(entry, catalog) : "",
        thinking: jobModel({ settings, assistant, catalog, requested: { model: ref } }).model.thinking,
        levels: thinkingLevelsOf(catalog.find(ref)),
        isDefault: ref === def,
      };
    });
  }

  /** 上次用的（还没聊过就是选着的）共用模型被管理员撤掉，换成了别的：在对话里说一声。下一句回答就是新模型的了，所以只说一次。 */
  private async noteSwap(state: RouterState, picked: string, now: string): Promise<void> {
    const last = state.session!.messages.findLast((message) => message.role === "assistant");
    const was = last ? `${last.provider}/${last.model}` : picked;
    const ownKeys = ownKeysOf(this.runtime.home);
    if (was === now || (ownKeys && !isShared(was)) || this.runtime.models.find(was)) return;
    const name = was.split("/").at(-1)!, next = nameOf(now, this.runtime.models);
    await this.note(state, "info", isShared(was) ? t("「{was}」已停止提供，已改用「{now}」。", { was: name, now: next }) : t("当前账号无法使用自己的 API Key，已改用「{now}」。", { now: next }));
  }

  /** 换了对话模型或思考档：下一轮生效，不重建会话（上下文保留）。category 指定时按该后台分类选模型（如主动联系）。 */
  private async applyConversationModel(state: RouterState, category?: BackgroundModelCategory): Promise<void> {
    if (!state.session) return;
    await this.runtime.models.get();
    const assistant = assistantForPlace(this.store, this.assistant(state.assistantId), state.place, this.runtime.models, this.runtime.settings.settings.models);
    const settings = this.runtime.settings.settings.models;
    const pick = (category ? backgroundModelPick(category, settings, this.runtime.models, { assistant }) : undefined) ?? conversationPick(settings, assistant);
    const model = await this.runtime.pi.model(pick.ref);
    // 用拿到的模型本身算档：换服务商后名单缓存是空的，按缓存查会把思考档收成 off
    const thinking = fitThinking(getSupportedThinkingLevels(model), pick.thinking);
    const current = state.session.model;
    await this.noteSwap(state, pick.ref, `${model.provider}/${model.id}`);
    if (current?.provider !== model.provider || current?.id !== model.id) {
      await state.session.setModel(model);
    }
    if (state.session.thinkingLevel !== thinking) state.session.setThinkingLevel(thinking);
  }

  /**
   * 实时条目：助手消息在 message_start 就定好 id（会话条目还没落盘，它是第 assistantCount()+1 条），
   * 第一段文字到了才露面，message_end 之后等条目落盘再按条目发一次最终版。
   * 这样前端拿到的 id、时间、内容和 GET /items 推导出来的一样。
   */
  private onSessionEvent(state: RouterState, assistantId: string, event: AgentSessionEvent): void {
    if (event.type === "message_end" && event.message.role === "assistant") {
      // 这一次调模型没成（重试成功的话下一条会把这个清掉）
      const message = event.message;
      if (message.stopReason === "error" && message.errorMessage === "模型没有响应") {
        state.stalled = true;
        const assistant = this.store.assistant(state.assistantId);
        void this.note(state, "info", t("{assistant} 无响应，已停止，可重新发送", { assistant: assistant?.name ?? state.assistantId }));
      }
      const failed = message.stopReason === "error" || (message.stopReason === "aborted" && !!message.errorMessage);
      const truncated = isTinyLengthReply(message);
      const errorProviderId = state.session?.model?.provider ?? message.provider;
      const knownSecrets = errorProviderId ? this.runtime.providers.collectKnownSecrets(errorProviderId) : undefined;
      state.turnTruncated = truncated;
      state.turnError = failed
        ? sanitizeModelErrorMessage(message.errorMessage ?? "模型服务出错", {
            providerId: errorProviderId,
            knownSecrets,
          })
        : undefined;
      if (failed || truncated) {
        const sessionModel = state.session?.model;
        const ref = sessionModel ? `${sessionModel.provider}/${sessionModel.id}` : message.provider && message.model ? `${message.provider}/${message.model}` : undefined;
        state.turnErrorModel = (ref ? this.runtime.models.find(ref)?.name : undefined) ?? sessionModel?.name ?? (message.model || undefined);
      } else {
        state.turnErrorModel = undefined;
      }
    }
    // 整轮结束（包括重试）：模型一直没答成就明说一句，用户和下一轮都看得到；
    // 答成了的这一轮，手上没活的待办在这里收起（出错的那一轮留到下一轮）
    if (event.type === "agent_settled") {
      if (state.currentDelegationId) this.endDelegation(state, state.turnError ?? "目标助手处理失败或转交被中断");
      state.desktop?.endActivity();
      state.lastTurnEndedAt = Date.now();
      const failed = Boolean(state.turnError || state.turnTruncated || (state.overflowCompactionError && !state.turnLastText));
      if (state.stoppedByUser) state.turnFailure = undefined;
      else if (state.turnError) state.turnFailure = state.turnError;
      else if (state.turnTruncated) state.turnFailure = t("模型输出被截断，回复内容为空或过短。");
      else if (state.overflowCompactionError && !state.turnLastText) {
        state.turnFailure = overflowCompactionFailureText(state.overflowCompactionError, state.overflowCompactionKind);
      }
      void this.reportTurnFailure(state).catch((error) => console.error("写失败说明失败：", error));
      if (!failed) releaseIdleTodos(this.runtime, assistantId, state.place);
    }
    if (event.type === "agent_end") {
      state.turnRoutine = undefined;
      state.eventTurn = undefined;
    }
    this.progress(state);
    if (event.type === "agent_start" || (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_start")) {
      state.thinkingText = "";
      if (event.type === "agent_start") {
        // 同一次回复里，底座出错自动重试、上下文压缩完接着做，都会再开一段运行（再来一次 agent_start）：
        // 开始时间和步数沿用到 agent_settled；新的一轮从触发它的那条消息算起（见下面的 message_start）
        const startedAt = new Date().toISOString();
        state.turnStartedAt ??= startedAt;
        state.turnStepCount ??= 0;
        state.turnLastStepAt = startedAt;
        state.turnCalls = undefined;
        state.turnLastText = undefined;
        state.turnFailure = undefined;
        state.overflowCompactionError = undefined;
        state.overflowCompactionKind = undefined;
        state.turnTruncated = undefined;
        state.turnReacted = undefined;
        state.turnSilent = undefined;
        state.turnDispatched = false;
        state.turnCardTitle = undefined;
        state.checkJobSnapshots = new Map();
      }
      this.setActivity(state, { state: "thinking", label: t("正在思考…") });
    }
    if (event.type === "message_update" && (event.assistantMessageEvent.type === "thinking_delta" || event.assistantMessageEvent.type === "thinking_end")) {
      if (event.assistantMessageEvent.type === "thinking_delta") state.thinkingText = (state.thinkingText ?? "") + event.assistantMessageEvent.delta;
      // 状态行不放思考原文，只在「查看过程」里看；字没变也按节流照发，开着的过程面板靠它更新
      if (event.assistantMessageEvent.type === "thinking_end" || Date.now() - (state.activityLast ?? 0) >= 200) {
        state.turnLastStepAt = new Date().toISOString();
        this.setActivity(state, { state: "thinking", label: t("正在思考…") });
        state.activityLast = Date.now();
      }
    }
    // 工具跑完、整理上下文时不再挂着上一个工具的名字
    // 几条命令会同时跑：这一批都结束了再收回凭据，先跑完的不影响别的
    if (event.type === "turn_end") { state.scriptRevokes?.forEach((revoke) => revoke()); state.scriptRevokes?.clear(); }
    if (event.type === "turn_end" && state.activity?.state === "tool") this.setActivity(state, { state: "thinking", label: t("正在思考…") });
    if (event.type === "compaction_start") {
      this.setActivity(state, { state: "compacting", label: compactionStartActivityLabel() });
    }
    if (event.type === "compaction_end") {
      if (state.running > 0) this.setActivity(state, { state: "thinking", label: t("正在思考…") });
      else this.setActivity(state, null);

      const isIdle = Boolean(state.idleCompacting);
      const isRoutineTurn = Boolean(state.turnRoutine);
      const guardFailure = event.aborted
        ? (isIdle || state.manualCompacting) && event.reason === "manual"
          ? state.compactionGuard?.peekFailure("manual")
          : state.compactionGuard?.consumeFailure(event.reason)
        : undefined;
      const rawError = !event.aborted ? event.errorMessage : guardFailure?.message;
      if (rawError) {
        const providerId = state.session?.model?.provider;
        const knownSecrets = providerId ? this.runtime.providers.collectKnownSecrets(providerId) : undefined;
        const safeCompactionErr = sanitizeModelErrorMessage(rawError, { providerId, knownSecrets });
        if (event.reason !== "manual") console.error(`会话整理失败（${event.reason}）：${state.key} ${safeCompactionErr}`);
        if (event.reason === "overflow") {
          state.overflowCompactionError = safeCompactionErr;
          state.overflowCompactionKind = guardFailure?.kind;
        } else {
          const breakerUntil = state.compactionGuard?.snapshot().circuitOpenUntil;
          const breakerAlreadyNotified =
            guardFailure?.blockReason === "circuit_breaker" &&
            breakerUntil !== undefined &&
            state.lastBreakerNoticeUntil === breakerUntil;
          const notice = decideCompactionNotice({
            outcome: "failure",
            reason: event.reason,
            isIdle,
            ...(guardFailure ? { failure: { ...guardFailure, message: safeCompactionErr } } : {}),
            rawError: safeCompactionErr,
            breakerAlreadyNotified,
          });
          if (notice) {
            if (guardFailure?.blockReason === "circuit_breaker" && breakerUntil !== undefined) {
              state.lastBreakerNoticeUntil = breakerUntil;
            }
            void this.note(state, "info", notice).catch(() => undefined);
          }
        }
      } else if (!event.aborted) {
        state.overflowCompactionError = undefined;
        state.overflowCompactionKind = undefined;
        const details = event.result?.details as { hobCompaction?: { mode?: unknown } } | undefined;
        const mode = details?.hobCompaction?.mode === "fallback" ? "fallback" : "model";
        const notice = decideCompactionNotice({
          outcome: "success",
          mode,
          reason: event.reason,
          isIdle,
          isRoutineTurn,
          fallbackAlreadyNotified: Boolean(state.fallbackNoticeShown),
        });
        if (mode === "model") {
          state.fallbackNoticeShown = false;
        } else if (notice) {
          state.fallbackNoticeShown = true;
        }
        if (notice) {
          void this.note(state, "info", notice).catch(() => undefined);
        }
        void this.scheduleMemoryCompactionRefresh(state);
      }
    }
    // 一段运行停了先收起状态行；后面可能还有重试、接着做，这一轮到 agent_settled 才算完
    if (event.type === "agent_end" || (event.type === "message_end" && event.message.role === "assistant" && ["error", "aborted"].includes(event.message.stopReason))) this.setActivity(state, null, true);
    if (event.type === "agent_settled") this.setActivity(state, null);
    if (event.type === "message_end" && event.message.role === "assistant") state.turnAnswered = true;
    // 模型回过以后再来一条触发消息（中途插的话、排在后面的事件）：新的一轮从这条消息算起，和执行过程面板切分一轮的边界一致。
    // 还没回过的，是这一轮自己的触发消息：开始时间留在收到它、开始准备的时候
    if (event.type === "message_start" && (event.message.role === "user" || (event.message.role === "custom" && event.message.customType === EVENT_TYPE))) {
      if (state.turnAnswered || !state.turnStartedAt) {
        const at = new Date(event.message.timestamp || Date.now()).toISOString();
        state.turnStartedAt = at;
        state.turnStepCount = 0;
        state.turnLastStepAt = at;
        if (state.activity) this.setActivity(state, { state: state.activity.state, label: state.activity.label });
      }
      state.turnAnswered = false;
    }
    // 一轮结束：有副作用的调用里没办成、后来也没办成的，各留一行提示
    if (event.type === "agent_end") {
      void this.flushTurnFailures(state).catch((error) => console.error("写失败提示失败：", error));
      if (!state.place.groupId) setTimeout(() => this.syncSessionHead(assistantId, state.place), 0);
    }
    // 用户中途插话：从这条起是回用户的话（和刷新后推导的分界一致）
    if (event.type === "message_start" && event.message.role === "user") {
      if (state.turnProactive) state.turnOnOutcome?.({ error: "用户接手了这一轮", workDone: false, dispatched: false, silent: true, userInitiated: true, externalDriven: false, bypassBusy: false, delegation: false });
      state.turnProactive = false;
      state.turnProactiveSilent = false;
      state.eventTurn = undefined;
      state.turnOnOutcome = undefined;
      if (state.place.groupId) {
        this.runtime.groups?.finalizeSegmentTurn(state.place.groupId, state.assistantId);
      } else {
        const msgText = messageText(event.message.content).trim();
        const queue = state.pendingMemoryUsers;
        let matched: { promptText: string; text?: string } | undefined;
        if (queue?.length) {
          const idx = queue.findIndex((entry) => entry.promptText === msgText);
          if (idx >= 0) matched = queue.splice(idx, 1)[0];
        }
        const queuedUser = matched?.text?.trim();
        if (state.memoryTurn && !state.memoryTurn.skip && !state.memoryTurn.aborted && state.memoryTurn.replyParts.length === 0 && state.memoryTurn.userText) {
          if (queuedUser) state.memoryTurn.userText = `${state.memoryTurn.userText}\n${queuedUser}`;
        } else {
          this.flushMemoryTurn(state);
          state.memoryTurn = queuedUser ? { userText: queuedUser, replyParts: [], skip: false } : undefined;
        }
      }
    }
    if (event.type === "message_start" && event.message.role === "custom" && event.message.customType === EVENT_TYPE) {
      const details = event.message.details as EventDetails | undefined;
      if (details?.deliveryId) this.notifyCardDelivered(details.deliveryId);
      if (!state.place.groupId) {
        // 若此前刚跑完一段用户单聊回合（本事件以 followUp 紧随其后），先结算上报用户回合，避免串台或被吞
        this.flushMemoryTurn(state);
        state.eventTurn = true;
        state.memoryTurn = { replyParts: [], skip: true };
      }
      // 群可能在目标助手还忙时就交回结论。等消息实际入会话才重新打开原委派。
      const delegationId = details?.handoverTopicId ? this.runtime.delegations.resumeForTopic(details.handoverTopicId) : details?.delegationId;
      state.turnDelegation ||= Boolean(delegationId);
      state.turnWorkDone ||= details?.workDone !== false;
      state.turnUserInitiated = Boolean(details?.userInitiated);
      state.turnProactiveSilent = Boolean(details?.proactiveSilent);
      state.turnProactive = Boolean(details?.proactive);
      state.turnExternalDriven = Boolean(details?.externalDriven || details?.webhookId);
      state.turnBypassBusy = Boolean(details?.userInitiated || details?.urgent || details?.routine || details?.routineTrigger);
      state.turnHandoffChain = details?.topicHandoffChain?.length ? [...details.topicHandoffChain] : undefined;
      state.turnRoutine = details?.routineTrigger;
      if (delegationId && delegationId !== state.currentDelegationId) this.beginDelegation(state, delegationId);
    }
    if (event.type === "turn_end" && event.message.role === "assistant" && state.currentDelegationId) {
      const text = messageText(event.message.content);
      if (text) state.delegationReply?.push(text);
      // 出错的先不算：底座会自己重试，重试也没成的到 agent_settled 再收
      const failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
      if (!failed && (!event.toolResults.length || event.toolResults.every((tool) => state.terminatingTools?.has(tool.toolCallId)))) this.endDelegation(state);
    }
    if (event.type === "tool_execution_start") {
      state.turnStepCount = (state.turnStepCount ?? 0) + 1;
      state.turnLastStepAt = new Date().toISOString();
      if (state.activity) this.setActivity(state, { state: state.activity.state, label: state.activity.label });
      const subject = state.toolLabels?.has(event.toolName) ? callSubject(event.toolName, event.args, this.runtime.memory) : undefined;
      if (subject) (state.callSubjects ??= new Map()).set(event.toolCallId, subject);
      return;
    }
    if (event.type === "tool_execution_end") {
      const blockedByCard = Boolean(state.cardBlockedTools?.delete(event.toolCallId));
      // 有副作用的调用：失败了先记着，后面同一个对象成功了就划掉；被等用户卡片拦下的调用不算工具执行失败
      const subject = state.callSubjects?.get(event.toolCallId);
      if (subject) {
        state.callSubjects!.delete(event.toolCallId);
        const label = state.toolLabels!.get(event.toolName)!;
        if (event.isError && !blockedByCard) (state.turnCalls ??= new Map()).set(subject, label);
        else if (!event.isError) state.turnCalls?.delete(subject);
      }
      const toolFailed = event.isError || Boolean((event.result as { isError?: boolean } | undefined)?.isError);
      const terminated = Boolean((event.result as { terminate?: boolean } | undefined)?.terminate);
      if (event.toolName === "react" && !toolFailed) state.turnReacted = true;
      if (!toolFailed && (DISPATCH_TOOLS.has(event.toolName) || (APPROVAL_TOOLS.has(event.toolName) && terminated))) {
        state.turnDispatched = true;
      }
      if (state.currentDelegationId && terminated) state.terminatingTools?.add(event.toolCallId);
      return;
    }
    if (event.type === "message_start" && event.message.role === "assistant") {
      // 群会话的条目 id 和时间线由 GroupManager 管，这里只把文字转过去
      if (state.place.groupId) return;
      state.streaming = { itemId: `a-${this.assistantCount(assistantId, state.place) + 1}`, shown: false, redactor: createStreamRedactor() };
      return;
    }
    if (event.type === "message_update" && (event.assistantMessageEvent.type === "toolcall_start" || event.assistantMessageEvent.type === "toolcall_delta" || event.assistantMessageEvent.type === "toolcall_end")) {
      const update = event.assistantMessageEvent;
      const part = update.partial.content[update.contentIndex];
      if (part?.type === "toolCall") {
        if (update.type === "toolcall_start") state.activityJson = "";
        if (update.type === "toolcall_delta") state.activityJson = (state.activityJson ?? "") + update.delta;
        if (update.type !== "toolcall_delta" || Date.now() - (state.activityLast ?? 0) >= 200) {
          const args = Object.keys(part.arguments).length ? part.arguments : parseStreamingJson(state.activityJson);
          this.setActivity(state, { state: "tool", label: activityLabel(part.name, args, (id) => this.store.assistant(id)?.name, this.runtime.memory, state.mcpServers) });
          state.activityLast = Date.now();
        }
      }
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      if (state.turnProactiveSilent) return;
      this.setActivity(state, null, true);
      if (state.place.groupId) {
        this.runtime.groups?.delta(state.place.groupId, state.assistantId, event.assistantMessageEvent.delta);
        return;
      }
      state.streaming ??= { itemId: `a-${this.assistantCount(assistantId, state.place) + 1}`, shown: false, redactor: createStreamRedactor() };
      const streaming = state.streaming;
      let delta = streaming.redactor.push(event.assistantMessageEvent.delta);
      if (!delta) return;
      if (!streaming.shown) {
        // 开头几个字还可能是 NO_REPLY：先攒着，确定不是再连同攒的一起推
        streaming.text = (streaming.text ?? "") + delta;
        if (mayBeNoReply(streaming.text)) return;
        delta = streaming.text;
        streaming.shown = true;
        this.emitItem(assistantId, {
          kind: "assistant",
          id: streaming.itemId,
          at: new Date().toISOString(),
          text: "",
          streaming: true,
          ...(this.tailLead(assistantId, state.place) ? { lead: true } : {}),
        }, state.place);
      }
      this.emitDelta(assistantId, streaming.itemId, delta, state.place);
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const rawText = state.turnProactiveSilent || errorEcho(event.message) ? "" : messageText(event.message.content).trim();
      const text = redactWebhookSecrets(rawText);
      // 推送正文用用户看得到的文字：NO_REPLY 这个词不出现；以它收尾的一轮整轮不出声；正文里的卡片换成它的文字
      if (text) {
        state.turnSilent = saysNoReply(text);
        const shown = stripNoReply(text);
        if (shown && !state.turnSilent) state.turnLastText = replyPlainText(shown);
      }
      if (!state.place.groupId && state.memoryTurn && !state.memoryTurn.skip) {
        if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
          state.memoryTurn.aborted = true;
        } else {
          // 自动重试成功后复位之前的临时错误标记（与上方 state.turnError 清零语义一致）
          state.memoryTurn.aborted = false;
          if (text) {
            const silent = saysNoReply(text);
            state.memoryTurn.silent = silent;
            const shown = stripNoReply(text);
            if (shown && !silent) state.memoryTurn.replyParts.push(replyPlainText(shown));
          }
        }
      }
      if (state.place.groupId) {
        // 这一段里有要用户操作的卡片：这一轮算交出去了（收尾不推「做完了」，卡片自己推「等待你的操作」）
        if (this.runtime.groups?.settle(state.place.groupId, state.assistantId, text, event.message.stopReason)) state.turnDispatched = true;
        return;
      }
      const streaming = state.streaming;
      if (streaming?.shown) {
        const tail = streaming.redactor.flush();
        if (tail) this.emitDelta(assistantId, streaming.itemId, tail, state.place);
      }
      state.streaming = undefined;
      // NO_REPLY 这个词永远不显示：去掉之后什么都不剩，就当作这一段没说；事件那一轮回了 NO_REPLY 的这一段整段收起
      const clean = state.eventTurn && saysNoReply(text) ? "" : stripNoReply(text);
      if (!clean) {
        if (streaming?.shown) this.emitItem(assistantId, { kind: "assistant", id: streaming.itemId, at: new Date().toISOString(), text: "" }, state.place);
        if (!state.place.groupId) setTimeout(() => this.syncSessionHead(assistantId, state.place), 0);
        return;
      }
      // 正文里写的卡片：有坏到用户看得出来的，先按「还在写」的样子占着位，后台让助手只重写这几张，写好原地换上再落定
      const stopReason = event.message.stopReason;
      const itemId = streaming?.itemId ?? `a-${this.assistantCount(assistantId, state.place)}`;
      const replyTo = state.place.groupId ? undefined : this.replyTo(assistantId, state.place);
      if (replyTo) this.runtime.channels.outbox.pin(nodeOf(assistantId, state.place, this.store), itemId, replyTo);
      const held = degradedCards(clean, stopReason);
      if (!held.length) {
        this.settleReplyCards(state, assistantId, itemId, clean, stopReason);
        return;
      }
      // 占位的卡片里有要用户操作的：这一轮已经交给用户了，收尾不推「做完了」
      const heldCards = parseReply(clean).segments.filter((segment) => segment.type === "card").filter((_, index) => held.includes(index));
      if (heldCards.some((segment) => segment.type === "card" && cardIsInteractive(segment.card))) state.turnDispatched = true;
      setTimeout(() => this.emitSettledAssistant(assistantId, clean, itemId, state.place, held), 0);
      void repairCards(this.runtime, assistantId, clean, held, state.place)
        .catch(() => null)
        .then((fixed) => {
          if (state.disposed || this.disposed) return;
          this.settleReplyCards(state, assistantId, itemId, fixed ?? clean, fixed ? "stop" : stopReason, clean);
        });
    }
  }

  /**
   * 一段回复里的卡片落定：要用户操作的建记录，写法问题记给模型下一轮看，记录 id 追加在会话里和这条回复对上。
   * original 是重写卡片之前的原文：换过就把新正文一起记进条目更新，刷新后看到的也是修好的。
   */
  private settleReplyCards(state: RouterState, assistantId: string, itemId: string, text: string, stopReason: string | undefined, original?: string): void {
    // 正文里写的卡片：要用户操作的那几张建记录，写法问题记给模型下一轮看；记录 id 追加在会话里，和这条回复对上
    const parsed = parseReply(text);
    const interactiveIds: string[] = [];
    let skippedDueToStop = false;
    let cardIndex = 0;
    const issues = [...parsed.issues];
    const cards = parsed.segments.flatMap((s) => {
      if (s.type !== "card") return [];
      const index = cardIndex;
      cardIndex += 1;
      if (!cardNeedsRecord(s.card)) return [null];
      if (!cardSegmentCanActivate(s, stopReason)) {
        if (isAbnormalStopReason(stopReason)) skippedDueToStop = true;
        return [null];
      }
      const recorded = this.recordInlineCard(assistantId, state.place, s.card, { itemId, cardIndex: index, digest: s.digest });
      if (!recorded.ok) {
        issues.push({ severity: "error", code: "card_invalid", message: `卡片「${cardTitle(s.card) || "未命名"}」未通过校验，已按只读显示：${recorded.error}` });
        return [null];
      }
      if (cardIsInteractive(s.card)) interactiveIds.push(recorded.id);
      return [recorded.id];
    });
    if (skippedDueToStop) {
      const stopIssue = inlineCardStopIssue(stopReason);
      if (stopIssue) issues.push(stopIssue);
    }
    this.noteCardIssues(state, issues);
    // 这一段里有要用户操作的卡片：这一轮算交出去了（收尾不推「做完了」，卡片自己推「等待你的操作」）
    if (interactiveIds.length) {
      state.turnDispatched = true;
      for (const id of interactiveIds) {
        const record = this.store.card(id);
        if (record) pushInteractiveCard({ push: this.runtime.push, store: this.store }, { assistantId, cardId: id, place: state.place, title: cardTitle(record.card) });
      }
    }
    // pi 在 message_end 之后才把消息写进会话，等一拍再追加卡片记录的对应关系（要排在消息后面）并按条目发，内容和 id 才和刷新后一致
    setTimeout(() => {
      const rewritten = original !== undefined && text !== original;
      if ((cards.some((id) => id !== null) || rewritten) && state.manager) {
        state.manager.appendCustomEntry(ITEM_UPDATE_TYPE, { id: itemId, cards, ...(rewritten ? { text } : {}) });
        this.itemCache.delete(state.key);
      }
      this.emitSettledAssistant(assistantId, text, itemId, state.place);
    }, 0);
  }

  /** 一条系统提示：单聊进对话，群会话进群的时间线（发言人是这个成员）。 */
  private async note(state: RouterState, icon: NoteIcon, text: string, detail?: string): Promise<void> {
    if (state.place.groupId) {
      this.runtime.groups?.note(state.place.groupId, state.assistantId, text, icon, detail);
      return;
    }
    await this.addItem(state.assistantId, { kind: "note", icon, text, ...(detail ? { detail } : {}) }, state.place);
  }

  /**
   * 这一轮里有副作用、又没办成的调用：一个工具一行（同一个对象失败多次也只留一行）。
   * 工具报错的原文是写给模型的（怎么改、下一步做什么），不给用户看；原因由助手在回复里说。
   */
  private async flushTurnFailures(state: RouterState): Promise<void> {
    const calls = state.turnCalls;
    state.turnCalls = undefined;
    if (!calls?.size) return;
    for (const label of calls.values()) await this.note(state, "info", t("「{tool}」执行失败", { tool: label }));
  }

  private emitSettledAssistant(assistantId: string, text: string, expectedId?: string, place?: Place, holdCards?: number[]): void {
    const list = this.tailCache(assistantId, place).items.filter((item) => item.kind === "assistant");
    const item = list.find((entry) => entry.id === expectedId) ?? list.filter((entry) => entry.text === text).pop();
    if (item) this.emitItem(assistantId, holdCards?.length && item.kind === "assistant" ? { ...item, holdCards } : item, place);
    this.syncSessionHead(assistantId, place);
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state) this.touch(state);
  }

  private assistantCount(assistantId: string, place?: Place): number {
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state?.manager) return this.getKnownAssistantCount(state);
    return this.ensureSessionHead(assistantId, place, true).assistantCount ?? 0;
  }

  /** keepTurn：这一轮还没结束（比如助手中途先回了一段话），只收起状态行，不清这一轮的开始时间和步数。 */
  private setActivity(state: RouterState, activity: RouterActivity | null, keepTurn = false): void {
    if (!activity) {
      if (!keepTurn) {
        state.turnStartedAt = undefined;
        state.turnStepCount = undefined;
        state.turnLastStepAt = undefined;
        state.turnAnswered = undefined;
      }
      if (!state.activity) return;
      state.activity = null;
      if (state.place.groupId) this.bus.emit({ type: "group-activity", groupId: state.place.groupId, speaker: state.assistantId, activity: null });
      else this.bus.emit({ type: "router-activity", assistantId: state.assistantId, ...(state.place.topicId ? { topicId: state.place.topicId } : {}), activity: null });
      return;
    }
    const now = new Date().toISOString();
    if (!state.turnStartedAt) state.turnStartedAt = now;
    if (activity.state === "tool" || state.activity?.state !== activity.state || state.activity?.label !== activity.label) {
      state.turnLastStepAt = now;
    }
    const step = Math.max(1, state.turnStepCount ?? 0);
    const enriched: RouterActivity = {
      state: activity.state,
      label: activity.label,
      startedAt: state.turnStartedAt,
      step,
      lastStepAt: state.turnLastStepAt ?? state.turnStartedAt,
    };
    if (
      state.activity?.state === enriched.state &&
      state.activity?.label === enriched.label &&
      state.activity?.step === enriched.step &&
      state.activity?.startedAt === enriched.startedAt &&
      (enriched.state !== "thinking" || state.activity?.lastStepAt === enriched.lastStepAt)
    ) return;
    state.activity = enriched;
    if (state.place.groupId) this.bus.emit({ type: "group-activity", groupId: state.place.groupId, speaker: state.assistantId, activity: enriched });
    else this.bus.emit({ type: "router-activity", assistantId: state.assistantId, ...(state.place.topicId ? { topicId: state.place.topicId } : {}), activity: enriched });
  }

  /** 一轮开始了：清掉上一轮的“已停”标记和没报完的失败，起看门狗。 */
  private armStall(state: RouterState): void {
    state.stalled = false;
    state.stoppedByUser = undefined;
    state.turnError = undefined;
    state.turnErrorModel = undefined;
    state.overflowCompactionError = undefined;
    state.turnTruncated = undefined;
    if (state.running === 1 && !state.session?.isStreaming) this.setActivity(state, { state: "thinking", label: t("正在思考…") });
    this.progress(state);
  }

  /** 这一轮还有动静：重置看门狗。没有事件就说明模型憋住了。 */
  /** 看门狗中断以后，等会话停下来的时间；过了还停不下就丢掉这份会话。测试里调短。 */
  stallReleaseMs = 10_000;

  private stallMs(): number {
    return this.stallOverrideMs ?? this.runtime.settings.settings.work.routerStallMinutes * 60_000;
  }

  private progress(state: RouterState): void {
    state.lastEventAt = Date.now();
    if (state.stallTimer) clearTimeout(state.stallTimer);
    state.stallTimer = undefined;
    // 模型请求和工具调用各自有时限；这里只照看尚未进入会话的准备过程。
    if (state.session?.isStreaming) return;
    state.stallTimer = setTimeout(() => void this.onStall(state), this.stallMs());
    state.stallTimer.unref?.();
  }

  private clearStall(state: RouterState): void {
    if (state.stallTimer) clearTimeout(state.stallTimer);
    state.stallTimer = undefined;
  }

  /** 一轮里长时间没有事件（模型憋着不出字）：停下这一轮，并明说可以再发一次。 */
  private async onStall(state: RouterState): Promise<void> {
    state.stallTimer = undefined;
    if (Date.now() - state.lastEventAt < this.stallMs()) {
      this.progress(state);
      return;
    }
    if (state.running === 0 && !state.session?.isStreaming) return;
    state.stalled = true;
    this.setActivity(state, null);
    // 不 await：模型的那次请求可能收不了尾，但这行提示必须先出来
    const stopping = this.abortOrForget(state);
    const assistant = this.store.assistant(state.assistantId);
    await this.note(state, "info", t("{assistant} 无响应，已停止，可重新发送", { assistant: assistant?.name ?? state.assistantId }));
    await stopping;
  }

  /** 空闲 30 分钟释放 Router 内存，下次用再打开会话。 */
  private touch(state: RouterState): void {
    if (!state.session) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (!state.session || state.session.isStreaming || state.session.isCompacting || state.compactionPromise) {
        this.touch(state);
        return;
      }
      this.close(state);
    }, 30 * 60 * 1000);
    state.idleTimer.unref?.();
  }

  private close(state: RouterState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
    state.scriptRevokes?.forEach((revoke) => revoke());
    state.scriptRevokes?.clear();
    state.session?.dispose();
    const desktop = state.desktop;
    state.desktop = undefined;
    state.session = undefined;
    state.compactionGuard = undefined;
    state.manager = undefined;
    state.memoryBoot = undefined;
    state.memoryBoundCwd = undefined;
    state.memoryBootRefresh = undefined;
    state.memoryTurn = undefined;
    state.pendingMemoryUsers = undefined;
    state.knownEntryCount = undefined;
    state.knownAssistantCount = undefined;
    this.itemCache.delete(state.key);
    const disposed = desktop ? desktop.dispose().catch((error) => console.error("关闭桌面会话失败：", error)) : Promise.resolve();
    if (!state.disposed && !this.disposed) {
      void disposed.then(() => this.cleanupSessionEphemeralScreens(state.key, state.assistantId));
    }
  }

  private async cleanupSessionEphemeralScreens(key: string, assistantId: string): Promise<void> {
    const live = this.routers.get(key);
    if (this.disposed || live?.disposed || live?.session || live?.opening || live?.desktop) return;
    const screens = this.runtime.desktopScreens.listForAssistant(assistantId).filter(
      (meta) => meta.kind === "ephemeral" && meta.owner?.kind === "session" && meta.owner.sessionKey === key,
    );
    if (!screens.length) return;
    const pendingLoginScreens = new Set<string>();
    for (const approval of this.runtime.store.pendingApprovals()) {
      if (approval.status !== "pending" || (!approval.login && !approval.browserHandoff) || approval.source !== "router") continue;
      if (approval.assistantId !== assistantId) continue;
      if (sessionKey(approval.assistantId, placeOf(approval)) !== key) continue;
      pendingLoginScreens.add(approval.browserHandoff?.screenId ?? approval.login?.screenId ?? this.runtime.desktopScreens.primaryScreenId(approval.assistantId));
    }
    for (const meta of screens) {
      if (pendingLoginScreens.has(meta.id)) continue;
      await this.runtime.desktopScreens.deleteScreen(meta.id, { allowStopEphemeralApps: true }).catch((error) => {
        console.error(`清理会话临时云桌面屏幕失败（${meta.id}）：`, error instanceof Error ? error.message : String(error));
      });
    }
  }

  /**
   * 记忆提供者或能派的模型换了：空闲的 Router 立刻释放，下一轮从 router.jsonl 重新打开
   * （上下文还在，插件和 start_job 的模型说明按新设置来）；正在回复的等这一轮跑完再释放。
   */
  releaseSessions(assistantIds?: readonly string[]): void {
    const targets = assistantIds ? new Set(assistantIds) : undefined;
    for (const state of this.routers.values()) {
      if (targets && !targets.has(state.assistantId)) continue;
      state.releaseAfterTurn = true;
      this.maybeRelease(state);
    }
  }

  releaseSession(assistantId: string, place?: Place): void {
    const state = this.routers.get(sessionKey(assistantId, place));
    if (!state) return;
    state.releaseAfterTurn = true;
    this.maybeRelease(state);
  }

  releaseGroupMemberSessions(assistantId: string, groupIds: string[]): void {
    for (const groupId of groupIds) this.releaseSession(assistantId, { groupId });
  }

  /** 助手没了（归档）：关掉它的会话（含它所在的群会话和话题会话），内存里也不留 —— 它的目录随后会被移进归档。 */
  forget(assistantId: string): void {
    for (const key of [...this.itemCache.keys()]) {
      if (key === assistantId || key.startsWith(`${assistantId}@`)) this.itemCache.delete(key);
    }
    for (const key of [...this.recentCache.keys()]) {
      if (key === assistantId || key.startsWith(`${assistantId}@`)) this.recentCache.delete(key);
    }
    for (const key of [...this.idleChecked.keys()]) {
      if (key === assistantId || key.startsWith(`${assistantId}@`)) this.idleChecked.delete(key);
    }
    this.suggestions.delete(assistantId);
    for (const topic of this.store.assistantTopics(assistantId)) {
      this.suggestions.delete(`topic:${topic.id}`);
    }
    this.saveSuggestions();
    for (const [key, state] of [...this.routers]) {
      if (state.assistantId !== assistantId) continue;
      this.close(state);
      this.routers.delete(key);
    }
  }

  /** 关掉一个会话（助手被移出群或回滚新建话题时用）。 */
  forgetSession(assistantId: string, place?: Place): void {
    const key = sessionKey(assistantId, place);
    this.itemCache.delete(key);
    this.recentCache.delete(key);
    this.idleChecked.delete(key);
    this.suggestions.delete(this.suggestionKey(assistantId, place));
    this.saveSuggestions();
    const state = this.routers.get(key);
    if (!state) return;
    this.close(state);
    this.routers.delete(key);
  }

  /** 群归档了：关掉这个群里所有成员的会话。 */
  forgetGroup(groupId: string): void {
    for (const [key, state] of [...this.routers]) {
      if (state.place.groupId !== groupId) continue;
      this.close(state);
      this.routers.delete(key);
    }
  }

  private maybeRelease(state: RouterState): void {
    if (!state.releaseAfterTurn) return;
    if (
      state.opening ||
      state.running > 0 ||
      state.pendingEvents?.length ||
      state.session?.isStreaming ||
      state.session?.isCompacting ||
      state.compactionPromise
    ) return;
    state.releaseAfterTurn = false;
    this.close(state);
  }

  private lastAssistantEntry(state: RouterState): SessionEntry | undefined {
    return state.manager?.getEntries().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  }

  private lastTurnEndedAt(state: RouterState): number | undefined {
    const timestamp = this.lastAssistantEntry(state)?.timestamp;
    if (!timestamp) return undefined;
    const endedAt = Date.parse(timestamp);
    return Number.isFinite(endedAt) ? endedAt : undefined;
  }

  private hasIdleWorkFor(assistantId: string, place?: Place): boolean {
    const normalized = placeOf(place);
    if (this.runtime.jobs?.hasActiveForPlace(assistantId, normalized)) return true;
    const topicId = normalized.topicId || undefined;
    if (!normalized.groupId && this.store.delegations().some((record) => !record.fromGroupId && record.from === assistantId && (record.fromTopicId || undefined) === topicId && !record.reportedAt && (record.status === "running" || record.status === "waiting"))) return true;
    return this.store.pendingApprovals().some((approval) => approval.status === "pending" && samePlace(placeOf(approval), normalized) && (normalized.groupId !== undefined || approval.assistantId === assistantId));
  }

  private hasIdleWork(state: RouterState): boolean {
    return this.hasIdleWorkFor(state.assistantId, state.place);
  }

  private alreadyCompactedAfterLastTurn(state: RouterState): boolean {
    const assistant = this.lastAssistantEntry(state);
    if (!assistant) return false;
    const assistantAt = Date.parse(assistant.timestamp);
    if (!Number.isFinite(assistantAt)) return false;
    const compaction = state.manager?.getEntries().findLast((entry) => entry.type === "compaction");
    return !!compaction && Date.parse(compaction.timestamp) >= assistantAt;
  }

  private currentModelRef(state: RouterState): string | undefined {
    const model = state.session?.model;
    return model ? `${model.provider}/${model.id}` : undefined;
  }

  private lastCompactionFailure(state: RouterState): { turnAt?: number; model?: string } | undefined {
    const entry = state.manager?.getEntries().findLast(
      (item) => item.type === "custom" && item.customType === COMPACTION_FAILED_TYPE,
    );
    if (!entry || entry.type !== "custom" || !entry.data || typeof entry.data !== "object") return undefined;
    const data = entry.data as { turnAt?: unknown; model?: unknown };
    return {
      ...(typeof data.turnAt === "number" && Number.isFinite(data.turnAt) ? { turnAt: data.turnAt } : {}),
      ...(typeof data.model === "string" ? { model: data.model } : {}),
    };
  }

  private alreadyFailedIdleCompaction(state: RouterState, endedAt: number): boolean {
    const model = this.currentModelRef(state);
    const inMemory = state.compactionFailed;
    if (inMemory && inMemory.turnAt === endedAt && (!inMemory.model || !model || inMemory.model === model)) {
      return true;
    }
    const persisted = this.lastCompactionFailure(state);
    return Boolean(persisted && persisted.turnAt === endedAt && (!persisted.model || !model || persisted.model === model));
  }

  /** 按同一套压缩阈值策略计算某个会话当前对话模型的触发门槛（用于空闲扫描）。 */
  private async idleCompactionThresholdFor(assistantId: string, place?: Place): Promise<number | undefined> {
    try {
      const base = this.store.assistant(assistantId);
      if (!base) return undefined;
      const assistant = assistantForPlace(this.store, base, place ?? {}, this.runtime.models, this.runtime.settings.settings.models);
      const pick = conversationPick(this.runtime.settings.settings.models, assistant);
      const model = await this.runtime.pi.model(pick.ref);
      return computeCompactionThreshold({ contextWindow: model.contextWindow, maxTokens: model.maxTokens });
    } catch {
      return undefined;
    }
  }

  private canCompactIdle(state: RouterState, now: number): boolean {
    // 基础压缩不做闲置整理：只有智能压缩才在会话闲置时主动整理
    if (compactionModeOf(this.runtime.settings.settings.models) === "basic") return false;
    if (!state.session || state.running > 0 || state.session.isStreaming || state.session.isCompacting || state.compactionPromise) return false;
    const endedAt = state.lastTurnEndedAt ?? this.lastTurnEndedAt(state);
    if (
      endedAt === undefined ||
      now - endedAt < IDLE_COMPACTION_IDLE_MS ||
      state.compactedTurnAt === endedAt ||
      this.hasIdleWork(state) ||
      this.alreadyCompactedAfterLastTurn(state) ||
      this.alreadyFailedIdleCompaction(state, endedAt)
    ) {
      return false;
    }
    const usage = state.session.getContextUsage();
    const tokens = usage?.tokens;
    if (tokens === null || tokens === undefined) return false;
    const model = state.session.model;
    const contextWindow = usage?.contextWindow || model?.contextWindow || 0;
    if (!(contextWindow > 0)) return false;
    const maxTokens = model && model.contextWindow === contextWindow ? model.maxTokens : undefined;
    return shouldTriggerCompaction(tokens, { contextWindow, maxTokens });
  }

  private async compactIfIdle(state: RouterState, now = Date.now()): Promise<void> {
    if (!this.canCompactIdle(state, now)) return;
    const session = state.session!;
    const endedAt = state.lastTurnEndedAt ?? this.lastTurnEndedAt(state);
    const modelRef = this.currentModelRef(state);
    let ran = false;
    const run = (async () => {
      ran = true;
      state.idleCompacting = true;
      try {
        const compactionsBefore = countCompactions(state.manager?.getEntries() ?? []);
        const epochBefore = state.compactEpoch;
        await session.compact();
        if (endedAt !== undefined) state.compactedTurnAt = endedAt;
        state.compactionFailed = undefined;
        const compactionsAfter = countCompactions(state.manager?.getEntries() ?? []);
        // 仅当会话里实际新增了 compaction 条目时才推进代数并刷新记忆 Boot，避免中止时虚增 compactEpoch
        if (compactionsAfter > compactionsBefore) {
          if (state.compactEpoch === epochBefore) {
            await this.scheduleMemoryCompactionRefresh(state);
          } else if (state.memoryBootRefresh) {
            await state.memoryBootRefresh;
          }
        }
      } catch (error) {
        const guardFailure = state.compactionGuard?.consumeFailure("manual");
        const message = guardFailure?.message ?? (error instanceof Error ? error.message : String(error));
        const aborted =
          state.disposed ||
          !state.session ||
          state.session !== session ||
          (!guardFailure && /aborted|cancelled/i.test(message));
        if (!aborted && endedAt !== undefined) {
          state.compactionFailed = { turnAt: endedAt, ...(modelRef ? { model: modelRef } : {}), reason: message };
          state.manager?.appendCustomEntry(COMPACTION_FAILED_TYPE, {
            turnAt: endedAt,
            ...(modelRef ? { model: modelRef } : {}),
            reason: message,
            at: new Date().toISOString(),
          });
        }
        console.error(`闲置会话整理失败：${state.key}`, guardFailure ? new Error(message) : error);
      } finally {
        state.idleCompacting = false;
      }
    })();
    state.compactionPromise = run;
    try {
      await run;
    } finally {
      if (state.compactionPromise === run) state.compactionPromise = undefined;
      this.maybeRelease(state);
      if (ran) this.touch(state);
    }
  }

  /** 并发保护：正在跑、流式输出、排队或已经在压缩时不接受手动压缩。 */
  private manualCompactionBusyReason(state: RouterState): string | undefined {
    if (state.session?.isCompacting || state.compactionPromise || state.idleCompacting || state.manualCompacting || state.activity?.state === "compacting") {
      return t("上下文正在压缩中，请稍候。");
    }
    if (state.running > 0 || state.session?.isStreaming || state.pendingEvents?.length) {
      return t("会话正在运行或排队，请等这一轮结束后再压缩上下文。");
    }
    return undefined;
  }

  /** 主动压缩失败时给用户看的理由：优先结构化失败分类，否则保留受控的上游错误摘要。 */
  private manualCompactionErrorText(raw: string, failure?: CompactionFailureInfo): string {
    if (failure?.kind === "structural_no_op") return t("当前没有可压缩的较早对话。");
    if (failure?.kind === "timeout") return t("压缩上下文超时未能完成，原对话内容已保留。");
    if (failure?.kind === "anti_growth") return t("压缩上下文后未能缩减内容，原对话内容已保留。");
    if (failure?.kind === "fallback_failed") return t("压缩上下文未能完成，原对话内容已保留。");
    if (failure?.kind === "session_closed") return t("会话已关闭，压缩已取消，原对话内容已保留。");
    if (failure?.kind === "user_aborted") return t("压缩已取消，原对话内容已保留。");
    if (/nothing to compact|nothing compressible|session too small|already compacted/i.test(raw)) {
      return t("当前没有可压缩的较早对话。");
    }
    if (/compaction cancelled|compaction aborted|user aborted|session closed|\bcancelled\b/i.test(raw)) {
      return t("压缩已取消，原对话内容已保留。");
    }
    return t("压缩上下文未能完成（{error}），原对话内容已保留。", { error: briefCompactionError(raw) });
  }

  /**
   * 用户主动触发一次上下文压缩（复用 session.compact() 的 manual 路径）。
   * 正在运行 / 流式输出 / 已有压缩进行时拒绝；成功后走与自动整理相同的记录与记忆刷新。
   */
  async compactManual(
    assistantId: string,
    place?: Place,
  ): Promise<
    | { ok: true; status: 200; compacted: boolean; contextPercent?: number; message?: string }
    | { ok: false; status: 409 | 422; error: string }
  > {
    const target = placeOf(place);
    this.assistant(assistantId);
    if (target.topicId) {
      const topic = assertAssistantTopic(this.store, assistantId, target.topicId);
      if (topic.closedAt) throw new TopicError(t("话题已关闭，无法压缩上下文。"), 400);
    }
    const state = await this.ensure(assistantId, target);
    const session = state.session;
    if (!session) return { ok: false, status: 422, error: t("会话未打开，无法压缩上下文。") };
    const busy = this.manualCompactionBusyReason(state);
    if (busy) return { ok: false, status: 409, error: busy };

    state.manualCompacting = true;
    const run = Promise.resolve().then(async (): Promise<
      | { ok: true; status: 200; compacted: boolean; contextPercent?: number; message?: string }
      | { ok: false; status: 422; error: string }
    > => {
      const compactionsBefore = countCompactions(state.manager?.getEntries() ?? []);
      const epochBefore = state.compactEpoch;
      try {
        await session.compact();
        const compactionsAfter = countCompactions(state.manager?.getEntries() ?? []);
        const compacted = compactionsAfter > compactionsBefore;
        if (compacted) {
          state.compactionFailed = undefined;
          // 只有实际写入新的 compaction 条目才推进代数并刷新记忆 Boot，避免空操作虚增代数。
          if (state.compactEpoch === epochBefore) {
            await this.scheduleMemoryCompactionRefresh(state);
          } else if (state.memoryBootRefresh) {
            await state.memoryBootRefresh;
          }
        }
        const contextPercent = contextPercentOf((state.session ?? session).getContextUsage());
        return {
          ok: true,
          status: 200,
          compacted,
          ...(contextPercent !== undefined ? { contextPercent } : {}),
          ...(compacted ? {} : { message: t("当前没有可压缩的较早对话。") }),
        };
      } catch (error) {
        const guardFailure = state.compactionGuard?.consumeFailure("manual");
        const raw = guardFailure?.message ?? (error instanceof Error ? error.message : String(error));
        const providerId = session.model?.provider;
        const knownSecrets = providerId ? this.runtime.providers.collectKnownSecrets(providerId) : undefined;
        const safe = sanitizeModelErrorMessage(raw, { providerId, knownSecrets });
        return { ok: false, status: 422, error: this.manualCompactionErrorText(safe, guardFailure) };
      } finally {
        state.manualCompacting = false;
      }
    });
    const wait = run.then(() => undefined);
    state.compactionPromise = wait;
    try {
      return await run;
    } finally {
      if (state.compactionPromise === wait) state.compactionPromise = undefined;
      state.manualCompacting = false;
      this.touch(state);
    }
  }

  /**
   * 定时检查所有未关闭的会话。会话空闲 30 分钟就从内存里放掉了，闲置满 6 小时的几乎都不在内存里：
   * 先从会话末尾确认最后一次模型调用过线且未刚压缩，真正需要压缩时才打开，压完立即关闭释放。
   * 一个一个来：整理要调一次模型，不同时压好几个。
   */
  async compactIdleSessions(now = Date.now()): Promise<void> {
    // 基础压缩不做闲置整理，也不用扫会话找要整理的
    if (compactionModeOf(this.runtime.settings.settings.models) === "basic") return;
    const sessions: { assistantId: string; place?: Place }[] = [
      ...this.store.assistants().flatMap((assistant) => [
        { assistantId: assistant.id },
        ...this.store
          .assistantTopics(assistant.id)
          .filter((topic) => !topic.closedAt)
          .map((topic) => ({ assistantId: assistant.id, place: { topicId: topic.id } })),
      ]),
      ...this.store
        .groups()
        .filter((group) => !group.closedAt)
        .flatMap((group) => group.members.map((assistantId) => ({ assistantId, place: { groupId: group.id } }))),
    ];
    for (const { assistantId, place } of sessions) {
      const key = sessionKey(assistantId, place);
      const state = this.routers.get(key);
      if (state?.session) {
        await this.compactIfIdle(state, now);
        continue;
      }
      const log = this.sessionLog(assistantId, place);
      const changedAt = log.stat()?.mtimeMs;
      if (changedAt === undefined || now - changedAt < IDLE_COMPACTION_IDLE_MS || this.idleChecked.get(key) === changedAt) continue;
      if (this.hasIdleWorkFor(assistantId, place)) continue;
      const threshold = await this.idleCompactionThresholdFor(assistantId, place);
      if (threshold === undefined || !needsIdleCompactionFromTail(log, now, threshold)) {
        this.idleChecked.set(key, changedAt);
        continue;
      }
      this.idleChecked.set(key, changedAt);
      const opened = await this.ensure(assistantId, place).catch((error) => {
        console.error(`闲置会话检查失败：${key}`, error);
        return undefined;
      });
      if (!opened) continue;
      await this.compactIfIdle(opened, now);
      const afterMtime = log.stat()?.mtimeMs;
      if (afterMtime !== undefined) this.idleChecked.set(key, afterMtime);
      opened.releaseAfterTurn = true;
      this.maybeRelease(opened);
      if (!opened.session && !opened.opening && opened.running === 0 && !opened.releaseAfterTurn) {
        this.routers.delete(key);
      }
    }
  }

  private async waitForCompaction(state: RouterState): Promise<void> {
    while (state.compactionPromise) await state.compactionPromise;
  }

  /** 新条目的时间取会话条目自己的时间，和 GET /items 推导出来的一致。 */
  private entryAt(state: RouterState, id: string): string {
    return state.manager?.getEntries().find((entry) => entry.id === id)?.timestamp ?? new Date().toISOString();
  }

  // ---------- 事件与条目 ----------
  /** 这个群还在、这个助手也还在群里：卡片进群的时间线，事件进它的群会话。 */
  private groupFor(assistantId: string, place?: Place): Group | undefined {
    if (!place?.groupId) return undefined;
    const group = this.store.group(place.groupId);
    if (!group || !group.members.includes(assistantId)) return undefined;
    return group;
  }

  /**
   * 卡片进对话：在群里就进群的时间线（speaker 是这个助手），否则照旧进单聊。
   * 群已归档、成员已被移出时落回单聊，前端照常能看到，东西不丢。
   */
  async addItem(assistantId: string, rawItem: NewItem, place?: Place): Promise<Item> {
    const item = redactDeep(rawItem);
    const group = this.groupFor(assistantId, place);
    let full: Item;
    if (group) {
      full = this.runtime.groups.appendItem(group.id, assistantId, item);
    } else {
      const fallback = place?.groupId ? undefined : place;
      const normalized = placeOf(fallback);
      const key = sessionKey(assistantId, normalized);
      let state = this.routers.get(key);
      if (state?.opening && !state.manager) {
        await state.opening.catch(() => undefined);
        state = this.routers.get(key);
      }
      const lead = this.tailLead(assistantId, normalized);
      if (!state?.manager) {
        const assistant = this.assistant(assistantId);
        if (await this.modelGap(assistantId, normalized)) {
          const { id, at } = this.sessionLog(assistantId, normalized).appendCustom(localCwd(assistant.cwd) ?? assistantWorkDir(this.runtime.home, assistantId), ITEM_TYPE, item);
          full = { ...item, ...(lead ? { lead: true } : {}), id, at } as Item;
          this.itemCache.delete(key);
          this.syncSessionHead(assistantId, normalized);
          this.emitItem(assistantId, full, normalized);
        } else {
          state = await this.ensure(assistantId, normalized);
          const id = state.manager!.appendCustomEntry(ITEM_TYPE, item);
          full = { ...item, ...(lead ? { lead: true } : {}), id, at: this.entryAt(state, id) } as Item;
          this.syncSessionHead(assistantId, normalized);
          this.emitItem(assistantId, full, normalized);
        }
      } else {
        const id = state.manager.appendCustomEntry(ITEM_TYPE, item);
        full = { ...item, ...(lead ? { lead: true } : {}), id, at: this.entryAt(state, id) } as Item;
        this.syncSessionHead(assistantId, normalized);
        this.emitItem(assistantId, full, normalized);
      }
    }
    if (full.kind === "file") {
      const page = isInPagesDir(relative(this.runtime.home, resolve(full.path)));
      const topicId = !group && place?.topicId ? place.topicId : undefined;
      void this.runtime.knowledge.collect({ origin: "output", path: full.path, assistantId, itemId: full.id, ...(topicId ? { topicId } : {}), ...(page ? { name: full.name, description: full.meta } : {}) }).catch((error) => console.error("知识库收集失败：", error));
    }
    return full;
  }

  /**
   * 直接在对话末尾追加一条 info note（不打开模型会话、不依赖模型配置），
   * 若该会话当前在内存里打开着，则设 releaseAfterTurn（空闲立即释放，忙碌等本轮结束再释）。
   */
  async appendNoteAndRelease(assistantId: string, text: string, place?: Place): Promise<Item> {
    const normalized = placeOf(place);
    const key = sessionKey(assistantId, normalized);
    let state = this.routers.get(key);
    if (state?.opening && !state.manager) {
      await state.opening.catch(() => undefined);
      state = this.routers.get(key);
    }
    const item = { kind: "note" as const, icon: "info" as const, text: redactWebhookSecrets(text) };
    const lead = this.tailLead(assistantId, normalized);
    let full: Item;
    if (state?.manager) {
      const id = state.manager.appendCustomEntry(ITEM_TYPE, item);
      full = { ...item, ...(lead ? { lead: true } : {}), id, at: this.entryAt(state, id) };
      this.syncSessionHead(assistantId, normalized);
      this.emitItem(assistantId, full, normalized);
      state.releaseAfterTurn = true;
      this.maybeRelease(state);
    } else {
      const { id, at } = this.sessionLog(assistantId, normalized).appendCustom(this.store.home, ITEM_TYPE, item);
      full = { ...item, ...(lead ? { lead: true } : {}), id, at };
      this.itemCache.delete(key);
      this.syncSessionHead(assistantId, normalized);
      this.emitItem(assistantId, full, normalized);
    }
    return full;
  }

  async addCard(assistantId: string, record: CardRecord, place?: Place): Promise<Item> {
    const blocked = proactiveContactReason(this.runtime, assistantId, place);
    if (blocked) throw new Error(blocked);
    const card: CardRecord = redactDeep({ ...record, version: record.version ?? 1, ...placeFields(place) });
    this.store.saveCard(card);
    const item = await this.addItem(assistantId, { kind: "card", cardId: card.id }, place);
    this.bus.emit({ type: "card", card: publicCardRecord(card) });
    const state = this.routers.get(sessionKey(assistantId, place));
    if (cardInteractive(card.card)) {
      pushInteractiveCard(
        { push: this.runtime.push, store: this.store },
        { assistantId, cardId: record.id, ...(place ? { place } : {}), title: cardTitle(card.card) },
      );
      if (state) state.turnDispatched = true;
    } else if (state) {
      state.turnCardTitle = cardTitle(card.card).trim() || cardSummary(card.card).trim() || t("已完成");
    }
    return item;
  }

  updateCard(record: CardRecord): void {
    const existing = this.store.card(record.id);
    const nextVersion = Math.max((existing?.version ?? 0) + 1, record.version ?? 1);
    const safe = redactDeep({ ...record, version: nextVersion });
    this.store.saveCard(safe);
    this.bus.emit({ type: "card", card: publicCardRecord(safe) });
  }

  /**
   * 回复正文里写的一张交互卡片：先做完整校验，校验失败不建可交互记录（前端按只读显示），返回失败原因记给模型下一轮看。
   * 记录 id 由会话里的 hob.item.update 对应到回复的第几张卡片（见 session-tail 的 walk）。
   */
  recordInlineCard(assistantId: string, place: Place | undefined, card: CardRecord["card"], source?: CardRecord["source"]): { ok: true; id: string } | { ok: false; error: string } {
    const blocked = proactiveContactReason(this.runtime, assistantId, place);
    if (blocked) return { ok: false, error: blocked };
    const validated = validateCard(card);
    if (!validated.ok) return { ok: false, error: validated.error.error };
    const prepared = prepareCardActions(validated.value.card);
    const record: CardRecord = {
      id: newId("c-"),
      owner: { type: "assistant", assistantId },
      ...placeFields(place),
      ...(source ? { source } : {}),
      card: prepared.card,
      ...(prepared.actions.length ? { actions: prepared.actions } : {}),
      version: 1,
      status: "open",
      createdAt: new Date().toISOString(),
    };
    const safe = redactDeep(record);
    this.store.saveCard(safe);
    this.bus.emit({ type: "card", card: safe });
    return { ok: true, id: record.id };
  }

  /** 查出这个对话里自助手上一轮以后被用户改过的卡片字段（问题卡、活卡片都算），拼成发给模型的事实。 */
  private peekCardValueChanges(assistantId: string, place: Place | undefined): { text: string; seen: { cardId: string; seenAt: string }[] } {
    const timezone = this.runtime.settings.settings.general.timezone;
    const clock = (iso: string) => new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date(iso));
    const lines: string[] = [];
    const seen: { cardId: string; seenAt: string }[] = [];
    for (const card of this.store.cards()) {
      if (card.owner.type !== "assistant" || card.owner.assistantId !== assistantId) continue;
      if (!samePlace(placeOf(card), place)) continue;
      const editedAt = card.valuesEditedAt;
      if (!editedAt) continue;
      const lastSeen = card.valuesSeenAt ?? "";
      const changed = Object.entries(editedAt)
        .filter(([, at]) => at > lastSeen)
        .sort((a, b) => a[1].localeCompare(b[1]));
      if (!changed.length) continue;
      const values = card.values ?? {};
      const filtered = changed.filter(([fieldName]) => {
        if (!fieldName.endsWith("__custom")) return true;
        const baseName = fieldName.slice(0, -8);
        return values[baseName] === "__custom__";
      });
      if (!filtered.length) continue;
      const maxAt = filtered[filtered.length - 1]![1];
      const title = (cardTitle(card.card) || "未命名卡片").replace(/[\r\n]+/g, " ");
      const fieldLines = filtered.map(([fieldName, at]) => {
        const label = cardFieldLabel(card, fieldName).replace(/[\r\n]+/g, " ");
        const rawVal = formatCardFieldValue(card, fieldName, values[fieldName]);
        const bounded = formatBoundedCardValue(rawVal, "    ");
        if (bounded.multiline) {
          return `  - ${label}（${fieldName}）（${clock(at)}）=${bounded.text}`;
        }
        return `  - ${label}（${fieldName}）= ${bounded.text}（${clock(at)}）`;
      });
      for (const result of cardCalculations(card, values)) fieldLines.push(`  ${result}`);
      lines.push(`- 卡片「${title}」（${card.id}）：\n${fieldLines.join("\n")}`);
      seen.push({ cardId: card.id, seenAt: maxAt });
    }
    if (!lines.length) return { text: "", seen: [] };
    return {
      text: `\n\n[hob-event] 自你上一轮以后，用户在卡片里修改了以下字段值：\n${lines.join("\n")}`,
      seen,
    };
  }

  /** 标记这些卡片字段改动已经告诉过模型，保证每次改动只告诉一次。 */
  private markCardValueChangesSeen(seen: { cardId: string; seenAt: string }[]): void {
    for (const { cardId, seenAt } of seen) {
      const current = this.store.card(cardId);
      if (!current) continue;
      if ((current.valuesSeenAt ?? "") >= seenAt) continue;
      this.store.saveCard({ ...current, valuesSeenAt: seenAt });
    }
  }

  /** 卡片写法上的问题：记进会话（不开一轮），模型下一轮看得到哪里写错了、该怎么写。没有问题就什么都不记。 */
  private noteCardIssues(state: RouterState, issues: Parameters<typeof formatCardIssues>[0]): void {
    const note = formatCardIssues(issues);
    if (!note || !state.session) return;
    const assistantId = state.assistantId;
    const place = state.place;
    setTimeout(() => {
      if (state.disposed || this.disposed || !state.session) return;
      state.session!.sendCustomMessage({ customType: CONTEXT_TYPE, content: `${nowBlock(this.runtime, assistantId, place)}\n\n[hob-event] ${note}`, display: false }, { triggerTurn: false }).catch((error) => console.error("记卡片写法问题失败：", error));
    }, 0);
  }

  /** 插件出的卡（回调卡、MCP 表单卡）放进对话，返回卡片 id；之后用 actions 的 settlePluginCard 结算。 */
  async addPluginCard(assistantId: string, place: Place | undefined, payload: { pluginId: string; pluginName: string; service: string; callbackTool?: string; elicitation?: true; card: CardRecord["card"] }): Promise<string> {
    const record: CardRecord = {
      id: newId("c-"),
      owner: { type: "plugin", pluginId: payload.pluginId, assistantId },
      plugin: { service: payload.service, ...(payload.callbackTool ? { callbackTool: payload.callbackTool } : {}), pluginName: payload.pluginName, ...(payload.elicitation ? { elicitation: true } : {}) },
      ...placeFields(place),
      card: payload.card,
      status: "open",
      createdAt: new Date().toISOString(),
    };
    await this.addCard(assistantId, record, place);
    return record.id;
  }

  private async addPluginCardError(assistantId: string, place: Place | undefined, message: string): Promise<void> {
    await this.addItem(assistantId, { kind: "note", icon: "info", text: message }, place);
  }

  async updateImage(
    assistantId: string,
    id: string,
    update: { status: "done" | "failed"; path?: string; error?: string },
    place?: Place,
  ): Promise<void> {
    const group = this.groupFor(assistantId, place);
    if (group) {
      const item = this.runtime.groups.updateImageItem(group.id, id, update);
      if (!item) throw new Error(`图片条目不存在：${id}`);
      this.collectGeneratedImage(item, assistantId, update, place);
      return;
    }
    const fallback = place?.groupId ? undefined : place;
    const state = await this.ensure(assistantId, fallback);
    const cached = this.tailCache(assistantId, fallback);
    const item = cached.items.find((entry) => entry.id === id && entry.kind === "image")
      ?? (cached.hasMoreBefore ? this.allItems(assistantId, fallback).find((entry) => entry.id === id && entry.kind === "image") : undefined);
    if (!item) throw new Error(`图片条目不存在：${id}`);
    state.manager!.appendCustomEntry(ITEM_UPDATE_TYPE, { id, ...update });
    this.syncSessionHead(assistantId, fallback);
    this.emitItem(assistantId, { ...item, ...update }, fallback);
    this.collectGeneratedImage(item, assistantId, update, fallback);
  }

  /** 这条已经发到聊天平台：记上平台，刷新后还在。 */
  markItemVia(assistantId: string, itemId: string, via: string, place?: Place): void {
    const key = sessionKey(assistantId, place);
    const item = this.items(assistantId, { around: itemId, limit: 5 }, place).items.find((entry) => entry.id === itemId);
    if (!item || item.via === via) return;
    const manager = this.routers.get(key)?.manager, update = { id: itemId, via };
    if (manager) manager.appendCustomEntry(ITEM_UPDATE_TYPE, update);
    else this.sessionLog(assistantId, place).appendCustom(this.store.home, ITEM_UPDATE_TYPE, update);
    this.itemCache.delete(key);
    this.syncSessionHead(assistantId, place);
    this.emitItem(assistantId, { ...item, via }, place);
  }

  private collectGeneratedImage(item: Item, assistantId: string, update: { status: "done" | "failed"; path?: string }, place?: Place): void {
    if (item.kind === "image" && update.status === "done" && update.path) {
      const topicId = !place?.groupId && place?.topicId ? place.topicId : undefined;
      void this.runtime.knowledge.collect({ origin: "output", path: update.path, description: item.prompt, assistantId, itemId: item.id, ...(topicId ? { topicId } : {}) }).catch((error) => console.error("知识库收集失败：", error));
    }
  }

  currentDelegation(assistantId: string, place?: Place): string | undefined {
    return place?.groupId ? undefined : this.routers.get(sessionKey(assistantId, place))?.currentDelegationId;
  }

  /** 正在办的这次转交：现在在做什么、最近说的一句。它在办别的、还没轮到，就没有。 */
  delegationTurn(id: string, assistantId: string, place?: Place): { activity?: RouterActivity | null; said?: string } | undefined {
    const state = this.routers.get(sessionKey(assistantId, place));
    return state?.currentDelegationId === id ? { activity: state.activity, said: state.delegationReply?.at(-1) } : undefined;
  }

  private beginDelegation(state: RouterState, id: string): void {
    state.currentDelegationId = id;
    state.delegationReply = [];
    state.terminatingTools = new Set();
  }

  /** 转交这一轮跑完了，把说过的话交回去；error 是没办完的原因，写在最前面。 */
  private endDelegation(state: RouterState, error?: string): void {
    const id = state.currentDelegationId!, reply = [error, ...(state.delegationReply ?? [])].filter(Boolean).join("\n");
    state.currentDelegationId = undefined;
    state.delegationReply = undefined;
    state.terminatingTools = undefined;
    this.runtime.delegations.turnEnded(id, reply, error !== undefined);
  }

  /** 用户没点卡片、直接打字：这句话就是对提问的回应。提问所属的转交先不收尾，等读到这句话的一轮接着办。在提问过期之前调。 */
  private answerByTyping(assistantId: string, place: Place): string | undefined {
    const asked = this.store.pendingApprovals().filter((approval) => approval.assistantId === assistantId && approval.source === "router" && samePlace(placeOf(approval), place));
    const id = this.store.delegations().find((record) => ["running", "waiting"].includes(record.status) && asked.some((approval) => record.approvalIds?.includes(approval.id)))?.id;
    if (id) this.runtime.delegations.answering.add(id);
    return id;
  }

  /** 读到用户那句话的一轮没开始，或者没正常收尾：转交按受阻交回，不会一直挂着。 */
  private dropAnswer(assistantId: string, place: Place, id: string | undefined, why = "目标助手处理失败或转交被中断"): void {
    const { delegations } = this.runtime;
    if (!id) return;
    if (delegations.answering.delete(id)) delegations.resume(id);
    else if (this.currentDelegation(assistantId, place) === id) this.clearCurrentDelegation(assistantId, place);
    else return;
    delegations.turnEnded(id, why, true);
  }

  /** 转交从主对话挪进话题时清掉主对话的接管标记，避免主对话本轮结束提前回流结果。 */
  clearCurrentDelegation(assistantId: string, place?: Place): void {
    const state = this.routers.get(sessionKey(assistantId, place));
    if (!state) return;
    state.currentDelegationId = undefined;
    state.delegationReply = undefined;
    state.terminatingTools = undefined;
  }

  currentRoutineId(assistantId: string, place?: Place): string | undefined {
    return this.routers.get(sessionKey(assistantId, place))?.turnRoutine?.id;
  }

  async addForwarded(assistantId: string, text: string, delegationId: string, sourceId = "hob", files: string[] = [], place?: Place): Promise<Item> {
    const state = await this.ensure(assistantId, place);
    const from = { assistantId: sourceId, name: this.store.assistant(sourceId)?.name ?? sourceId, delegationId };
    const data = { text, from, ...(files.length ? { files } : {}) };
    const id = state.manager!.appendCustomEntry(USER_TYPE, data);
    const item: Item = { kind: "user", id, at: this.entryAt(state, id), ...data };
    this.syncSessionHead(assistantId, place);
    this.emitItem(assistantId, item, place);
    return item;
  }

  /** 将主对话或另一话题的交接说明作为用户条目放入目标助手话题（标记 forwardedFrom；搬运委派时同时写入 from 以便双向跳转）。 */
  async addTopicHandoff(
    assistantId: string,
    topicId: string,
    text: string,
    files: string[] = [],
    fromTopicId?: string,
    from?: { assistantId: string; name: string; delegationId: string },
  ): Promise<Item> {
    const place: Place = { topicId };
    const state = await this.ensure(assistantId, place);
    const data = {
      text,
      ...(from ? { from } : {}),
      forwardedFrom: { assistantId, ...(fromTopicId ? { fromTopicId } : {}) },
      ...(files.length ? { files } : {}),
    };
    const id = state.manager!.appendCustomEntry(USER_TYPE, data);
    const item: Item = { kind: "user", id, at: this.entryAt(state, id), ...data };
    this.syncSessionHead(assistantId, place);
    this.emitItem(assistantId, item, place);
    return item;
  }

  async event(assistantId: string, text: string, details?: EventDetails, place?: Place, onOutcome?: (outcome: TurnOutcome) => void): Promise<boolean> {
    const deliveryId = details?.deliveryId;
    const group = this.groupFor(assistantId, place);
    if (group) {
      if (deliveryId && this.hasDeliveredEvent(assistantId, { groupId: group.id }, deliveryId)) {
        this.notifyCardDelivered(deliveryId);
        return true;
      }
      // 进它的群会话，并且让 GroupManager 开一轮：它说的话才写得到时间线上；事件正文在真正开轮时再按任务状态取。
      void this.runtime.groups
        .deliverEvent(group.id, assistantId, () => this.eventText(text, details), "", {
          workDone: details?.workDone !== false,
          userInitiated: Boolean(details?.userInitiated),
          externalDriven: Boolean(details?.externalDriven || details?.webhookId),
          bypassBusy: Boolean(details?.userInitiated || details?.urgent || details?.routine || details?.routineTrigger),
          ...(deliveryId ? { deliveryId, onDelivered: () => this.notifyCardDelivered(deliveryId) } : {}),
        })
        .then(() => {
          if (deliveryId && !this.hasDeliveredEvent(assistantId, { groupId: group.id }, deliveryId)) {
            this.notifyCardDeliveryFailed(deliveryId);
          }
        })
        .catch((error) => {
          console.error("群事件投递失败：", error);
          if (deliveryId) this.notifyCardDeliveryFailed(deliveryId);
        });
      return true;
    }
    const fallback = place?.groupId ? undefined : place;
    if (deliveryId && this.hasDeliveredEvent(assistantId, fallback, deliveryId)) {
      this.notifyCardDelivered(deliveryId);
      return true;
    }
    try {
      const state = await this.ensure(assistantId, fallback);
      // 同步把事件放进 pendingEvents 并把 running 加 1，避免返回后（调用方的 pendingNotifications 清空）
      // 到 pushEvent 二次 ensure 完成之间出现「两边都不忙」的空档
      void this.enqueueEvent(state, text, details, undefined, onOutcome)
        .then((ok) => {
          if (!ok && deliveryId && !this.hasDeliveredEvent(assistantId, fallback, deliveryId)) {
            this.notifyCardDeliveryFailed(deliveryId);
          }
        })
        .catch((error) => {
          console.error(`事件投递失败（${sessionKey(assistantId, fallback)}）：`, error);
          if (deliveryId && !this.hasDeliveredEvent(assistantId, fallback, deliveryId)) {
            this.notifyCardDeliveryFailed(deliveryId);
          }
        });
      return true;
    } catch (error) {
      console.error(`事件投递失败（无法打开会话 ${sessionKey(assistantId, fallback)}）：`, error);
      return false;
    }
  }

  /** 任务事件进会话前，检查任务是否已经进入下一轮；旧结果只留一条事实说明。 */
  private eventText(text: string, details?: EventDetails): string {
    const event = details?.job;
    if (!event) return text;
    const job = this.store.job(event.id);
    if (!job) return text;
    // 这里就是事件真正进会话的时候（单聊和群都在开这一轮前取正文）：任务的提问从这一刻起算送到了助手手上
    if (event.kind === "question" && job.status === "waiting" && (job.rounds?.length ?? 0) === event.round) this.runtime.jobs.questionDelivered(job.id);
    const currentRound = job.rounds?.length ?? 0;
    if (currentRound === event.round) {
      if (event.kind === "question" && job.status !== "waiting") return `任务「${job.title}」第 ${event.round + 1} 轮的提问已经处理，当前：${this.jobStatusText(job.status)}。`;
      if (event.kind === "timeout" && job.status !== "running") return `任务「${job.title}」第 ${event.round + 1} 轮现在：${this.jobStatusText(job.status)}。`;
      return text;
    }
    const current = currentRound + 1;
    const kind = event.kind === "question" ? "提问" : event.kind === "timeout" ? "提醒" : "结果";
    return `任务「${job.title}」第 ${event.round + 1} 轮的${kind}已经被第 ${current} 轮取代，第 ${current} 轮现在：${this.jobStatusText(job.status)}。`;
  }

  private jobStatusText(status: JobStatus): string {
    return ({ queued: "排队中", running: "进行中", waiting: "等你回复", done: "已完成", stuck: "受阻", failed: "失败", stopped: "已停止" } as Record<JobStatus, string>)[status];
  }

  private enqueueEvent(
    state: RouterState,
    text: string,
    details: EventDetails | undefined,
    knowledgeQuery?: string,
    onOutcome?: (outcome: TurnOutcome) => void,
  ): Promise<boolean> {
    this.setInFlight(state.assistantId, state.place, true);
    return new Promise<boolean>((resolve) => {
      const deliveryId = details?.deliveryId;
      if (deliveryId) {
        const dup = state.pendingEvents?.find((event) => event.details?.deliveryId === deliveryId);
        if (dup) {
          dup.waiters.push(resolve);
          this.drainEvents(state);
          return;
        }
      }
      const jobId = details?.job?.id;
      const existing = jobId ? state.pendingEvents?.find((event) => event.jobId === jobId) : undefined;
      if (existing) {
        existing.text = text;
        existing.details = details;
        existing.knowledgeQuery = knowledgeQuery;
        existing.onOutcome = onOutcome;
        existing.waiters.push(resolve);
      } else {
        (state.pendingEvents ??= []).push({ text, details, knowledgeQuery, ...(jobId ? { jobId } : {}), ...(onOutcome ? { onOutcome } : {}), waiters: [resolve] });
        state.running += 1;
      }
      this.drainEvents(state);
    });
  }

  /** 把事件放在 Hob 自己的队列里；等会话空闲后才交给 pi，避免引擎队列提前冻结正文。 */
  private async pushEvent(
    assistantId: string,
    text: string,
    details: EventDetails | undefined,
    knowledgeQuery?: string,
    place?: Place,
    onOutcome?: (outcome: TurnOutcome) => void,
  ): Promise<boolean> {
    this.setInFlight(assistantId, place, true);
    const state = await this.ensure(assistantId, place);
    return await this.enqueueEvent(state, text, details, knowledgeQuery, onOutcome);
  }

  private drainEvents(state: RouterState): void {
    if (state.eventDispatch || state.stopping) return;
    const dispatch = (async () => {
      while (state.pendingEvents?.length && !state.stopping) {
        if (state.session?.isStreaming) {
          await state.session.waitForIdle();
          continue;
        }
        const pending = state.pendingEvents.shift()!;
        const success = await this.pushEventNow(state, pending.text, pending.details, pending.knowledgeQuery, pending.onOutcome).catch((error) => {
          console.error("事件投递失败：", error);
          return false;
        });
        if (!success) pending.onOutcome?.({ error: "事件没有完成", workDone: false, dispatched: false, silent: true, userInitiated: false, externalDriven: false, bypassBusy: false, delegation: false });
        pending.waiters.forEach((resolve) => resolve(success));
      }
    })();
    state.eventDispatch = dispatch;
    void dispatch.finally(() => {
      if (state.eventDispatch === dispatch) state.eventDispatch = undefined;
      if (state.pendingEvents?.length) this.drainEvents(state);
    });
  }

  /** 事件已经轮到发送：此处才生成状态正文和 nowBlock。 */
  private async pushEventNow(
    state: RouterState,
    text: string,
    details: EventDetails | undefined,
    knowledgeQuery?: string,
    onOutcome?: (outcome: TurnOutcome) => void,
  ): Promise<boolean> {
    const assistantId = state.assistantId;
    if (!state.session || !state.manager) {
      if (state.disposed || this.routers.get(state.key) !== state || !this.store.assistant(assistantId)) {
        state.running = Math.max(0, state.running - 1);
        this.clearInFlightIfIdle(state);
        console.error(`事件投递失败：会话已丢弃或助手不存在（${state.key}）`);
        return false;
      }
      try {
        await this.ensure(assistantId, state.place);
      } catch (error) {
        state.running = Math.max(0, state.running - 1);
        this.clearInFlightIfIdle(state);
        console.error(`事件投递失败（无法打开会话 ${state.key}）：`, error);
        return false;
      }
    }
    if (!state.session) {
      state.running = Math.max(0, state.running - 1);
      this.clearInFlightIfIdle(state);
      console.error(`事件投递失败：会话未打开（${state.key}）`);
      return false;
    }
    try {
      this.touch(state);
      this.armStall(state);
      this.publishBusy(state);
      await this.waitForCompaction(state);
      if (state.memoryBootRefresh) await state.memoryBootRefresh;
      const [knowledge, memoryRecall] = knowledgeQuery === undefined
        ? ["", ""]
        : await Promise.all([
            this.automaticKnowledge(state, knowledgeQuery),
            this.automaticMemoryRecall(state, knowledgeQuery),
          ]);
      const memoryInitial = knowledgeQuery !== undefined ? this.peekMemoryInitialContext(state) : "";
      if (!state.session && !state.disposed && this.routers.get(state.key) === state && this.store.assistant(assistantId)) {
        await this.ensure(assistantId, state.place);
      }
      const session = state.session;
      if (!session) {
        console.error(`事件投递失败：等待期间会话已关闭（${state.key}）`);
        return false;
      }
      await this.refreshTools(state);
      await this.applyConversationModel(state, details?.proactive ? "proactive" : undefined);
      if (details?.deliveryId && this.hasDeliveredEvent(assistantId, state.place, details.deliveryId)) {
        this.notifyCardDelivered(details.deliveryId);
        return true;
      }
      if (details?.proactive && !this.runtime.proactive.canSpeak()) details = { ...details, proactiveSilent: true };
      const cardChanges = this.peekCardValueChanges(assistantId, state.place);
      const body = details?.proactiveFacts ? this.runtime.proactive.prepareLook(details.proactiveFacts, new Date(), text) : this.eventText(text, details);
      if (body === undefined) {
        onOutcome?.({ error: "主动事实已失效，取消本轮。", workDone: false, dispatched: false, silent: true, userInitiated: false, externalDriven: false, bypassBusy: false, delegation: false });
        return false;
      }
      const via = details?.userInitiated ? this.runtime.channels.lastVia(nodeOf(assistantId, state.place, this.store)) : undefined;
      const prompt = `${nowBlock(this.runtime, assistantId, state.place, via)}\n\n[hob-event] ${body}${cardChanges.text}${memoryInitial}${knowledge}${memoryRecall}`;
      const content = await eventContent(this.runtime, assistantId, prompt, details?.files, session.model, this.safeImageFiles(details?.files));
      const message = { customType: EVENT_TYPE, content, display: false, details };
      if (session.isStreaming) {
        // 上面几步等待的空当里用户的话先开了一轮：排在它后面，不插进那一轮中间，也不提前污染正在跑的用户回合
        if (onOutcome) state.turnOnOutcome = onOutcome;
        await session.sendCustomMessage(message, { deliverAs: "followUp" });
        if (details?.deliveryId) this.notifyCardDelivered(details.deliveryId);
        if (memoryInitial) this.markMemoryInitialInjected(state);
        if (cardChanges.seen.length) this.markCardValueChangesSeen(cardChanges.seen);
        await session.waitForIdle();
      } else {
        state.turnWorkDone = details?.workDone !== false;
        state.turnOnOutcome = onOutcome;
        state.turnUserInitiated = Boolean(details?.userInitiated);
        state.turnProactiveSilent = Boolean(details?.proactiveSilent);
        state.turnProactive = Boolean(details?.proactive);
        state.turnExternalDriven = Boolean(details?.externalDriven || details?.webhookId);
        state.turnBypassBusy = Boolean(details?.userInitiated || details?.urgent || details?.routine || details?.routineTrigger);
        state.turnHandoffChain = details?.topicHandoffChain?.length ? [...details.topicHandoffChain] : undefined;
        state.turnDelegation = Boolean(details?.delegationId);
        state.turnDispatched = false;
        state.turnSilent = undefined;
        state.turnReacted = undefined;
        state.turnLastText = undefined;
        state.turnCardTitle = undefined;
        state.turnFailure = undefined;
        await session.sendCustomMessage(message, { triggerTurn: true });
        if (details?.deliveryId) this.notifyCardDelivered(details.deliveryId);
        if (memoryInitial) this.markMemoryInitialInjected(state);
        if (cardChanges.seen.length) this.markCardValueChangesSeen(cardChanges.seen);
      }
      return true;
    } catch (error) {
      await this.fail(state, error);
      return false;
    } finally {
      state.eventTurn = undefined;
      state.running = Math.max(0, state.running - 1);
      if (!state.running) this.setActivity(state, null);
      this.clearInFlightIfIdle(state);
      this.clearStall(state);
      this.publishBusy(state);
      this.maybeRelease(state);
      this.finishTurn(state);
      if (state.running <= (state.pendingEvents?.length ?? 0) && !state.session?.isStreaming) {
        state.turnUserInitiated = false;
        state.turnExternalDriven = false;
        state.turnHandoffChain = undefined;
      }
      this.touch(state);
    }
  }
  async delegationResult(assistantId: string, id: string, text: string, urgent = false, place?: Place, files?: string[], externalDriven = false): Promise<boolean> {
    const target = placeOf(place);
    const received = () => this.entries(assistantId, target).some((entry) => entry.type === "custom_message" && entry.customType === EVENT_TYPE && (entry.details as EventDetails | undefined)?.returnedDelegationId === id);
    await this.ensure(assistantId, target);
    if (received()) return true;
    if (target.topicId) {
      const delegation = this.store.delegation(id);
      const name = (delegation ? this.store.assistant(delegation.to)?.name ?? delegation.to : undefined) ?? assistantId;
      await this.reopenForEvent(
        assistantId,
        target,
        t("「{name}」交回了转交的结果，话题已重新打开", { name }),
      );
    }
    const success = await this.pushEvent(
      assistantId,
      text,
      {
        returnedDelegationId: id,
        workDone: true,
        ...(urgent ? { urgent: true } : {}),
        ...(externalDriven ? { externalDriven: true } : {}),
        ...(files?.length ? { files } : {}),
      },
      undefined,
      target,
    );
    const delivered = received();
    if (!delivered) {
      console.error(`转交结果未能写入会话（assistant=${assistantId}, delegation=${id}${target.topicId ? `, topic=${target.topicId}` : ""}, push=${success}）`);
    }
    return success && delivered;
  }

  /** 将交给群的话题的结论送回发起助手的会话（主对话或话题）；会话条目是去重依据。 */
  async handoverResult(assistantId: string, topicId: string, text: string, place?: Place, handoverAt?: string, files?: string[], externalDriven = false): Promise<boolean> {
    const target = placeOf(place);
    const received = () => this.entries(assistantId, target).some((entry) => {
      if (entry.type !== "custom_message" || entry.customType !== EVENT_TYPE) return false;
      const details = entry.details as EventDetails | undefined;
      if (details?.handoverTopicId !== topicId) return false;
      return handoverAt ? details.handoverAt === handoverAt : true;
    });
    await this.ensure(assistantId, target);
    if (received()) return true;
    if (target.topicId) {
      const groupTopic = this.store.group(topicId);
      const host = groupTopic?.parentId ? this.store.group(groupTopic.parentId) : groupTopic;
      const name = host?.name ?? groupTopic?.parentId ?? topicId;
      await this.reopenForEvent(
        assistantId,
        target,
        t("群「{name}」的话题有了结论，话题已重新打开", { name }),
      );
    }
    await this.pushEvent(
      assistantId,
      text,
      {
        handoverTopicId: topicId,
        ...(handoverAt ? { handoverAt } : {}),
        workDone: true,
        ...(externalDriven ? { externalDriven: true } : {}),
        ...(files?.length ? { files } : {}),
      },
      undefined,
      target,
    );
    const resumedId = this.runtime.delegations.pendingDelegationForTopic(topicId);
    if (resumedId) {
      const latest = this.store.delegation(resumedId);
      const moved = (latest?.toTopicId || undefined) !== (target.topicId || undefined);
      if (!moved && !latest?.turnFinished) {
        if (this.currentDelegation(assistantId, target) === resumedId) this.clearCurrentDelegation(assistantId, target);
        this.runtime.delegations.turnEnded(resumedId, "目标助手处理失败或转交被中断", true);
      }
    }
    // 接手助手当轮报错时，已写入会话的结论仍然送达了。
    const delivered = received();
    if (!delivered) {
      console.error(`话题结论未能写入会话（assistant=${assistantId}, topic=${topicId}${target.topicId ? `, targetTopic=${target.topicId}` : ""}）`);
    }
    return delivered;
  }

  /** 当前会话/话题里是否还有未收口的后台任务、未结转交或未关闭的交群话题。 */
  hasPendingWork(assistantId: string, place?: Place): boolean {
    const normalized = placeOf(place);
    if (this.runtime.jobs?.hasActiveForPlace(assistantId, normalized)) return true;
    if (normalized.groupId !== undefined) return false;
    const topicId = normalized.topicId || undefined;
    const openDelegations = this.store
      .delegations()
      .some((record) => !record.fromGroupId && record.from === assistantId && (record.fromTopicId || undefined) === topicId && !record.reportedAt && (record.status === "running" || record.status === "waiting"));
    if (openDelegations) return true;
    return openHandedOverTopics(this.store, assistantId, normalized).length > 0;
  }

  /** 读取当前正在进行的轮次来源（open_topic 转入话题及 Webhook 安全边界检查沿用）。 */
  turnOrigin(assistantId: string, place?: Place): { userInitiated: boolean; bypassBusy: boolean; externalDriven: boolean; proactive?: true; topicHandoffChain?: string[] } {
    const state = this.routers.get(sessionKey(assistantId, place));
    // 恢复中断回合时也保留事件来源；真正的用户消息以 hob.user 留下边界，内部续跑提示不冒充用户授权。
    const boundary = state?.running && !state.turnUserInitiated && !state.turnProactive ? state.manager?.getEntries().findLast((entry) =>
      (entry.type === "custom" && entry.customType === USER_TYPE) || (entry.type === "custom_message" && entry.customType === EVENT_TYPE)) : undefined;
    const proactive = state?.turnProactive || (boundary?.type === "custom_message" && (boundary.details as EventDetails | undefined)?.proactive);
    return {
      userInitiated: Boolean(state?.turnUserInitiated),
      bypassBusy: Boolean(state?.turnBypassBusy),
      ...(proactive ? { proactive: true as const } : {}),
      externalDriven: Boolean(state?.turnExternalDriven),
      ...(state?.turnHandoffChain?.length ? { topicHandoffChain: [...state.turnHandoffChain] } : {}),
    };
  }

  /** 这一轮收尾：待办清理由 todosBusy 判断，单聊推送在此判定，群会话交给 GroupManager 按波次收口判定。 */
  private finishTurn(state: RouterState): TurnOutcome | undefined {
    if (state.running > 0) return undefined;
    if (state.disposed || this.disposed) return undefined;
    const error = state.turnFailure;
    const busy = todosBusy(this.runtime, state.assistantId, state.place);
    if (!error && !busy) releaseIdleTodos(this.runtime, state.assistantId, state.place);
    // 收到了用户的消息、这一轮回了 NO_REPLY、自己也没点表情也没有发展示卡片：替它挂 👀，用户看得出消息到了
    if (!state.place.groupId && state.turnSilent && !state.turnCardTitle && state.turnUserItem && !this.stateOf(state.assistantId, state.place).reactions?.[state.turnUserItem]?.[state.assistantId]) {
      this.react(state.assistantId, "👀", state.turnUserItem, state.place);
    }
    const bodyText = state.turnLastText || state.turnCardTitle;
    const reactedOnly = Boolean(state.turnReacted && !bodyText);
    const silent = Boolean((state.turnSilent && !state.turnCardTitle) || reactedOnly);
    const outcome: TurnOutcome = {
      ...(bodyText && !silent ? { text: bodyText } : {}),
      ...(error ? { error } : {}),
      workDone: state.turnWorkDone,
      dispatched: state.turnDispatched,
      silent,
      userInitiated: state.turnUserInitiated,
      externalDriven: state.turnExternalDriven,
      bypassBusy: state.turnBypassBusy,
      delegation: state.turnDelegation,
    };
    if (!state.place.groupId) {
      // 没回出来的原因在网页上是一行灰字；用户在聊天软件里等着，也要告诉他
      if (error && !outcome.delegation) this.runtime.channels.outbox.text(nodeOf(state.assistantId, state.place), t("回复失败：{reason}", { reason: plainText(error) }), this.replyTo(state.assistantId, state.place));
      const suppressedByPendingWork = !outcome.bypassBusy && this.hasPendingWork(state.assistantId, state.place);
      const shouldPush =
        (outcome.workDone || Boolean(error)) &&
        !outcome.delegation &&
        (Boolean(error) || (!outcome.silent && !outcome.dispatched && Boolean(outcome.text) && !suppressedByPendingWork));
      if (shouldPush) {
        pushAssistantTurnEnd(
          { push: this.runtime.push, store: this.store, unread: (id, place) => this.unread(id, place) },
          {
            assistantId: state.assistantId,
            place: state.place,
            ...(error ? { error } : { text: outcome.text }),
          },
        );
      }
    }
    state.turnOnOutcome?.(outcome);
    void this.runtime.jobs.finishUnansweredQuestions(state.assistantId, state.place).catch((error) => console.error("收尾任务提问失败：", error));
    if (!state.place.groupId) {
      if (state.turnUserInitiated && !error && !busy && !state.stalled && !silent && state.turnLastText && !this.hasIdleWork(state)) {
        void this.generateSuggestionsFor(state.assistantId, state.place);
      } else if (!silent && bodyText) {
        this.clearSuggestions(state.assistantId, state.place);
      }
    }
    this.flushMemoryTurn(state, error);
    state.turnDispatched = false;
    state.turnWorkDone = false;
    state.turnProactive = false;
    state.turnProactiveSilent = false;
    state.turnUserInitiated = false;
    state.turnExternalDriven = false;
    state.turnBypassBusy = false;
    state.turnDelegation = false;
    state.turnHandoffChain = undefined;
    state.turnOnOutcome = undefined;
    state.turnFailure = undefined;
    state.turnSilent = undefined;
    state.turnReacted = undefined;
    state.turnUserItem = undefined;
    state.turnDestination = undefined;
    state.turnLastText = undefined;
    state.turnCardTitle = undefined;
    return outcome;
  }

  /** 同一模型回合内，判断 check_job 是否只是重复查看同一状态。 */
  checkJobUnchanged(assistantId: string, place: Place | undefined, jobId: string, job: Job, steps: JobStep[]): boolean {
    const state = this.routers.get(sessionKey(assistantId, place));
    if (!state) return false;
    const snapshot = JSON.stringify({
      status: job.status,
      statusReason: job.statusReason,
      steps: steps.map((step) => step.id),
    });
    const previous = state.checkJobSnapshots?.get(jobId);
    (state.checkJobSnapshots ??= new Map()).set(jobId, snapshot);
    return previous === snapshot;
  }

  /** 忙闲变了告诉前端（“正在想”要看它）。 */
  private publishBusy(state: RouterState): void {
    this.publishPlaceSummary(state.assistantId, state.place);
  }

  /**
   * 模型调用失败、连重试也放弃了：这一轮收尾时留一行给用户看（群里写在那位成员说话的位置），
   * 下一轮模型也知道上一轮没有回出去。用户按了停止、看门狗停下的不算：那时已经说过一句。
   */
  private async reportTurnFailure(state: RouterState): Promise<void> {
    const error = state.turnError;
    const modelName = state.turnErrorModel;
    const overflowError = state.overflowCompactionError;
    const overflowKind = state.overflowCompactionKind;
    const truncated = state.turnTruncated;
    const hadReply = Boolean(state.turnLastText);
    state.turnError = undefined;
    state.turnErrorModel = undefined;
    state.overflowCompactionError = undefined;
    state.overflowCompactionKind = undefined;
    state.turnTruncated = undefined;
    if (state.stalled) return;
    // 已经给出完整可见回复时，溢出的自动整理失败不再当成「未能回复」提示；
    // 没回出来（出错、被截断成空回复，或没有可见回复）时明确告知原因和恢复办法。
    const showOverflow = Boolean(overflowError && (error || truncated || !hadReply));
    if (!error && !truncated && !showOverflow) return;
    const text = showOverflow && overflowError
      ? overflowCompactionFailureText(overflowError, overflowKind)
      : truncated && !error
        ? truncatedReplyText(modelName, state.session?.model?.provider === SHARED_PROVIDER)
        : modelCallFailureText(error, modelName, true);
    await this.note(state, "info", text);
    // 单聊里这一行是卡片，不进模型上下文：另记一句面向模型的事实说明，下一轮它知道上一轮没有回出去。群里那行本来就在时间线上
    const modelNote = showOverflow && overflowError ? overflowCompactionModelNote(overflowError, overflowKind) : text;
    if (!state.place.groupId) await this.remember(state.assistantId, modelNote, state.place).catch(() => undefined);
  }

  private async fail(state: RouterState, error: unknown): Promise<void> {
    if (state.stalled || state.disposed || this.disposed) return;
    const providerId = state.session?.model?.provider;
    const knownSecrets = providerId ? this.runtime.providers.collectKnownSecrets(providerId) : undefined;
    const message = sanitizeErrorSummary(error, { fallback: "模型会话发生错误，请稍后重试。", knownSecrets });
    state.turnFailure ??= message;
    await this.note(state, "info", t("发生错误：{error}", { error: message }));
  }

  // ---------- 对话操作 ----------

  /**
   * 现在能不能开对话会话：没有服务商 / 没有勾模型时返回一句人话，
   * 让 send 重出一条说明而不是报错崩掉。
   */
  private async modelGap(assistantId: string, place?: Place): Promise<string | undefined> {
    const found = this.store.assistant(assistantId);
    if (!found) return noModelNote(this.runtime.home);
    await this.runtime.models.get();
    const assistant = assistantForPlace(this.store, found, place, this.runtime.models, this.runtime.settings.settings.models);
    let ref: string;
    try {
      ref = conversationPick(this.runtime.settings.settings.models, assistant).ref;
    } catch (error) {
      if (error instanceof NoModelError) return noModelNote(this.runtime.home);
      throw error;
    }
    if (this.runtime.models.current(ref)) return undefined;
    // 普通用户自己配的那个删掉了，服务方给的不替他换上（见 ModelCatalog.current）
    return !isHostHome(this.runtime.home) && ownKeysOf(this.runtime.home) && !isShared(ref) ? t("所选模型已不可用，请在「设置 → 模型」中更换。") : noModelNote(this.runtime.home);
  }

  /**
   * 没有模型时也要把话完整接住：用户那句和一条说明都进对话（不需要模型，只写会话记录）。
   * 配好模型之后再发话就接着聊。
   */
  private sendWithoutModel(assistantId: string, body: SendMessageBody, note: string, place?: Place): Item {
    // 正开着的会话用它手里的那份：另开一份写进去，它下一轮会接着旧的写，这两句就从对话里岔出去了
    const manager = this.routers.get(sessionKey(assistantId, place))?.manager ?? this.sessionLog(assistantId, place).open(this.store.home);
    const data = {
      text: body.text,
      ...(body.quote ? { quote: body.quote } : {}),
      ...(body.files?.length ? { files: body.files } : {}),
      ...(body.via ? { via: body.via } : {}),
    };
    const id = manager.appendCustomEntry(USER_TYPE, data);
    const item: Item = { kind: "user", id, at: new Date().toISOString(), ...data };
    for (const path of body.files ?? []) void this.runtime.knowledge.collect({ origin: "chat", path, assistantId, itemId: id, ...(place?.topicId ? { topicId: place.topicId } : {}) }).catch((error) => console.error("知识库收集失败：", error));
    this.emitItem(assistantId, item, place);
    const noteId = manager.appendCustomEntry(ITEM_TYPE, { kind: "note", icon: "info", text: note });
    this.syncSessionHead(assistantId, place);
    this.emitItem(assistantId, { kind: "note", id: noteId, at: new Date().toISOString(), icon: "info", text: note }, place);
    this.publishPlaceSummary(assistantId, place);
    this.runtime.channels.outbox.text(nodeOf(assistantId, place, this.store), note);
    return item;
  }

  async send(assistantId: string, body: SendMessageBody, place?: Place): Promise<Item> {
    const target = placeOf(place);
    this.cancelPendingResume(assistantId, target);
    if (target.topicId) {
      this.assistant(assistantId);
      const topic = assertAssistantTopic(this.store, assistantId, target.topicId);
      if (topic.closedAt) throw new TopicError(TOPIC_CLOSED, 400);
    }
    this.advanceReadAtForSend(assistantId, target);
    this.clearSuggestions(assistantId, target);
    this.runtime.homeSuggestions.dismiss(assistantId);
    const delegationId = this.answerByTyping(assistantId, target);
    this.expirePendingApprovals(assistantId, target);
    const gap = await this.modelGap(assistantId, target);
    if (gap) {
      this.dropAnswer(assistantId, target, delegationId, gap);
      return this.sendWithoutModel(assistantId, body, gap, target);
    }
    const state = await this.ensure(assistantId, target).catch((error: unknown) => {
      this.dropAnswer(assistantId, target, delegationId);
      throw error;
    });
    const data = {
      text: body.text,
      ...(body.quote ? { quote: body.quote } : {}),
      ...(body.files?.length ? { files: body.files } : {}),
      ...(body.via ? { via: body.via } : {}),
    };
    const id = state.manager!.appendCustomEntry(USER_TYPE, data);
    const item: Item = {
      kind: "user",
      id,
      at: this.entryAt(state, id),
      text: body.text,
      ...(body.quote ? { quote: body.quote } : {}),
      ...(body.files?.length ? { files: body.files } : {}),
      ...(body.via ? { via: body.via } : {}),
    };
    this.syncSessionHead(assistantId, target);
    this.emitItem(assistantId, item, target);
    for (const path of body.files ?? []) void this.runtime.knowledge.collect({ origin: "chat", path, assistantId, itemId: id, ...(target.topicId ? { topicId: target.topicId } : {}) }).catch((error) => console.error("知识库收集失败：", error));

    const lines = [body.text];

    if (body.quote) lines.unshift(`（引用我之前的话：「${body.quote.text}」）`);
    if (body.files?.length) lines.push(`附件：${body.files.join("、")}`);
    const basePrompt = `${nowBlock(this.runtime, assistantId, target, body.via)}\n\n${lines.filter(Boolean).join("\n")}`;
    // 模型收到这条时记下来：你的消息下面挂 👀，看得出到了
    const destination = this.runtime.channels.destinationOf(nodeOf(assistantId, target, this.store), body.via);
    const received = () => { state.turnUserItem = id; state.turnDestination = destination; };
    this.setInFlight(assistantId, target, true);
    void this.deliver(state, basePrompt, {
      ...(body.files?.length ? { files: body.files } : {}),
      knowledgeQuery: body.text,
      memoryRecallQuery: body.text,
      memoryUserText: body.text,
      received,
      userInitiated: true,
      bypassBusy: true,
      expirePendingApprovals: true,
      delegationId,
    });
    return item;
  }

  /** 群会话里的一轮：GroupManager 按时间线拼好输入，走同一条发消息路径（排队、看门狗、忙闲）。 */
  /**
   * 记进助手的会话但不开一轮：正在回复就等这一轮说完再记。
   * 用户在任务卡上直接对任务说的话走这里，之后任务来问、交结果时助手知道用户说过什么。
   */
  async remember(assistantId: string, text: string, place?: Place): Promise<void> {
    const gid = this.groupFor(assistantId, place)?.id;
    const target = gid ? { groupId: gid } : place?.groupId ? undefined : place;
    let state = await this.ensure(assistantId, target);
    await this.waitForCompaction(state);
    if (!state.session) state = await this.ensure(assistantId, target);
    await state.session!.sendCustomMessage({ customType: CONTEXT_TYPE, content: `${nowBlock(this.runtime, assistantId, target)}\n\n[hob-event] ${text}`, display: false }, { triggerTurn: false });
  }

  /**
   * 将同一助手在同一会话（单聊、助手话题、群综合、群话题）下遗留的待答 router 审批卡标为过期：
   * - 严格按 assistantId + samePlace + source === "router" + status === "pending" 过滤，不误伤其他成员、其他话题或 source === "job" 的审批；
   * - 可传 excludeId 保护刚创建的新审批不被自己过期；
   * - 同步清理旧审批关联的登录抓取、在途自动登录与通行密钥会话，并广播状态与刷新会话摘要。
   */
  expirePendingApprovals(assistantId: string, place?: Place, options?: { excludeId?: string }): number {
    const target = placeOf(place);
    const excludeId = options?.excludeId;
    let expiredCount = 0;
    for (const approval of this.store.pendingApprovals()) {
      if (approval.id === excludeId) continue;
      if (approval.assistantId !== assistantId || approval.source !== "router" || approval.status !== "pending") continue;
      if (!samePlace(placeOf(approval), target)) continue;
      this.expireApproval(approval);
      expiredCount += 1;
      // 被新卡换掉的（excludeId）是助手自己换的，不用再告诉它
      if (!excludeId) {
        const key = sessionKey(assistantId, target);
        this.lapsedCards.set(key, [...(this.lapsedCards.get(key) ?? []), approval.title]);
      }
    }
    if (expiredCount > 0) this.publishPlaceSummary(assistantId, target);
    return expiredCount;
  }

  private expireApproval(approval: Approval): void {
    stopLoginCaptureForApproval(this.runtime, approval.id);
    cancelLoginFlowForApproval(this.runtime, approval.id);
    void disposePasskeySessionByKey(this.runtime, approval.id);
    const expired: Approval = { ...approval, status: "expired" };
    this.store.saveApproval(expired);
    this.bus.emit({ type: "approval", approval: expired });
  }

  /** 因为用户发来新消息而失效的卡：随这条消息告诉助手一次，不然它会让用户去点一张点不了的卡。 */
  private takeLapsedCards(state: RouterState): string {
    const titles = this.lapsedCards.get(state.key);
    if (!titles?.length) return "";
    this.lapsedCards.delete(state.key);
    return `\n\n[hob-event] 用户发来这条消息时还没有选${titles.map((title) => `「${title}」`).join("、")}，这张卡已经失效、不能再点。还需要用户选的话，重新发一张。`;
  }

  /**
   * 出一张等用户点的卡：登记、换掉同一会话里旧的待答卡、放进对话并通知。
   * 用户刚发来、模型还没读到新消息时不出（抛错，工具把原因交给模型）：
   * 卡是照旧情况出的，出了也会和用户刚说的话对不上；读到消息后还需要，模型会重新出。
   */
  async presentApproval(approval: Approval, signal?: AbortSignal): Promise<void> {
    const { assistantId } = approval;
    const place = placeOf(approval);
    const assertNoNewMessage = () => {
      const state = this.routers.get(sessionKey(assistantId, place));
      if (!state?.unreadUserMessages && this.store.approval(approval.id)?.status !== "expired") return;
      // 一次只挡一张：工具报错后模型下一步就会读到新消息
      if (state) state.unreadUserMessages = 0;
      throw new Error("用户刚发来一条新消息，这张卡没有发出。先读新消息，还需要用户选的话再重新发。");
    };
    const cancel = () => {
      const current = this.store.approval(approval.id);
      if (current?.status !== "pending") return;
      this.expireApproval(current);
      this.publishPlaceSummary(assistantId, place);
    };
    assertNoNewMessage();
    this.store.saveApproval(approval);
    // 转交回合里提的卡要登记到这次转交上，答完才好回到发起转交的助手
    const delegationId = this.currentDelegation(assistantId, place);
    if (delegationId) this.runtime.delegations.addApproval(delegationId, approval.id);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      this.expirePendingApprovals(assistantId, place, { excludeId: approval.id });
      await this.addItem(assistantId, { kind: "question", approvalId: approval.id }, place);
      signal?.throwIfAborted();
      // 放进对话的这一会儿用户也可能发了消息
      assertNoNewMessage();
      this.bus.emit({ type: "approval", approval });
      // 群和话题左栏、话题卡上的「等你」跟着变
      if (place.groupId) this.runtime.groups.publish(place.groupId);
      pushApproval({ push: this.runtime.push, store: this.store }, approval);
    } catch (error) {
      cancel();
      throw error;
    } finally { signal?.removeEventListener("abort", cancel); }
  }

  async deliverMember(
    groupId: string,
    assistantId: string,
    text: string,
    received?: () => void,
    files: string[] = [],
    workDone = true,
    origin: { userInitiated?: boolean; externalDriven?: boolean; bypassBusy?: boolean; expirePendingApprovals?: boolean; memoryRecallQuery?: string; deliveryId?: string; onDelivered?: () => void; topicHandoffChain?: string[] } = {},
  ): Promise<TurnOutcome | undefined> {
    const state = await this.ensure(assistantId, { groupId });
    return this.deliver(state, text, {
      received,
      files,
      workDone,
      ...(origin.userInitiated ? { userInitiated: true } : {}),
      ...(origin.externalDriven ? { externalDriven: true } : {}),
      ...(origin.bypassBusy ? { bypassBusy: true } : {}),
      ...(origin.expirePendingApprovals ? { expirePendingApprovals: true } : {}),
      ...(origin.memoryRecallQuery !== undefined ? { memoryRecallQuery: origin.memoryRecallQuery } : {}),
      ...(origin.deliveryId ? { deliveryId: origin.deliveryId } : {}),
      ...(origin.onDelivered ? { onDelivered: origin.onDelivered } : {}),
      ...(origin.topicHandoffChain?.length ? { topicHandoffChain: origin.topicHandoffChain } : {}),
    });
  }

  /**
   * 用户在这个群里又说话了，而这个成员正在这个群里说一轮：用 steer 插进那一轮（和单聊一样）。
   * 会话这时没在流式（刚好跑完、还没开始）→ 返回 false，由调用方照原来的路子排队。
   */
  private onUserReceived(state: RouterState, text: string, received?: () => void, settled?: () => void): () => void {
    if (!received && !settled) return () => {};
    const unsubscribe = state.session!.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "user" && messageText(event.message.content) === text.trim()) {
        unsubscribe();
        settled?.();
        if (received) queueMicrotask(received);
      } else if (event.type === "agent_end") {
        unsubscribe();
        settled?.();
      }
    });
    return unsubscribe;
  }

  /** 记一条模型还没读到的用户消息；返回的函数在读到（或这一轮结束）时调，多调不要紧。 */
  private trackUnreadUserMessage(state: RouterState): () => void {
    state.unreadUserMessages = (state.unreadUserMessages ?? 0) + 1;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      state.unreadUserMessages = Math.max(0, (state.unreadUserMessages ?? 0) - 1);
    };
  }

  private allowedImageDirs(): string[] {
    return [...new Set([...this.store.jobs().flatMap((job) => (localCwd(job.cwd) ?? [])), ...allowedWorkspaceDirs(this.store)])];
  }

  /** 只允许把 Hob 数据目录与受允许工作目录内、且非敏感路径的真实文件内联为图片块（同 /api/files 边界）。 */
  private safeImageFiles(files: string[] | undefined): string[] {
    if (!files?.length) return [];
    const dirs = this.allowedImageDirs();
    const allowed: string[] = [];
    for (const file of files) {
      const found = lookupFile(this.runtime.home, file, dirs);
      if (found.ok) allowed.push(found.info.path);
    }
    return allowed;
  }

  async steerMember(groupId: string, assistantId: string, text: string, files: string[] = [], received?: () => void): Promise<boolean> {
    const state = this.routers.get(sessionKey(assistantId, { groupId }));
    if (!state?.session?.isStreaming) return false;
    const cardChanges = this.peekCardValueChanges(assistantId, { groupId });
    this.expirePendingApprovals(assistantId, { groupId });
    let fullText = `${text}${this.takeLapsedCards(state)}${cardChanges.text}`;
    const seesImages = Boolean(state.session.model?.input.includes("image"));
    const images = seesImages ? imageContents(this.runtime.home, this.safeImageFiles(files)) : [];
    if (files.length && !seesImages) {
      const described = await describeImages(this.runtime, assistantId, imageContents(this.runtime.home, this.safeImageFiles(files)));
      if (described) fullText = `${fullText}\n\n${formatVisionDescription(described)}`;
    }
    const read = this.trackUnreadUserMessage(state);
    const unsubscribe = this.onUserReceived(state, fullText, received, read);
    if (state.manager) {
      state.manager.appendCustomEntry(TURN_ORIGIN_TYPE, { userInitiated: true, externalDriven: false });
    }
    try { await state.session.steer(fullText, images.length ? images : undefined); }
    catch (error) { unsubscribe(); read(); throw error; }
    if (cardChanges.seen.length) this.markCardValueChangesSeen(cardChanges.seen);
    state.turnWorkDone = true;
    state.turnDispatched = false;
    state.turnUserInitiated = true;
    state.turnBypassBusy = true;
    state.turnHandoffChain = undefined;
    return true;
  }

  /**
   * 把一段话送进这个会话（单聊和群共用）：同一会话里的话排队，前一段送出去才轮到下一段；
   * 正在流式回复时用 steer 插进去。这一轮跑完才返回。
   */
  private async deliver(
    state: RouterState,
    text: string,
    options: { files?: string[]; knowledgeQuery?: string; memoryRecallQuery?: string; memoryUserText?: string; received?: () => void; workDone?: boolean; userInitiated?: boolean; externalDriven?: boolean; bypassBusy?: boolean; expirePendingApprovals?: boolean; deliveryId?: string; onDelivered?: () => void; topicHandoffChain?: string[]; delegationId?: string } = {},
  ): Promise<TurnOutcome | undefined> {
    if (options.deliveryId && this.hasDeliveredEvent(state.assistantId, state.place, options.deliveryId)) {
      options.onDelivered?.();
      return undefined;
    }
    this.clearSuggestions(state.assistantId, state.place);
    const previousDelivery = state.pendingDelivery;
    let releaseDelivery!: () => void;
    const delivery = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    state.pendingDelivery = delivery;

    this.touch(state);
    state.running += 1;
    this.setInFlight(state.assistantId, state.place, true);
    const rawUserText = options.memoryUserText?.trim();
    if (!state.session?.isStreaming) {
      state.turnLastText = undefined;
      state.turnFailure = undefined;
    }
    this.armStall(state);
    this.publishBusy(state);
    const read = options.expirePendingApprovals ? this.trackUnreadUserMessage(state) : undefined;
    let unsubscribeReceived = () => {};
    let queued = false;
    let outcome: TurnOutcome | undefined;
    let pendingMemoryEntry: { promptText: string; text?: string } | undefined;
    let { delegationId } = options;
    try {
      const [knowledge, memoryRecall] = await Promise.all([
        options.knowledgeQuery === undefined ? Promise.resolve("") : this.automaticKnowledge(state, options.knowledgeQuery),
        options.memoryRecallQuery === undefined ? Promise.resolve("") : this.automaticMemoryRecall(state, options.memoryRecallQuery),
      ]);
      await previousDelivery;
      await this.waitForCompaction(state);
      if (!state.session && !state.disposed && this.routers.get(state.key) === state && this.store.assistant(state.assistantId)) {
        await this.ensure(state.assistantId, state.place);
      }
      if (state.memoryBootRefresh) await state.memoryBootRefresh;
      const memoryInitial = this.peekMemoryInitialContext(state);
      const cardChanges = this.peekCardValueChanges(state.assistantId, state.place);
      if (options.expirePendingApprovals) {
        delegationId ??= this.answerByTyping(state.assistantId, state.place);
        this.expirePendingApprovals(state.assistantId, state.place);
      }
      const lapsed = options.expirePendingApprovals ? this.takeLapsedCards(state) : "";
      let promptText = `${text}${lapsed}${cardChanges.text}${memoryInitial}${knowledge}${memoryRecall}`;
      await this.applyConversationModel(state);
      await this.refreshTools(state);
      // 对话模型能看图就把图片直接给它（路径照样写在「附件」里，派任务时还能交出去）；看不了图就只有路径，
      // 选了视图模型时先把图片交给它转成文字描述接在后面
      const seesImages = Boolean(state.session!.model?.input.includes("image"));
      const images = options.files?.length && seesImages ? imageContents(this.runtime.home, this.safeImageFiles(options.files)) : [];
      if (options.files?.length && !seesImages) {
        const described = await describeImages(this.runtime, state.assistantId, imageContents(this.runtime.home, this.safeImageFiles(options.files)));
        if (described) promptText = `${promptText}\n\n${formatVisionDescription(described)}`;
      }
      // 回应转交里的提问，和点卡片一样单独算一轮：手上的事办完再开始，两件事的结果才不会记混
      if (delegationId) while (state.session!.isStreaming) await state.session!.waitForIdle();
      const isStreaming = Boolean(state.session!.isStreaming);
      unsubscribeReceived = this.onUserReceived(state, promptText, () => {
        options.received?.();
        const { delegations } = this.runtime;
        if (delegationId && delegations.answering.delete(delegationId) && delegations.resume(delegationId)) this.beginDelegation(state, delegationId);
      }, read);
      let committedInitial = false;
      const commitInitial = () => {
        if (!committedInitial) {
          committedInitial = true;
          if (options.deliveryId) {
            this.deliveredCardEventIds.add(options.deliveryId);
            state.manager?.appendCustomEntry(CARD_DELIVERY_TYPE, { deliveryId: options.deliveryId });
            options.onDelivered?.();
          }
          if (memoryInitial) this.markMemoryInitialInjected(state);
          if (cardChanges.seen.length) this.markCardValueChangesSeen(cardChanges.seen);
        }
      };
      if (!state.place.groupId) {
        pendingMemoryEntry = { promptText: promptText.trim(), ...(rawUserText ? { text: rawUserText } : {}) };
        const queue = (state.pendingMemoryUsers ??= []);
        queue.push(pendingMemoryEntry);
        if (queue.length > 32) queue.splice(0, queue.length - 32);
      }
      if (isStreaming) {
        if (state.place.groupId && state.manager) {
          state.manager.appendCustomEntry(TURN_ORIGIN_TYPE, {
            userInitiated: Boolean(options.userInitiated),
            externalDriven: Boolean(options.externalDriven),
          });
        }
        await state.session!.steer(promptText, images.length ? images : undefined);
        commitInitial();
        if (options.workDone !== false) {
          state.turnWorkDone = true;
          state.turnDispatched = false;
        }
        if (options.userInitiated) {
          state.turnUserInitiated = true;
          state.turnBypassBusy = true;
          state.turnHandoffChain = undefined;
        }
        if (options.externalDriven) {
          state.turnExternalDriven = true;
        }
        queued = true;
        releaseDelivery();
      } else {
        // 新开独立回合：直接覆盖回合来源标志，避免继承上轮残留的 turnUserInitiated / turnExternalDriven
        state.turnWorkDone = options.workDone ?? true;
        state.turnUserInitiated = Boolean(options.userInitiated);
        state.turnExternalDriven = Boolean(options.externalDriven);
        state.turnBypassBusy = Boolean(options.bypassBusy || options.userInitiated);
        state.turnHandoffChain = options.topicHandoffChain?.length ? [...options.topicHandoffChain] : undefined;
        state.turnDelegation = false;
        state.turnDispatched = false;
        state.turnSilent = undefined;
        state.turnReacted = undefined;
        state.turnLastText = undefined;
        state.turnCardTitle = undefined;
        state.turnFailure = undefined;
        if (state.place.groupId && state.manager) {
          state.manager.appendCustomEntry(TURN_ORIGIN_TYPE, {
            userInitiated: Boolean(options.userInitiated),
            externalDriven: Boolean(options.externalDriven),
          });
        }
        await state.session!.prompt(promptText, {
          ...(images.length ? { images } : {}),
          preflightResult: () => {
            commitInitial();
            releaseDelivery();
          },
        });
        commitInitial();
      }
    } catch (error) {
      if (pendingMemoryEntry && state.pendingMemoryUsers) {
        const idx = state.pendingMemoryUsers.indexOf(pendingMemoryEntry);
        if (idx >= 0) state.pendingMemoryUsers.splice(idx, 1);
      }
      await this.fail(state, error);
    } finally {
      if (!queued) {
        unsubscribeReceived();
        read?.();
      }
      this.dropAnswer(state.assistantId, state.place, delegationId);
      releaseDelivery();
      if (state.pendingDelivery === delivery) state.pendingDelivery = undefined;
      state.running = Math.max(0, state.running - 1);
      if (!state.running) this.setActivity(state, null);
      this.clearInFlightIfIdle(state);
      this.clearStall(state);
      this.publishBusy(state);
      this.maybeRelease(state);
      outcome = this.finishTurn(state);
      if (state.running <= (state.pendingEvents?.length ?? 0) && !state.session?.isStreaming) {
        state.turnUserInitiated = false;
        state.turnExternalDriven = false;
        state.turnHandoffChain = undefined;
      }
      this.touch(state);
    }
    return outcome;
  }

  async stop(assistantId: string, place?: Place): Promise<void> {
    // 停的正是转来的那件事：连同它派的任务一起停，也告诉转来的那边是用户停的（那边再回到这里停这一轮）
    const delegationId = this.currentDelegation(assistantId, place);
    if (delegationId && (await this.runtime.delegations.stop(delegationId))) return;
    this.cancelPendingResume(assistantId, place);
    const state = this.routers.get(sessionKey(assistantId, place));
    if (state) {
      state.stalled = true;
      state.stoppedByUser = true;
      this.setActivity(state, null);
    }
    if (state) await this.abortOrForget(state);
  }

  /**
   * 停下这一轮。中断收不了尾（请求挂死）时，这份会话会一直算「还在跑」，之后的消息全排在它后面、永远没人回：
   * 等一小会儿还没停下，就把它从内存里丢掉，下一条消息重新打开会话（对话都存着）。
   * 挂着的那次调用以后要是收尾，只会动到丢掉的这份状态，不影响新会话。
   */
  private async abortOrForget(state: RouterState): Promise<void> {
    const session = state.session;
    if (!session) return;
    // 判断停没停下来之前，排着的事件先不送：不然刚停下它们就开了新的一轮，看起来像没停住
    state.stopping = (state.stopping ?? 0) + 1;
    try {
      const aborted = session.abort().catch(() => undefined);
      await Promise.race([aborted, new Promise((resolve) => setTimeout(resolve, this.stallReleaseMs).unref?.())]);
      if (this.routers.get(state.key) !== state || state.session !== session) return;
      // 排着没送的事件也记在 running 里，它们不算没停下来
      if (state.running === (state.pendingEvents?.length ?? 0) && !session.isStreaming) return;
      state.turnDispatched = false;
      state.turnWorkDone = false;
      state.turnUserInitiated = false;
      state.turnExternalDriven = false;
      state.turnBypassBusy = false;
      state.turnHandoffChain = undefined;
      state.turnCardTitle = undefined;
      const pending = state.pendingEvents?.splice(0) ?? [];
      this.forgetSession(state.assistantId, state.place);
      this.publishBusy(state);
      // 排着的事件（多半是任务的结果）换到重新打开的会话里送，不跟这份会话一起丢
      for (const event of pending) {
        const settle = (success: boolean) => event.waiters.forEach((resolve) => resolve(success));
        void this.pushEvent(state.assistantId, event.text, event.details, event.knowledgeQuery, state.place).then(settle, () => settle(false));
      }
    } finally {
      state.stopping -= 1;
      if (!state.stopping) this.drainEvents(state);
    }
  }

  hasPendingResume(assistantId: string, place?: Place): boolean {
    return this.pendingResumes.has(sessionKey(assistantId, place));
  }

  cancelPendingResume(assistantId: string, place?: Place): void {
    const key = sessionKey(assistantId, place);
    const pending = this.pendingResumes.get(key);
    if (!pending) return;
    pending.cancelled = true;
    this.pendingResumes.delete(key);
    this.publishPlaceSummary(assistantId, place);
  }

  isBusy(assistantId: string, place?: Place): boolean {
    const key = sessionKey(assistantId, place);
    const state = this.routers.get(key);
    // 只看助手自己在不在回复：任务不阻塞对话，任务的进度在任务卡上，不再算进来（不然任务跑多久「…」就挂多久）
    return (state?.running ?? 0) > 0 || (state?.session?.isStreaming ?? false) || this.pendingResumes.has(key);
  }

  /** 有没有哪个会话还在回复、正要打开或等着续跑（没有了才能把这个用户停掉）。 */
  working(): boolean {
    return this.pendingResumes.size > 0 || [...this.routers.values()].some((state) => state.running > 0 || Boolean(state.opening) || Boolean(state.session?.isStreaming) || Boolean(state.session?.isCompacting));
  }

  /** 正在说的这一轮是在回用户（回他的话，或者他刚答了卡片）时，回到他说话的那个聊天；助手自己主动说的没有。 */
  replyTo(assistantId: string, place?: Place): Destination | undefined {
    const state = this.routers.get(sessionKey(assistantId, place));
    return state?.turnDestination ?? (state?.turnUserInitiated ? this.runtime.channels.lastSpoke(nodeOf(assistantId, place, this.store)) : undefined);
  }

  /** 这个会话的上下文用了多少（聊天里的 /status 用）；会话没打开就没有。 */
  contextUsage(assistantId: string, place?: Place): { tokens: number; contextWindow: number; percent: number } | undefined {
    const state = this.routers.get(sessionKey(assistantId, place));
    const usage = state?.session?.getContextUsage();
    if (!usage || usage.tokens === null || usage.tokens === undefined || !usage.contextWindow) return undefined;
    const percent =
      usage.percent !== null && usage.percent !== undefined
        ? Math.round(usage.percent)
        : Math.round((usage.tokens / usage.contextWindow) * 100);
    return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent };
  }

  /** 这个群里正在说话的成员（左栏小橙点、群状态行用）。 */
  busyMembers(groupId: string): string[] {
    const busy = new Set<string>();
    for (const state of this.routers.values()) {
      if (state.place.groupId !== groupId) continue;
      if ((state.running ?? 0) > 0 || state.session?.isStreaming) busy.add(state.assistantId);
    }
    for (const pending of this.pendingResumes.values()) {
      if (pending.place.groupId === groupId && !pending.cancelled) busy.add(pending.assistantId);
    }
    return [...busy];
  }

  /** 这个群里正在说话的成员各自在做什么（页面刚打开时补上「正在思考」）。 */
  groupActivity(groupId: string): Record<string, RouterActivity> {
    const activity: Record<string, RouterActivity> = {};
    for (const state of this.routers.values()) if (state.place.groupId === groupId && state.activity) activity[state.assistantId] = state.activity;
    return activity;
  }

  /** 等到这个助手没有在跑的回复，并且会话条目已经落定（测试和冒烟用）。 */
  async waitIdle(assistantId: string, timeoutMs = 15_000, place?: Place): Promise<void> {
    const key = sessionKey(assistantId, place);
    const started = Date.now();
    let stable = 0;
    let lastCount = -1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    while (Date.now() - started < timeoutMs) {
      const state = this.routers.get(key);
      const busy = (state?.running ?? 0) > 0 || (state?.session?.isStreaming ?? false) || this.pendingResumes.has(key);
      const count = state?.manager?.getEntryCount() ?? -1;
      if (!busy) {
        stable = count === lastCount ? stable + 1 : 0;
        if (stable >= 2) return;
      } else {
        stable = 0;
      }
      lastCount = count;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * 这个会话的实际消息记录（单聊或群里的那一份）：数轮次用。
   * 会话开着就取内存里的，没开就读文件；读不到就是空的。
   */
  sessionEntries(assistantId: string, place?: Place): SessionEntry[] {
    return this.entries(assistantId, place);
  }

  /** 单聊或话题里用户和助手说过的可见消息；卡片、工具调用和系统事件已排除。 */
  messageHistory(assistantId: string, place?: Place): Array<Extract<Item, { kind: "user" | "assistant" }>> {
    return this.allItems(assistantId, place).filter((item): item is Extract<Item, { kind: "user" | "assistant" }> => item.kind === "user" || item.kind === "assistant");
  }

  /** 给单聊或话题里最新的一条用户消息（或指定的那条）点表情回应；再点会换掉。 */
  react(assistantId: string, emoji: string, itemId?: string, place?: Place): { ok: true; itemId: string } | { ok: false; error: string } {
    this.assistant(assistantId);
    const cached = this.tailCache(assistantId, place);
    const target = cached.items.findLast((item) => item.kind === "user" && (!itemId || item.id === itemId))
      ?? (cached.hasMoreBefore && itemId ? this.allItems(assistantId, place).findLast((item) => item.kind === "user" && item.id === itemId) : undefined);
    if (!target || target.kind !== "user") return { ok: false, error: "对话里还没有用户的消息，无法添加表情回应。" };
    const all = this.stateOf(assistantId, place).reactions ?? {};
    const forItem = { ...(all[target.id] ?? {}), [assistantId]: emoji };
    this.saveStateOf(assistantId, { reactions: { ...all, [target.id]: forItem } }, place);
    const reactions = reactionsList(forItem);
    this.emitItem(assistantId, { ...target, ...(reactions ? { reactions } : {}) }, place);
    return { ok: true, itemId: target.id };
  }

  /** 从主会话、话题会话或群成员会话按轮切出步骤列表，复用 deriveSteps 的解析。 */
  turnTranscript(
    assistantId: string,
    itemId: string,
    place?: Place,
    extra?: { displayItemId?: string; match?: { text?: string; at?: string }; since?: string },
  ): TurnTranscript | null {
    const assistant = this.store.assistant(assistantId);
    if (!assistant) return null;
    const state = this.routers.get(sessionKey(assistantId, place));
    const entries = state?.manager ? state.manager.getEntries() : this.sessionLog(assistantId, place).entries<any>();
    const running = Boolean(state && (state.running > 0 || state.session?.isStreaming || state.activity));
    const group = place?.groupId ? this.store.group(place.groupId) : undefined;
    const topic = place?.topicId ? this.store.assistantTopic(assistantId, place.topicId) : undefined;
    const cwd = (group ? resolveCwd(groupNodeOf(group), this.store).value : undefined) ?? topic?.cwd ?? assistant.cwd ?? "";
    // 这段会话当前用掉的上下文比例：会话开着才有；拿不到就不带，不显示假数字
    const contextPercent = contextPercentOf(state?.session?.getContextUsage());
    return deriveTurnTranscript(entries, {
      assistantId,
      ...(place?.groupId ? { groupId: place.groupId } : {}),
      ...(place?.topicId ? { topicId: place.topicId } : {}),
      itemId,
      ...(extra?.displayItemId ? { displayItemId: extra.displayItemId } : {}),
      ...(extra?.match ? { match: extra.match } : {}),
      ...(extra?.since ? { since: extra.since } : {}),
      running,
      runningStartedAt: state?.turnStartedAt,
      runningLastStepAt: state?.turnLastStepAt,
      runningThinking: running ? state?.thinkingText : undefined,
      cwd,
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      ...(state ? { runningModel: this.currentModelRef(state) } : {}),
      mcpServers: pluginToolDisplayNames(this.runtime.plugins),
      resolvePath: (path) => resolveMovedPath(this.runtime.home, path),
      memory: this.runtime.memory,
    });
  }

  /**
   * 群聊（含群话题）按轮查步骤：
   * - itemId === "current"：按成员 + 群定位该成员正在跑的那一轮；
   * - 其他 itemId：先按群时间线条目找到发言成员与会话定位，再复用 turnTranscript 切出那一轮。
   */
  groupTurnTranscript(groupId: string, itemId: string, assistantId?: string, since?: string): TurnTranscript | null {
    const group = this.store.group(groupId);
    if (!group) return null;
    if (itemId === "current") {
      if (!assistantId) return null;
      return this.turnTranscript(assistantId, "current", { groupId }, since ? { since } : undefined);
    }
    const item = readGroupWindowFromLog(this.store.groupTimeline(groupId), { around: itemId, limit: 5 }).items.find((entry) => entry.id === itemId)
      ?? this.store.groupItems(groupId).find((entry) => entry.id === itemId);
    if (item) {
      if (item.kind !== "assistant" || item.speaker === "user") return null;
      if (assistantId && item.speaker !== assistantId) return null;
      return this.turnTranscript(
        item.speaker,
        item.turn?.sessionItemId ?? item.id,
        { groupId },
        { displayItemId: item.id, match: { text: item.text, at: item.at } },
      );
    }
    if (!assistantId) return null;
    return this.turnTranscript(assistantId, itemId, { groupId });
  }

  /** 刚结束的那一轮若用过工具，返回附在回复上的轻量摘要（含群成员会话定位 id）。 */
  lastCompletedTurnSummary(assistantId: string, place?: Place): TurnSummary | undefined {
    const state = this.routers.get(sessionKey(assistantId, place));
    const entries = state?.manager ? state.manager.getEntries() : this.sessionLog(assistantId, place).entries<any>();
    const turn = deriveTurnTranscript(entries, {
      assistantId,
      ...(place?.groupId ? { groupId: place.groupId } : {}),
      ...(place?.topicId ? { topicId: place.topicId } : {}),
      itemId: "current",
      running: false,
      mcpServers: pluginToolDisplayNames(this.runtime.plugins),
      resolvePath: (path) => resolveMovedPath(this.runtime.home, path),
      memory: this.runtime.memory,
    });
    if (!turn || turn.toolCount <= 0) return undefined;
    return {
      tools: turn.toolCount,
      ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
      ...(turn.itemId ? { sessionItemId: turn.itemId } : {}),
    };
  }

  items(assistantId: string, options: { before?: string; around?: string; limit?: number } = {}, place?: Place): ItemsPage {
    const rawLimit = options.limit ?? 50;
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 50, 200));
    const cached = this.tailCache(assistantId, place);

    let slice: Item[];
    let hasMore: boolean;
    let hasMoreAfter: boolean | undefined;

    if (options.around) {
      const idx = cached.positions.get(options.around);
      const halfBefore = Math.floor((limit - 1) / 2);
      if (idx !== undefined && (!cached.hasMoreBefore || idx >= halfBefore)) {
        let start = Math.max(0, idx - halfBefore);
        const end = Math.min(cached.items.length, start + limit);
        start = Math.max(0, end - limit);
        slice = cached.items.slice(start, end);
        hasMore = start > 0 || cached.hasMoreBefore;
        hasMoreAfter = end < cached.items.length;
      } else if (!cached.hasMoreBefore) {
        const start = Math.max(0, cached.items.length - limit);
        slice = cached.items.slice(start);
        hasMore = start > 0;
        hasMoreAfter = false;
      } else {
        const state = this.routers.get(sessionKey(assistantId, place));
        const res = state?.manager
          ? readSessionWindowFromEntries(state.manager.getEntries(), { around: options.around, limit })
          : readSessionWindowFromLog(
              this.sessionLog(assistantId, place),
              { around: options.around, limit },
              this.ensureSessionHead(assistantId, place, true).assistantCount ?? 0,
            );
        slice = res.items;
        hasMore = res.hasMore;
        hasMoreAfter = res.hasMoreAfter;
      }
    } else if (options.before) {
      const idx = cached.positions.get(options.before);
      if (idx !== undefined && (idx >= limit || !cached.hasMoreBefore)) {
        const start = Math.max(0, idx - limit);
        slice = cached.items.slice(start, idx);
        hasMore = start > 0 || cached.hasMoreBefore;
      } else if (!cached.hasMoreBefore) {
        const start = Math.max(0, cached.items.length - limit);
        slice = cached.items.slice(start);
        hasMore = start > 0;
      } else {
        const state = this.routers.get(sessionKey(assistantId, place));
        const res = state?.manager
          ? readSessionWindowFromEntries(state.manager.getEntries(), { before: options.before, limit })
          : readSessionWindowFromLog(
              this.sessionLog(assistantId, place),
              { before: options.before, limit },
              this.ensureSessionHead(assistantId, place, true).assistantCount ?? 0,
            );
        slice = res.items;
        hasMore = res.hasMore;
      }
    } else {
      const start = Math.max(0, cached.items.length - limit);
      slice = cached.items.slice(start);
      hasMore = start > 0 || cached.hasMoreBefore;
    }

    const storedReactions = this.stateOf(assistantId, place).reactions;
    const page = slice.map((item) => {
      if (item.kind !== "user") return item;
      const reactions = reactionsList(storedReactions?.[item.id]);
      return reactions ? { ...item, reactions } : item;
    });
    const jobIds = new Set(page.filter((item) => item.kind === "job").map((item) => (item as { jobId: string }).jobId));
    const draftIds = new Set(
      page.filter((item) => item.kind === "draft").map((item) => (item as { draftId: string }).draftId),
    );
    const approvalIds = new Set(
      page.filter((item) => item.kind === "question").map((item) => (item as { approvalId: string }).approvalId),
    );
    const allCards = this.store.cards();
    const scopedSourceCards = allCards.filter(
      (card) => card.source && card.owner.type === "assistant" && card.owner.assistantId === assistantId && samePlace(placeOf(card), place),
    );
    const resolvedPage = scopedSourceCards.length
      ? page.map((item) => {
        if (item.kind !== "assistant" || item.cards?.length) return item;
        const recovered = recoverInlineCards(item.id, item.text, scopedSourceCards);
        return recovered ? { ...item, cards: recovered } : item;
      })
      : page;
    const cardIds = new Set(
      resolvedPage.flatMap((item) => (item.kind === "card" ? [item.cardId] : item.kind === "assistant" ? (item.cards ?? []).filter((id): id is string => Boolean(id)) : [])),
    );
    const ids = new Set(resolvedPage.filter((item) => item.kind === "delegation").map((item) => (item as { delegationId: string }).delegationId));
    const delegations = ids.size ? this.store.delegations().filter((item) => ids.has(item.id)) : [];
    for (const delegation of delegations) {
      for (const id of delegation.jobIds) jobIds.add(id);
      for (const id of delegation.approvalIds ?? []) approvalIds.add(id);
    }
    const convKind = place?.topicId ? "topic" : "assistant";
    const convId = place?.topicId ?? assistantId;
    const pageIds = new Set(resolvedPage.map((item) => item.id));
    const starredIds = pageIds.size
      ? this.store.stars().filter((star) => star.conversation.kind === convKind && star.conversation.id === convId && pageIds.has(star.itemId)).map((star) => star.itemId)
      : [];
    return {
      items: resolvedPage,
      approvals: approvalIds.size ? this.store.approvals().filter((approval) => approvalIds.has(approval.id)) : [],
      jobs: [...jobIds].flatMap((id) => { const job = this.store.job(id); return job ? [job] : []; }),
      drafts: draftIds.size ? this.store.drafts().filter((draft) => draftIds.has(draft.id)) : [],
      cards: cardIds.size ? allCards.filter((card) => cardIds.has(card.id)).map(publicCardRecord) : [],
      delegations,
      hasMore,
      ...(hasMoreAfter !== undefined ? { hasMoreAfter } : {}),
      ...(starredIds.length ? { starredIds } : {}),
    };
  }

  private advanceReadAt(assistantId: string, at: Iso, place?: Place): void {
    const current = this.stateOf(assistantId, place).readAt;
    if (!current || at > current) {
      this.saveStateOf(assistantId, { readAt: at }, place);
    }
  }

  /**
   * 用户主动发消息时推进该会话的已读时间：在此之前结束的任务/转交与历史消息都算看过。
   * 默认取 now - 1ms，确保同一毫秒内紧随其后的本轮助手回复仍严格晚于 readAt、正确计入未读；
   * 若本会话已有落在同一毫秒内结束的任务/转交，则推进到该时间戳（不超过 now），且绝不倒退已有 readAt。
   */
  private advanceReadAtForSend(assistantId: string, place?: Place): void {
    if (place?.groupId) return;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let targetAt = new Date(nowMs - 1).toISOString();
    const topicId = place?.topicId || undefined;
    for (const job of this.store.jobs()) {
      if (job.assistantId !== assistantId || job.groupId || (job.topicId || undefined) !== topicId) continue;
      if (job.endedAt && job.endedAt <= nowIso && job.endedAt > targetAt) targetAt = job.endedAt;
    }
    for (const delegation of this.store.delegations()) {
      if (delegation.fromGroupId || delegation.from !== assistantId || (delegation.fromTopicId || undefined) !== topicId) continue;
      if (delegation.endedAt && delegation.endedAt <= nowIso && delegation.endedAt > targetAt) targetAt = delegation.endedAt;
    }
    this.advanceReadAt(assistantId, targetAt, place);
  }

  read(assistantId: string, place?: Place): void {
    this.advanceReadAt(assistantId, new Date().toISOString(), place);
    this.publishPlaceSummary(assistantId, place);
  }

  unread(assistantId: string, place?: Place): number {
    const readAt = this.stateOf(assistantId, place).readAt;
    // 从没记过已读：从现在开始算，以前的都当读过。不记的话未读永远是 0，前端也就永远不会来标已读
    if (!readAt) {
      this.saveStateOf(assistantId, { readAt: new Date().toISOString() }, place);
      return 0;
    }
    const { key, manager, version } = this.cacheVersion(assistantId, place);
    const hit = this.getCachedTailHit(key, manager, version);
    const times = hit ? hit.assistantTimes : this.ensureSessionHead(assistantId, place, false).recentAssistantTimes;
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid] <= readAt) lo = mid + 1;
      else hi = mid;
    }
    return times.length - lo;
  }

  last(assistantId: string, place?: Place): { text: string; at: Iso } | undefined {
    const { key, manager, version } = this.cacheVersion(assistantId, place);
    const hit = this.getCachedTailHit(key, manager, version);
    if (hit) return hit.last;
    return this.ensureSessionHead(assistantId, place, false).last;
  }

  activityOf(assistantId: string, place?: Place): RouterActivity | null {
    return this.routers.get(sessionKey(assistantId, place))?.activity ?? null;
  }

  /** 当前活跃会话绑定的云桌面会话（如有）。 */
  sessionDesktop(assistantId: string, place?: Place): DesktopToolSession | undefined {
    return this.routers.get(sessionKey(assistantId, place))?.desktop;
  }

  /** 某块屏幕被删除后，将所有仍指向它的活跃 Router 会话切回各自默认主屏。 */
  async resetDeletedDesktopScreen(screenId: string): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const state of this.routers.values()) {
      if (state.desktop?.screenId !== screenId) continue;
      const primaryId = this.runtime.desktopScreens.primaryScreenId(state.assistantId);
      tasks.push(
        state.desktop.switchScreen(primaryId).catch((error) => {
          console.error(`已删屏幕回退主屏失败（${state.key} / ${screenId}）：`, error instanceof Error ? error.message : String(error));
        }),
      );
    }
    await Promise.all(tasks);
  }

  private suggestionKey(assistantId: string, place?: Place): string {
    return place?.groupId ? `group:${place.groupId}` : place?.topicId ? `topic:${place.topicId}` : assistantId;
  }

  /** 这一条现在还有没有对应的会话：助手还在，群或话题还开着。 */
  private suggestionKeyLives(key: string): boolean {
    if (key.startsWith("group:")) {
      const group = this.store.group(key.slice("group:".length));
      return Boolean(group) && !group!.closedAt;
    }
    if (key.startsWith("topic:")) {
      const topic = key.slice("topic:".length);
      return this.store.assistants().some((assistant) => {
        const found = this.store.assistantTopic(assistant.id, topic);
        return Boolean(found) && !found!.closedAt;
      });
    }
    return Boolean(this.store.assistant(key));
  }

  /** 启动时读回来（每次部署都会重启）：格式不对的条目丢掉，不拦住启动。 */
  private loadSuggestions(): void {
    try {
      const raw = userDb(this.runtime.home).read<{ items?: unknown }>(SUGGESTIONS_FILE, {});
      const items = raw.items && typeof raw.items === "object" ? (raw.items as Record<string, unknown>) : {};
      for (const [key, value] of Object.entries(items)) {
        if (!Array.isArray(value) || !value.length || !value.every((line) => typeof line === "string" && line.trim())) continue;
        try {
          if (!this.suggestionKeyLives(key)) continue;
        } catch {
          continue;
        }
        this.suggestions.set(key, value.slice(0, 3));
      }
    } catch (error) {
      console.error("读取推荐提问失败：", error);
    }
  }

  private saveSuggestions(): void {
    try {
      userDb(this.runtime.home).write(SUGGESTIONS_FILE, { items: Object.fromEntries(this.suggestions) });
    } catch (error) {
      console.error("保存推荐提问失败：", error);
    }
  }

  suggestionsFor(assistantId: string, place?: Place): string[] | undefined {
    if (!backgroundSettings(this.runtime.settings.settings.general).followUp) return undefined;
    return this.suggestions.get(this.suggestionKey(assistantId, place));
  }

  clearSuggestions(assistantId: string, place?: Place): void {
    const key = this.suggestionKey(assistantId, place);
    this.suggestionEpoch.set(key, (this.suggestionEpoch.get(key) ?? 0) + 1);
    const had = this.suggestions.delete(key);
    if (!had) return;
    this.saveSuggestions();
    this.publishPlaceSummary(assistantId, place);
  }

  /** 设置里关掉推荐提问：清掉所有会话存着的推荐并推给界面，正在想的那一轮也不收结果。 */
  clearAllSuggestions(): void {
    const keys = [...this.suggestions.keys()];
    if (!keys.length) return;
    const places: { assistantId: string; place?: Place }[] = [];
    for (const key of keys) {
      const place = this.placeOfSuggestionKey(key);
      if (place) places.push(place);
    }
    this.suggestions.clear();
    for (const key of keys) this.suggestionEpoch.set(key, (this.suggestionEpoch.get(key) ?? 0) + 1);
    this.saveSuggestions();
    for (const item of places) this.publishPlaceSummary(item.assistantId, item.place);
  }

  /** 推荐提问的键：群是 group:<gid>，话题是 topic:<tid>（话题 id 全局唯一），其余是助手 id。 */
  private placeOfSuggestionKey(key: string): { assistantId: string; place?: Place } | undefined {
    if (key.startsWith("group:")) {
      const groupId = key.slice("group:".length);
      const group = this.store.group(groupId);
      return group ? { assistantId: group.ownerId, place: { groupId } } : undefined;
    }
    if (key.startsWith("topic:")) {
      const topicId = key.slice("topic:".length);
      for (const assistant of this.store.assistants()) {
        if (this.store.assistantTopic(assistant.id, topicId)) return { assistantId: assistant.id, place: { topicId } };
      }
      return undefined;
    }
    return { assistantId: key };
  }

  /** 在一轮真正停下后后台生成推荐提问；结果只接受当前这一轮。开关关着就一次都不调模型。 */
  async generateSuggestionsFor(assistantId: string, place?: Place): Promise<void> {
    if (!backgroundSettings(this.runtime.settings.settings.general).followUp) return;
    const key = this.suggestionKey(assistantId, place);
    const epoch = this.suggestionEpoch.get(key) ?? 0;
    const assistant = this.store.assistant(assistantId);
    if (!assistant) return;
    try {
      await this.runtime.models.get();
      const effective = assistantForPlace(this.store, assistant, place, this.runtime.models, this.runtime.settings.settings.models);
      const pick = backgroundModelPick("assist", this.runtime.settings.settings.models, this.runtime.models, { assistant: effective, thinking: "off" });
      if (!pick) return;
      const model = await this.runtime.pi.model(pick.ref);
      const turns = place?.groupId
        ? groupHistory(this.store.groupItems(place.groupId), (speaker) => speaker === "user" ? "用户" : this.store.assistant(speaker)?.name ?? speaker, MAX_FOLLOW_UP_HISTORY_CHARS)
        : routerHistory(this.entries(assistantId, place));
      const suggestions = await generateFollowUpSuggestions(await this.runtime.pi.runtime(), model, turns, { home: this.runtime.home, assistantId });
      if ((this.suggestionEpoch.get(key) ?? 0) !== epoch || !suggestions.length) return;
      const state = this.routers.get(sessionKey(assistantId, place));
      if (state && (state.running > 0 || state.session?.isStreaming || this.hasIdleWork(state))) return;
      this.suggestions.set(key, suggestions);
      this.saveSuggestions();
      this.publishPlaceSummary(assistantId, place);
    } catch (error) {
      console.error("推荐提问准备失败：", error instanceof Error ? error.message : String(error));
    }
  }

  summary(assistant: Assistant): AssistantSummary {
    const last = this.last(assistant.id);
    const channel = this.runtime.channels.badgeFor({ kind: "assistant", assistantId: assistant.id });
    return {
      ...assistant,
      ...(last ? { last } : {}),
      unread: this.unread(assistant.id),
      ...(this.store.state(assistant.id).readAt ? { readAt: this.store.state(assistant.id).readAt } : {}),
      busy: this.isBusy(assistant.id),
      activity: this.routers.get(assistant.id)?.activity ?? null,
      todos: readTodos(assistantTodos(this.runtime.home, assistant.id)),
      ...(this.suggestionsFor(assistant.id)?.length ? { suggestions: this.suggestionsFor(assistant.id) } : {}),
      ...(channel ? { channel } : {}),
    };
  }

  profile(assistantId: string): Profile {
    const assistant = this.assistant(assistantId);
    return {
      assistant: this.summary(assistant),
      rules: this.store.rules(assistantId),
      routines: this.store.routines().filter((routine) => routine.assistantId === assistantId),
      worklog: this.store.worklog(assistantId),
    };
  }

  bootstrap(): Bootstrap {
    const jobCutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const update = this.runtime.update.status();
    const pluginUpdates = this.runtime.pluginUpdates.sync();
    const appUpdates = this.runtime.appUpdates.sync();
    return {
      assistants: this.store.assistants().map((assistant) => this.summary(assistant)),
      assistantTopics: this.runtime.assistantTopics.allSummaries(),
      jobs: this.runtime.jobs.bootstrapJobs(jobCutoff),
      routines: this.store.routines(),
      approvals: this.store.pendingApprovals().filter((approval) => approval.status === "pending" && approval.source !== "job"),
      delegations: this.store.delegations(),
      settings: this.runtime.settings.get(),
      desktop: { ...this.runtime.desktop.clientView(), ...this.runtime.desktopScreens.desktopVersionState() },
      homeSuggestions: this.runtime.homeSuggestions.items(),
      avatars: this.runtime.avatarGen.view(),
      faces: [...this.runtime.faces.list()],
      ...(update ? { update } : {}),
      pluginUpdates,
      appUpdates,
      ...(this.runtime.channels.store.hasLines() ? { hasChannels: true } : {}),
      feedUnreadCount: this.runtime.feed.unreadCount(),
    };
  }

  /** 正常关机前记录仍在跑的会话，供下次启动更准确地判断被打断的回合。 */
  recordShutdownTurns(): void {
    const records = new Map<string, ShutdownTurnRecord>();
    const now = new Date().toISOString();
    for (const state of this.routers.values()) {
      if (state.stalled || state.disposed) continue;
      if (state.running > 0 || state.session?.isStreaming || Boolean(state.opening)) {
        records.set(state.key, {
          assistantId: state.assistantId,
          place: placeOf(state.place),
          stoppedAt: now,
          userInitiated: state.turnUserInitiated,
          externalDriven: state.turnExternalDriven,
        });
      }
    }
    for (const [key, pending] of this.pendingResumes) {
      if (pending.cancelled || records.has(key)) continue;
      records.set(key, {
        assistantId: pending.assistantId,
        place: placeOf(pending.place),
        stoppedAt: now,
        ...(pending.userInitiated !== undefined ? { userInitiated: pending.userInitiated } : {}),
        ...(pending.externalDriven !== undefined ? { externalDriven: pending.externalDriven } : {}),
      });
    }
    if (records.size) userDb(this.runtime.home).write(SHUTDOWN_TURNS_FILE, [...records.values()]);
    else userDb(this.runtime.home).remove(SHUTDOWN_TURNS_FILE);
  }

  private takeShutdownTurns(): Map<string, ShutdownTurnRecord> {
    const db = userDb(this.runtime.home);
    if (!db.has(SHUTDOWN_TURNS_FILE)) return new Map();
    try {
      const raw = db.read<unknown>(SHUTDOWN_TURNS_FILE, []);
      if (!Array.isArray(raw)) return new Map();
      const map = new Map<string, ShutdownTurnRecord>();
      for (const item of raw) {
        if (!item || typeof item !== "object" || typeof (item as { assistantId?: unknown }).assistantId !== "string") continue;
        const rec = item as Partial<ShutdownTurnRecord> & { assistantId: string };
        const place = placeOf(rec.place);
        map.set(sessionKey(rec.assistantId, place), {
          assistantId: rec.assistantId,
          place,
          stoppedAt: typeof rec.stoppedAt === "string" ? rec.stoppedAt : "",
          ...(typeof rec.userInitiated === "boolean" ? { userInitiated: rec.userInitiated } : {}),
          ...(typeof rec.externalDriven === "boolean" ? { externalDriven: rec.externalDriven } : {}),
        });
      }
      return map;
    } catch {
      return new Map();
    } finally {
      db.remove(SHUTDOWN_TURNS_FILE);
    }
  }

  private sessionClosed(assistantId: string, place: Place): boolean {
    if (place.topicId) return Boolean(this.store.assistantTopic(assistantId, place.topicId)?.closedAt);
    if (place.groupId) return Boolean(this.store.group(place.groupId)?.closedAt);
    return false;
  }

  private isInterruptedDelegationTurn(inspection: InterruptedInspection): boolean {
    const delegationId = inspection.eventDetails?.delegationId;
    if (!delegationId) return false;
    return this.store.delegation(delegationId)?.status === "interrupted";
  }

  private hasPendingRouterApproval(assistantId: string, place: Place): boolean {
    return this.store.pendingApprovals().some((approval) =>
      approval.status === "pending" &&
      approval.source === "router" &&
      samePlace(placeOf(approval), place) &&
      (place.groupId !== undefined || approval.assistantId === assistantId),
    );
  }

  private appendStartupNote(assistantId: string, place: Place, text: string, restartResumed?: boolean): void {
    if (place.groupId) {
      this.runtime.groups.recordRestartNote(place.groupId, assistantId, text);
      if (restartResumed !== undefined) {
        const manager = openExistingSessionManager(this.sessionLog(assistantId, place), this.store.home);
        manager?.appendCustomEntry(RESTART_TYPE, { resumed: restartResumed });
      }
      return;
    }
    const key = sessionKey(assistantId, place);
    const log = this.sessionLog(assistantId, place), lead = this.tailLead(assistantId, place);
    const { id, at } = log.appendCustom(this.store.home, ITEM_TYPE, { kind: "note", icon: "info", text });
    if (restartResumed !== undefined) log.appendCustom(this.store.home, RESTART_TYPE, { resumed: restartResumed });
    this.itemCache.delete(key);
    this.syncSessionHead(assistantId, place);
    this.emitItem(assistantId, { kind: "note", icon: "info", text, ...(lead ? { lead: true } : {}), id, at }, place);
  }

  /**
   * 重启恢复：扫描所有对话会话（单聊、助手话题、群成员），结合关机快照找出被打断的回合，
   * 补全悬空工具调用的结果、写入可见系统提示，并将近期回合按顺序排入续跑队列。
   */
  async recover(now = Date.now()): Promise<void> {
    let releaseRecover!: () => void;
    const lock = new Promise<void>((resolve) => { releaseRecover = resolve; });
    this.recoveringPromise = lock;
    const tasks: ResumeTask[] = [];
    try {
      const shutdownTurns = this.takeShutdownTurns();
      const targets: { assistantId: string; place: Place; log: SessionLog }[] = [
        ...this.store.assistants().flatMap((assistant) => [
          { assistantId: assistant.id, place: {}, log: this.store.routerLog(assistant.id) },
          ...this.store.assistantTopics(assistant.id).map((topic) => ({
            assistantId: assistant.id,
            place: { topicId: topic.id },
            log: this.store.assistantTopicLog(assistant.id, topic.id),
          })),
        ]),
        ...this.store.groups().flatMap((group) =>
          group.members.map((assistantId) => ({
            assistantId,
            place: { groupId: group.id },
            log: this.store.groupMemberLog(group.id, assistantId),
          })),
        ),
      ];

      const detected: { assistantId: string; place: Place; key: string; log: SessionLog; inspection: InterruptedInspection }[] = [];
      for (const target of targets) {
        const key = sessionKey(target.assistantId, target.place);
        const shutdownRecord = shutdownTurns.get(key);
        const fromShutdown = Boolean(shutdownRecord);
        const inFlight = this.isInFlight(target.assistantId, target.place);
        const stat = target.log.stat();
        const recentlyModified = stat !== undefined && now - stat.mtimeMs <= RECOVER_RECENT_WINDOW_MS;
        if (!inFlight && !fromShutdown && !recentlyModified) continue;

        const existingState = this.routers.get(key);
        if (existingState && !existingState.running && !existingState.session?.isStreaming) {
          this.close(existingState);
          this.routers.delete(key);
        }

        if (!stat) {
          if (fromShutdown && target.place.groupId) {
            const lastGroupUser = this.store.groupItems(target.place.groupId).findLast((item) => item.kind === "user");
            const lastUserMessageAt = lastGroupUser ? parseEntryTimestamp(lastGroupUser.at) : undefined;
            detected.push({
              ...target,
              key,
              inspection: {
                danglingTools: [],
                interruptedReason: "shutdown",
                interruptedToolNames: [],
                turnOrigin: {
                  userInitiated: Boolean(shutdownRecord?.userInitiated) && !shutdownRecord?.externalDriven,
                  externalDriven: Boolean(shutdownRecord?.externalDriven),
                },
                undeliveredUsers: [],
                lastUserMessageAt,
                alreadyNoted: false,
                alreadyDeclinedResume: false,
              },
            });
          } else if (inFlight) {
            this.setInFlight(target.assistantId, target.place, false);
          }
          continue;
        }

        if (!fromShutdown && !hasPossibleInterruptionFromTail(target.log, TERMINATING_TOOLS)) {
          if (inFlight) this.setInFlight(target.assistantId, target.place, false);
          continue;
        }

        const manager = openExistingSessionManager(target.log, this.store.home);
        if (!manager) {
          if (inFlight && !fromShutdown) this.setInFlight(target.assistantId, target.place, false);
          continue;
        }

        const inspection = inspectInterruptedSession(manager.getBranch(), manager.buildSessionProjection().entries, fromShutdown, {
          isGroup: Boolean(target.place.groupId),
          ...(shutdownRecord ? { shutdownRecord } : {}),
        });
        if (inspection.danglingTools.length > 0) {
          for (const tool of inspection.danglingTools) {
            manager.appendMessage({
              role: "toolResult",
              toolCallId: tool.id,
              toolName: tool.name,
              content: [{ type: "text", text: danglingToolCallResultText(tool.name) }],
              isError: true,
              timestamp: now,
            });
          }
          this.itemCache.delete(key);
          this.syncSessionHead(target.assistantId, target.place);
        }

        if (!inspection.interruptedReason) {
          if (inFlight) this.setInFlight(target.assistantId, target.place, false);
          continue;
        }
        if (inspection.alreadyDeclinedResume && !fromShutdown) {
          if (inFlight) this.setInFlight(target.assistantId, target.place, false);
          continue;
        }
        if (inspection.lastUserMessageAt === undefined && target.place.groupId && fromShutdown) {
          const lastGroupUser = this.store.groupItems(target.place.groupId).findLast((item) => item.kind === "user");
          if (lastGroupUser) inspection.lastUserMessageAt = parseEntryTimestamp(lastGroupUser.at);
        }
        detected.push({ ...target, key, inspection });
      }

      for (const item of detected) {
        if (this.disposed) break;
        const recent = item.inspection.lastUserMessageAt !== undefined && now - item.inspection.lastUserMessageAt <= INTERRUPTED_RESUME_WINDOW_MS;
        const canResume =
          recent &&
          !this.sessionClosed(item.assistantId, item.place) &&
          !this.isInterruptedDelegationTurn(item.inspection) &&
          !this.hasPendingRouterApproval(item.assistantId, item.place) &&
          !(await this.modelGap(item.assistantId, item.place));

        if (!item.inspection.alreadyNoted || !canResume) {
          const noteText = canResume
            ? t("Hob 重启过，刚才这一轮被打断了，正在接着做")
            : t("Hob 重启过，刚才这一轮被打断了");
          this.appendStartupNote(item.assistantId, item.place, noteText, canResume);
        } else {
          const manager = openExistingSessionManager(item.log, this.store.home);
          manager?.appendCustomEntry(RESTART_TYPE, { resumed: canResume });
          this.itemCache.delete(item.key);
          this.syncSessionHead(item.assistantId, item.place);
        }

        if (canResume) {
          const token = {
            assistantId: item.assistantId,
            place: item.place,
            cancelled: false,
            userInitiated: item.inspection.turnOrigin.userInitiated,
            externalDriven: item.inspection.turnOrigin.externalDriven,
          };
          this.pendingResumes.set(item.key, token);
          this.publishPlaceSummary(item.assistantId, item.place);
          tasks.push({ key: item.key, assistantId: item.assistantId, place: item.place, inspection: item.inspection, token });
        } else {
          this.setInFlight(item.assistantId, item.place, false);
        }
      }
    } finally {
      releaseRecover();
      if (this.recoveringPromise === lock) this.recoveringPromise = undefined;
    }

    if (!this.disposed) {
      await this.recoverPendingCardDeliveries();
    }

    if (!tasks.length || this.disposed) return;
    this.resumeQueue = this.resumeQueue.then(async () => {
      for (const task of tasks) {
        if (this.disposed || task.token.cancelled) continue;
        await this.runResumedTurn(task);
      }
    });
  }

  private async runResumedTurn(task: ResumeTask): Promise<void> {
    const { key, assistantId, place, inspection, token } = task;
    try {
      if (this.disposed || token.cancelled) return;
      if (this.sessionClosed(assistantId, place)) return;
      const resumePrompt = buildResumePrompt(inspection);
      const origin = inspection.turnOrigin;
      if (place.groupId) {
        const group = this.store.group(place.groupId);
        if (!group || !group.members.includes(assistantId)) return;
        const isHandoverPending = Boolean(group.parentId && group.handover && (!group.handover.result || !group.handover.deliveredAt));
        await this.runtime.groups.deliverEvent(place.groupId, assistantId, resumePrompt, "", {
          workDone: true,
          userInitiated: !isHandoverPending && origin.userInitiated && !origin.externalDriven,
          ...(origin.externalDriven ? { externalDriven: true } : {}),
          bypassBusy: true,
        });
        return;
      }
      if (inspection.undeliveredUsers.length > 0) {
        const state = await this.ensure(assistantId, place);
        if (this.disposed || token.cancelled) return;
        for (const undelivered of inspection.undeliveredUsers) {
          if (this.disposed || token.cancelled) return;
          const lines = [undelivered.text];
          if (undelivered.quote) lines.unshift(`（引用我之前的话：「${undelivered.quote.text}」）`);
          if (undelivered.files?.length) lines.push(`附件：${undelivered.files.join("、")}`);
          const prompt = `${nowBlock(this.runtime, assistantId, place)}\n\n${lines.filter(Boolean).join("\n")}\n\n[hob-event] ${resumePrompt}`;
          await this.deliver(state, prompt, {
            ...(undelivered.files?.length ? { files: undelivered.files } : {}),
            knowledgeQuery: undelivered.text,
            memoryRecallQuery: undelivered.text,
            memoryUserText: undelivered.text,
            userInitiated: !origin.externalDriven,
            ...(origin.externalDriven ? { externalDriven: true } : {}),
            bypassBusy: true,
          });
        }
        return;
      }
      await this.pushEvent(
        assistantId,
        resumePrompt,
        {
          workDone: true,
          userInitiated: origin.userInitiated && !origin.externalDriven,
          ...(origin.externalDriven ? { externalDriven: true } : {}),
          ...(inspection.eventDetails?.webhookId ? { webhookId: inspection.eventDetails.webhookId } : {}),
        },
        undefined,
        place,
      );
    } catch (error) {
      console.error(`重启续跑失败（${key}）：`, error);
    } finally {
      token.cancelled = true;
      if (this.pendingResumes.get(key) === token) {
        this.pendingResumes.delete(key);
        this.publishPlaceSummary(assistantId, place);
      }
      if (!this.routers.get(key)?.running && !this.pendingResumes.has(key)) {
        this.setInFlight(assistantId, place, false);
      }
    }
  }

  /** 进程退出或测试收尾：释放所有 Router 会话。 */
  disposeAll(): void {
    this.disposed = true;
    for (const pending of this.pendingResumes.values()) pending.cancelled = true;
    this.pendingResumes.clear();
    for (const timer of this.cardDeliveryTimers.values()) clearTimeout(timer);
    this.cardDeliveryTimers.clear();
    this.cardDeliveryInFlight.clear();
    this.cardDeliveryCallbacks.clear();
    this.cardDeliveryAttempts.clear();
    if (this.idleCompactionTimer) clearInterval(this.idleCompactionTimer);
    this.idleCompactionTimer = undefined;
    for (const state of this.routers.values()) {
      state.disposed = true;
      this.close(state);
    }
    this.routers.clear();
    this.itemCache.clear();
    this.recentCache.clear();
  }

  /** 已关闭的话题（助手话题或群话题）收到外部事件时统一自动重开（不恢复定时任务），并在时间线落一行说明。 */
  async reopenForEvent(assistantId: string, place: Place | undefined, noteText: string): Promise<boolean> {
    if (place?.topicId) return this.runtime.assistantTopics.reopenForResult(assistantId, place.topicId, noteText);
    if (place?.groupId) return this.runtime.groups.reopenForResult(place.groupId, noteText);
    return false;
  }

  private reopenNoteForRelay(details?: EventDetails): string {
    if (details?.job) {
      const job = this.store.job(details.job.id);
      return job ? jobReopenNote(job.title, details.job.kind) : t("任务有了结果，话题已重新打开");
    }
    if (details?.userInitiated) return t("提问有了回答，话题已重新打开");
    return t("转交有了结果，话题已重新打开");
  }

  /** 直接走事件的 followUp 队列，实际收到这条消息时才开始关联任务。 */
  /** 把事件当作转交的一轮送给目标助手；这一轮没正常收尾就把转交记为受阻，不会一直挂着。 */
  async relay(
    targetAssistantId: string,
    text: string,
    delegationId: string,
    details?: EventDetails,
    knowledgeQuery?: string,
    place?: Place,
  ): Promise<boolean> {
    const topicId = place?.topicId ?? this.store.delegation(delegationId)?.toTopicId;
    const targetPlace = topicId ? { topicId } : undefined;
    if (targetPlace) {
      await this.reopenForEvent(targetAssistantId, targetPlace, this.reopenNoteForRelay(details));
    }
    const success = await this.pushEvent(targetAssistantId, text, { ...details, delegationId }, knowledgeQuery, targetPlace);
    const latest = this.store.delegation(delegationId);
    const moved = (latest?.toTopicId || undefined) !== (targetPlace?.topicId || undefined);
    if (!moved && (!success || !latest?.turnFinished)) {
      if (this.currentDelegation(targetAssistantId, targetPlace) === delegationId) {
        this.clearCurrentDelegation(targetAssistantId, targetPlace);
      }
      this.runtime.delegations.turnEnded(delegationId, "目标助手处理失败或转交被中断", true);
    }
    return success;
  }

  /** 审批答案或卡片操作回到 Router（router 来源的审批，答案作为事件进入上下文；群/话题里提的问题回对应会话）。 */
  async answerEvent(assistantId: string, text: string, place?: Place, deliveryId?: string): Promise<boolean> {
    if (place?.topicId) await this.reopenForEvent(assistantId, place, t("提问有了回答，话题已重新打开"));
    else if (place?.groupId) this.runtime.groups.reopenForResult(place.groupId, t("提问有了回答，话题已重新打开"));
    return await this.event(assistantId, text, { userInitiated: true, ...(deliveryId ? { deliveryId } : {}) }, place);
  }

  /** 检查同一个 deliveryId 是否已经进入目标会话（单聊看 hob.event details，群会话看 hob.card.delivery 自定义条目）。 */
  hasDeliveredEvent(assistantId: string, place: Place | undefined, deliveryId: string): boolean {
    if (this.deliveredCardEventIds.has(deliveryId)) return true;
    const target = placeOf(place);
    const found = this.entries(assistantId, target).some((entry) => {
      if (entry.type === "custom_message" && entry.customType === EVENT_TYPE) {
        return (entry.details as EventDetails | undefined)?.deliveryId === deliveryId;
      }
      if (entry.type === "custom" && entry.customType === CARD_DELIVERY_TYPE) {
        return (entry.data as { deliveryId?: unknown } | undefined)?.deliveryId === deliveryId;
      }
      return false;
    });
    if (found) this.deliveredCardEventIds.add(deliveryId);
    return found;
  }

  private clearCardPendingDelivery(cardId: string, deliveryId: string): void {
    const current = this.store.card(cardId);
    if (!current || current.pendingDelivery?.id !== deliveryId) return;
    const cleaned = { ...current };
    delete cleaned.pendingDelivery;
    this.store.saveCard(cleaned);
  }

  private notifyCardDelivered(deliveryId: string): void {
    this.deliveredCardEventIds.add(deliveryId);
    const cb = this.cardDeliveryCallbacks.get(deliveryId);
    if (!cb) return;
    this.cardDeliveryCallbacks.delete(deliveryId);
    cb.onDelivered();
  }

  private notifyCardDeliveryFailed(deliveryId: string): void {
    const cb = this.cardDeliveryCallbacks.get(deliveryId);
    if (!cb) return;
    this.cardDeliveryCallbacks.delete(deliveryId);
    cb.onFailed();
  }

  private scheduleCardDeliveryRetry(cardId: string): void {
    if (this.disposed) return;
    if (this.cardDeliveryTimers.has(cardId)) return;
    const attempt = (this.cardDeliveryAttempts.get(cardId) ?? 0) + 1;
    this.cardDeliveryAttempts.set(cardId, attempt);
    const delay = Math.min(CARD_DELIVERY_RETRY_MAX_MS, CARD_DELIVERY_RETRY_BASE_MS * Math.pow(2, attempt - 1));
    const timer = setTimeout(() => {
      this.cardDeliveryTimers.delete(cardId);
      if (this.disposed) return;
      void this.deliverCardAnswer(cardId);
    }, delay);
    timer.unref?.();
    this.cardDeliveryTimers.set(cardId, timer);
  }

  /**
   * 投递一张已保存答案、仍挂着 pendingDelivery 的卡片事件。
   * 确认进入目标会话才清掉待投递；瞬时失败自动重试；目标助手/群已不存在则记日志并清理。
   */
  async deliverCardAnswer(cardId: string): Promise<void> {
    if (this.disposed) return;
    const record = this.store.card(cardId);
    const pending = record?.pendingDelivery;
    if (!record || !pending) return;

    const assistantId = record.owner.assistantId;
    const place = placeOf(record);
    const assistant = this.store.assistant(assistantId);
    if (!assistant) {
      console.error(`卡片答案永久无法投递（助手 ${assistantId} 已不存在，card=${cardId}，delivery=${pending.id}）`);
      this.clearCardPendingDelivery(cardId, pending.id);
      this.cardDeliveryAttempts.delete(cardId);
      return;
    }
    if (place.groupId) {
      const group = this.store.group(place.groupId);
      if (!group || !group.members.includes(assistantId)) {
        console.error(`卡片答案永久无法投递（群 ${place.groupId} 不存在或助手 ${assistantId} 不在群内，card=${cardId}，delivery=${pending.id}）`);
        this.clearCardPendingDelivery(cardId, pending.id);
        this.cardDeliveryAttempts.delete(cardId);
        return;
      }
    }
    if (place.topicId && !this.store.assistantTopic(assistantId, place.topicId)) {
      console.error(`卡片答案永久无法投递（话题 ${place.topicId} 已不存在，card=${cardId}，delivery=${pending.id}）`);
      this.clearCardPendingDelivery(cardId, pending.id);
      this.cardDeliveryAttempts.delete(cardId);
      return;
    }

    if (this.hasDeliveredEvent(assistantId, place, pending.id)) {
      this.clearCardPendingDelivery(cardId, pending.id);
      this.cardDeliveryAttempts.delete(cardId);
      return;
    }
    if (this.cardDeliveryInFlight.has(pending.id)) return;

    const pendingTimer = this.cardDeliveryTimers.get(cardId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.cardDeliveryTimers.delete(cardId);
    }

    this.cardDeliveryInFlight.add(pending.id);
    const onDelivered = () => {
      this.cardDeliveryInFlight.delete(pending.id);
      this.cardDeliveryAttempts.delete(cardId);
      const timer = this.cardDeliveryTimers.get(cardId);
      if (timer) {
        clearTimeout(timer);
        this.cardDeliveryTimers.delete(cardId);
      }
      this.clearCardPendingDelivery(cardId, pending.id);
    };
    const onFailed = () => {
      this.cardDeliveryInFlight.delete(pending.id);
      if (this.hasDeliveredEvent(assistantId, place, pending.id)) {
        onDelivered();
        return;
      }
      this.scheduleCardDeliveryRetry(cardId);
    };
    this.cardDeliveryCallbacks.set(pending.id, { onDelivered, onFailed });

    try {
      const accepted = await this.answerEvent(assistantId, pending.text, place, pending.id);
      if (!accepted) this.notifyCardDeliveryFailed(pending.id);
    } catch (error) {
      console.error(`卡片答案投递失败（card=${cardId}，delivery=${pending.id}）：`, error);
      this.notifyCardDeliveryFailed(pending.id);
    }
  }

  /** 启动恢复：重投所有尚未确认进入目标会话的卡片答案事件。 */
  async recoverPendingCardDeliveries(): Promise<void> {
    if (this.disposed) return;
    const pendingCards = this.store.cards().filter((card) => Boolean(card.pendingDelivery));
    for (const card of pendingCards) {
      if (this.disposed) break;
      await this.deliverCardAnswer(card.id);
    }
  }
}
