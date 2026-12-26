import { guardProactiveTools, proactiveContactReason, proactiveToolGate } from "./proactive-tools.ts";
import { homedir } from "node:os";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { userDb } from "./db.ts";
import { SessionLog } from "./session-log.ts";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { commandSummary } from "../../shared/command.ts";
import { t } from "../../shared/i18n.ts";
import type {
  ActivityLine,
  AppReleaseApproval,
  Approval,
  ApprovalOption,
  DesktopScreenOwner,
  Group,
  Job,
  JobAppPublish,
  JobDesktopConfig,
  JobsPage,
  JobRound,
  JobStatus,
  JobStep,
  Place,
  RoutineRun,
  SedimentStatus,
  SavedSkill,
} from "../../shared/types.ts";
import { IMAGE_TYPES, isImagePath } from "../../shared/media.ts";
import { redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { newId } from "./ids.ts";
import { placeFields, placeOf, samePlace } from "./place.ts";
import { appTools } from "./apps-tools.ts";
import { expireAppCard, expireAppCardsForJob, isAppCardInFlight, waitInFlightAppCards } from "./app-cards.ts";
import { searchMarketAppsTool } from "./search-market-apps.ts";
import { resolveMovedPath } from "./layout.ts";
import { browserTools } from "./browser-tool.ts";
import { availableDesktopTools, browserShellEnv, cleanupStalePlaywrightCaches, type DesktopToolSession } from "./desktop-tools.ts";
import { validateStartJobDesktopConfig, type StartJobDesktopInput } from "./desktop-screen-tools.ts";
import { imageConfigured } from "./image.ts";
import { boundKnowledge, findKnowledgeTool, searchKnowledgeTool } from "./knowledge-tools.ts";
import { jobScope } from "./plugin-hooks.ts";
import { pluginCommandToolsForAssistant, pluginToolDisplayNames, pluginToolsForAssistant, type PluginToolOptions } from "./plugin-host.ts";
import { engineDir } from "./config.ts";
import { jobModel, assistantForPlace, compactionSummaryOptions } from "./models.ts";
import { describeImages, formatVisionDescription } from "./vision.ts";
import { duration, jobProcessLines, reviewedSkillsText } from "./job-view.ts";
import { overviewTool } from "./overview.ts";
import { buildWorkerPrompt, type Abilities, type PromptSettings } from "./prompt.ts";
import type { MemoryTurnContext } from "./memory/types.ts";
import { loadedVisibleSkills, skillDirOf, visibleSkills } from "./skills.ts";
import { combinedSkills, recordSkillUse, usableAssistantSkills } from "./assistant-skills.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { jobReopenNote, type EventDetails, type JobReopenKind } from "./router.ts";
import type { HobRuntime } from "./runtime.ts";
import { modelCallFailureText, sanitizeModelErrorMessage, showPath } from "./text.ts";
import { monthDayText, monthDayTimeText } from "./time.ts";
import { SEDIMENT_PROMPT_HEAD, STEP_EVENT_LIMIT, JOB_REMINDER_LEAD, browserCommandLabel, browserToolLabel, contextPercentOf, deriveSteps, reminderStep, replyMs, textOfContent, toolStep, withOutput } from "./transcript.ts";
import { registerAddPasskeyTool, registerAskTool, registerDesktopBrowserUiTool, registerDesktopScreenTool, registerFillNewPasswordTool, registerImageTool, registerLoginTool, registerReportTool, registerSave2faTool, registerSubmitAppReleaseTool } from "./worker-tools.ts";
import { totpSetupAvailable } from "./totp-setup.ts";
import { disposePasskeySessionByKey, disposePasskeySessionsForJob, passkeysAvailable } from "./passkey.ts";
import { stopLoginCaptureForApproval } from "./login-capture.ts";
import { cancelLoginFlowForApproval, cancelLoginFlowsForJob, watchLoginDesktopControl } from "./login-flow.ts";
import { scriptToolList } from "./script-tools.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import { searchTools } from "./search.ts";
import { pauseToolTimeoutForUser } from "./tool-timeout.ts";
import { saveSkillTool } from "./save-skill.ts";
import { SKILL_WRITING_GUIDANCE } from "./skill-guidance.ts";
import { parseComputerPlace } from "../../shared/computers.ts";
import { hobRootsOf } from "./computers/session-tools.ts";
import { CWD_BOUND_LOCKED, isInside, loadWorkspaceAgentsFile, localCwd, normalizeWorkspaceCwdInput, resolveWorkspaceCwd, validateWorkspaceCwd } from "./workspace.ts";
import { checkDisk, limitsOf } from "./quota.ts";
import { READ_TOOL_OUTPUT_TOOL_NAME, compactionStartActivityLabel } from "./compaction/index.ts";
import { readInside } from "./sandbox/workspace.ts";

const WORKER_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const ACTIVITY_LIMIT = 200;
const ENDED: JobStatus[] = ["done", "stuck", "failed", "stopped"];

/** 这一轮没交结果时的提醒：续做、沉淀都用这一句。 */
const NO_RESULT_PROMPT = "这一轮结束了，还没有提交结果。完成后调用 report 提交结果；未完成时，也用 report 说明做到哪、受阻原因、缺什么。";

/** 沉淀消息的前四段（从 SEDIMENT_PROMPT_HEAD 接下去），和以前逐字一致。 */
const SEDIMENT_BODY = `，下次接到同类的事，照着它就能一次做成用户要的样子。\n\n${SKILL_WRITING_GUIDANCE}\n\n`;

/** 沉淀这一轮发给任务的话（第 7.1 节）：改已有技能给它现在的目录，新建给技能目录。 */
export function sedimentMessage(input: { note?: string; assistantName: string }): string {
  const note = input.note ? `\n\n「${input.assistantName}」交代：${input.note}` : "";
  return `${SEDIMENT_PROMPT_HEAD}${SEDIMENT_BODY}改已有的还是新建、新建几份，看着你能用的技能判断：这次的做法属于已有的哪一类，就在那份上改；是另一类事的做法，新建一份，名字和说明按这一类事来起，不按这一次。新建或者大改，在工作目录里写好整个技能文件夹，用 save_skill 的 from 存；只改几句，用 edits。${note}\n\n存好以后调用 report，result 里写这次存了哪些技能、各改了什么。一次性的事、几步就完成的事，或者照常执行就不会走弯路的事，没有值得沉淀的，不用存，调用 report 说一句为什么就好。`;
}

const ALL_ABILITIES: Abilities = { exec: true, write: true, image: true };

/** 助手关掉的能力就不给对应工具（读总是有）。 */
export function workerTools(abilities: Abilities): string[] {
  return WORKER_TOOLS.filter((name) => {
    if (name === "bash") return abilities.exec;
    if (name === "edit" || name === "write") return abilities.write;
    return true;
  });
}

/** 附件里有没有图片（按扩展名判断，不读文件）。 */
export function hasImageFiles(files: string[] | undefined): boolean {
  return (files ?? []).some((file) => isImagePath(file));
}

/** 校验任务工作目录：必须存在且为目录、在 Hob 数据目录之外。可以是数据目录的上级（比如家目录）：写保护照样挡住对数据目录的改动。 */
export function validateJobCwd(home: string, cwd: string): string {
  return validateWorkspaceCwd(cwd, home, { jobError: true, allowAncestorOfHome: true });
}

/** 一张图超过这个大小就不当图片给模型（只留路径），免得把会话撑得太大。 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** 附件里的图片读成 pi 的图片块（读不出来、太大就跳过，不把整个回合拖死）。任务和对话共用。 */
export function imageContents(home: string, files: string[] | undefined): ImageContent[] {
  const out: ImageContent[] = [];
  for (const file of files ?? []) {
    const mimeType = IMAGE_TYPES[extname(file).toLowerCase()];
    if (!mimeType) continue;
    try {
      if (statSync(file).size > MAX_IMAGE_BYTES) continue;
      out.push({ type: "image", data: readInside(home, file).toString("base64"), mimeType });
    } catch {
      // 文件没了或读不了：不带图片，靠任务说明的路径自己去读
    }
  }
  return out;
}

export interface StartJobInput {
  origin?: "proactive";
  title: string;
  instruction: string;
  cwd?: string;
  /** 交给任务的附件（图片会当图片给模型，其他只在说明里列路径） */
  files?: string[];
  model?: string;
  thinking?: string;
  routineId?: string;
  /** 由入站 Webhook 起：记下是哪一条，投递记录和「同时没做完的任务数」都按它算 */
  webhookId?: string;
  /** 由外部/Webhook 驱动轮次派生，回流时保持 externalDriven */
  externalDriven?: boolean;
  /** saveJob 落盘完成后同步通知调用方释放内存占位（避免并发窗口双计） */
  onEnqueued?: () => void;
  expectMinutes?: number;
  delegationId?: string;
  /** 在群里开的任务：卡片进这个群的时间线，结果回到这个成员在群里的会话 */
  groupId?: string;
  /** 在助手话题里开的任务：卡片进话题时间线，结果回到该话题 */
  topicId?: string;
  /** 群里派给别的成员时，派给它的那个助手（不填就是执行人自己派的） */
  startedBy?: string;
  /** 这些任务都做完了才开始（start_job 的 after） */
  after?: string[];
  /** 发布应用到市场任务的关联参数 */
  appPublish?: JobAppPublish;
  /** 本任务使用的云桌面屏幕配置（主屏 / 临时屏 / 长期屏） */
  desktop?: StartJobDesktopInput;
}

interface WorkerState {
  job: Job;
  session?: AgentSession;
  manager?: SessionManager;
  reported?: { outcome: "done" | "stuck" | "need_approval"; result: string; files?: string[]; url?: string };
  lastText?: string;
  /** 这一轮最后一条模型回复是出错（连重试也放弃了）：没交结果时，原因要写它，不写「没交代」 */
  turnError?: string;
  turnErrorModel?: string;
  askedFollowUp: boolean;
  lastActivityAt: number;
  pausedMs: number;
  pausedAt?: number;
  /** 在等用户的事有几件（提问、插件的确认卡）：大于 0 算暂停，不看门狗 */
  waits: number;
  nextReminder: number;
  finishTimer?: NodeJS.Timeout;
  ask?: (label: string) => void;
  /** 当前阻塞等待的审批卡 id：防止过期/旧审批误唤醒新的等待点 */
  askApprovalId?: string;
  /** 当前阻塞等待的应用安装/安全配置卡（cardId -> 唤醒回调） */
  cardWaits?: Map<string, (reply: string) => void>;
  /** 用户叫停了：收尾期间这个 worker 的 report/追问都不再算数 */
  stopped?: boolean;
  /** 正在跑的工具步骤，按 toolCallId 存：输出更新、跑完都按同一个步骤 id 替换 */
  steps: Map<string, JobStep>;
  readPaths: Map<string, string>;
  /** 上一次回复：开始写的时间和写了多久，给接着执行的第一个工具调用记上（和落盘推导出来的一致） */
  reply?: { at: number; modelMs?: number; carried: boolean };
  /** 你补的话已交给任务、还没被读到（任务做完当前这一步才读）；读到时换成正式的一行 */
  queued: JobStep[];
  /** 任务过程里 MCP 工具的显示名（转义后的服务名 → 配置里的原名） */
  mcpServers: Record<string, string>;
  /** 任务会话正在压缩上下文（阈值 / 溢出重试前 / 闲置整理都算） */
  compacting?: boolean;
  scriptRevokes?: Set<() => void>;
  desktop?: DesktopToolSession;
}

/** 一次回顾：任务自己的会话再跑一轮。 */
interface SedimentState {
  jobId: string;
  cancelled: boolean;
  saved: SavedSkill[];
  session?: AgentSession;
  desktop?: DesktopToolSession;
  task?: Promise<void>;
  /** 这一轮交过的报告，避免重复处理。 */
  report?: { ok: boolean; text: string };
  /** 模型调用出错（连接断了、额度用完）：这一轮按失败收尾 */
  error?: string;
  lastText?: string;
}

/** 推给助手的任务结果最多带这么多字的报告。 */
const EVENT_SUMMARY_MAX = 3000;

/** 结果事件的开头：谁做的这件事，助手说给用户听时照这个写，和任务记录对得上。 */
export function jobResultHeader(job: Job): string {
  return `「${job.assistantName ?? job.assistantId}」的任务「${job.title}」`;
}

export function jobResultEvent(job: Job, prefix = jobResultHeader(job), skillTitles: string[] = [], toolCount = job.stats.reads + job.stats.commands + job.stats.edits, hint?: string): string {
  const status = job.status === "done" ? "已完成" : job.status === "stuck" ? "受阻" : job.status === "stopped" ? "已停止" : "失败";
  const result = job.summary ? redactWebhookSecrets(job.summary) : job.summary;
  const header = `${prefix}（${job.id}）${status}${job.durationMs !== undefined ? `，用时 ${duration(job.durationMs)}${job.expect ? `，预计 ${job.expect.minutes} 分钟` : ""}` : ""}。\n过程：工具操作 ${toolCount} 次，${skillTitles.length ? `用了技能${skillTitles.map((title) => `「${title}」`).join("")}` : "没用技能"}。${hint ? `\n${hint}` : ""}`;
  if (!result) return `${header}\n${job.statusReason ?? "没有结果"}`;
  return result.length > EVENT_SUMMARY_MAX
    ? `${header}\n结果（共 ${result.length} 字，以下是前 3,000 字；全文：${job.reportPath}）：\n${result.slice(0, EVENT_SUMMARY_MAX)}`
    : `${header}\n结果：\n${result}`;
}

/** 提示行和结果里要的那几项：哪份技能、叫什么、是不是从这个任务沉淀出来的。 */
export type SkillName = { name: string; title?: string; fromJobId?: string; updatedAt?: string };

/**
 * 任务做完就提醒回顾：用到了技能不代表没东西可沉淀，一个任务可能用好几份技能，也可能发现技能里没写到的做法。
 */
export function sedimentHint(home: string, job: Job, skills: SkillName[] = usableAssistantSkills(home, job.assistantId)): string | undefined {
  if (job.status !== "done") return undefined;
  const used = (job.skillsUsed ?? []).map((name) => skills.find((skill) => skill.name === name)?.title ?? name);
  return used.length
    ? `这个任务用了技能${used.map((title) => `「${title}」`).join("")}。可以用 review_job 让它回顾一遍，有没有值得沉淀的由它判断：技能里没写到的做法、写错的地方，它会补进对应的那份；是另一类事的做法，它会新建一份。`
    : "这个任务没用到技能。可以用 review_job 让它回顾一遍，把能复用的做法沉淀下来，有没有值得沉淀的由它判断。";
}

/** 发给任务所属助手的结果事件。转交结束发给 Hob 的汇总用它不带提醒的那份（delegations.ts）。 */
export function assistantJobResultEvent(home: string, job: Job, options: { prefix?: string; toolCount?: number; group?: Group; skills?: SkillName[]; sedimentHint?: boolean } = {}): string {
  const skills = options.skills ?? combinedSkills(home, job.assistantId, options.group);
  const skillTitles = (job.skillsUsed ?? []).map((name) => skills.find((skill) => skill.name === name)?.title ?? name);
  const filesNote = job.files?.length ? `\n任务交来的文件：${job.files.join("、")}。` : "";
  // 设置里关掉「任务结束提示沉淀技能」就不再带这一句，任务本身照常结束
  const hint = options.sedimentHint === false ? undefined : sedimentHint(home, job, skills);
  const text = jobResultEvent(job, options.prefix ?? jobResultHeader(job), skillTitles, options.toolCount ?? job.stats.reads + job.stats.commands + job.stats.edits, hint);
  return `${text}${filesNote}`;
}

/** 结束状态的中文说法（事件、原因和提示里都用这几个词）。 */
function endWord(status: JobStatus): string {
  return status === "done" ? "已完成" : status === "stuck" ? "受阻" : status === "stopped" ? "已停止" : status === "failed" ? "失败" : "没结束";
}

function trim(value: string, max = 240): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function activityFor(toolName: string, args: Record<string, unknown>, cwd = ""): ActivityLine | undefined {
  const path = showPath(String(args.path ?? args.file_path ?? args.filePath ?? ""), cwd);
  switch (toolName) {
    case "read":
      return { at: new Date().toISOString(), verb: "读", text: path };
    case "ls":
      return { at: new Date().toISOString(), verb: "读", text: path || "." };
    case "bash": {
      const command = String(args.command ?? "");
      return { at: new Date().toISOString(), verb: "跑", text: browserCommandLabel(command) ?? trim(commandSummary(command), 120) };
    }
    case "browser":
      return { at: new Date().toISOString(), verb: "跑", text: browserToolLabel(args) };
    case "desktop_exec": {
      const command = trim(commandSummary(String(args.command ?? "")), 120);
      return {
        at: new Date().toISOString(),
        verb: "跑",
        text: command ? t("{label}：{text}", { label: t("云桌面运行"), text: command }) : t("云桌面运行"),
      };
    }
    case "desktop_app": {
      const action = typeof args.action === "string" ? args.action : "";
      const target = trim(String(args.name ?? args.id ?? ""), 80);
      const label = action === "start" ? t("启动桌面应用")
        : action === "stop" ? t("停止桌面应用")
        : action === "restart" ? t("重启桌面应用")
        : action === "remove" ? t("移除桌面应用")
        : action === "logs" ? t("查看桌面应用日志")
        : t("查看桌面应用");
      return {
        at: new Date().toISOString(),
        verb: "跑",
        text: target ? t("{label}：{text}", { label, text: target }) : label,
      };
    }
    case "edit":
      return { at: new Date().toISOString(), verb: "改", text: path };
    case "write":
      return { at: new Date().toISOString(), verb: "写", text: path };
    case "grep":
      return { at: new Date().toISOString(), verb: "搜", text: trim(String(args.pattern ?? ""), 80) };
    case "find":
      return { at: new Date().toISOString(), verb: "搜", text: trim(String(args.pattern ?? ""), 80) };
    default:
      return undefined;
  }
}

/** 后台任务：一个 Job = 一个隔离的 Worker 会话，结束必须 report。 */
export class JobManager {
  private workers = new Map<string, WorkerState>();
  private active = new Map<string, Job>();
  private recent = new Map<string, Job>();
  private queue: string[] = [];
  private followUps = new Map<string, string>();
  private finishing = new Map<string, Promise<void>>();
  private stoppingJobs = new Set<string>();
  private inFlightApprovals = new Map<string, { approvalId: string; jobId?: string; done: Promise<void> }>();
  /** 已送达给任务的登录异步结果去重键（按 jobId 归类，任务结束后清理），保证不重复唤醒。 */
  private deliveredLoginOutcomes = new Map<string, Set<string>>();
  private sediments = new Map<string, SedimentState>();
  private stopLoginControlWatch?: () => void;

  private watchdog?: NodeJS.Timeout;
  /** 测试中将模型和工具的时限调到毫秒级。 */
  stallOverrideMs?: number;

  constructor(private readonly runtime: HobRuntime) {
    this.runtime.store.onJobChange = (job) => this.trackJob(job);
    this.stopLoginControlWatch = watchLoginDesktopControl(runtime);
  }

  private trackJob(job: Job): void {
    if (job.status === "running" || job.status === "queued" || job.status === "waiting") {
      this.active.set(job.id, job);
      this.recent.delete(job.id);
    } else {
      this.active.delete(job.id);
      this.recent.set(job.id, job);
    }
  }

  /** 启动与首屏需要的任务：进行中 / 排队 / 等确认，加上最近 24 小时结束的任务（纯内存查询，不扫磁盘）。 */
  bootstrapJobs(cutoffIso: string): Job[] {
    const out: Job[] = [...this.active.values()];
    for (const [id, job] of this.recent) {
      if ((job.endedAt ?? job.createdAt) > cutoffIso) {
        if (!this.active.has(id)) out.push(job);
      } else {
        this.recent.delete(id);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 正在跑、排队或等确认的群成员（纯内存查询，不扫磁盘）。 */
  activeMembersForGroup(groupId: string): string[] {
    const members = new Set<string>();
    for (const job of this.active.values()) {
      if (job.groupId === groupId) members.add(job.assistantId);
    }
    return [...members];
  }

  /** 指定会话或话题里是否有正在跑、排队或等确认的任务（纯内存查询，不扫磁盘）。 */
  hasActiveForPlace(assistantId: string, place?: Place): boolean {
    const normalized = placeOf(place);
    for (const job of this.active.values()) {
      if (samePlace(placeOf(job), normalized) && (normalized.groupId !== undefined || job.assistantId === assistantId)) return true;
    }
    return false;
  }

  private get store() {
    return this.runtime.store;
  }

  private get bus() {
    return this.runtime.bus;
  }

  /** 提示词用的设置：现读 settings.json，所以改完下一个任务就按新时区和语言算。 */
  private promptSettings(): PromptSettings {
    const { timezone, aboutYou, locale } = this.runtime.settings.settings.general;
    return { timezone, aboutYou, locale, memory: this.runtime.settings.memory().provider };
  }

  jobsFor(assistantId: string): Job[] {
    return this.store.jobs().filter((job) => job.assistantId === assistantId);
  }

  /** 任务记录：全部任务，新的在前，可按助手 / 状态筛选，按 before（上一次最后一页的那条）分页。 */
  page(options: { assistantId?: string; groupId?: string; topicId?: string; exact?: boolean; status?: JobStatus; before?: string; limit?: number } = {}): JobsPage {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 200));
    // 新的在前，按这一轮开始的时间：续做的任务排回上面
    let list = this.store.jobs().sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt));
    if (options.assistantId) list = list.filter((job) => job.assistantId === options.assistantId);
    if (options.groupId) list = list.filter((job) => this.store.groupMatches(options.groupId!, job.groupId, options.exact));
    if (options.topicId) list = list.filter((job) => job.topicId === options.topicId);
    if (options.status) list = list.filter((job) => job.status === options.status);
    if (options.before) {
      const index = list.findIndex((job) => job.id === options.before);
      if (index !== -1) list = list.slice(index + 1);
    }
    return { jobs: list.slice(0, limit), hasMore: list.length > limit };
  }

  /** 详情页要全文时拉它：从任务会话重新推导，长输出落到任务目录下。 */
  transcript(jobId: string): JobStep[] {
    const steps = this.workerSteps(jobId);
    // 沉淀有自己的会话，开头抄的是任务会话：只取开始以后的，按时间插回去
    const dir = `${dirname(this.store.workerLog(jobId).path)}/sediment`;
    const logs = userDb(this.runtime.home).logNames(dir)
      .filter((name) => Number.isFinite(parseInt(name, 10)))
      .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const name of logs) {
      const since = new Date(parseInt(name)).toISOString();
      const block = this.deriveJobSteps(jobId, new SessionLog(this.runtime.home, `${dir}/${name}`), since);
      const at = steps.findIndex((step) => step.at > since);
      steps.splice(at < 0 ? steps.length : at, 0, ...block);
    }
    return [...steps, ...(this.workers.get(jobId)?.queued ?? [])];
  }

  private workerSteps(jobId: string): JobStep[] {
    return this.deriveJobSteps(jobId, this.store.workerLog(jobId));
  }

  private deriveJobSteps(jobId: string, log: SessionLog, since?: string): JobStep[] {
    const job = this.store.job(jobId);
    if (!job) return [];
    return deriveSteps(log, {
      since,
      cwd: job.cwd ?? "",
      save: (stepId, text) => this.store.writeStepOutput(jobId, stepId, text),
      mcpServers: pluginToolDisplayNames(this.runtime.plugins),
      // 迁移前写进会话的绝对路径：换成新位置后，详情页里还是短文件名
      resolvePath: (path) => resolveMovedPath(this.runtime.home, path),
      memory: this.runtime.memory,
    });
  }

  async start(assistantId: string, input: StartJobInput, signal?: AbortSignal): Promise<Job> {
    const release = input.origin === "proactive" ? this.runtime.proactive.reserveAction() : undefined;
    try { return await this.startAccepted(assistantId, input, signal); }
    finally { release?.(); }
  }

  private async startAccepted(assistantId: string, input: StartJobInput, signal?: AbortSignal): Promise<Job> {
    const assistant = this.store.assistant(assistantId);
    if (!assistant) throw new Error(`助手不存在：${assistantId}`);
    checkDisk(this.runtime.home);
    const after = [...new Set((input.after ?? []).map((id) => id.trim()).filter(Boolean))];
    for (const id of after) {
      const before = this.store.job(id);
      if (!before) throw new Error(`没有这个任务：${id}`);
      if (before.status === "stuck" || before.status === "failed" || before.status === "stopped") {
        throw new Error(`前置任务「${before.title}」（${id}）${endWord(before.status)}，无法等待它完成。`);
      }
    }
    const place = placeOf(input);
    const explicitCwd = normalizeWorkspaceCwdInput(input.cwd);
    const boundCwd = resolveWorkspaceCwd(this.store, this.runtime.home, assistantId, place).bound;
    let validatedCwd: string | undefined;
    const [bound, explicit] = [parseComputerPlace(boundCwd ?? ""), parseComputerPlace(explicitCwd ?? "")];
    if (bound || explicit) {
      // 在用户的电脑上。绑定只管默认在哪：没写就是绑定的那里；写了同一台的，照旧要在绑定目录里面；写了另一台的，去那台
      if (bound && explicitCwd && !explicit || explicit?.computer === bound?.computer && !isInside(bound!.path, explicit!.path)) throw new Error(CWD_BOUND_LOCKED);
      validatedCwd = validateJobCwd(this.runtime.home, explicitCwd ?? boundCwd!);
      await this.runtime.computers.checkCwd(validatedCwd, assistantId);
    } else if (boundCwd) {
      validatedCwd = validateJobCwd(this.runtime.home, boundCwd);
      if (explicitCwd) {
        // 绑定目录里面的子目录可以（比如并行任务各用一份 worktree），出了绑定目录不行
        const validatedExplicit = validateJobCwd(this.runtime.home, explicitCwd);
        const [root, target] = [realpathSync(validatedCwd), realpathSync(validatedExplicit)];
        if (!isInside(root, target)) throw new Error(CWD_BOUND_LOCKED);
        if (target !== root) validatedCwd = validatedExplicit;
      }
    } else if (explicitCwd) {
      validatedCwd = validateJobCwd(this.runtime.home, explicitCwd);
    }
    await this.runtime.models.get();
    signal?.throwIfAborted();
    const requested =
      input.model || input.thinking
        ? { ...(input.model ? { model: input.model } : {}), ...(input.thinking ? { thinking: input.thinking } : {}) }
        : undefined;
    const picked = jobModel({
      settings: this.runtime.settings.settings.models,
      assistant: assistantForPlace(this.store, assistant, place, this.runtime.models, this.runtime.settings.settings.models),
      catalog: this.runtime.models,
      ...(requested ? { requested } : {}),
      ...(hasImageFiles(input.files) ? { hasImages: true } : {}),
    });
    const id = this.nextJobId();
    let resolvedDesktop: JobDesktopConfig | undefined;
    let createdEphemeralId: string | undefined;
    if (input.desktop) {
      const validatedDesktop = await validateStartJobDesktopConfig(this.runtime, assistantId, input.desktop, {
        checkCapability: true,
        signal,
      });
      signal?.throwIfAborted();
      const waitingOnPredecessors = after.some((depId) => this.store.job(depId)?.status !== "done");
      if (validatedDesktop?.mode === "ephemeral" && !waitingOnPredecessors) {
        const created = await this.runtime.desktopScreens.createScreen({
          assistantId,
          kind: "ephemeral",
          name: this.jobScreenName(input.title),
          loginIsolation: validatedDesktop.loginIsolation ?? "shared",
          ...(validatedDesktop.proxy?.presetId
            ? { proxyPresetId: validatedDesktop.proxy.presetId }
            : validatedDesktop.proxy
              ? { proxy: validatedDesktop.proxy }
              : {}),
          ...(validatedDesktop.timezone !== undefined ? { timezone: validatedDesktop.timezone } : {}),
          ...(validatedDesktop.lang !== undefined ? { lang: validatedDesktop.lang } : {}),
          owner: { kind: "job", jobId: id, title: input.title },
        }, signal);
        createdEphemeralId = created.id;
        resolvedDesktop = {
          mode: "ephemeral",
          screenId: created.id,
          loginIsolation: created.loginIsolation,
          ...(created.proxy ? { proxy: created.proxy } : {}),
          ...(created.timezone !== undefined ? { timezone: created.timezone } : {}),
          ...(created.lang !== undefined ? { lang: created.lang } : {}),
        };
      } else {
        resolvedDesktop = validatedDesktop;
      }
      if (signal?.aborted) {
        if (createdEphemeralId) {
          await this.runtime.desktopScreens.deleteScreen(createdEphemeralId, { ignoreJobId: id, allowStopEphemeralApps: true }).catch(() => undefined);
        }
        signal.throwIfAborted();
      }
    }
    const durations = input.routineId ? (this.store.routine(input.routineId)?.runs ?? [])
      .filter((run) => run.status === "done" && run.durationMs !== undefined && Number.isFinite(run.durationMs) && run.durationMs >= 0)
      .slice(0, 5).map((run) => run.durationMs!).sort((a, b) => a - b) : [];
    const middle = Math.floor(durations.length / 2);
    const median = durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2;
    const expect: NonNullable<Job["expect"]> = input.routineId && durations.length
      ? { minutes: Math.max(1, Math.ceil(median / 60_000)), source: "routine", runs: durations.length }
      : input.expectMinutes !== undefined ? { minutes: input.expectMinutes, source: "assistant" } : { minutes: 10, source: "default" };
    // 任务自己的目录总是建好：指定了 cwd 的任务也用它放临时文件和隔离着的副本
    const ownDir = this.store.workDir(id, assistantId);
    const job: Job = {
      id,
      assistantId,
      assistantName: assistant.name,
      title: input.title,
      instruction: input.instruction,
      status: "queued",
      expect,
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
      cwd: validatedCwd ?? ownDir,
      model: picked.model.ref,
      thinking: picked.model.thinking,
      ...(picked.modelReason ? { modelReason: picked.modelReason } : {}),
      ...(input.files?.length ? { inputs: input.files } : {}),
      ...(input.routineId ? { routineId: input.routineId } : {}),
      ...(input.webhookId ? { webhookId: input.webhookId } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.externalDriven ? { externalDriven: true } : {}),
      ...(after.length ? { after } : {}),
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(!input.groupId && input.topicId ? { topicId: input.topicId } : {}),
      ...(input.startedBy ? { startedBy: input.startedBy } : {}),
      ...(input.appPublish ? { appPublish: input.appPublish } : {}),
      ...(resolvedDesktop ? { desktop: resolvedDesktop } : {}),
    };
    this.store.saveJob(job);
    input.onEnqueued?.();
    if (job.delegationId) this.runtime.delegations.addJob(job.delegationId, job.id);
    try {
      await this.runtime.router.addItem(assistantId, { kind: "job", jobId: job.id }, placeOf(job));
    } catch (error) {
      if (createdEphemeralId) {
        await this.runtime.desktopScreens.deleteScreen(createdEphemeralId, { ignoreJobId: id, allowStopEphemeralApps: true }).catch(() => undefined);
      }
      throw error;
    }
    if (signal?.aborted) {
      await this.finish(job.id, "stopped", undefined, t("创建任务调用已中止"));
      signal.throwIfAborted();
    }
    this.bus.emit({ type: "job", job });
    this.publishBusy(job);
    this.queue.push(job.id);
    this.pump();
    return job;
  }

  /** 任务会改变“忙不忙”（前端用它显示“正在想”），所以状态一变就告诉前端；群或话题里的任务还要让摘要跟上。 */
  private publishBusy(job: Job): void {
    const assistant = this.store.assistant(job.assistantId);
    if (assistant) this.bus.emit({ type: "assistant", assistant: this.runtime.router.summary(assistant) });
    if (job.groupId) this.runtime.groups.publish(job.groupId);
    if (job.topicId) this.runtime.assistantTopics?.publish(job.assistantId, job.topicId);
  }

  /** 事件送到哪个助手的会话：群或话题里的任务回对应会话，其余回单聊/主对话。派给别的成员做的，回派任务的助手。 */
  private async notifyAssistant(job: Job, text: string, details?: EventDetails, noteKind?: JobReopenKind): Promise<boolean> {
    const speaker = job.startedBy ?? job.assistantId;
    const place = placeOf(job);
    const kind = noteKind ?? details?.job?.kind ?? "result";
    if (place.topicId) {
      await this.runtime.router.reopenForEvent(speaker, place, jobReopenNote(job.title, kind));
      return this.runtime.router.event(speaker, text, details, place);
    }
    if (place.groupId) {
      this.runtime.groups.reopenForResult(place.groupId, jobReopenNote(job.title, kind));
      return this.runtime.router.event(speaker, text, details, place);
    }
    return details ? this.runtime.router.event(speaker, text, details) : this.runtime.router.event(speaker, text);
  }

  private nextJobId(): string {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = newId("t-", 4);
      if (!this.store.job(candidate)) return candidate;
    }
    return newId("t-", 8);
  }

  /** 并发名额：settings 的 maxJobs，再不超过给他的上限（改完立即生效，排队里的会接着启动）。 */
  runningCount(): number {
    let count = 0;
    for (const job of this.active.values()) {
      if (job.status === "running" || job.status === "waiting") count += 1;
    }
    return count;
  }

  pump(): void {
    const max = Math.min(this.runtime.settings.settings.work.maxJobs, limitsOf(this.runtime.home).jobs ?? Infinity);
    const held: string[] = [];
    while (this.queue.length && this.runningCount() < max) {
      const id = this.queue.shift()!;
      const job = this.store.job(id);
      if (!job || job.status !== "queued") continue;
      // 主动任务续做也占同一个并发名额；已经接受的任务排队等待，不在 launch 时判失败。
      if (job.origin === "proactive" && [...this.active.values()].some((other) => other.origin === "proactive" && (other.status === "running" || other.status === "waiting"))) {
        held.push(id);
        continue;
      }
      // 前置没做完：留在队里等，不占并发名额
      if (!this.afterDone(job)) {
        held.push(id);
        continue;
      }
      const followUp = this.followUps.get(id);
      this.followUps.delete(id);
      void this.launch(job, followUp).catch((error) => this.failLaunch(job, error));
    }
    if (held.length) this.queue = [...held, ...this.queue];
  }

  /** 前置任务都做完了吗。 */
  private afterDone(job: Job): boolean {
    return (job.after ?? []).every((id) => this.store.job(id)?.status === "done");
  }

  /** 前置没做成：等它的任务结束为受阻，链上后面的一层一层跟着停，每层都按结果事件通知派它的助手。 */
  private async blockDependents(job: Job): Promise<void> {
    if (job.status === "done") return;
    for (const dependent of [...this.active.values()].filter((item) => item.status === "queued" && item.after?.includes(job.id))) {
      await this.finish(dependent.id, "stuck", undefined, `前置任务「${job.title}」未完成`);
    }
  }

  private async failLaunch(job: Job, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.finish(job.id, "failed", undefined, message);
  }

  private jobScreenName(title: string): string | undefined {
    const trimmed = [...title.replace(/[\0\r\n]+/g, " ").trim()].slice(0, 40).join("");
    return trimmed || undefined;
  }

  private async resolveWorkerDesktopScreen(job: Job, sediment: boolean): Promise<string | undefined> {
    const view = this.runtime.desktop.view();
    if (!view.enabled || !view.url || !view.tokenConfigured) return undefined;

    const config = job.desktop;
    if (!config || config.mode === "primary") {
      return this.runtime.desktopScreens.primaryScreenId(job.assistantId);
    }

    if (sediment) {
      // 沉淀轮：不分配新临时屏；原临时屏或已销毁的长期屏不报错，跳过云桌面会话
      if (config.mode === "ephemeral") return undefined;
      const target = config.screenId ? this.runtime.desktopScreens.resolve(config.screenId) : undefined;
      if (!target || target.kind !== "named" || target.assistantId !== job.assistantId) return undefined;
      return target.id;
    }

    if (config.mode === "named") {
      const target = config.screenId ? this.runtime.desktopScreens.resolve(config.screenId) : undefined;
      if (!target || target.kind !== "named" || target.assistantId !== job.assistantId) {
        throw new Error("原任务使用的长期屏幕已被删除。");
      }
      return target.id;
    }

    const existing = config.screenId ? this.runtime.desktopScreens.resolve(config.screenId) : undefined;
    if (
      existing
      && existing.kind === "ephemeral"
      && existing.assistantId === job.assistantId
      && existing.owner?.kind === "job"
      && existing.owner.jobId === job.id
    ) {
      return existing.id;
    }

    const created = await this.runtime.desktopScreens.createScreen({
      assistantId: job.assistantId,
      kind: "ephemeral",
      name: this.jobScreenName(job.title),
      loginIsolation: config.loginIsolation ?? "shared",
      ...(config.proxy?.presetId
        ? { proxyPresetId: config.proxy.presetId }
        : config.proxy
          ? { proxy: config.proxy }
          : {}),
      ...(config.timezone !== undefined ? { timezone: config.timezone } : {}),
      ...(config.lang !== undefined ? { lang: config.lang } : {}),
      owner: { kind: "job", jobId: job.id, title: job.title },
    });
    const current = this.store.job(job.id) ?? job;
    const { destroyedAt: _destroyedAt, ...prevDesktop } = current.desktop ?? config;
    const updated: Job = {
      ...current,
      desktop: {
        ...prevDesktop,
        mode: "ephemeral",
        screenId: created.id,
        loginIsolation: created.loginIsolation,
        ...(created.proxy ? { proxy: created.proxy } : {}),
        ...(created.timezone !== undefined ? { timezone: created.timezone } : {}),
        ...(created.lang !== undefined ? { lang: created.lang } : {}),
      },
    };
    this.store.saveJob(updated);
    this.bus.emit({ type: "job", job: updated });
    return created.id;
  }

  private async destroyJobEphemeralScreens(job: Job): Promise<boolean> {
    const screenIds = new Set<string>();
    for (const meta of this.runtime.desktopScreens.listForAssistant(job.assistantId)) {
      if (meta.kind === "ephemeral" && meta.owner?.kind === "job" && meta.owner.jobId === job.id) {
        screenIds.add(meta.id);
      }
    }
    const primaryJobScreen = job.desktop?.mode === "ephemeral" ? job.desktop.screenId : undefined;
    if (primaryJobScreen) {
      const meta = this.runtime.desktopScreens.resolve(primaryJobScreen);
      if (meta?.kind === "ephemeral") screenIds.add(meta.id);
    }
    let primaryDestroyed = Boolean(primaryJobScreen && !this.runtime.desktopScreens.resolve(primaryJobScreen));
    for (const screenId of screenIds) {
      try {
        await this.runtime.desktopScreens.deleteScreen(screenId, {
          ignoreJobId: job.id,
          allowStopEphemeralApps: true,
        });
        if (screenId === primaryJobScreen) primaryDestroyed = true;
      } catch (error) {
        console.error(`销毁任务临时云桌面屏幕失败（${job.id} / ${screenId}）：`, error instanceof Error ? error.message : String(error));
      }
    }
    return primaryDestroyed;
  }

  /**
   * 开会话：任务这一轮和沉淀那一轮共用这一段，模型、提示词、技能、工具、自定义工具都一样。
   * 沉淀另要 write、edit（助手没开「改文件」也要有）；report、ask_user 开会话时就定好按沉淀处理，
   * 停下沉淀的那一刻还在跑的调用也不会落到任务上。
   */
  private async openWorkerSession(job: Job, sediment = false): Promise<{ session: AgentSession; manager: SessionManager; mcpServers: Record<string, string>; scriptRevokes: Set<() => void>; desktop?: DesktopToolSession }> {
    const assistant = this.store.assistant(job.assistantId);
    // 生图要两头都满足：助手开着，而且设置里真配了图像模型
    const baseAbilities = assistant?.abilities ?? ALL_ABILITIES;
    const abilities: Abilities = {
      ...baseAbilities,
      image: baseAbilities.image && imageConfigured(this.runtime.settings.settings.image),
    };
    // 提示词里的「不能做」跟着这一轮实际给的工具走：沉淀一定要有 write、edit
    const promptAbilities: Abilities = sediment ? { ...abilities, write: true } : abilities;
    const knowledge = await boundKnowledge(this.runtime, job.assistantId);
    const ownDir = this.store.workDir(job.id, job.assistantId);
    // 在用户电脑上做的，Hob 这边用任务自己的目录
    const place = job.cwd ? parseComputerPlace(job.cwd) : undefined;
    const workerCwd = localCwd(job.cwd) ?? ownDir;
    const workerWriteRoots = () => [...new Set([ownDir, workerCwd])];
    const agentsFiles = place ? await this.runtime.computers.agentsFiles(job.assistantId, place) : workerCwd !== ownDir ? loadWorkspaceAgentsFile(workerCwd) : [];
    const customTools = [
      registerReportTool(this.runtime, job.id, sediment, Boolean(job.appPublish), () => desktop),
      registerAskTool(this.runtime, job.id, sediment),
      findKnowledgeTool(this.runtime),
      saveSkillTool(this.runtime, job.assistantId, placeOf(job), workerCwd, job.id, [workerCwd, ownDir]),
    ];
    if (job.appPublish && !sediment) customTools.push(registerSubmitAppReleaseTool(this.runtime, job.id));
    if (knowledge.length) customTools.push(searchKnowledgeTool(this.runtime, job.assistantId));
    if (abilities.image) customTools.push(registerImageTool(this.runtime, job.id));
    if (abilities.exec) {
      customTools.push(searchMarketAppsTool(this.runtime, job.assistantId));
      customTools.push(...appTools(this.runtime, job.assistantId, placeOf(job), workerCwd, job.id, place));
    }
    customTools.push(...searchTools(this.runtime.home, () => this.runtime.settings.settings.search, () => this.runtime.settings.settings.providers, () => this.runtime.settings.settings.general));
    const screenId = await this.resolveWorkerDesktopScreen(job, sediment);
    let workerSession: AgentSession | undefined;
    const workerCanSeeImages = () => {
      if (workerSession?.model) return Boolean(workerSession.model.input?.includes("image"));
      return Boolean(this.runtime.models.current(job.model ?? this.runtime.settings.settings.models.work.ref)?.input.includes("image"));
    };
    const desktop = screenId
      ? await availableDesktopTools(
          this.runtime,
          job.assistantId,
          workerCanSeeImages,
          job.title,
          join(this.store.workDir(job.id), "screenshots"),
          { jobId: job.id, place: placeOf(job) },
          {
            screenId,
            ownerJobId: job.id,
            allowExec: () => {
              const current = this.store.assistant(job.assistantId);
              return current ? current.abilities?.exec !== false : abilities.exec !== false;
            },
          },
        )
      : undefined;
    try {
      const credentialsEnabled = !!desktop && this.runtime.plugins.hasCredentialProvider(job.assistantId);
      customTools.push(registerLoginTool(this.runtime, job.id, sediment, credentialsEnabled, desktop));
      if (desktop && this.runtime.plugins.hasPasswordGenerator(job.assistantId)) customTools.push(registerFillNewPasswordTool(this.runtime, job.id, sediment, desktop));
      const totpSetup = !!desktop && totpSetupAvailable(this.runtime, job.assistantId);
      if (totpSetup) customTools.push(registerSave2faTool(this.runtime, job.id, sediment, desktop));
      if (desktop && passkeysAvailable(this.runtime, job.assistantId)) customTools.push(registerAddPasskeyTool(this.runtime, job.id, sediment, desktop));
      if (desktop) {
        if (abilities.exec !== false) {
          customTools.push(...desktop.tools());
          customTools.push(...browserTools(this.runtime, desktop, { assistantId: job.assistantId, cwd: place ? ownDir : job.cwd ?? homedir(), ...(place ? { bound: place } : {}), ...(job.groupId ? { group: this.store.group(job.groupId) } : {}) }));
          customTools.push(desktop.appTool());
          customTools.push(registerDesktopBrowserUiTool(this.runtime, job.id, sediment, desktop));
        }
        if (!sediment) {
          customTools.push(registerDesktopScreenTool(this.runtime, job.id, desktop));
        }
      }
      if (desktop) await desktop.preparePlaywrightCli();
    // 定时跑的就是 Worker：主助手的任务要看得到各助这段时间的动静才能写早报
    if (assistant?.primary) customTools.push(overviewTool(this.runtime));
    const memoryProvider = this.runtime.settings.memory().provider;
    const memoryCtx: MemoryTurnContext = {
      sessionId: `hob:job:${job.id}`,
      place: placeOf(job),
      role: "worker",
      assistantId: job.assistantId,
      ...(workerCwd !== ownDir ? { boundCwd: workerCwd } : {}),
      chatType: "subagent",
    };
    const memoryBoot = await this.runtime.memory.onSessionOpen(memoryCtx);
    customTools.push(...(await this.runtime.memory.getCustomTools(memoryCtx)));
    const existingNames = new Set([...workerTools(abilities), READ_TOOL_OUTPUT_TOOL_NAME, ...customTools.map(tool => tool.name), "tool_search"]);
    // 插件要用户确认时：卡进这个任务的会话，任务标成在等；卡了结后接着跑
    const elicitation: Required<Pick<PluginToolOptions, "onElicitation" | "onElicitationDone">> = {
      onElicitation: async (payload) => {
        const blocked = proactiveContactReason(this.runtime, job.assistantId, placeOf(job), job.id);
        if (blocked) throw new Error(blocked);
        const worker = this.workers.get(job.id);
        if (worker) this.beginWait(worker);
        try { return await this.runtime.router.addPluginCard(job.assistantId, placeOf(job), payload); }
        catch (error) {
          if (worker) this.endWait(worker);
          throw error;
        }
      },
      onElicitationDone: () => {
        const worker = this.workers.get(job.id);
        if (worker) this.endWait(worker);
      },
    };
    const pluginTools = pluginToolsForAssistant(this.runtime.plugins, job.assistantId, existingNames, elicitation);
    customTools.push(...pluginTools);
    const toolSearch = pluginTools.some(tool => tool.exposure === "deferred");
    const group = job.groupId ? this.store.group(job.groupId) : undefined;
    // 任务带上它看得到的全部技能（本群、自己的、通用的），自己挑对得上的那份
    const taskSkillInfo = visibleSkills(this.runtime, job.assistantId, group);
    const taskSkills = taskSkillInfo.some((skill) => skill.enabled !== false);
    await this.runtime.scriptTools.start();
    const scriptRevokes = new Set<() => void>();
    const computers = this.runtime.computers.session(job.assistantId, hobRootsOf(this.runtime, job.assistantId, group), place, desktop);
    // Hob 这边的 bash 和电脑上的命令发同一种凭据：清单、限制、作废时机一样
    const issueToolsToken = () => {
      const credential = this.runtime.scriptTools.issue({
        tools: async () => {
          const reserved = new Set(existingNames);
          const livePlugins = pluginToolsForAssistant(this.runtime.plugins, job.assistantId, reserved, elicitation);
          for (const tool of livePlugins) reserved.add(tool.name);
          const commandTools = pluginCommandToolsForAssistant(this.runtime.plugins, job.assistantId, reserved);
          return guardProactiveTools(this.runtime, job.assistantId, placeOf(job), job.id, this.runtime.plugins.hooks.guardTools(jobScope(job), scriptToolList(customTools, !!(await boundKnowledge(this.runtime, job.assistantId)).length, livePlugins, commandTools), elicitation));
        },
        onCall: (tool) => {
          const current = this.store.job(job.id);
          if (!current) return;
          const line: ActivityLine = { at: new Date().toISOString(), verb: "跑", text: tool.label };
          this.store.saveJob({ ...current, activity: [...current.activity, line].slice(-ACTIVITY_LIMIT) });
          this.bus.emit({ type: "activity", jobId: job.id, line, stats: current.stats });
        },
      });
      scriptRevokes.add(credential.revoke);
      return credential.token;
    };
    if (computers) computers.environment = (link) => this.runtime.scriptTools.commandEnvironment(link, issueToolsToken);
    const opened = await this.runtime.pi.open({
      log: this.store.workerLog(job.id),
      cwd: place ? ownDir : job.cwd ?? homedir(),
      ...(computers ? { computers } : {}),
      ...compactionSummaryOptions(this.runtime),
      agentsFiles,
      writeGuard: { home: this.runtime.home, roots: workerWriteRoots },
      model: job.model ?? this.runtime.settings.settings.models.work.ref,
      thinking: job.thinking ?? this.runtime.settings.settings.models.work.thinking,
      memory: memoryProvider,
      skills: loadedVisibleSkills(taskSkillInfo),
      disabledSkills: this.runtime.settings.settings.skills?.disabled,
      systemPrompt: () =>
        buildWorkerPrompt(this.store, job.id, {
          ...this.promptSettings(),
          memory: memoryProvider,
          memoryPromptLines: this.runtime.memory.promptLines(memoryProvider),
          ...(computers ? { computers: computers.list, ...(place ? { defaultComputer: place.computer } : {}) } : {}),
          ...(memoryBoot?.stablePrompt ? { memoryBoot: memoryBoot.stablePrompt } : {}),
          abilities: promptAbilities,
          desktopEnabled: !!desktop,
          ...(desktop ? { desktopFiles: `/data/files/${desktop.screenId}` } : {}),
          credentialsEnabled,
          totpSetupEnabled: totpSetup,
          passkeysEnabled: !!desktop && passkeysAvailable(this.runtime, job.assistantId),
          knowledgeNames: knowledge.map((collection) => collection.name),
          // 任务也看得到名下已有的应用：「## 应用」一节和助手那边同一份
          apps: this.runtime.apps.manageable(job.assistantId),
          ...(taskSkills ? { taskSkills } : {}),
        }),
      tools: [
        ...new Set([
          ...workerTools(abilities),
          READ_TOOL_OUTPUT_TOOL_NAME,
          ...(sediment ? ["write", "edit"] : []),
          ...customTools.map((tool) => tool.name),
          ...(toolSearch ? ["tool_search"] : []),
        ]),
      ],
      customTools,
      hooks: this.runtime.plugins.hooks.extensions(jobScope(job), elicitation),
      stall: {
        milliseconds: () => this.stallOverrideMs ?? this.runtime.settings.settings.work.jobStallMinutes * 60_000,
        onRetry: () => {
          const worker = this.workers.get(job.id);
          const current = this.store.job(job.id);
          if (!worker || !current) return;
          worker.lastActivityAt = Date.now();
          const line: ActivityLine = { at: new Date().toISOString(), verb: "说", text: t("模型没有响应，正在重试") };
          this.store.saveJob({ ...current, activity: [...current.activity, line].slice(-ACTIVITY_LIMIT) });
          this.bus.emit({ type: "activity", jobId: job.id, line, stats: current.stats });
        },
      },
      bashSpawnHook: ({ command, cwd, env }) => {
        const token = issueToolsToken();
        const binDirs = [join(engineDir(this.runtime.home), "bin"), ...this.runtime.plugins.binDirsForAssistant(job.assistantId)];
        const cliEnvironment = desktop?.cliEnvironment();
        return { command, cwd, env: this.runtime.scriptTools.environment(proxyEnvironment(browserShellEnv(env, cliEnvironment, this.runtime.memory), this.runtime.settings.settings.general), token, binDirs) };
      },
      toolSearch,
    });
    const previousToolGate = opened.session.agent.beforeToolCall;
    opened.session.agent.beforeToolCall = async (context, signal) => {
      const reason = proactiveToolGate(this.runtime, job.assistantId, placeOf(job), job.id, context.toolCall.name);
      if (reason) return { block: true, reason };
      return previousToolGate?.(context, signal);
    };
    workerSession = opened.session;
    return { session: opened.session, manager: opened.manager, mcpServers: pluginToolDisplayNames(this.runtime.plugins), scriptRevokes, ...(desktop ? { desktop } : {}) };
    } catch (error) {
      await desktop?.dispose();
      throw error;
    }
  }

  private async launch(job: Job, followUp?: string): Promise<void> {
    if (job.origin === "proactive") {
      const firstStartedAt = job.rounds?.find((round) => round.startedAt)?.startedAt ?? job.startedAt;
      if (firstStartedAt && Date.now() - Date.parse(firstStartedAt) >= 15 * 60_000) throw new Error(t("主动做超过 15 分钟总时长上限"));
      this.runtime.proactive.actionStarted(job.id);
    }
    const running: Job = {
      ...job,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    this.store.saveJob(running);
    this.bus.emit({ type: "job", job: running });

    const { session, manager, mcpServers, desktop, scriptRevokes } = await this.openWorkerSession(running);
    const latestJob = this.store.job(running.id);
    if (latestJob?.status !== "running") {
      this.expireJobApprovals(running.id);
      await disposePasskeySessionsForJob(this.runtime, running.id);
      session.dispose();
      await desktop?.dispose();
      const destroyed = await this.destroyJobEphemeralScreens(latestJob ?? running);
      if (latestJob && latestJob.desktop?.mode === "ephemeral" && destroyed && !latestJob.desktop.destroyedAt) {
        const marked: Job = { ...latestJob, desktop: { ...latestJob.desktop, destroyedAt: new Date().toISOString() } };
        this.store.saveJob(marked);
        this.bus.emit({ type: "job", job: marked });
      }
      return;
    }

    // 开会话的这段时间里沉淀可能做完了，临时屏 id 也可能已落盘：以存储里最新任务为准
    const worker: WorkerState = {
      job: latestJob,
      session,
      manager,
      askedFollowUp: false,
      lastActivityAt: Date.now(),
      pausedMs: 0,
      waits: 0,
      nextReminder: 1,
      steps: new Map(),
      readPaths: new Map(),
      queued: [],
      mcpServers,
      scriptRevokes,
      desktop,
    };
    this.workers.set(running.id, worker);
    if (followUp !== undefined) {
      const step: JobStep = { id: `q${Date.now()}-0`, kind: "text", at: new Date().toISOString(), from: "user", text: followUp, queued: true };
      worker.queued.push(step);
      this.emitStep(running.id, step);
    }
    let images = followUp === undefined ? imageContents(this.runtime.home, running.inputs) : [];
    let visionNote = "";
    if (images.length && !session.model?.input.includes("image")) {
      // 任务模型看不了图：选了视图模型就先把图片转成文字描述，没选就照旧只留附件路径
      const described = await describeImages(this.runtime, job.assistantId, images);
      visionNote = described ? formatVisionDescription(described) : "";
      images = [];
    }

    session.subscribe((event) => {
      if (worker.stopped) return;
      // 几条命令会同时跑：这一批都结束了再收回凭据，先跑完的不影响别的
      if (event.type === "turn_end") { scriptRevokes.forEach((revoke) => revoke()); scriptRevokes.clear(); }
      if (event.type === "compaction_start") {
        // 阈值压缩、溢出重试前的压缩都算：进行中状态行和详情页的上下文进度条都写明这一句；
        // 溢出重试可能连着压几次，活动流里同一句只留一条
        worker.compacting = true;
        this.emitJobContext(worker);
        const current = this.store.job(running.id);
        const compactLine = compactionStartActivityLabel();
        if (current && current.activity.at(-1)?.text !== compactLine) {
          const line: ActivityLine = { at: new Date().toISOString(), verb: "说", text: compactLine };
          const next = { ...current, activity: [...current.activity, line].slice(-ACTIVITY_LIMIT) };
          this.store.saveJob(next);
          this.bus.emit({ type: "activity", jobId: running.id, line, stats: current.stats });
        }
        return;
      }
      if (event.type === "compaction_end") {
        worker.compacting = false;
        this.emitJobContext(worker);
        return;
      }
      if (event.type === "tool_execution_start") {
        if (event.toolName === "read" && typeof event.args?.path === "string") worker.readPaths.set(event.toolCallId, event.args.path);
        this.recordActivity(worker, event.toolName, event.args ?? {});
        const base = toolStep({
          id: event.toolCallId,
          name: event.toolName,
          args: event.args ?? {},
          // 和落盘推导一样从发出它的那次回复开始算，用时里含模型想这一步的时间
          at: new Date(worker.reply?.at ?? Date.now()).toISOString(),
          cwd: worker.job.cwd ?? "",
          mcpServers: worker.mcpServers,
          memory: this.runtime.memory,
          running: true,
        });
        const reply = worker.reply;
        const step = reply && !reply.carried && reply.modelMs !== undefined ? { ...base, modelMs: reply.modelMs } : base;
        if (reply) reply.carried = true;
        worker.steps.set(event.toolCallId, step);
        this.emitStep(running.id, step);
        return;
      }
      if (event.type === "tool_execution_update") {
        worker.lastActivityAt = Date.now();
        const step = worker.steps.get(event.toolCallId);
        if (step) this.emitStep(running.id, this.withStepOutput(running.id, step, textOfContent(event.partialResult?.content), { details: event.partialResult?.details }));
        return;
      }
      if (event.type === "tool_execution_end") {
        if (event.toolName === "read" && !event.isError) {
          const readPath = worker.readPaths.get(event.toolCallId);
          if (readPath) {
            try { this.recordSkillUse(worker, readPath); }
            catch (error) { console.error("记录技能用量失败：", error); }
          }
        }
        worker.readPaths.delete(event.toolCallId);
        const step =
          worker.steps.get(event.toolCallId) ??
          toolStep({ id: event.toolCallId, name: event.toolName, args: {}, cwd: worker.job.cwd ?? "", mcpServers: worker.mcpServers, memory: this.runtime.memory });
        worker.steps.delete(event.toolCallId);
        this.emitStep(
          running.id,
          this.withStepOutput(running.id, step, textOfContent(event.result?.content), {
            isError: event.isError,
            durationMs: event.durationMs,
            details: event.result?.details,
          }),
        );
        return;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const text = textOfContent(event.message.content).trim();
        if (text) worker.lastText = text;
        // 调模型失败（重试成功的话下一条会把它清掉）：没交结果时代码要说这个原因，不说「没交代」
        const failed = event.message.stopReason === "error" || (event.message.stopReason === "aborted" && !!event.message.errorMessage);
        const errorProviderId = worker.session?.model?.provider ?? event.message.provider;
        const knownSecrets = errorProviderId ? this.runtime.providers.collectKnownSecrets(errorProviderId) : undefined;
        worker.turnError = failed
          ? sanitizeModelErrorMessage(event.message.errorMessage ?? "模型服务出错", {
              providerId: errorProviderId,
              knownSecrets,
            })
          : undefined;
        if (failed) {
          const sessionModel = worker.session?.model;
          const ref = sessionModel ? `${sessionModel.provider}/${sessionModel.id}` : worker.job.model;
          worker.turnErrorModel = (ref ? this.runtime.models.find(ref)?.name : undefined) ?? sessionModel?.name ?? (worker.job.model || undefined);
        } else {
          worker.turnErrorModel = undefined;
        }
        worker.lastActivityAt = Date.now();
        const hasTools = Array.isArray(event.message.content) && event.message.content.some((block) => block.type === "toolCall");
        const modelMs = replyMs(event.message.timestamp, Date.now());
        worker.reply = { at: event.message.timestamp ?? Date.now(), modelMs, carried: !hasTools };
        this.recordSteps(running.id, event.message, hasTools ? undefined : modelMs);
        this.addUsage(running.id, event.message);
        worker.job = this.store.job(running.id) ?? worker.job;
        return;
      }
      if (event.type === "message_start" || event.type === "agent_start") {
        worker.lastActivityAt = Date.now();
        if (event.type === "message_start" && event.message.role === "user") {
          // 补的那句被任务读到了：id 和 transcript 推导出来的一样，前端拿它换掉「等待读取」那行
          const text = textOfContent(event.message.content).trim();
          const index = worker.queued.findIndex((step) => step.text === text);
          if (index >= 0) {
            worker.queued.splice(index, 1);
            this.emitStep(running.id, { id: `u${event.message.timestamp}`, kind: "text", at: new Date(event.message.timestamp).toISOString(), from: "user", text });
          }
        }
        return;
      }
      if (event.type === "agent_settled") void this.onSettled(worker);
    });

    const inputFiles = running.inputs?.length ? `附带文件：\n${running.inputs.map((file) => `- ${file}`).join("\n")}` : "";
    const instruction = followUp ?? [running.instruction, inputFiles, this.afterBrief(running), visionNote].filter(Boolean).join("\n\n");
    void session
      .prompt(instruction, images.length ? { images } : undefined)
      .catch(async (error: unknown) => {
        if (!worker.stopped) await this.finish(running.id, "failed", undefined, error instanceof Error ? error.message : String(error));
      });
  }

  /** 等在前面的任务做完了：标题、状态、报告路径一行一个写在说明后面，它照着去读前面的结果。 */
  private afterBrief(job: Job): string | undefined {
    const lines = (job.after ?? []).flatMap((id) => {
      const before = this.store.job(id);
      if (!before) return [];
      const status = before.status === "done" ? "已完成" : endWord(before.status);
      return [`「${before.title}」（${id}）${status}，报告：${before.reportPath ?? "没有报告文件"}`];
    });
    return lines.length ? `等在前面的任务：\n${lines.join("\n")}` : undefined;
  }

  /** 任务读了技能：能改的那几档记一次用量，读到的任一档都记进 skillsUsed。 */
  private recordSkillUse(worker: WorkerState, path: string): void {
    const job = this.store.job(worker.job.id);
    if (!job) return;
    let absolute: string;
    try { absolute = realpathSync(resolve(localCwd(job.cwd) ?? homedir(), path)); }
    catch { return; }
    const skills = visibleSkills(this.runtime, job.assistantId, job.groupId ? this.store.group(job.groupId) : undefined);
    const skill = skills.find((item) => existsSync(item.path) && realpathSync(item.path) === absolute);
    if (!skill || job.skillsUsed?.includes(skill.name)) return;
    if (skill.editable) recordSkillUse(skillDirOf(this.runtime, skill, job.assistantId, job.groupId ? this.store.group(job.groupId) : undefined), skill.name);
    const next = { ...job, skillsUsed: [...(job.skillsUsed ?? []), skill.name] };
    this.store.saveJob(next);
    worker.job = next;
    this.bus.emit({ type: "job", job: next });
    this.bus.emit({ type: "skills", assistantId: job.assistantId });
  }

  private recordActivity(worker: WorkerState, toolName: string, args: Record<string, unknown>): void {
    worker.lastActivityAt = Date.now();
    this.emitJobContext(worker);
    const rawLine = activityFor(toolName, args);
    if (!rawLine) return;
    const line = { ...rawLine, text: redactWebhookSecrets(rawLine.text) };
    const job = this.store.job(worker.job.id);
    if (!job) return;
    const stats = { ...job.stats };
    if (line.verb === "读") stats.reads += 1;
    else if (line.verb === "跑") stats.commands += 1;
    else if (line.verb === "改" || line.verb === "写") stats.edits += 1;
    const activity = [...job.activity, line].slice(-ACTIVITY_LIMIT);
    const next = { ...job, stats, activity };
    this.store.saveJob(next);
    worker.job = next;
    this.bus.emit({ type: "activity", jobId: job.id, line, stats });
  }

  /** 推一步给前端；同一个 id 到了就是替换。 */
  private emitStep(jobId: string, step: JobStep): void {
    this.bus.emit({ type: "job_step", jobId, step: redactDeep(step) });
  }

  /** 任务会话的上下文比例和压缩态：工具推进、压缩开始和结束时推给前端。 */
  private emitJobContext(worker: WorkerState): void {
    this.bus.emit({ type: "job-context", jobId: worker.job.id, ...this.contextOfWorker(worker) });
  }

  /** 任务会话当前的上下文用量：会话开着才有；拿不到就不带字段，不显示假数字。 */
  private contextOfWorker(worker: WorkerState): { contextPercent?: number; compacting?: boolean } {
    const contextPercent = contextPercentOf(worker.session?.getContextUsage());
    return {
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      ...(worker.compacting ? { compacting: true } : {}),
    };
  }

  /** 详情页拉过程时带上任务会话的上下文用量；任务没在跑就是空。 */
  contextOf(jobId: string): { contextPercent?: number; compacting?: boolean } {
    const worker = this.workers.get(jobId);
    if (!worker?.session) return {};
    return this.contextOfWorker(worker);
  }

  /** 工具结果装进步骤：事件里只给 4KB，全文落盘给路径（详情页要全文时拉 transcript）。 */
  private withStepOutput(
    jobId: string,
    step: JobStep,
    full: string,
    extra: { isError?: boolean; durationMs?: number; details?: unknown } = {},
  ): JobStep {
    return withOutput(step, full, {
      limit: STEP_EVENT_LIMIT,
      ...extra,
      save: (stepId, text) => this.store.writeStepOutput(jobId, stepId, text),
    });
  }

  /** 助手消息里的说明文字和思考摘要也进时间线（工具步骤已由执行事件推过了）。 */
  /** 回复里的文字和思考按落盘推导的样子推出去；modelMs 给了（这次回复没有工具调用）就记在第一段话上。 */
  private recordSteps(jobId: string, message: { timestamp?: number; content?: unknown }, modelMs?: number): void {
    const blocks: any[] = Array.isArray(message.content) ? (message.content as any[]) : [];
    const stamp = message.timestamp ?? Date.now();
    const at = new Date(stamp).toISOString();
    let carried = modelMs === undefined;
    blocks.forEach((block, index) => {
      if (block?.type === "text") {
        const text = String(block.text ?? "").trim();
        if (!text) return;
        this.emitStep(jobId, { id: `t${stamp}-${index}`, kind: "text", at, from: "assistant", text, ...(carried ? {} : { modelMs }) });
        carried = true;
        return;
      }
      if (block?.type === "thinking") {
        const text = String(block.thinking ?? "").trim();
        if (text && !block.redacted) this.emitStep(jobId, { id: `k${stamp}-${index}`, kind: "thinking", at, text });
      }
    });
  }

  /** token 和花费累加到任务上，详情顶部实时看得到（沉淀那一轮也算这个任务的用量）。 */
  private addUsage(jobId: string, message: { usage?: { input: number; output: number; cost: { total: number } } }): void {
    const usage = message.usage;
    if (!usage) return;
    const job = this.store.job(jobId);
    if (!job) return;
    const before = job.usage ?? { input: 0, output: 0, cost: 0 };
    const next: Job = {
      ...job,
      usage: {
        input: before.input + usage.input,
        output: before.output + usage.output,
        cost: Number((before.cost + usage.cost.total).toFixed(6)),
      },
    };
    this.store.saveJob(next);
    this.bus.emit({ type: "job", job: next });
  }

  private async onSettled(worker: WorkerState): Promise<void> {
    if (worker.stopped) return;
    const job = this.store.job(worker.job.id);
    if (!job || job.status === "done" || job.status === "stuck" || job.status === "failed" || job.status === "stopped") return;
    if (worker.turnError === "模型没有响应") {
      await this.finish(worker.job.id, "stuck", undefined, t("模型没有响应"));
      return;
    }
    if (worker.reported) {
      await this.applyReport(worker.job.id);
      return;
    }
    if (worker.askedFollowUp) {
      await this.finish(worker.job.id, worker.turnError ? "failed" : "stuck", undefined, worker.turnError ? modelCallFailureText(worker.turnError, worker.turnErrorModel) : "未提交结果");
      return;
    }
    worker.askedFollowUp = true;
    const session = worker.session;
    if (!session) {
      await this.finish(worker.job.id, "stuck", undefined, "未提交结果");
      return;
    }
    await session.prompt(NO_RESULT_PROMPT);
  }

  /** report 工具收到结果后由 worker-tools 调用。 */
  async applyReport(workerId: string): Promise<void> {
    const worker = this.workers.get(workerId);
    if (!worker?.reported || worker.stopped) return;
    const status: JobStatus = worker.reported.outcome === "done" ? "done" : "stuck";
    // 不写原因：outcome 只说明模型自己认为没做完，状态词（受阻、待确认）卡片上已经写过一遍，
    // 当原因存下来就会重复。真正的原因由看门狗和停止操作给。
    await this.finish(workerId, status, worker.reported.result, undefined, worker.reported.files, worker.reported.url);
  }

  reportFromTool(jobId: string, data: { outcome: "done" | "stuck" | "need_approval"; result: string; files?: string[]; url?: string }): void {
    const worker = this.workers.get(jobId);
    if (!worker) return;
    worker.reported = { ...data, ...(data.files ? { files: data.files.map((path) => resolve(localCwd(worker.job.cwd) ?? this.store.workDir(jobId), path)) } : {}) };
    worker.finishTimer ??= setTimeout(() => void this.applyReport(jobId), 200);
  }

  private async finish(
    jobId: string,
    status: JobStatus,
    summary?: string,
    reason?: string,
    files?: string[],
    publishedUrl?: string,
  ): Promise<void> {
    const pending = this.finishing.get(jobId);
    if (pending) return pending;
    const task = this.finishOnce(jobId, status, summary, reason, files, publishedUrl);
    this.finishing.set(jobId, task);
    try { await task; } finally { this.finishing.delete(jobId); }
  }

  private async finishOnce(jobId: string, status: JobStatus, summary?: string, reason?: string, files?: string[], publishedUrl?: string): Promise<void> {
    const job = this.store.job(jobId);
    if (!job || ENDED.includes(job.status)) return;
    this.stoppingJobs.add(jobId);
    try {
      const worker = this.workers.get(jobId);
      if (worker) {
        worker.stopped = true;
        if (worker.finishTimer) clearTimeout(worker.finishTimer);
        const pendingAsk = worker.ask;
        worker.ask = undefined;
        worker.askApprovalId = undefined;
        pendingAsk?.("（任务已结束）");
        if (worker.cardWaits?.size) {
          const waits = [...worker.cardWaits.values()];
          worker.cardWaits.clear();
          for (const wake of waits) wake("（任务已结束）");
        }
      }
      this.followUps.delete(jobId);
      this.deliveredLoginOutcomes.delete(jobId);
      cancelLoginFlowsForJob(this.runtime, jobId);
      worker?.scriptRevokes?.forEach((revoke) => revoke());
      // 先失效该任务的非在途待答卡，等待正在执行的审批安全退出后再兜底失效并清理认证器与桌面资源
      this.expireJobApprovals(jobId, { skipInFlight: true });
      expireAppCardsForJob(this.runtime, jobId, { skipInFlight: true });
      await this.waitInFlightApprovals(jobId);
      await waitInFlightAppCards(this.runtime, jobId);
      this.expireJobApprovals(jobId);
      expireAppCardsForJob(this.runtime, jobId);
      await disposePasskeySessionsForJob(this.runtime, jobId);
      await worker?.desktop?.dispose();
      const latestJob = this.store.job(jobId) ?? job;
      const primaryDestroyed = await this.destroyJobEphemeralScreens(latestJob);
      const settledJob: Job = latestJob.desktop?.mode === "ephemeral" && primaryDestroyed && !latestJob.desktop.destroyedAt
        ? { ...latestJob, desktop: { ...latestJob.desktop, destroyedAt: new Date().toISOString() } }
        : latestJob;
      // 会话马上要关：最后的上下文比例记在任务上，做完以后详情页照样显示
      const contextPercent = contextPercentOf(worker?.session?.getContextUsage());
      await this.settle(settledJob, status, { summary, reason, files, lastText: worker?.lastText, publishedUrl, contextPercent });

      if (worker?.session) {
        worker.session.dispose();
      }
      this.workers.delete(jobId);
      await this.blockDependents(this.store.job(jobId) ?? job);
      this.pump();
    } finally {
      this.stoppingJobs.delete(jobId);
    }
  }

  /** 写 report.md、工作日志、推事件。 */
  private async settle(
    job: Job,
    status: JobStatus,
    options: { summary?: string; reason?: string; files?: string[]; lastText?: string; publishedUrl?: string; contextPercent?: number },
  ): Promise<void> {
    const endedAt = new Date().toISOString();
    // 报告原样保留（不压成一行、不截断）：任务详情和 report.md 要完整的；但落盘前统一脱敏 Webhook 密钥
    const cleanSummary = options.summary?.trim() ? redactWebhookSecrets(options.summary) : undefined;
    const safeLastText = options.lastText !== undefined ? redactWebhookSecrets(options.lastText) : undefined;
    const safeReason = options.reason ? redactWebhookSecrets(options.reason) : undefined;
    const safeTitle = redactWebhookSecrets(job.title);
    const safeInstruction = redactWebhookSecrets(job.instruction);
    const statusText = status === "done" ? "已完成" : status === "stuck" ? "受阻" : status === "stopped" ? "已停止" : "失败";
    const reportPath = this.store.writeReport(
      job.id,
      [
        `# ${safeTitle}`,
        "",
        `状态：${statusText}${safeReason ? `（${safeReason}）` : ""}`,
        `结束时间：${monthDayTimeText(this.runtime.settings.settings.general.timezone)}`,
        "",
        "## 结果",
        "",
        cleanSummary ?? safeLastText ?? "（没有回复）",
        "",
        "## 任务说明",
        "",
        safeInstruction,
      ].join("\n"),
    );
    const next: Job = {
      ...job,
      status,
      endedAt,
      reportPath,
      ...(job.startedAt ? { durationMs: Date.parse(endedAt) - Date.parse(job.startedAt) } : {}),
      ...(options.summary !== undefined ? { summary: cleanSummary } : {}),
      ...(safeReason ? { statusReason: safeReason } : {}),
      ...(options.summary !== undefined ? { files: options.files ?? [] } : {}),
      ...(options.contextPercent !== undefined ? { contextPercent: options.contextPercent } : {}),
    };
    this.store.saveJob(next);
    if (status === "done" && next.appPublish?.exportedVersion) {
      const explicitUrl = options.publishedUrl?.trim() ?? "";
      const summaryUrl = !explicitUrl && cleanSummary
        ? (/https?:\/\/[^\s)>\]"'`]+\/(?:pull\/\d+|commit\/[0-9a-f]{7,40})[^\s)>\]"'`]*/i.exec(cleanSummary)?.[0]
          ?? /https?:\/\/[^\s)>\]"'`]+/i.exec(cleanSummary)?.[0]
          ?? "")
        : "";
      const rec = this.runtime.apps.get(next.appPublish.appId);
      if (rec) {
        rec.published = {
          sourceId: next.appPublish.sourceId,
          sourceName: next.appPublish.sourceName,
          version: next.appPublish.exportedVersion,
          url: explicitUrl || summaryUrl,
          at: endedAt,
        };
        this.runtime.apps.save(rec);
      }
    }
    for (const path of options.files ?? []) void this.runtime.knowledge.collect({ origin: "output", path, description: job.title, assistantId: job.assistantId, jobId: job.id, ...(job.topicId ? { topicId: job.topicId } : {}) }).catch((error) => console.error("知识库收集失败：", error));
    // 转交里的任务：先把转交重新打开，结果由目标助手接着处理完才回流 Hob（见 DelegationManager.resume）
    const delegationId = !job.routineId && job.delegationId && this.runtime.delegations.resume(job.delegationId) ? job.delegationId : undefined;
    this.bus.emit({ type: "job", job: next });
    this.publishBusy(next);
    const assistant = this.store.assistant(job.assistantId);
    this.store.addWorklog(job.assistantId, {
      at: endedAt,
      text: `任务${statusText}：${safeTitle}`,
      jobId: job.id,
    });
    this.bus.emit({ type: "profile", assistantId: job.assistantId });
    const toolCount = this.workerSteps(job.id).filter((step) => step.kind === "tool" && (!next.startedAt || step.at >= next.startedAt)).length;
    // 结果里的「用了技能「X」」和沉淀提醒都要标题：任一档都算，只读的那几份没有 fromJobId，不会被当成沉淀目标
    const resultSkills = visibleSkills(this.runtime, job.assistantId, next.groupId ? this.store.group(next.groupId) : undefined);
    const resultDetails: EventDetails = {
      job: { id: job.id, round: next.rounds?.length ?? 0, kind: "result" },
      workDone: true,
      ...(job.origin === "proactive" ? { proactive: true as const } : {}),
      ...(status === "failed" || status === "stuck" ? { urgent: true } : {}),
      ...(job.webhookId || job.externalDriven ? { externalDriven: true } : {}),
      ...(job.webhookId ? { webhookId: job.webhookId } : {}),
    };

    if (job.origin === "proactive" && status === "done") this.runtime.feed.addActionResult(next);
    if (job.routineId) {
      const routine = this.store.routine(job.routineId);
      if (routine) {
        const run: RoutineRun = {
          jobId: job.id, at: endedAt, status,
          ...(next.durationMs !== undefined ? { durationMs: next.durationMs } : {}),
          tools: next.stats.reads + next.stats.commands + next.stats.edits,
          ...(next.usage ? { tokens: next.usage.input + next.usage.output } : {}),
        };
        const runs = [run, ...routine.runs.filter((item) => item.jobId !== job.id)].slice(0, 20);
        const updated = { ...routine, runs };
        this.store.saveRoutine(updated);
        this.bus.emit({ type: "routine", routine: updated });
        const resultsHint = backgroundSettings(this.runtime.settings.settings.general).sedimentHint;
        void this.notifyAssistant(next, assistantJobResultEvent(this.runtime.home, next, { prefix: `定时任务「${routine.name}」`, toolCount, group: next.groupId ? this.store.group(next.groupId) : undefined, skills: resultSkills, sedimentHint: resultsHint }), {
          routine: { id: routine.id, name: routine.name, jobId: job.id },
          ...resultDetails,
        }).catch((error) => console.error("发送定时任务结果失败：", error));
      }
    } else if (assistant) {
      const text = assistantJobResultEvent(this.runtime.home, next, { toolCount, group: next.groupId ? this.store.group(next.groupId) : undefined, skills: resultSkills, sedimentHint: backgroundSettings(this.runtime.settings.settings.general).sedimentHint });
      if (delegationId) {
        void this.runtime.router.relay(job.assistantId, text, delegationId, resultDetails).catch((error: unknown) => {
          this.runtime.delegations.turnEnded(delegationId, error instanceof Error ? error.message : String(error), true);
        });
      } else {
        void this.notifyAssistant(next, text, resultDetails).catch((error) => console.error("发送任务结果失败：", error));
      }
    }
  }

  async reply(
    jobId: string,
    text: string,
    source: "user" | "router" = "user",
    options?: { externalDriven?: boolean },
  ): Promise<SavedSkill[] | undefined> {
    await this.finishing.get(jobId);
    const target = this.store.job(jobId);
    if (!target) throw new Error("没有这个任务。");
    if (ENDED.includes(target.status) && target.desktop?.mode === "named") {
      const targetScreen = target.desktop.screenId ? this.runtime.desktopScreens.resolve(target.desktop.screenId) : undefined;
      if (!targetScreen || targetScreen.kind !== "named" || targetScreen.assistantId !== target.assistantId) {
        throw new Error("原任务使用的长期屏幕已被删除。");
      }
    }
    const markExternal = Boolean(options?.externalDriven);
    // 用户绕过助手直接对任务说的话，助手也要知道：任务之后来问、交结果时它才对得上
    if (source === "user") void this.runtime.router.remember(target.startedBy ?? target.assistantId, `用户给任务「${target.title}」（${target.id}）追加了回复：${text}`, placeOf(target)).catch((error) => console.error("记进助手会话失败：", error));
    const interrupted = this.sediments.has(jobId) ? await this.stopSediment(jobId) : undefined;
    const job = this.store.job(jobId);
    if (!job) throw new Error("没有这个任务。");
    if (ENDED.includes(job.status)) {
      if (job.desktop?.mode === "named") {
        const targetScreen = job.desktop.screenId ? this.runtime.desktopScreens.resolve(job.desktop.screenId) : undefined;
        if (!targetScreen || targetScreen.kind !== "named" || targetScreen.assistantId !== job.assistantId) {
          throw new Error("原任务使用的长期屏幕已被删除。");
        }
      }
      const cleanedAt = job.workCleaned?.at;
      const { endedAt, statusReason, durationMs, summary, files, reportPath, sediment, contextPercent, workCleaned: _workCleaned, ...rest } = job;
      let nextDesktop = rest.desktop;
      let ephemeralNote = "";
      let createdEphemeralId: string | undefined;
      if (rest.desktop?.mode === "ephemeral") {
        const hadPreviousScreen = Boolean(rest.desktop.screenId || rest.desktop.destroyedAt);
        const desktopView = this.runtime.desktop.view();
        const desktopEnabled = desktopView.enabled && !!desktopView.url && desktopView.tokenConfigured;
        if (desktopEnabled) {
          const existing = rest.desktop.screenId ? this.runtime.desktopScreens.resolve(rest.desktop.screenId) : undefined;
          if (
            existing
            && existing.kind === "ephemeral"
            && existing.assistantId === job.assistantId
            && existing.owner?.kind === "job"
            && existing.owner.jobId === job.id
          ) {
            const { destroyedAt: _destroyedAt, ...desktopRest } = rest.desktop;
            nextDesktop = { ...desktopRest, screenId: existing.id };
          } else {
            const created = await this.runtime.desktopScreens.createScreen({
              assistantId: job.assistantId,
              kind: "ephemeral",
              name: this.jobScreenName(job.title),
              loginIsolation: rest.desktop.loginIsolation ?? "shared",
              ...(rest.desktop.proxy?.presetId
                ? { proxyPresetId: rest.desktop.proxy.presetId }
                : rest.desktop.proxy
                  ? { proxy: rest.desktop.proxy }
                  : {}),
              ...(rest.desktop.timezone !== undefined ? { timezone: rest.desktop.timezone } : {}),
              ...(rest.desktop.lang !== undefined ? { lang: rest.desktop.lang } : {}),
              owner: { kind: "job", jobId: job.id, title: job.title },
            });
            createdEphemeralId = created.id;
            const { destroyedAt: _destroyedAt, ...desktopRest } = rest.desktop;
            nextDesktop = {
              ...desktopRest,
              screenId: created.id,
              loginIsolation: created.loginIsolation,
              ...(created.proxy ? { proxy: created.proxy } : {}),
              ...(created.timezone !== undefined ? { timezone: created.timezone } : {}),
              ...(created.lang !== undefined ? { lang: created.lang } : {}),
            };
            if (hadPreviousScreen) {
              ephemeralNote = "上一轮使用的临时云桌面屏幕已在任务结束时销毁，本轮已分配新的临时屏幕，原有标签页需重新打开。\n\n";
            }
          }
        } else {
          const { destroyedAt: _destroyedAt, screenId: _screenId, ...desktopRest } = rest.desktop;
          nextDesktop = desktopRest;
        }
      }
      const previous = job.rounds ?? [];
      // 这一轮的报告另存一份：下一轮写报告会覆盖原文件。原文件不在了就不存，不让续做因此失败
      const savedReport = reportPath && existsSync(reportPath) ? join(dirname(reportPath), `report.round-${previous.length + 1}.md`) : undefined;
      if (reportPath && savedReport) copyFileSync(reportPath, savedReport);
      const used = previous.reduce((sum, round) => ({ input: sum.input + (round.usage?.input ?? 0), output: sum.output + (round.usage?.output ?? 0), cost: sum.cost + (round.usage?.cost ?? 0) }), { input: 0, output: 0, cost: 0 });
      const usage = job.usage && previous.every((round) => round.usage) ? { input: job.usage.input - used.input, output: job.usage.output - used.output, cost: Number((job.usage.cost - used.cost).toFixed(6)) } : undefined;
      // 沉淀结果跟着这一轮走：过去的卡片各写各的
      const ended: JobRound = { status: job.status, statusReason, startedAt: job.startedAt, endedAt, durationMs, summary, files, usage, reportPath: savedReport, followUp: text, ...(contextPercent !== undefined ? { contextPercent } : {}), ...(sediment && sediment.status !== "running" ? { sediment } : {}) };
      const rounds = [...previous, ended];
      const queued: Job = {
        ...rest,
        ...(nextDesktop ? { desktop: nextDesktop } : {}),
        ...(markExternal || rest.externalDriven ? { externalDriven: true } : {}),
        rounds,
        status: "queued",
        expect: { minutes: 10, source: "default" },
        startedAt: undefined,
      };
      this.store.saveJob(queued);
      try {
        await this.runtime.router.addItem(job.assistantId, { kind: "job", jobId, round: rounds.length }, placeOf(job));
      } catch (error) {
        this.store.saveJob(job);
        if (createdEphemeralId) {
          await this.runtime.desktopScreens.deleteScreen(createdEphemeralId, { ignoreJobId: job.id, allowStopEphemeralApps: true }).catch(() => undefined);
        }
        throw error;
      }
      if (cleanedAt) this.store.workDir(jobId, job.assistantId);
      const cleanedNote = cleanedAt
        ? `这个任务的工作目录在 ${monthDayText(this.runtime.settings.settings.general.timezone, new Date(cleanedAt))} 清理过，之前下载、解包、编译的中间文件已经没了，交付文件还在。需要的东西重新获取。\n\n`
        : "";
      this.followUps.set(jobId, `${cleanedNote}${ephemeralNote}${interrupted ? `上一轮回顾停了，${reviewedSkillsText(interrupted)}\n` : ""}${source === "router" ? `「${this.store.assistant(job.assistantId)?.name ?? job.assistantId}」` : "用户"}接着说（${monthDayTimeText(this.runtime.settings.settings.general.timezone)}）：${text}`);
      this.bus.emit({ type: "job", job: queued });
      this.publishBusy(queued);
      this.queue.push(jobId);
      this.pump();
      return interrupted;
    }
    const worker = this.workers.get(jobId);
    if (!worker?.session) throw new Error("这个任务当前未在运行。");
    if (markExternal && !job.externalDriven) {
      const tainted: Job = { ...job, externalDriven: true };
      this.store.saveJob(tainted);
      worker.job = tainted;
    }
    // 任务卡在 ask_user 等答复：用户在对话里回的话就是答复，不然插话要等提问返回才读得到，任务永远等下去
    const asking = worker.ask ? this.store.pendingApprovals().find((item) => item.jobId === jobId && item.status === "pending" && !item.appRelease) : undefined;
    if (asking) {
      if (source === "user") {
        const answered: Approval = { ...asking, status: "answered", answerText: text, answeredAt: new Date().toISOString() };
        this.store.saveApproval(answered);
        if (answered.groupId) this.runtime.groups.publish(answered.groupId);
        this.bus.emit({ type: "approval", approval: answered });
        this.resolveAsk(answered, `用户没有选给出的选项，而是在对话里回复：${text}`);
      } else {
        const expired = this.expireApproval(asking.id) ?? { ...asking, status: "expired" as const };
        this.resolveAsk(expired, `「${this.store.assistant(job.assistantId)?.name ?? job.assistantId}」回复：${text}`);
      }
      return;
    }
    // 先显示出来：任务在跑命令时要等这一步做完才读到，界面上标着「等待读取」
    const step: JobStep = { id: `q${Date.now()}-${worker.queued.length}`, kind: "text", at: new Date().toISOString(), from: "user", text, queued: true };
    worker.queued.push(step);
    this.emitStep(jobId, step);
    try {
      if (worker.session.isStreaming) await worker.session.steer(text);
      else void worker.session.prompt(text).catch(() => { worker.queued = worker.queued.filter((item) => item !== step); });
    } catch (error) {
      worker.queued = worker.queued.filter((item) => item !== step);
      throw error;
    }
  }

  /** 有没有没做完、在等确认或正在收尾的任务。 */
  working(): boolean {
    return this.active.size > 0 || this.workers.size > 0 || this.finishing.size > 0 || this.sediments.size > 0;
  }

  isActive(jobId: string): boolean {
    return this.workers.has(jobId) || this.finishing.has(jobId) || this.sediments.has(jobId);
  }

  workerDesktop(jobId: string): DesktopToolSession | undefined {
    return this.workers.get(jobId)?.desktop;
  }

  /** 临时云桌面屏幕原地转为长期屏幕后，将关联任务的 desktop 配置同步转为 named（保留 screenId 与环境信息，解除自动销毁）。 */
  onEphemeralScreenPromoted(screenId: string, prevOwner?: DesktopScreenOwner): void {
    const candidateIds = new Set<string>();
    if (prevOwner?.kind === "job" && prevOwner.jobId) {
      candidateIds.add(prevOwner.jobId);
    }
    for (const job of this.store.jobs()) {
      if (job.desktop?.mode === "ephemeral" && job.desktop.screenId === screenId) {
        candidateIds.add(job.id);
      }
    }
    for (const jobId of candidateIds) {
      const job = this.store.job(jobId);
      if (!job || job.desktop?.mode !== "ephemeral" || job.desktop.screenId !== screenId) continue;
      const { destroyedAt: _destroyedAt, ...restDesktop } = job.desktop;
      const updatedDesktop: JobDesktopConfig = { ...restDesktop, mode: "named" };
      const updated: Job = { ...job, desktop: updatedDesktop };
      this.store.saveJob(updated);
      const worker = this.workers.get(jobId);
      if (worker) {
        worker.job = { ...worker.job, desktop: updatedDesktop };
      }
      this.bus.emit({ type: "job", job: updated });
    }
  }

  /** 返回当前活跃 Worker 中正在绑定某块云桌面屏幕的任务（供删屏占用护栏使用）。 */
  activeJobUsingScreen(screenId: string, ignoreJobId?: string): Job | undefined {
    for (const [id, worker] of this.workers) {
      if (ignoreJobId && id === ignoreJobId) continue;
      if (worker.stopped) continue;
      if (worker.desktop?.screenId === screenId) {
        return this.store.job(id) ?? worker.job;
      }
    }
    return undefined;
  }

  /** 钉住或取消钉住任务工作目录；已清理过的任务不能再打开。 */
  setKeepWork(jobId: string, keepWork: boolean): Job {
    const job = this.store.job(jobId);
    if (!job) throw new Error("任务不存在");
    if (keepWork && job.workCleaned) throw new Error("这个任务的工作目录已经清理过了。");
    const { keepWork: _prev, ...rest } = job;
    const next: Job = keepWork ? { ...rest, keepWork: true } : rest;
    this.store.saveJob(next);
    const worker = this.workers.get(jobId);
    if (worker) {
      const { keepWork: _wPrev, ...wRest } = worker.job;
      worker.job = keepWork ? { ...wRest, keepWork: true } : wRest;
    }
    this.bus.emit({ type: "job", job: next });
    return next;
  }

  private setSediment(jobId: string, sediment?: SedimentStatus): void {
    const job = this.store.job(jobId);
    if (!job) return;
    const { sediment: _previous, ...rest } = job;
    const next: Job = sediment ? { ...rest, sediment } : rest;
    this.store.saveJob(next);
    // 续做的那一轮在跑：它手里那份也改掉，不然它下次存任务会把沉淀状态写回去
    const worker = this.workers.get(jobId);
    if (worker) worker.job = { ...worker.job, ...(sediment ? { sediment } : { sediment: undefined }) };
    this.bus.emit({ type: "job", job: next });
  }

  startSediment(jobId: string, options: { note?: string } = {}): void {
    const job = this.store.job(jobId);
    if (!job) throw new Error("任务不存在");
    if (!ENDED.includes(job.status) || this.finishing.has(jobId) || this.workers.has(jobId)) throw new Error("任务还没结束，做完以后再让它回顾。");
    if (this.sediments.has(jobId)) throw new Error("任务正在回顾。");
    const state: SedimentState = { jobId, cancelled: false, saved: [] };
    this.sediments.set(jobId, state);
    this.setSediment(jobId, { status: "running" });
    state.task = this.runSediment(job, state, options.note);
  }

  private async runSediment(job: Job, state: SedimentState, note?: string): Promise<void> {
    try { await this.sedimentRound(job, state, note); }
    catch (error) {
      if (!state.cancelled) this.setSediment(job.id, { status: "failed", reason: error instanceof Error ? error.message : String(error) });
    } finally {
      if (!state.cancelled) {
        const sediment = this.store.job(job.id)?.sediment;
        if (sediment?.status === "failed") void this.notifyAssistant(job, `任务「${job.title}」（${job.id}）沉淀完了：沉淀失败，${sediment.reason}。`, undefined, "sediment").catch((error) => console.error("发送沉淀结果失败：", error));
      }
      if (this.sediments.get(job.id) === state) this.sediments.delete(job.id);
    }
  }

  private async stopSediment(jobId: string): Promise<SavedSkill[]> {
    const state = this.sediments.get(jobId);
    if (!state) return [];
    state.cancelled = true;
    await state.session?.abort().catch(() => undefined);
    await state.task?.catch(() => undefined);
    if (this.sediments.get(jobId) === state) this.sediments.delete(jobId);
    if (this.store.job(jobId)?.sediment?.status === "running") this.setSediment(jobId);
    return [...state.saved];
  }

  recordSavedSkill(jobId: string, saved: SavedSkill): void {
    const state = this.sediments.get(jobId);
    if (!state || state.cancelled) return;
    state.saved.push(saved);
    this.setSediment(jobId, { status: "running", saved: [...state.saved] });
  }

  async reportSediment(jobId: string, result: string): Promise<{ ok: boolean; text: string }> {
    const state = this.sediments.get(jobId);
    if (!state || state.cancelled) return { ok: true, text: "结果已记录。" };
    if (state.report) return state.report;
    const saved = state.saved[0];
    this.setSediment(jobId, saved ? { status: "saved", ...saved } : { status: "empty", reason: result.trim() || "没有需要沉淀的" });
    state.report = { ok: true, text: "结果已记录。" };
    return state.report;
  }

  /** 回顾在原任务会话里继续，已提交的技能不随中断撤回。 */
  private async sedimentRound(job: Job, state: SedimentState, note?: string): Promise<void> {
    const opened = await this.openWorkerSession(job, true);
    state.session = opened.session;
    state.desktop = opened.desktop;
    if (state.cancelled) {
      opened.session.dispose();
      await opened.desktop?.dispose();
      return;
    }
    const steps = new Map<string, JobStep>();
    opened.session.subscribe((event) => {
      if (state.cancelled) return;
      if (event.type === "turn_end") { opened.scriptRevokes.forEach((revoke) => revoke()); opened.scriptRevokes.clear(); }
      if (event.type === "tool_execution_start") {
        const step = toolStep({ id: event.toolCallId, name: event.toolName, args: event.args ?? {}, at: new Date().toISOString(), cwd: job.cwd ?? "", mcpServers: opened.mcpServers, memory: this.runtime.memory, running: true });
        steps.set(event.toolCallId, step);
        this.emitStep(job.id, step);
        return;
      }
      if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
        const step = steps.get(event.toolCallId);
        if (!step) return;
        const text = textOfContent(event.type === "tool_execution_update" ? event.partialResult?.content : event.result?.content);
        const next = withOutput(step, text, {
          limit: STEP_EVENT_LIMIT,
          details: (event.type === "tool_execution_update" ? event.partialResult : event.result)?.details,
          ...(event.type === "tool_execution_end" ? { isError: event.isError, durationMs: event.durationMs } : {}),
          save: (id, value) => this.store.writeStepOutput(job.id, id, value),
        });
        this.emitStep(job.id, next);
        if (event.type === "tool_execution_end") steps.delete(event.toolCallId);
        return;
      }
      if (event.type === "message_start" && event.message.role === "user") {
        // 沉淀消息显示成「沉淀技能」；中途那句「还没有交结果」的提醒不显示
        const text = textOfContent(event.message.content).trim();
        if (!text.startsWith(SEDIMENT_PROMPT_HEAD)) return;
        this.emitStep(job.id, { id: `u${event.message.timestamp}`, kind: "text", at: new Date(event.message.timestamp).toISOString(), from: "user", text: "沉淀技能" });
        return;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        state.lastText = textOfContent(event.message.content).trim() || state.lastText;
        // 出错后自动重试成功的，以最后一条为准
        state.error = event.message.stopReason === "error" ? event.message.errorMessage || "模型调用出错" : undefined;
        this.recordSteps(job.id, event.message);
        this.addUsage(job.id, event.message);
      }
    });
    const message = sedimentMessage({ ...(note ? { note } : {}), assistantName: this.store.assistant(job.assistantId)?.name ?? job.assistantId });
    try {
      await opened.session.prompt(message);
      if (state.cancelled || state.report) return;
      // 模型出错就停止回顾，已提交的技能保留。
      if (state.error) throw new Error(state.error);
      // 没交 report：照常提醒一次
      await opened.session.prompt(NO_RESULT_PROMPT);
      if (state.cancelled || state.report) return;
      if (state.error) throw new Error(state.error);
      await this.reportSediment(job.id, state.lastText ?? "");
    } finally {
      opened.scriptRevokes.forEach((revoke) => revoke());
      opened.session.dispose();
      await opened.desktop?.dispose();
    }
  }

  /** 判断任务是否正在终止或已结束（仅对真实存在或正在终止的任务返回 true）。 */
  isStoppingOrEnded(jobId: string): boolean {
    if (this.stoppingJobs.has(jobId)) return true;
    if (this.workers.get(jobId)?.stopped) return true;
    if (this.finishing.has(jobId)) return true;
    const job = this.store.job(jobId);
    return Boolean(job && ENDED.includes(job.status));
  }

  /** 登记单张审批卡的在途答复锁；同一审批卡并发答复返回 null。 */
  beginApprovalAnswer(approvalId: string, jobId?: string): (() => void) | null {
    if (this.inFlightApprovals.has(approvalId)) return null;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    this.inFlightApprovals.set(approvalId, { approvalId, ...(jobId ? { jobId } : {}), done });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightApprovals.delete(approvalId);
      resolveDone();
    };
  }

  isApprovalInFlight(approvalId: string): boolean {
    return this.inFlightApprovals.has(approvalId);
  }

  async waitInFlightApprovals(jobId: string): Promise<void> {
    while (true) {
      const pending = [...this.inFlightApprovals.values()].filter((entry) => entry.jobId === jobId);
      if (!pending.length) return;
      await Promise.all(pending.map((entry) => entry.done));
    }
  }

  /** 安全失效单张待答审批卡，并同步清理登录抓取会话、在途自动登录、通行密钥认证器与群待办计数。 */
  expireApproval(approvalId: string): Approval | undefined {
    const current = this.store.approval(approvalId);
    this.deliveredQuestions.delete(approvalId);
    stopLoginCaptureForApproval(this.runtime, approvalId);
    cancelLoginFlowForApproval(this.runtime, approvalId);
    void disposePasskeySessionByKey(this.runtime, approvalId);
    if (!current || current.status !== "pending") return undefined;
    const expired: Approval = { ...current, status: "expired" };
    this.store.saveApproval(expired);
    if (expired.groupId) this.runtime.groups.publish(expired.groupId);
    this.bus.emit({ type: "approval", approval: expired });
    return expired;
  }

  private expireJobApprovals(jobId: string, options?: { skipInFlight?: boolean }): number {
    let count = 0;
    for (const approval of this.store.pendingApprovals()) {
      if (approval.status !== "pending" || approval.source !== "job" || approval.jobId !== jobId) continue;
      if (options?.skipInFlight && this.inFlightApprovals.has(approval.id)) continue;
      if (this.expireApproval(approval.id)) count += 1;
    }
    return count;
  }

  async stop(jobId: string, reason = "你停止了"): Promise<void> {
    const job = this.store.job(jobId);
    if (!job) throw new Error("没有这个任务。");
    this.stoppingJobs.add(jobId);
    try {
      const worker = this.workers.get(jobId);
      if (worker) {
        // 先标记再失效非在途待答卡、唤醒阻塞提问并 abort：避免终止过程中模型跑完 report 或滞留待答卡
        worker.stopped = true;
      }
      this.expireJobApprovals(jobId, { skipInFlight: true });
      expireAppCardsForJob(this.runtime, jobId, { skipInFlight: true });
      cancelLoginFlowsForJob(this.runtime, jobId);
      if (worker) {
        const pendingAsk = worker.ask;
        worker.ask = undefined;
        worker.askApprovalId = undefined;
        pendingAsk?.("（任务已停止）");
        if (worker.cardWaits?.size) {
          const waits = [...worker.cardWaits.values()];
          worker.cardWaits.clear();
          for (const wake of waits) wake("（任务已停止）");
        }
        // abort 会把正在执行的工具（bash 子进程）一起终止
        await worker.session?.abort().catch(() => undefined);
      }
      await this.finish(jobId, "stopped", undefined, reason);
    } finally {
      this.stoppingJobs.delete(jobId);
    }
  }

  /** 发布应用确认卡：直接把确认卡放进任务所在会话，让任务进入 waiting 等待用户点击「发布」或「取消」。 */
  async askAppRelease(
    jobId: string,
    input: { title: string; detail: string; options: ApprovalOption[]; recommended?: ApprovalOption["key"]; appRelease: AppReleaseApproval },
    signal?: AbortSignal,
  ): Promise<string> {
    const job = this.store.job(jobId);
    if (!job) throw new Error(`任务不存在：${jobId}`);
    const worker = this.workers.get(jobId);
    if (!worker || worker.stopped || this.isStoppingOrEnded(jobId) || signal?.aborted) {
      return !worker ? "（任务未在运行）" : "（任务已停止）";
    }
    const approval: Approval = {
      id: newId("q-"),
      assistantId: job.assistantId,
      title: input.title,
      detail: input.detail,
      options: input.options,
      ...(input.recommended ? { recommended: input.recommended } : {}),
      status: "pending",
      source: "job",
      jobId,
      ...placeFields(placeOf(job)),
      appRelease: input.appRelease,
      createdAt: new Date().toISOString(),
    };
    this.store.saveApproval(approval);
    await this.runtime.router.addItem(job.assistantId, { kind: "question", approvalId: approval.id }, placeOf(job));
    if (signal?.aborted || worker.stopped || this.isStoppingOrEnded(jobId)) {
      this.expireApproval(approval.id);
      return "（发布确认已中止）";
    }
    this.bus.emit({ type: "approval", approval });
    const resumeTimeout = pauseToolTimeoutForUser(signal);
    let resolveAnswer!: (answer: string) => void;
    const answer = new Promise<string>((resolve) => {
      resolveAnswer = (value) => { resumeTimeout(); resolve(value); };
      worker.ask = resolveAnswer;
      worker.askApprovalId = approval.id;
    });
    this.beginWait(worker);
    const cancel = () => {
      const wasCurrent = worker.ask === resolveAnswer;
      if (wasCurrent) {
        worker.ask = undefined;
        worker.askApprovalId = undefined;
      }
      if (!this.inFlightApprovals.has(approval.id)) {
        this.expireApproval(approval.id);
      }
      if (wasCurrent) {
        this.endWait(worker);
        resolveAnswer("（发布确认已中止）");
      }
    };
    if (signal?.aborted || worker.stopped || this.isStoppingOrEnded(jobId)) { cancel(); return answer; }
    signal?.addEventListener("abort", cancel, { once: true });
    try { return await answer; } finally { signal?.removeEventListener("abort", cancel); resumeTimeout(); }
  }

  /** Worker 的 ask_user：只交给助手（用户只和助手打交道，不推送、不给用户出卡），把任务标成待确认，阻塞到助手或用户答复。 */
  async askQuestion(
    jobId: string,
    input: { title: string; detail?: string; options: ApprovalOption[]; recommended?: ApprovalOption["key"]; ruleText?: string; login?: Approval["login"]; browserUi?: Approval["browserUi"]; browserHandoff?: Approval["browserHandoff"] },
    signal?: AbortSignal,
  ): Promise<string> {
    const job = this.store.job(jobId);
    if (!job) throw new Error(`任务不存在：${jobId}`);
    const worker = this.workers.get(jobId);
    if (!worker || worker.stopped || this.isStoppingOrEnded(jobId) || signal?.aborted) {
      return !worker ? "（任务未在运行）" : "（任务已停止）";
    }
    const approval: Approval = {
      id: newId("q-"),
      assistantId: job.assistantId,
      title: input.title,
      ...(input.detail ? { detail: input.detail } : {}),
      options: input.options,
      ...(input.recommended ? { recommended: input.recommended } : {}),
      status: "pending",
      source: "job",
      jobId,
      ...placeFields(placeOf(job)),
      ...(input.ruleText ? { ruleText: input.ruleText } : {}),
      ...(input.login ? { login: input.login } : {}),
      ...(input.browserUi ? { browserUi: input.browserUi } : {}),
      ...(input.browserHandoff ? { browserHandoff: input.browserHandoff } : {}),
      createdAt: new Date().toISOString(),
    };
    const blocked = proactiveContactReason(this.runtime, job.assistantId, placeOf(job), job.id);
    if (blocked) return blocked;
    this.store.saveApproval(approval);
    // 任务里问的卡也要当场出现在界面上（自己登录卡还要靠这条事件开始盯浏览器）
    this.bus.emit({ type: "approval", approval });
    const resumeTimeout = pauseToolTimeoutForUser(signal);
    let resolveAnswer!: (answer: string) => void;
    const answer = new Promise<string>((resolve) => {
      resolveAnswer = (value) => { resumeTimeout(); resolve(value); };
      worker.ask = resolveAnswer;
      worker.askApprovalId = approval.id;
    });
    const delegationId = !job.routineId && job.delegationId && this.runtime.delegations.resume(job.delegationId) ? job.delegationId : undefined;
    this.beginWait(worker);
    const cancel = () => {
      const wasCurrent = worker.ask === resolveAnswer;
      if (wasCurrent) {
        worker.ask = undefined;
        worker.askApprovalId = undefined;
      }
      if (!this.inFlightApprovals.has(approval.id)) {
        this.expireApproval(approval.id);
      }
      this.deliveredQuestions.delete(approval.id);
      if (wasCurrent) {
        this.endWait(worker);
        resolveAnswer("（提问已中止）");
      }
    };
    if (signal?.aborted || worker.stopped || this.isStoppingOrEnded(jobId)) { cancel(); return answer; }
    signal?.addEventListener("abort", cancel, { once: true });
    const sentence = (value: string) => /[。！？.!?]\s*$/.test(value) ? value : `${value}。`;
    const text = `任务「${job.title}」（${job.id}）在等你回复：${sentence(input.title)}${input.detail ? sentence(input.detail) : ""}选项：${input.options.map((option) => `${option.key} ${option.label}${option.key === input.recommended ? "（推荐）" : ""}`).join("、")}。`;
    const questionDetails: EventDetails = {
      job: { id: job.id, round: job.rounds?.length ?? 0, kind: "question" },
      workDone: false,
      ...(job.webhookId || job.externalDriven ? { externalDriven: true } : {}),
      ...(job.webhookId ? { webhookId: job.webhookId } : {}),
    };
    let delivered = false;
    if (delegationId) {
      delivered = await this.runtime.router.relay(job.assistantId, text, delegationId, questionDetails).catch((error) => {
        this.runtime.delegations.turnEnded(delegationId, error instanceof Error ? error.message : String(error), true);
        return false;
      });
    } else {
      delivered = await this.notifyAssistant(job, text, questionDetails).catch((error) => {
        console.error("任务提问投递失败：", error);
        return false;
      });
    }
    if (signal?.aborted || worker.stopped || this.isStoppingOrEnded(jobId)) {
      cancel();
    } else if (delivered === false) {
      await this.finishUnsentQuestion(jobId, approval, "没有送到助手");
      cancel();
    }
    try { return await answer; } finally { signal?.removeEventListener("abort", cancel); resumeTimeout(); }
  }

  /** 提问真正送进了助手会话的那张提问卡（id）。还排在队里没送到的不算，那一轮结束时不能当作没人接。 */
  private deliveredQuestions = new Set<string>();

  questionDelivered(jobId: string): void {
    const approval = this.store.pendingApprovals().find((item) => item.jobId === jobId && item.status === "pending");
    if (approval) this.deliveredQuestions.add(approval.id);
  }

  /** 同一回合结束时，任务的提问没有被助手接住就结束它，避免永久占着等待名额。 */
  async finishUnansweredQuestions(assistantId: string, place?: Place): Promise<void> {
    const hasUserCard = this.store.pendingApprovals().some((approval) =>
      approval.status === "pending" && approval.source === "router" && approval.assistantId === assistantId && samePlace(placeOf(approval), place),
    );
    if (hasUserCard) return;
    const waiting = [...this.active.values()].filter((job) => {
      if (job.status !== "waiting") return false;
      if (!samePlace(placeOf(job), place)) return false;
      return place?.groupId !== undefined ? (job.startedBy ?? job.assistantId) === assistantId : job.assistantId === assistantId;
    });
    for (const job of waiting) {
      const approval = this.store.pendingApprovals().find((item) => item.jobId === job.id && item.status === "pending");
      if (!approval || !this.deliveredQuestions.delete(approval.id)) continue;
      const question = approval.title;
      this.expireApproval(approval.id);
      await this.finish(job.id, "stuck", undefined, `提问没有得到答复：${question}`);
    }
  }

  /** 任务提问投递失败时立即收尾，原因写进任务报告和结果事件。 */
  private async finishUnsentQuestion(jobId: string, approval: Approval, detail?: string): Promise<void> {
    this.expireApproval(approval.id);
    await this.finish(jobId, "stuck", undefined, `提问没有得到答复：${approval.title}${detail ? `（${detail}）` : ""}`);
  }

  /** 工人开始等用户（提问、插件的确认卡）：几件等待叠在一起，只从第一件起算暂停；任务标成待确认。 */
  private beginWait(worker: WorkerState): void {
    if (worker.waits++ === 0) worker.pausedAt = Date.now();
    const current = this.store.job(worker.job.id);
    if (current?.status === "running" && !worker.stopped) {
      const waiting: Job = { ...current, status: "waiting" };
      this.store.saveJob(waiting);
      worker.job = waiting;
      this.bus.emit({ type: "job", job: waiting });
    }
  }

  /** 一件等待结束：还有别的等着就继续等；都没了才回到 running，等待的时间记进 pausedMs，不算任务耗时。 */
  private endWait(worker: WorkerState): void {
    if (worker.waits > 0 && --worker.waits === 0 && worker.pausedAt !== undefined) {
      worker.pausedMs += Date.now() - worker.pausedAt;
      worker.pausedAt = undefined;
    }
    worker.lastActivityAt = Date.now();
    const current = this.store.job(worker.job.id);
    if (!worker.waits && !worker.stopped && current?.status === "waiting") {
      const resumed: Job = { ...current, status: "running" };
      this.store.saveJob(resumed);
      worker.job = resumed;
      this.bus.emit({ type: "job", job: resumed });
    }
  }

  /** Worker 发起系统安全卡（市场安装/应用环境变量）后挂起等待用户提交或取消；暂停工具超时计费，任务终止自动作废卡片。 */
  async waitForCard(jobId: string, cardId: string, signal?: AbortSignal): Promise<string> {
    const worker = this.workers.get(jobId);
    if (!worker || worker.stopped || this.isStoppingOrEnded(jobId) || signal?.aborted) {
      if (!isAppCardInFlight(this.runtime, cardId)) {
        expireAppCard(this.runtime, cardId, t("关联任务已结束，本次确认已失效"));
      }
      return !worker ? "（任务未在运行）" : "（任务已停止）";
    }
    const resumeTimeout = pauseToolTimeoutForUser(signal);
    let resolveWait!: (reply: string) => void;
    const promise = new Promise<string>((resolve) => {
      resolveWait = (value) => {
        resumeTimeout();
        resolve(value);
      };
      worker.cardWaits ??= new Map();
      worker.cardWaits.set(cardId, resolveWait);
    });
    this.beginWait(worker);
    const cancel = () => {
      const had = worker.cardWaits?.delete(cardId) ?? false;
      if (!isAppCardInFlight(this.runtime, cardId)) {
        expireAppCard(this.runtime, cardId, t("关联任务已结束，本次确认已失效"));
      }
      if (had) {
        this.endWait(worker);
        resolveWait("（确认已中止）");
      }
    };
    if (signal?.aborted || worker.stopped || this.isStoppingOrEnded(jobId)) {
      cancel();
      return promise;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await promise;
    } finally {
      signal?.removeEventListener("abort", cancel);
      resumeTimeout();
    }
  }

  /** 用户在卡片上确认/取消（或卡片失效）后，唤醒挂起中的 Worker。 */
  resolveCardWait(jobId: string, cardId: string, reply: string): boolean {
    const worker = this.workers.get(jobId);
    const waiter = worker?.cardWaits?.get(cardId);
    if (!worker || !waiter) return false;
    worker.cardWaits!.delete(cardId);
    this.endWait(worker);
    waiter(reply);
    return true;
  }

  /**
   * Worker 的 ask_user 等答案时，审批被答复（answer 是回给模型的那句）；严格核对 approvalId 避免过期审批误唤醒新等待点。
   * 返回是否真的交给了等着的任务：任务已经不在了（Hob 重启后任务不会自己接着跑、已经停下）就返回 false，由调用方把答复交给助手。
   */
  resolveAsk(approval: Approval, answer: string): boolean {
    if (!approval.jobId) return false;
    const worker = this.workers.get(approval.jobId);
    if (!worker?.ask || worker.stopped || this.isStoppingOrEnded(approval.jobId)) return false;
    if (worker.askApprovalId && worker.askApprovalId !== approval.id && (approval.login || approval.status !== "pending")) return false;
    worker.ask(answer);
    worker.ask = undefined;
    worker.askApprovalId = undefined;
    this.endWait(worker);
    return true;
  }

  /**
   * 将登录流程后到的异步结果（通行密钥验签/拒绝/注册/超时/断连等）送回原任务：
   * - 按 deliveryKey 去重，确保同一结果不重复唤醒；
   * - 任务已停止、正在结束或已交 report 时丢弃，不误唤醒也不重启；
   * - 若任务仍阻塞在同一审批的等待点则直接唤醒一次，否则作为系统提醒送入运行中的任务会话。
   */
  deliverLoginOutcome(
    jobId: string,
    text: string,
    options: { approvalId?: string; deliveryKey?: string } = {},
  ): boolean {
    const worker = this.workers.get(jobId);
    if (!worker || worker.stopped || worker.reported || this.isStoppingOrEnded(jobId)) return false;
    const canResolveAsk = Boolean(options.approvalId && worker.ask && worker.askApprovalId === options.approvalId);
    if (!canResolveAsk && !worker.session) return false;
    const key = options.deliveryKey ?? (options.approvalId ? `approval:${options.approvalId}` : undefined);
    if (key) {
      let seen = this.deliveredLoginOutcomes.get(jobId);
      if (!seen) this.deliveredLoginOutcomes.set(jobId, seen = new Set());
      if (seen.has(key)) return false;
      seen.add(key);
    }
    if (canResolveAsk) {
      worker.ask!(text);
      worker.ask = undefined;
      worker.askApprovalId = undefined;
      this.endWait(worker);
      return true;
    }
    this.remindWorker(worker, text);
    return true;
  }

  startWatchdog(): void {
    this.watchdog ??= setInterval(() => {
      this.checkStalls();
      // 并发小了以后（设置里改的），排队的任务还在等，这里补一次泵
      this.pump();
    }, 30_000);
    this.watchdog.unref?.();
  }

  /** 把一次提醒送进任务会话，并在任务过程里记成不属于用户或助手的系统提醒。 */
  private remindWorker(worker: WorkerState, text: string): void {
    const step = reminderStep(`r${Date.now()}`, new Date().toISOString(), text);
    this.emitStep(worker.job.id, step);
    worker.lastActivityAt = Date.now();
    const session = worker.session;
    if (!session) return;
    const send = session.isStreaming ? session.steer(text) : session.prompt(text);
    void send.catch((error) => console.error("任务停滞提醒投递失败：", error));
  }

  checkStalls(now = Date.now()): void {
    const idleMs = this.runtime.settings.settings.work.jobStallMinutes * 60_000;
    for (const [jobId, worker] of this.workers) {
      const job = this.store.job(jobId);
      // 总时长包含等待：主动做是有界的准备工作，15 分钟可完成一轮检索或小脚本；更长的交用户决定。
      const firstStartedAt = job?.rounds?.find((round) => round.startedAt)?.startedAt ?? job?.startedAt;
      if (job?.origin === "proactive" && firstStartedAt && now - Date.parse(firstStartedAt) >= 15 * 60_000) {
        void this.finish(jobId, "stuck", undefined, t("主动做超过 15 分钟总时长上限"));
        continue;
      }
      if (job?.status === "running" && job.startedAt && job.expect && worker.pausedAt === undefined) {
        const elapsed = Math.max(0, now - Date.parse(job.startedAt) - worker.pausedMs);
        if (elapsed >= job.expect.minutes * 60_000 * worker.nextReminder) {
          const reminder = worker.nextReminder === 1;
          while (elapsed >= job.expect.minutes * 60_000 * worker.nextReminder) worker.nextReminder *= 2;
          const source = job.expect.source === "assistant" ? "分派任务时估计的" : job.expect.source === "routine" ? `这个定时任务以前 ${job.expect.runs} 次的中位数` : "默认 10 分钟";
          const routine = job.routineId && this.store.routine(job.routineId);
          const prefix = routine ? `定时任务「${routine.name}」` : `任务「${job.title}」`;
          if (reminder) {
            this.remindWorker(worker, `${JOB_REMINDER_LEAD}${Math.floor(elapsed / 60_000)} 分钟，超过派活时预计的 ${job.expect.minutes} 分钟。已经做成、可以交的，现在整理好用 report 交结果；还没做完，就接着做。`);
          } else {
            const steps = [...this.workerSteps(jobId), ...worker.queued];
            for (const step of worker.steps.values()) {
              const index = steps.findIndex((item) => item.id === step.id);
              if (index >= 0) steps[index] = step; else steps.push(step);
            }
            const lines = jobProcessLines(steps, this.runtime.settings.settings.general.timezone, new Date(now)).slice(0, 10);
            const text = `${prefix}（${job.id}）已运行 ${Math.floor(elapsed / 60_000)} 分钟，超过预计的 ${job.expect.minutes} 分钟（${source}）。\n最近的过程（新的在前）：${lines.length ? `\n${lines.join("\n")}` : ""}`;
            void this.notifyAssistant(job, text, {
              job: { id: job.id, round: job.rounds?.length ?? 0, kind: "timeout" },
              workDone: false,
              ...(job.webhookId || job.externalDriven ? { externalDriven: true } : {}),
              ...(job.webhookId ? { webhookId: job.webhookId } : {}),
            }).catch((error) => console.error("任务超时通知失败：", error));
          }
        }
      }
      // 在等用户（提问卡、插件的确认卡）不算没响应：等多久都是用户的事
      if (!worker.waits && !worker.session?.isStreaming && now - worker.lastActivityAt > idleMs) {
        void this.finish(jobId, "stuck", undefined, `${Math.round(idleMs / 60_000)} 分钟无响应`);
      }
    }
  }

  stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
  }

  /** 进程重启：没跑完的任务标失败。 */
  recover(jobs = this.store.jobs()): void {
    const now = new Date().toISOString();
    const recentCutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const interrupted: Job[] = [];
    this.active.clear();
    this.recent.clear();
    for (const job of jobs) {
      if (job.status === "running" || job.status === "queued" || job.status === "waiting") {
        const next: Job = { ...job, status: "failed", endedAt: now, statusReason: "Hob 重启，任务中断" };
        this.store.saveJob(next);
        this.bus.emit({ type: "job", job: next });
        interrupted.push(next);
      } else {
        if (job.sediment?.status === "running") {
          this.setSediment(job.id);
        }
        if ((job.endedAt ?? job.createdAt) > recentCutoff && !this.recent.has(job.id)) {
          this.recent.set(job.id, job);
        }
      }
    }
    for (const approval of this.store.pendingApprovals()) {
      if (approval.status === "pending" && approval.source === "job") {
        stopLoginCaptureForApproval(this.runtime, approval.id);
        cancelLoginFlowForApproval(this.runtime, approval.id);
        void disposePasskeySessionByKey(this.runtime, approval.id);
        this.store.saveApproval({ ...approval, status: "expired" });
      }
    }
    expireAppCardsForJob(this.runtime, undefined, { reason: t("Hob 重启，任务中断，本次确认已失效") });
    this.queue = [];
    this.followUps.clear();
    this.deliveredLoginOutcomes.clear();
    void cleanupStalePlaywrightCaches(this.runtime);
  }

  disposeAll(): void {
    this.stopWatchdog();
    this.stopLoginControlWatch?.();
    this.stopLoginControlWatch = undefined;
    this.deliveredLoginOutcomes.clear();
    for (const state of this.sediments.values()) { state.cancelled = true; void state.session?.abort(); }
    for (const worker of this.workers.values()) { worker.scriptRevokes?.forEach((revoke) => revoke()); worker.session?.dispose(); void worker.desktop?.dispose(); }
    this.workers.clear();
  }

  /** 测试用：等所有任务结束。 */
  async waitIdle(timeoutMs = 15_000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (!this.active.size && !this.finishing.size && !this.sediments.size) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
