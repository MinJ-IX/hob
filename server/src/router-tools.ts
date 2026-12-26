import { currentLocale, t } from "../../shared/i18n.ts";
import { Type } from "typebox";
import { propArtSchema } from "./prop-art-schema.ts";
import { createReadToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";
import { IMAGE_TYPES } from "../../shared/media.ts";
import { checkSensitivePath, lookupFile, isInPagesDir, OUTSIDE_HOB } from "./files.ts";
import { resolveMovedPath } from "./layout.ts";
import { assistantFilesDir, assistantWorkDir } from "./config.ts";
import {
  COLORS,
  COLOR_IDS,
  parseSprite,
  validateCustomProp,
} from "../../shared/sprites.ts";
import type { ColorId } from "../../shared/sprites.ts";
import { customFaceList, faceById, presetFaceList } from "../../shared/faces.ts";
import { lastFaceOf, spriteForFace, assistantsUsingFace } from "./faces.ts";
import { DEFAULT_AVATAR_SERIES, avatarName, canGenerateAvatars, getAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { buildAdminTools } from "./admin-tools.ts";
import { buildSettingsTools, settingsUnchanged } from "./settings-tools.ts";
import { buildWebhookTools } from "./webhook-tools.ts";
import type { Approval, ApprovalQuestion, ApprovalQuestionInput, AssistantTopic, CustomProp, Job, Place, Routine, RoutineCheck } from "../../shared/types.ts";
import { ADD_PASSKEY_DESCRIPTION, isIsolatedScreen, LOGIN_DESCRIPTION, LOGIN_DESCRIPTION_PLAIN, loginParameters, loginCard, loginSiteLabel, prepareLogin, preparePasskeyAdd } from "./login.ts";
import { buildRouterDesktopScreenTool, formatStartJobDesktopNote, isDesktopEnabled, parseStartJobDesktopOption, START_JOB_DESKTOP_SCHEMA } from "./desktop-screen-tools.ts";
import { DESKTOP_BROWSER_UI_DESCRIPTION, DESKTOP_BROWSER_UI_PARAMS, prepareDesktopBrowserUi } from "./desktop-browser-ui.ts";
import { prepareFillNewPassword } from "./new-password.ts";
import { passkeysAvailable } from "./passkey.ts";
import { SAVE_2FA_DESCRIPTION, saveTotpFromPage, totpSetupAvailable } from "./totp-setup.ts";
import { cronText, cronToChinese, timePointText } from "../../shared/cron-text.ts";
import { newId } from "./ids.ts";
import { isValidTopicId, placeFields, placeOf, samePlace, sessionKey } from "./place.ts";
import { findKnowledgeTool, searchKnowledgeTool } from "./knowledge-tools.ts";
import { generateImage, imageConfigured } from "./image.ts";
import { updateAssistant } from "./actions.ts";
import { ensureFacePicture } from "./avatar-auto.ts";
import { assistantForPlace, defaultWorkRef, jobModel, noteOf, thinkingLevelsOf, usableRefs } from "./models.ts";
import { overviewTool } from "./overview.ts";
import { appTools } from "./apps-tools.ts";
import { searchTools } from "./search.ts";
import { searchPluginsTool } from "./search-plugins.ts";
import { searchMarketAppsTool } from "./search-market-apps.ts";
import type { HobRuntime } from "./runtime.ts";
import { assistantSkillsDir, groupSkillsDir, listSkills } from "./assistant-skills.ts";
import { bundledPlaywrightSkillDir, generalSkillsDir, hobBuiltinSkillFile, notEditable, skillDirOf, visibleSkills } from "./skills.ts";
import { jobView, reviewedSkillsText } from "./job-view.ts";
import { handoverEvent } from "./groups.ts";
import { sessionOrigin } from "./origin.ts";
import { deleteSkill } from "./delete-skill.ts";
import { askOptions, cleanRecommended, unnumber } from "./worker-tools.ts";
import { handOffTodos, readTodos, sessionTodos, updateTodosTool } from "./todos.ts";
import { searchHistory } from "./history.ts";
import { saveSkillTool } from "./save-skill.ts";
import { lockedByParent, resolveCwd } from "./ownership.ts";
import { computerPlace, parseComputerPlace } from "../../shared/computers.ts";
import { bringHere, computerParameter } from "./computers/session-tools.ts";
import type { DesktopToolSession } from "./desktop-tools.ts";
import { existingTopicCwdImmutable, isWorkspaceCwdChanged, localCwd, normalizeWorkspaceCwdInput, resolveWorkspaceCwd, topicCwdLockedByAssistant } from "./workspace.ts";
import { deleteTopicRule, setTopicRule } from "./topic-config.ts";
import { imageContents } from "./jobs.ts";
import { describeImages, formatVisionDescription } from "./vision.ts";
import { sandboxFor } from "./sandbox/index.ts";
import { readChecked } from "./sandbox/workspace.ts";

type Tool = ToolDefinition<any, any>;

/** 执行时间的参数说明：cron 表达式和具体时间都收。 */
const SCHEDULES_DESCRIPTION = "一个或多个；可以是 cron 表达式，也可以是具体时间（如 2026-11-08T09:00），到执行时间只运行一次。";

/** once 的参数说明。 */
const ONCE_DESCRIPTION = "可选。为 true 时设置为仅运行一次：没有检查脚本的，运行一次后停止；有检查脚本的，第一次有输出后停止。已停止的定时任务还在，可以重新启用。";

const ROUTINE_CHECK_SKILL = "hob-routine-check";
const routineCheckSkillHint = () => `写法见技能 ${ROUTINE_CHECK_SKILL}：${hobBuiltinSkillFile(ROUTINE_CHECK_SKILL)}`;
/** 检查脚本参数：create_routine 和 update_routine 共用。 */
const checkDescription = () => `可选。到执行时间先运行的 bash 脚本，填脚本全文：没有输出就这次什么都不做，有输出才按 then 处理。脚本怎么写（状态记在哪、怎么调你的工具、存之前怎么验）在技能 ${ROUTINE_CHECK_SKILL} 里，写之前读一遍：${hobBuiltinSkillFile(ROUTINE_CHECK_SKILL)}`;
const checkParam = (group: boolean, computer?: ReturnType<typeof computerParameter>, withDescription = true) => Type.Object({
  script: Type.String({ description: "bash 脚本全文" }),
  ...(computer ? { computer } : {}),
  then: Type.Union([Type.Literal("notify"), Type.Literal("job")], { description: group ? "有输出时怎么办。notify：把输出原样发到群里提醒用户，不叫醒群主，任务内容不会执行；job：把输出和任务内容一起交给群主，由群主处理。要看了输出再判断、再动手的，填 job。" : "有输出时怎么办。notify：把输出原样发到对话提醒用户，不叫醒你，任务内容不会执行；job：把输出和任务内容一起交给你，由你处理。要看了输出再判断、再动手的，填 job。" }),
}, ...(withDescription ? [{ description: checkDescription() }] : []));

const QUESTION_INPUTS: readonly ApprovalQuestionInput[] = ["text", "multiline", "number", "date", "time"];

/** ask_user 的 questions 参数说明。 */
const QUESTIONS_DESCRIPTION =
  "可选，一次问几个问题时用。每个问题写 `title`（问题）、`why`（为什么要问它）；选择题写 `options`（2 到 3 个选项）和 `recommended`（推荐哪个选项），填空题不写 `options`，写 `input`（`text` 一行字、`multiline` 一段话、`number` 数字、`date` 日期、`time` 时间）和可选的 `placeholder`。用户答完，答案一起回来。";


/** 单问题卡的选项列表。 */
/**
 * 把 ask_user 的参数变成审批卡：有 questions 就是一张问几个问题的卡，没有就是原来那张单问题卡。
 * 参数不合规时给一句写清怎么改的话。
 */
function approvalFromParams(assistantId: string, place: Place | undefined, params: any): Approval | { error: string } {
  const base = {
    id: newId("q-"),
    assistantId,
    title: String(params.title),
    ...(params.detail ? { detail: String(params.detail) } : {}),
    status: "pending" as const,
    source: "router" as const,
    ...placeFields(place),
    createdAt: new Date().toISOString(),
  };
  const remember = typeof params.remember === "string" ? params.remember.trim() : "";
  const asked: any[] = Array.isArray(params.questions) ? params.questions : [];
  if (asked.length) {
    if (remember) return { error: "带 questions 时不能带 remember：要记规则就用 set_rule，或者另出一张不带 questions 的卡问。" };
    if (asked.length > 8) return { error: `一张卡最多问 8 个问题，现在有 ${asked.length} 个：拆成几张卡，一轮问眼下能定的。` };
    const questions: ApprovalQuestion[] = [];
    const titles = unnumber(asked.map((item) => (typeof item?.title === "string" ? item.title : "")));
    for (const [index, item] of asked.entries()) {
      const n = index + 1;
      const title = titles[index];
      if (!title) return { error: `第 ${n} 个问题缺 title：每个问题都要写清问什么。` };
      const hasOptions = item?.options !== undefined && item?.options !== null;
      const hasInput = item?.input !== undefined && item?.input !== null;
      if (!hasOptions && !hasInput) {
        return { error: `第 ${n} 个问题缺 options 或 input：选择题写 options（2 到 3 个选项），填空题写 input（text、multiline、number、date 或 time）。` };
      }
      const why = typeof item?.why === "string" ? item.why.trim() : "";
      // 有选项就是选择题：选择题本来就能让用户自己写答案，同时带的 input 不用报错，placeholder 当「自己写」那一格的提示
      if (hasInput && !hasOptions) {
        const input = typeof item.input === "string" ? item.input.trim() : "";
        if (!QUESTION_INPUTS.includes(input as ApprovalQuestionInput)) {
          return { error: `第 ${n} 个问题的 input 只能是 text、multiline、number、date 或 time，现在填的是「${String(item.input)}」：改成这五种之一。` };
        }
        if (item?.recommended !== undefined && item?.recommended !== null && String(item.recommended).trim() !== "") {
          return { error: `第 ${n} 个问题是填空题，不能带 recommended：去掉 recommended。` };
        }
        const placeholder = typeof item?.placeholder === "string" ? item.placeholder.trim() : "";
        questions.push({
          title,
          ...(why ? { why } : {}),
          options: [],
          input: input as ApprovalQuestionInput,
          ...(placeholder ? { placeholder } : {}),
        });
        continue;
      }
      const labels = Array.isArray(item?.options) ? item.options.map((option: any) => String(option?.label ?? "").trim()) : [];
      if (labels.length < 2 || labels.length > 3) {
        return { error: `第 ${n} 个问题的选项要 2 到 3 个，现在有 ${labels.length} 个：合并相近的选项，或者把它拆成两个问题。` };
      }
      const { options, recommended: marked } = askOptions(labels);
      const recommended = typeof item?.recommended === "string" ? cleanRecommended(item.recommended) : "";
      const hit = recommended ? options.find((option) => option.label === recommended) : options.find((option) => option.key === marked);
      if (recommended && !hit) {
        return { error: `第 ${n} 个问题的 recommended 要和其中一个选项的文字一字不差，现在填的是「${recommended}」：填${options.map((option) => `「${option.label}」`).join("或")}。` };
      }
      const placeholder = typeof item?.placeholder === "string" ? item.placeholder.trim() : "";
      questions.push({ title, ...(why ? { why } : {}), options, ...(hit ? { recommended: hit.key } : {}), ...(placeholder ? { placeholder } : {}) });
    }
    return { ...base, options: [], questions };
  }
  const labels: { label: string }[] = Array.isArray(params.options) ? params.options : [];
  if (labels.length < 2 || labels.length > 3) return { error: "选项要 2 到 3 个。" };
  if (remember && labels.length > 2) return { error: "带 remember 时最多给 2 个选项。" };
  const { options, recommended } = askOptions(labels.map((option) => String(option?.label ?? "")));
  if (remember) options.push({ key: "C", label: t("以后「{remember}」直接执行", { remember }), always: true });
  return { ...base, options, ...(recommended ? { recommended } : {}), ...(remember ? { ruleText: remember } : {}) };
}

/** 工具返回里说的「每 10 分钟」这类：具体时间只说那一刻，有检查脚本的说明有新内容会怎样，开了 once 的说明会停。 */
function routineFact(schedules: string[], check: RoutineCheck | undefined, once: boolean | undefined, group = false): string {
  const points = schedules.map((schedule) => timePointText(schedule));
  const labels = schedules.map((schedule, index) => points[index] ?? cronToChinese(schedule));
  const facts: string[] = [];
  if (points.every(Boolean)) facts.push(`${labels.join("、")}运行一次`);
  if (check) facts.push(`${labels.join("、")}检查一次${check.then === "notify" ? `，有输出时原样发到${group ? "群里" : "对话"}，任务内容不会执行` : `，有输出时连同任务内容交给${group ? "群主" : "你"}处理`}`);
  if (once) facts.push(t("运行一次后停止"));
  return facts.length ? `，${facts.join("；")}` : "";
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

/**
 * 出了卡片就结束本轮：pi 的 terminate 让这一批工具结果之后不再请求模型，
 * 用户不会再看到卡片后面补的一句废话。
 */
function endTurn(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, terminate: true };
}

/** 四个交接入口共用的说明格式。 */
export const HANDOFF_NOTE_DESCRIPTION = `交接说明。接手的一方只看到这段说明和 files 里的文件，看不到你和用户的对话，所以它要知道的都写在这里。按这几项写，用不上的项省掉：
要办成什么：交什么结果，做到什么程度算完。
背景：这件事是怎么来的，已经知道的情况（路径、名字、查过的结论、前几次做到哪一步）。
用户的要求：用户明确说过的要求和在意的事，照用户的原话引用；用户没提的要求不加。
执行前确认：哪些事要先回来确认。`;

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

/** 是否正好是一个表情符号（用 Intl.Segmenter 数字素）。 */
export function isSingleEmoji(raw: string): boolean {
  const emoji = raw.trim();
  if (!emoji) return false;
  const graphemes = [...GRAPHEME_SEGMENTER.segment(emoji)];
  if (graphemes.length !== 1) return false;
  return /\p{Extended_Pictographic}/u.test(emoji)
    || /^\p{Regional_Indicator}{2}$/u.test(emoji)
    || /^[#*0-9]\uFE0F?\u20E3$/u.test(emoji);
}

function fileMeta(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    if (!/\.(md|txt)$/i.test(path)) return undefined;
    const text = readFileSync(path, "utf8");
    const chars = text.replace(/\s/g, "").length;
    const images = path.toLowerCase().endsWith(".md") ? (text.match(/!\[[^\]]*\]\([^)]*\)/g)?.length ?? 0) : 0;
    return `${chars} 字${images ? ` · ${images} 张图` : ""}`;
  } catch {
    return undefined;
  }
}

/** 一个助手的 Router 能用的全部工具。改状态的工具都写卡片 + 发事件。 */
/** 建工具那一刻的当前头像系列（和调用时可能不一样，执行时再查一次）。 */
function currentAvatarSeriesOf(runtime: HobRuntime): AvatarSeries {
  return getAvatarSeries(runtime.settings.settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES);
}

/** 系列里的图给工具说明用：每个「id 名字」，顿号隔开；火苗画的是一张本体，没有可挑的图。 */
function characterListOf(series: AvatarSeries, assistantId?: string): string {
  void assistantId;
  if (series.supportsProps) return "（这套形象画的就是助手本人的火苗，没有可挑的图，用 sprite 换头像）";
  return series.characters.map((c) => `${c.id} ${avatarName(c)}`).join("、");
}

export function buildRouterTools(
  runtime: HobRuntime,
  assistantId: string,
  place?: Place,
  cwd = runtime.home,
  ownWorkDir = assistantWorkDir(runtime.home, assistantId),
  desktop?: DesktopToolSession,
): Tool[] {
  const { store, bus, router, jobs, routines } = runtime;
  const groupId = place?.groupId;
  const resolvedWorkspace = resolveWorkspaceCwd(store, runtime.home, assistantId, place);
  const boundSession = Boolean(resolvedWorkspace.bound);
  const currentGroup = groupId ? store.group(groupId) : undefined;
  const boundComputer = resolvedWorkspace.computer;
  /** 文件参数换成 Hob 这边的绝对路径；在用户电脑上的取一份过来 */
  const here = (path: string) => bringHere(runtime, assistantId, path, { cwd, ...(boundComputer ? { bound: boundComputer } : {}), ...(currentGroup ? { group: currentGroup } : {}), ...(desktop ? { desktop } : {}) });
  const parentGroup = currentGroup?.parentId ? store.group(currentGroup.parentId) : currentGroup;
  const isGroupTopic = Boolean(currentGroup?.parentId);
  const topicId = !groupId ? place?.topicId : undefined;
  const isAssistantTopic = Boolean(topicId);
  const groupHasBoundCwd = Boolean(parentGroup && lockedByParent({ kind: "group", groupId: parentGroup.id }, "cwd", store));
  const assistant = () => {
    const found = store.assistant(assistantId);
    if (!found) throw new Error(`助手不存在：${assistantId}`);
    return found;
  };
  /** 检查脚本的 computer 参数；这个助手没有能用的电脑就没有这一项 */
  const whichComputer = (otherwise?: string) => {
    const list = runtime.computers.usable(assistantId);
    return list.length || boundComputer ? computerParameter({ list, ...(boundComputer ? { bound: boundComputer } : {}) }, otherwise) : undefined;
  };
  /** 新加的检查脚本没写在哪台，就和命令一样在绑定的那台 */
  const newCheck = (given: RoutineCheck): RoutineCheck => (given.computer || !boundComputer ? given : { ...given, computer: boundComputer.computer });
  const note = (icon: "memory" | "rule" | "routine" | "split" | "info" | "skill", text: string) =>
    router.addItem(assistantId, { kind: "note", icon, text }, place);
  const profileChanged = (target = assistantId) => bus.emit({ type: "profile", assistantId: target });
  /**
   * 主助手的规则、定时和技能工具多一个 assistantId：填了就操作那个助手的，
   * 规则、定时和技能都按那个助手存。
   */
  const targetOf = (given: unknown): { id: string } | { error: string } => {
    const id = typeof given === "string" ? given.trim() : "";
    if (!id) return { id: assistantId };
    const found = store.assistant(id);
    return found ? { id: found.id } : { error: `没有这个助手：${id}` };
  };
  const nameOf = (id: string) => store.assistant(id)?.name ?? id;
  /**
   * start_job 在群里可以指名成员：填的是这个群里的成员就按它开任务，不填或填自己就还是自己。
   */
  const assigneeOf = (given: unknown): { id: string } | { error: string } => {
    const id = typeof given === "string" ? given.trim() : "";
    if (!id || id === assistantId) return { id: assistantId };
    const group = groupId ? store.group(groupId) : undefined;
    if (group && store.assistant(id) && group.members.includes(id)) return { id };
    return { error: `${id} 不在这个群里。群里的成员：${(group?.members ?? []).map((member) => `${nameOf(member)}（${member}）`).join("、")}` };
  };
  const sameGroup = (left?: string, right?: string) => !!left && store.groupMatches(left, right);

  const canManageJob = (id: string) => {
    const job = store.job(id);
    return !!job && (groupId ? sameGroup(groupId, job.groupId) : assistant().primary || job.assistantId === assistantId);
  };
  /** 任务不是这个会话开的：它在哪（给模型看的出处）；是的话 undefined。 */
  const jobOrigin = (job: Job) => samePlace(placeOf(job), place) ? undefined : sessionOrigin(store, placeOf(job), place, job.assistantId);

  // 检查脚本试运行的结果写成事实交给模型：脚本写错了，现在就能改，不用等到执行时间才失败
  const trialFact = async (routine: Routine): Promise<string> => {
    if (!routine.check) return "";
    const result = await routines.trial(routine);
    if (result.outcome === "failed") return `\n检查脚本试跑失败：${result.reason}。到执行时间也会这样失败。脚本按 bash 执行，用别的语言写的，要在脚本里调用解释器，比如 python3 - <<'EOF' … EOF；要用的文件还没写好的，写好后再用 update_routine 改一次脚本，会再试跑。${routineCheckSkillHint()}`;
    if (result.outcome === "hit") return `\n检查脚本试跑有输出（第一次跑应该只记下现状、不输出）：${result.output}\n${routineCheckSkillHint()}`;
    return "\n检查脚本试跑通过，已记下现状。";
  };
  const routineFail = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return fail(message === "检查脚本是空的。" || message === "check.then 只能填 notify 或 job。" ? `${message}${routineCheckSkillHint()}` : message);
  };
  /** 技能名对应的那份（看得到的里面找）；只读的、没有的都返回一句说清的话。 */
  const findSkill = (id: string, name: string) => {
    const group = groupId ? store.group(groupId) : undefined;
    const all = visibleSkills(runtime, id, group);
    const skill = all.find((item) => item.name === name);
    return { skill, all, dir: skill && skill.editable ? skillDirOf(runtime, skill, id, group) : undefined, problem: !skill || !skill.editable ? notEditable(name, all) : undefined };
  };

  /**
   * 提示行里说的是谁的技能：本群的、另一个助手的，写清是哪个；自己在单聊里操作自己的，不用说。
   * 群里写的一行看不出是谁做的，所以群里连自己的技能也写上名字。
   */
  const whoseSkill = (dir: string, ownerId: string): string => {
    const group = groupId ? store.group(groupId) : undefined;
    const groupDir = group ? groupSkillsDir(runtime.home, group.parentId ?? group.id) : undefined;
    if (groupDir && dir === groupDir) return t("本群的");
    return ownerId !== assistantId || groupDir ? t("「{name}」的", { name: nameOf(ownerId) }) : "";
  };

  /** 定时任务在哪个会话（综合 / 主对话 / 话题「…」）；单会话助手的单聊返回 undefined。 */
  const routinePlace = (routine: Routine): string | undefined => {
    if (routine.groupId) {
      const dest = store.group(routine.groupId);
      return dest?.parentId ? `话题「${dest.name}」` : dest ? "综合" : undefined;
    }
    const owner = store.assistant(routine.assistantId);
    if (!owner?.topics) return undefined;
    if (!routine.topicId) return "主对话";
    const topic = store.assistantTopic(routine.assistantId, routine.topicId);
    return `话题「${topic?.name ?? routine.topicId}」`;
  };
  /** 定时任务归属：本群的、另一个助手的写清楚；自己在单聊里建的不用说。 */
  const whoseRoutine = (ownerId: string): string => groupId ? t("本群的") : ownerId === assistantId ? "" : t("「{name}」的", { name: nameOf(ownerId) });
  /** 现在有哪些定时任务（带 id）：删完、或者 id 填错了，模型看得出该填哪个。 */
  const routinesLeft = (ownerId: string): string => {
    const left = store.routines().filter((routine) => groupId ? sameGroup(groupId, routine.groupId) : !routine.groupId && routine.assistantId === ownerId);
    const label = (routine: Routine) => {
      const where = routinePlace(routine);
      return `「${routine.name}」（${routine.id}${where ? ` · ${where}` : ""}）`;
    };
    return `${groupId ? "本群" : ownerId === assistantId ? "你" : `「${store.assistant(ownerId)?.name ?? ownerId}」`}现在${left.length ? `的定时任务：${left.map(label).join("、")}` : "没有定时任务"}。`;
  };

  // 能派的模型：写进 start_job 的参数说明，助手知道有哪些可选、哪个是默认
  const modelSettings = runtime.settings.settings.models;
  const modelAssistant = assistantForPlace(store, assistant(), place, runtime.models, modelSettings);
  const usable = usableRefs(modelSettings, modelAssistant, runtime.models);
  const defaultModel = defaultWorkRef(modelSettings, modelAssistant, runtime.models);
  const modelList = usable.map((ref) => {
    const entry = modelSettings.roster.find((item) => item.ref === ref);
    const note = entry ? noteOf(entry, runtime.models) : "";
    const levels = modelSettings.thinkingChoice === "fixed"
      ? jobModel({ settings: modelSettings, assistant: modelAssistant, catalog: runtime.models, requested: { model: ref } }).model.thinking
      : thinkingLevelsOf(runtime.models.find(ref)).join("、");
    return `${ref}${!groupId && ref === defaultModel ? "（默认）" : ""}${note ? ` · ${note}` : ""} · 思考档 ${levels}`;
  });
  const modelText = modelList.length ? modelList.join("\n") : "（现在没有可用的模型）";
  // 群里不填模型时用的是接活那位成员在这里的模型，各人不同：逐个写清
  const memberModelText = groupId
    ? (store.group(groupId)?.members ?? []).flatMap((id) => {
      const member = store.assistant(id);
      if (!member) return [];
      let pick: string;
      try {
        const { model } = jobModel({ settings: modelSettings, assistant: assistantForPlace(store, member, place, runtime.models, modelSettings), catalog: runtime.models });
        pick = `${model.ref} · 思考档 ${model.thinking}`;
      } catch (error) {
        pick = error instanceof Error ? error.message : String(error);
      }
      return [`${member.name}（${id}${id === assistantId ? "，你自己" : ""}）：${pick}`];
    }).join("\n")
    : "";

  const checkFile = (path: string) => {
    try {
      const root = realpathSync(bundledPlaywrightSkillDir());
      const file = realpathSync(path);
      if (file.startsWith(`${root}${sep}`) && statSync(file).isFile()) return file;
    } catch { /* 交给普通文件规则报告错误 */ }
    const found = lookupFile(runtime.home, path, [...store.jobs().flatMap((job) => localCwd(job.cwd) ?? []), cwd]);
    if (found.ok) return found.info.path;
    // 技能清单里列出来的文件都能读：Lore 的在 system/ 里，本机和自带的在数据目录外，普通文件规则会拒掉
    try {
      const file = realpathSync(path);
      if (statSync(file).isFile() && visibleSkills(runtime, assistantId, currentGroup).some((skill) => file.startsWith(`${realpathSync(skill.dir)}${sep}`))) return file;
    } catch { /* 按普通文件规则的原因报 */ }
    throw new Error(found.error);
  };
  const read = createReadToolDefinition(cwd, { operations: {
    access: async (path) => { checkFile(path); },
    readFile: async (path) => readChecked(checkFile(path)),
    detectImageMimeType: async (path) => IMAGE_TYPES[extname(checkFile(path)).toLowerCase()],
  } }) as unknown as Tool;
  delete (read as { promptSnippet?: unknown }).promptSnippet; // 用了自定义系统提示词，引擎自带的这段不进提示词
  const desktopEnabled = isDesktopEnabled(runtime);
  const credentialsAvailable = desktopEnabled && runtime.plugins.hasCredentialProvider(assistantId);
  const fillNewPasswordAvailable = desktopEnabled && runtime.plugins.hasPasswordGenerator(assistantId);
  const save2faAvailable = totpSetupAvailable(runtime, assistantId);
  const activeScreenId = (): string =>
    router.sessionDesktop(assistantId, place)?.screenId
    ?? runtime.desktopScreens.sessionScreen(sessionKey(assistantId, place), assistantId);
  const assertScreenUnchanged = (expectedScreenId: string) => () => {
    const meta = runtime.desktopScreens.resolve(expectedScreenId);
    if (!meta || meta.assistantId !== assistantId) {
      throw new Error("目标云桌面屏幕已关闭或不再属于当前助手，本次登录操作已取消。");
    }
    if (activeScreenId() !== expectedScreenId) {
      throw new Error("当前会话在登录操作期间已切换屏幕，本次登录操作已取消，请在新屏幕确认页面后再试。");
    }
  };
  const topicScope = isGroupTopic ? ("group" as const) : isAssistantTopic ? ("assistant" as const) : undefined;
  const scopeSchema = topicScope
    ? Type.Union([Type.Literal("topic"), Type.Literal(topicScope)], {
        description:
          topicScope === "group"
            ? "必填：topic 表示只在这个话题生效；group 表示写到整个群，仅当用户明确要求整个群以后都这样时选。"
            : "必填：topic 表示只在这个话题生效；assistant 表示写到你自己的规则里，仅当用户明确要求你以后都这样时选。",
      })
    : undefined;
  const badScope = (scope: unknown) =>
    topicScope && scope !== "topic" && scope !== topicScope
      ? topicScope === "group"
        ? "在话题里调用请填 scope：topic（只在这个话题生效）或 group（写到整个群，仅当用户明确要求整个群以后都这样时选）。"
        : "在话题里调用请填 scope：topic（只在这个话题生效）或 assistant（写到你的规则里，仅当用户明确要求你以后都这样时选）。"
      : undefined;
  const targetGroupOf = (scope: unknown) => (isGroupTopic && scope === "group" ? currentGroup!.parentId! : groupId);
  const topicConfigHost = () =>
    isGroupTopic ? store.groupTopicConfigHost(groupId!) : store.assistantTopicConfigHost(assistantId, topicId!);
  const topicCurrentRules = () =>
    isGroupTopic ? store.groupRules(groupId!) : store.topicRules(assistantId, topicId!);

  const tools: Tool[] = [
    {
      name: "react",
      label: "表情回应",
      description: "给用户最新的一条消息加一个表情回应，显示在那条消息的右下角，像聊天软件里的点赞。再调一次会换成新的表情。",
      parameters: Type.Object({
        emoji: Type.String({ description: "一个 emoji，比如 👍 ✅ ❤️ 😂" }),
      }),
      execute: async (_id, params: { emoji: string }) => {
        const emoji = typeof params.emoji === "string" ? params.emoji.trim() : "";
        if (!isSingleEmoji(emoji)) return fail("emoji 要正好一个表情，比如 👍");
        const result = groupId ? runtime.groups.react(groupId, assistantId, emoji) : router.react(assistantId, emoji, undefined, place);
        if (!result.ok) return fail(result.error);
        return ok(`已给用户的消息点了 ${emoji}。`);
      },
    },
    {
      name: "search_history",
      label: "搜索聊天记录",
      description: "在所有单聊、群和话题的聊天记录里按文字找消息，也能只看用户收藏过的消息。按时间从新到旧返回，每条带对话名、说话人、时间和命中处前后的一段原文。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "要找的文字，空格隔开的几个词都要出现，不分大小写；只看收藏时可以不填。" })),
        starred: Type.Optional(Type.Boolean({ description: "填 true 只找用户收藏过的消息。" })),
      }),
      execute: async (_id, params: { query?: string; starred?: boolean }) => {
        const query = params.query?.trim() ?? "";
        if (!query && !params.starred) return fail("query 和 starred 至少填一个");
        try {
          const { results, total } = await searchHistory(store, { query, starred: params.starred, limit: 20, context: 80 });
          if (!total) return ok(params.starred && !store.stars().length ? "用户还没有收藏过消息" : `没找到包含「${query}」的消息`);
          const lines = results.map((item) => `${item.starred ? "★" : ""}[${item.at}] ${item.conversationName} · ${item.speakerName}：${item.snippet}`);
          if (total > results.length) lines.push(`还有 ${total - results.length} 条没列出，换更具体的词再找`);
          return ok(lines.join("\n"));
        } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
      },
    },
    saveSkillTool(runtime, assistantId, place, cwd, undefined, [cwd, ownWorkDir]),
    searchPluginsTool(runtime.plugins, assistantId),
    searchMarketAppsTool(runtime, assistantId),
    {
      name: "check_job",
      label: "查看任务",
      description: "查看一个任务现在的状态和过程：做到哪一步、运行过哪些命令、说过什么、用了哪个技能、在等什么。",
      parameters: Type.Object({ jobId: Type.String({ description: "任务 id" }) }),
      execute: async (_id, params: { jobId: string }) => {
        const job = store.job(params.jobId);
        if (!job || !canManageJob(params.jobId)) return fail(`没有这个任务：${params.jobId}`);
        try {
          const transcript = jobs.transcript(params.jobId);
          if (router.checkJobUnchanged(assistantId, place, params.jobId, job, transcript)) {
            return ok("和你上次查看时一样，没有新的步骤。任务结束或提问时会通知你。");
          }
          return ok(jobView({ ...job, cwd: job.cwd ?? store.workDirPath(job.id, job.assistantId) }, transcript, store.approvals(), visibleSkills(runtime, job.assistantId, job.groupId ? store.group(job.groupId) : undefined), runtime.settings.settings.general.timezone, undefined, jobOrigin(job)));
        } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
      },
    },
    {
      name: "delete_skill",
      label: "删除技能",
      description: `删除一个技能。技能会移到归档，不会彻底删掉。${groupId ? "在群里按名字先找本群的技能，再找你自己的。" : ""}`,
      parameters: Type.Object({
        name: Type.String({ description: "技能名。" }),
        replaced_by: Type.Optional(Type.String({ description: "可选，被哪个技能接替，填技能名。" })),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: { name: string; replaced_by?: string; assistantId?: string }) => {
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        try {
          const found = findSkill(target.id, params.name);
          if (found.problem || !found.dir) return fail(found.problem!);
          const title = found.skill?.title ?? params.name;
          const text = deleteSkill(runtime, target.id, params.name, params.replaced_by || undefined, groupId);
          await router.addItem(assistantId, { kind: "note", icon: "skill", text: t("已删除{whose}技能「{title}」", { whose: whoseSkill(found.dir, target.id), title }) }, place);
          return ok(text);
        } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
      },
    },
    {
      name: "review_job",
      label: "沉淀技能",
      description: "让一个已经结束的任务（做完、受阻、失败或停下的都行）回顾这次的做法，值得留的它自己存成技能。它在自己的会话里写，能把脚本和命令真跑一遍验证；进度和结果显示在任务卡片上。",
      parameters: Type.Object({ jobId: Type.String({ description: "任务 id。" }), note: Type.Optional(Type.String({ description: "可选，要交代给任务的话，比如用户的反馈和纠正、要一起并进来的技能。" })) }),
      execute: async (_id, params: { jobId: string; note?: string }) => {
        const job = store.job(params.jobId);
        if (!job || (job.assistantId !== assistantId && !(groupId && canManageJob(params.jobId)))) return fail("任务不存在");
        try { jobs.startSediment(job.id, { note: params.note || undefined }); return ok("已开始回顾，进度显示在任务卡片上。"); }
        catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
      },
    },
    {
      ...read,
      description: "读取文件或查看图片：用户发来的附件、任务的目录和产出、页面。长文件用 offset 分段读取。",
      execute: async (id, args: { path: string; offset?: number; limit?: number }, signal, update, ctx) => {
        try {
          const path = checkFile(resolve(cwd, args.path));
          if (IMAGE_TYPES[extname(path).toLowerCase()]) {
            if (ctx?.model && !ctx.model.input.includes("image")) {
              const described = await describeImages(runtime, assistantId, imageContents(runtime.home, [path]));
              if (described?.ok) return ok(`图片 ${path}：\n${formatVisionDescription(described)}`);
              if (described) return fail(`视图模型描述图片失败：${described.error}`);
              return fail("当前对话模型无法查看图片");
            }
            return await read.execute(id, { ...args, path }, signal, update, ctx);
          }
          const lines = (await readFile(checkFile(path), "utf8")).split("\n");
          const start = Math.max(0, Math.floor(args.offset ?? 1) - 1);
          if (start >= lines.length) return fail(`Offset ${args.offset} is beyond end of file (${lines.length} lines total)`);
          const end = Math.min(lines.length, start + Math.max(0, Math.floor(args.limit ?? lines.length)));
          let count = start;
          let size = 0;
          while (count < end && size + lines[count].length + (count > start ? 1 : 0) <= 3900) {
            size += lines[count].length + (count > start ? 1 : 0);
            count++;
          }
          if (count === start && start < end) {
            const next = start + 2 <= lines.length ? `；接着读用 offset=${start + 2}` : "";
            const text = `${lines[start].slice(0, 3900)}\n（第 ${start + 1} 行共 ${lines[start].length} 字，这里只有前 3,900 字${next}）`;
            return { ...ok(text), structuredContent: text };
          }
          const content = lines.slice(start, count).join("\n");
          const text = count < lines.length ? `${content}\n（共 ${lines.length} 行，这里到第 ${count} 行；接着读用 offset=${count + 1}）` : content;
          return { ...ok(text), structuredContent: text };
        } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
      },
    },
    {
      name: "start_job",
      label: "创建任务",
      description: "把事情交给后台任务执行。任务只看得到你写的 note 和 files 里的文件。",
      parameters: Type.Object({
        title: Type.String({ description: "任务标题，短，如「查磁盘占用」" }),
        note: Type.String({ description: HANDOFF_NOTE_DESCRIPTION }),
        cwd: Type.Optional(
          Type.String({
            description: boundSession
              ? `可选。不填，任务就在 ${resolvedWorkspace.bound} 里运行；填它里面的一个子目录，任务就在那里运行，比如几个任务要并行改同一个项目，各给一份 worktree。相对路径以 ${resolvedWorkspace.bound} 为准。`
              : "可选。填了，任务的命令默认就在这个目录里运行，改动直接落在这里，适合直接修改一个现成的项目。不填，任务在自己的目录里执行；只是读取某个项目，或者要另拉一份隔离着执行，不用填。相对路径以你的工作目录为准。",
          }),
        ),
        files: Type.Optional(
          Type.Array(Type.String(), {
            description: "要交给任务的文件路径；相对路径以你的工作目录为准，图片会直接给模型查看",
          }),
        ),
        ...(groupId ? { assistantId: Type.Optional(Type.String({ description: "谁来做：群里一位成员的 id，任务以它的身份运行，用它的技能和记忆。不填就是你自己。" })) } : {}),
        after: Type.Optional(Type.Array(Type.String(), { description: "可选。要等这些任务完成才开始，填任务 id。前置任务未完成（受阻、失败、已停止），这个任务就不开始，会告诉你。" })),
        expect_minutes: Type.Optional(Type.Number({ description: "可选，预计多少分钟能交结果。超过了会通知你；不填按 10 分钟。" })),
        model: Type.Optional(Type.String({
          description: groupId
            ? `可选。不填就用接活成员在这里的模型：\n${memberModelText}\n能填的模型，智能、成本、速度 0–100，越高越智能、越贵、越快：\n${modelText}`
            : `可选，不填用默认。智能、成本、速度 0–100，越高越智能、越贵、越快：\n${modelText}`,
        })),
        ...(modelSettings.thinkingChoice === "fixed" ? {} : {
          thinking: Type.Optional(Type.String({ description: "可选：思考档以可分派模型列表里每个模型标的为准。不填用模型的默认思考档。" })),
        }),
        ...(desktopEnabled ? { desktop: START_JOB_DESKTOP_SCHEMA } : {}),
      }),
      execute: async (_id, params: any, signal) => {
        try {
          if (params.expect_minutes != null && (!Number.isInteger(params.expect_minutes) || params.expect_minutes < 1 || params.expect_minutes > 10080)) return fail("expect_minutes 要在 1 到 10080 之间");
          const note = String(params.note ?? "").trim();
          if (!note) return fail("note 不能为空：写清交接说明后再调用一次。");
          const parsedDesktop = parseStartJobDesktopOption(params.desktop);
          if ("error" in parsedDesktop) return fail(parsedDesktop.error);
          const files = Array.isArray(params.files) ? await Promise.all(params.files.map((file: unknown) => here(String(file)))) : [];
          // 群里可以指名成员：任务以它的身份跑（提示词、技能、记忆、默认模型都算它的），结果回到这个会话
          const assignee = assigneeOf(groupId ? params.assistantId : undefined);
          if ("error" in assignee) return fail(assignee.error);
          const rawCwd = normalizeWorkspaceCwdInput(params.cwd);
          const explicitCwd = !rawCwd || parseComputerPlace(rawCwd) ? rawCwd
            : boundComputer ? computerPlace(boundComputer.computer, posix.resolve(boundComputer.path, rawCwd)) : resolve(cwd, rawCwd);
          const origin = router.turnOrigin(assistantId, place);
          const job = await jobs.start(assignee.id, {
            title: String(params.title),
            ...(groupId ? { groupId } : {}),
            ...(topicId ? { topicId } : {}),
            ...(assignee.id === assistantId ? {} : { startedBy: assistantId }),
            ...(params.expect_minutes != null ? { expectMinutes: params.expect_minutes } : {}),
            instruction: note,
            ...(Array.isArray(params.after) && params.after.length ? { after: params.after.map(String) } : {}),
            ...(explicitCwd ? { cwd: explicitCwd } : {}),
            ...(files.length ? { files } : {}),
            ...(params.model ? { model: String(params.model) } : {}),
            ...(params.thinking ? { thinking: String(params.thinking) } : {}),
            ...(parsedDesktop.config ? { desktop: parsedDesktop.config } : {}),
            ...(router.currentDelegation(assistantId, place) ? { delegationId: router.currentDelegation(assistantId, place) } : {}),
            ...(router.currentRoutineId(assistantId, place) ? { routineId: router.currentRoutineId(assistantId, place) } : {}),
            ...(origin.proactive ? { origin: "proactive" as const } : {}),
            ...(origin.externalDriven ? { externalDriven: true } : {}),
          }, signal);
          if (job.status === "failed") return fail(`任务启动失败：${job.statusReason ?? "原因不明"}`);
          const desktopNote = formatStartJobDesktopNote(runtime, job);
          const usedModel = job.model ? `用的模型：${job.model}${job.thinking ? ` · 思考档 ${job.thinking}` : ""}（${params.model ? "你指定的" : `${nameOf(assignee.id)}在这里的模型`}）。` : "";
          if (assignee.id !== assistantId) return ok(`已派给「${nameOf(assignee.id)}」：${job.title}（${job.id}）。${usedModel}${desktopNote}结果会回到这里。`);
          if (job.after?.length) {
            const titles = job.after.map((id) => `「${store.job(id)?.title ?? id}」`).join("、");
            return ok(`任务「${job.title}」（${job.id}）已排上，等${titles}做完就开始。${desktopNote}`);
          }
          return ok(
            `任务「${job.title}」（${job.id}）已开始，预计 ${job.expect?.minutes ?? 10} 分钟${params.expect_minutes == null ? "（默认）" : ""}。${desktopNote}`,
          );
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "reply_job",
      label: "补充任务说明",
      description: "把话交给一个已有的任务：补充、纠正、追问，或者回答它的提问。它带着原来的上下文和目录继续执行，已经结束的任务也能接着执行。",
      parameters: Type.Object({
        jobId: Type.String({ description: "任务 id" }),
        text: Type.String({ description: "要补充的话" }),
      }),
      execute: async (_id, params: any) => {
        try {
          const jobId = String(params.jobId);
          if (!canManageJob(jobId)) return fail(`没有这个任务：${jobId}`);
          const job = store.job(jobId)!;
          const turnOrigin = router.turnOrigin(assistantId, place);
          const interrupted = await jobs.reply(
            jobId,
            String(params.text),
            "router",
            turnOrigin.externalDriven ? { externalDriven: true } : undefined,
          );
          const origin = jobOrigin(job);
          const text = origin
            ? `已交给任务「${job.title}」（${jobId}），它会接着做。这个任务是${origin}创建的，结果回到那边。`
            : `已交给任务「${job.title}」（${jobId}），它会接着做，结果会回到这里。`;
          return ok(`${text}${interrupted ? `它的回顾停了，${reviewedSkillsText(interrupted)}` : ""}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "stop_job",
      label: "停止任务",
      description: "停止一个正在运行的任务。",
      parameters: Type.Object({ jobId: Type.String({ description: "任务 id" }) }),
      execute: async (_id, params: any) => {
        try {
          const jobId = String(params.jobId);
          if (!canManageJob(jobId)) return fail(`没有这个任务：${jobId}`);
          const job = store.job(jobId)!;
          const origin = jobOrigin(job);
          // 停止原因里写清在哪停的，这句话界面上也会显示
          await jobs.stop(jobId, origin ? `${assistant().name}在${sessionOrigin(store, place, placeOf(job), assistantId)}停止了` : `${assistant().name}停止了`);
          return ok(origin ? `已停止。这个任务是${origin}创建的。` : "已停止。");
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "login",
      label: "登录",
      description: credentialsAvailable ? LOGIN_DESCRIPTION : LOGIN_DESCRIPTION_PLAIN,
      parameters: loginParameters(credentialsAvailable),
      execute: async (_id: string, params: any, signal?: AbortSignal) => {
        const site = String(params.site ?? "").trim();
        const reason = String(params.reason ?? "").trim();
        const account = typeof params.account === "string" ? params.account.trim() : undefined;
        if (!site || !reason) return fail("site 和 reason 都要填写清楚。");
        try {
          const screenId = activeScreenId();
          const checkScreen = assertScreenUnchanged(screenId);
          const prepared = await prepareLogin(runtime, assistantId, site, account, { action:params.action, form:params.form, usernameField:params.usernameField, codeField:params.codeField, submitter:params.submitter, submit:params.submit, place, screenId, assertScreenUnchanged: checkScreen });
          if (prepared.kind === "message") return ok(prepared.text);
          if (prepared.kind === "failed") return fail(prepared.text);
          checkScreen();
          if (prepared.kind === "mismatch") {
            const approval: Approval = {
              id: newId("q-"), assistantId, title: "没有填写密码", detail: prepared.text, options: [], status: "answered", source: "router",
              ...placeFields(place), login: { site: loginSiteLabel(site), reason, screenId, fillLogin: prepared.approval }, createdAt: new Date().toISOString(), answeredAt: new Date().toISOString(),
            };
            store.saveApproval(approval);
            await router.addItem(assistantId, { kind: "question", approvalId: approval.id }, place);
            bus.emit({ type: "approval", approval });
            return ok(prepared.text);
          }
          const card = loginCard(prepared, site, reason, screenId, isIsolatedScreen(runtime, screenId));
          const approval: Approval = {
            id: newId("q-"), assistantId, title: card.title, ...(card.detail ? { detail: card.detail } : {}),
            options: card.options, status: "pending", source: "router", ...placeFields(place), login: card.login, createdAt: new Date().toISOString(),
          };
          await router.presentApproval(approval, signal);
          return endTurn(card.endTurn);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    ...(save2faAvailable ? [{
      name: "save_2fa_secret",
      label: "存两步验证密钥",
      description: SAVE_2FA_DESCRIPTION,
      parameters: Type.Object({
        site: Type.Optional(Type.String({ description: "网站网址或名称，不填就按当前页面的网址找" })),
        account: Type.Optional(Type.String({ description: "用户名或邮箱，同一个网站存了几个账号时写" })),
      }),
      execute: async (_id: string, params: any, _signal?: AbortSignal) => {
        const site = typeof params.site === "string" && params.site.trim() ? params.site.trim() : undefined;
        const account = typeof params.account === "string" && params.account.trim() ? params.account.trim() : undefined;
        try {
          const screenId = activeScreenId();
          return ok(await saveTotpFromPage(runtime, assistantId, site, account, { screenId, assertScreenUnchanged: assertScreenUnchanged(screenId) }));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    }] : []),
    ...(passkeysAvailable(runtime, assistantId) ? [{
      name: "add_passkey",
      label: "添加通行密钥",
      description: ADD_PASSKEY_DESCRIPTION,
      parameters: Type.Object({
        site: Type.Optional(Type.String({ description: "网站网址或名称，不填就按当前页面的网址找" })),
        account: Type.Optional(Type.String({ description: "用户名或邮箱，同一个网站存了几个账号时写" })),
      }),
      execute: async (_id: string, params: any, signal?: AbortSignal) => {
        const site = typeof params.site === "string" && params.site.trim() ? params.site.trim() : undefined;
        const account = typeof params.account === "string" && params.account.trim() ? params.account.trim() : undefined;
        try {
          const screenId = activeScreenId();
          const checkScreen = assertScreenUnchanged(screenId);
          const prepared = await preparePasskeyAdd(runtime, assistantId, site, account, { screenId, assertScreenUnchanged: checkScreen });
          if (prepared.kind !== "approval") return prepared.kind === "failed" ? fail(prepared.text) : ok((prepared as { text: string }).text);
          checkScreen();
          const card = loginCard(prepared, prepared.approval.host, prepared.detail, screenId, isIsolatedScreen(runtime, screenId));
          const approval: Approval = {
            id: newId("q-"), assistantId, title: card.title, detail: card.detail,
            options: card.options,
            status: "pending", source: "router", ...placeFields(place),
            login: { site: prepared.approval.host, reason: card.detail!, screenId, fillLogin: prepared.approval },
            createdAt: new Date().toISOString(),
          };
          await router.presentApproval(approval, signal);
          return endTurn(card.endTurn);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    }] : []),
    ...(desktopEnabled && assistant().abilities?.exec !== false ? [{
      name: "desktop_browser_ui",
      label: "浏览器原生界面",
      description: DESKTOP_BROWSER_UI_DESCRIPTION,
      parameters: DESKTOP_BROWSER_UI_PARAMS,
      execute: async (_id: string, params: any, signal?: AbortSignal) => {
        try {
          const screenId = activeScreenId();
          const checkScreen = assertScreenUnchanged(screenId);
          const prepared = await prepareDesktopBrowserUi(runtime, assistantId, screenId, params ?? {});
          if (prepared.kind === "message") return ok(prepared.text);
          if (prepared.kind === "failed") return fail(prepared.text);
          checkScreen();
          const { spec } = prepared;
          const approval: Approval = {
            id: newId("q-"),
            assistantId,
            title: spec.title,
            detail: spec.detail,
            options: spec.options,
            ...(spec.recommended ? { recommended: spec.recommended } : {}),
            status: "pending",
            source: "router",
            ...placeFields(place),
            ...(spec.browserUi ? { browserUi: spec.browserUi } : {}),
            ...(spec.browserHandoff ? { browserHandoff: spec.browserHandoff } : {}),
            createdAt: new Date().toISOString(),
          };
          await router.presentApproval(approval, signal);
          return endTurn(spec.endTurn);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    }] : []),
    ...(fillNewPasswordAvailable ? [{
      name: "fill_new_password",
      label: "生成并填写新密码",
      description: "注册新账号或修改密码时用：让用户的密码管理器按网站的要求生成一个新密码，Hob 先把它存进密码管理器，再填进云桌面浏览器当前页面的密码框（新密码和确认密码都填），密码不经过你。会先请用户批准。username 写注册或登录用的用户名或邮箱；length 和 characters 照页面上写的密码要求填，页面没写就不填（默认 20 位，含小写、大写、数字和符号）；name 是存进密码管理器时的名称，默认用网站名。",
      parameters: Type.Object({
        username: Type.String({ description: "注册或登录用的用户名或邮箱" }),
        length: Type.Optional(Type.Integer({ minimum: 4, maximum: 128, description: "页面要求的密码长度；不填默认 20 位" })),
        characters: Type.Optional(Type.Array(Type.Union([Type.Literal("lowercase"), Type.Literal("uppercase"), Type.Literal("numbers"), Type.Literal("symbols")]), { minItems: 1, maxItems: 4, description: "页面允许的字符种类；不填默认含小写、大写、数字和符号" })),
        name: Type.Optional(Type.String({ description: "存进密码管理器时的名称；不填用网站名" })),
      }),
      execute: async (_id: string, params: any, signal?: AbortSignal) => {
        const username = String(params.username ?? "").trim();
        if (!username) return fail("username 要填写注册或登录用的用户名或邮箱。");
        const characters = Array.isArray(params.characters) ? params.characters as ("lowercase" | "uppercase" | "numbers" | "symbols")[] : undefined;
        try {
          const screenId = activeScreenId();
          const checkScreen = assertScreenUnchanged(screenId);
          const prepared = await prepareFillNewPassword(runtime, assistantId, username, params.length === undefined ? undefined : Number(params.length), characters, typeof params.name === "string" ? params.name : undefined, { screenId, assertScreenUnchanged: checkScreen });
          if (prepared.kind === "message") return ok(prepared.text);
          checkScreen();
          const approval: Approval = {
            id: newId("q-"), assistantId, title: prepared.title, detail: prepared.detail,
            options: [{ key: "A", label: "不允许" }, { key: "B", label: "生成并填写" }],
            status: "pending", source: "router", ...placeFields(place),
            login: { site: prepared.approval.host, reason: prepared.detail, screenId, fillNewPassword: prepared.approval },
            createdAt: new Date().toISOString(),
          };
          await router.presentApproval(approval, signal);
          return endTurn(`已请用户批准在 ${prepared.approval.host} ${prepared.approval.mode === "register" ? "注册新账号" : "修改密码"}，这一轮先到这里；用户批准后 Hob 会生成、保存并填好。`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    }] : []),
    ...(desktopEnabled ? [buildRouterDesktopScreenTool(runtime, assistantId, place)] : []),
    {
      name: "ask_user",
      label: "询问用户",
      description: "在对话里出一张提问卡，用户答完，答案会回到对话。问题可以是选择题（2 到 3 个选项），也可以是填空题（一行字、一段话、数字、日期、时间）。",
      parameters: Type.Object({
        title: Type.String({ description: "问题，一句话" }),
        detail: Type.Optional(Type.String({ description: "补充说明，写清后果。" })),
        options: Type.Optional(Type.Array(
          Type.Object({
            label: Type.String({ description: "选项文字，如「暂不发布」" }),
          }),
          { description: "2 到 3 个选项", minItems: 2, maxItems: 3 },
        )),
        questions: Type.Optional(Type.Array(
          Type.Object({
            title: Type.String({ description: "问题" }),
            why: Type.Optional(Type.String({ description: "可选，写清为什么要定它" })),
            options: Type.Optional(Type.Array(
              Type.Object({ label: Type.String({ description: "选项文字" }) }),
              { description: "2 到 3 个选项", minItems: 2, maxItems: 3 },
            )),
            recommended: Type.Optional(Type.String({ description: "可选，推荐哪个选项，填选项的文字" })),
            input: Type.Optional(Type.Union([
              Type.Literal("text"),
              Type.Literal("multiline"),
              Type.Literal("number"),
              Type.Literal("date"),
              Type.Literal("time"),
            ], { description: "填空题的类型：text 一行字、multiline 一段话、number 数字、date 日期、time 时间。不写 options 时必填。" })),
            placeholder: Type.Optional(Type.String({ description: "可选，输入框里的提示文字。" })),
          }),
          { description: QUESTIONS_DESCRIPTION, minItems: 1, maxItems: 8 },
        )),
        remember: Type.Optional(Type.String({ description: "这类事以后可以不再问时，填这类事的简称（如「清理临时文件」）；卡片上会多一个「以后直接执行」的选项。" })),
      }),
      execute: async (_id, params: any, signal) => {
        const approval = approvalFromParams(assistantId, place, params);
        if ("error" in approval) return fail(approval.error);
        await router.presentApproval(approval, signal);
        return endTurn("问题卡已显示给用户。");
      },
    },
    {
      name: "set_rule",
      label: "记录规则",
      description: `记下用户定的一条规则。text 写成一行完整的话，照用户的原意写：要怎么做、什么情况下先问他，单独读这一行也明白该怎么做，比如「发布公众号前先问我」「BUG 修好、验证通过后直接合并 PR」。${groupId ? (isGroupTopic ? "在话题里要填 scope：topic 只在这个话题生效，group 写到整个群。" : "在群里记的，只在这个群生效。") : isAssistantTopic ? "在话题里要填 scope：topic 只在这个话题生效，assistant 写到你的规则里。" : ""}`,
      parameters: Type.Object({
        text: Type.String({ description: "规则原文，一行完整的话" }),
        ...(scopeSchema ? { scope: scopeSchema } : {}),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        const scopeErr = badScope(params.scope);
        if (scopeErr) return fail(scopeErr);
        const text = String(params.text).trim();
        if (!text) return fail("规则内容为空。");
        if (topicScope && params.scope === "topic") {
          const existing = topicCurrentRules().find((rule) => rule.text === text);
          if (existing) return ok("这条规则已经记着了，没有改动。");
          setTopicRule(topicConfigHost(), { text });
          await note("rule", t("已记入{owner}的规则 · {rule}", { owner: t("这个话题"), rule: text }));
          profileChanged(target.id);
          return ok("已加到这个话题的规则，只在这个话题生效。");
        }
        const targetGroupId = targetGroupOf(params.scope);
        const rules = targetGroupId ? store.groupParentRules(targetGroupId) : store.rules(target.id);
        const existing = rules.find((rule) => rule.text === text);
        const topicOverrideNote = (ruleId: string): string => {
          if (!isGroupTopic && !isAssistantTopic) return "";
          const overrides = topicConfigHost().readRuleOverrides();
          if (Object.prototype.hasOwnProperty.call(overrides.hidden, ruleId)) return "这个话题停用了这一条，这里不受影响。";
          if (Object.prototype.hasOwnProperty.call(overrides.changed, ruleId)) return "这个话题对这一条单独改过，这里不受影响。";
          return "";
        };
        // 答 always 审批时规则已经写好了（Actions 那行提示也已经出过），这里没改动就不重复出：
        // 模型看到答案之后常会把同一句再记一遍，重复的提示行对用户没有信息量。
        if (existing) return ok(`这条规则已经记着了，没有改动。${topicOverrideNote(existing.id)}`);
        const ruleId = newId("r-");
        rules.push({ id: ruleId, text, changedAt: new Date().toISOString() });
        if (targetGroupId) store.saveGroupRules(targetGroupId, rules);
        else store.saveRules(target.id, rules);
        await note("rule", t("已记入{owner}的规则 · {rule}", { owner: targetGroupId ? t("本群") : nameOf(target.id), rule: text }));
        profileChanged(target.id);
        const suffix = topicOverrideNote(ruleId);
        return ok(
          isGroupTopic
            ? `已加到本群的规则，没有单独改过这一条的话题都会用。${suffix}`
            : isAssistantTopic
              ? `已加到你的规则，没有单独改过这一条的话题都会用。${suffix}`
              : `已记录规则。${assistant().primary && !groupId ? settingsUnchanged() : ""}`,
        );
      },
    },
    {
      name: "remove_rule",
      label: "删除规则",
      description: `删除一条规则。${isGroupTopic ? "在话题里要填 scope：topic 只在这个话题停用，group 从整个群的规则里删除。" : isAssistantTopic ? "在话题里要填 scope：topic 只在这个话题停用，assistant 从你的规则里删除。" : ""}`,
      parameters: Type.Object({
        ruleId: Type.String({ description: "规则 id" }),
        ...(scopeSchema ? { scope: scopeSchema } : {}),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        const scopeErr = badScope(params.scope);
        if (scopeErr) return fail(scopeErr);
        if (topicScope && params.scope === "topic") {
          try {
            deleteTopicRule(topicConfigHost(), String(params.ruleId));
          } catch {
            return fail("没有这条规则。");
          }
          await note("rule", t("删除了{owner}的一条规则", { owner: t("这个话题") }));
          profileChanged(target.id);
          return ok("已从这个话题的规则里删除，只在这个话题生效。");
        }
        const targetGroupId = targetGroupOf(params.scope);
        const rules = targetGroupId ? store.groupParentRules(targetGroupId) : store.rules(target.id);
        const kept = rules.filter((rule) => rule.id !== params.ruleId);
        if (kept.length === rules.length) return fail("没有这条规则。");
        if (targetGroupId) store.saveGroupRules(targetGroupId, kept);
        else store.saveRules(target.id, kept);
        await note("rule", t("删除了{owner}的一条规则", { owner: targetGroupId ? t("本群") : nameOf(target.id) }));
        profileChanged(target.id);
        return ok(isGroupTopic ? "已从本群的规则里删除。" : isAssistantTopic ? "已从你的规则里删除。" : "已删除。");
      },
    },
    {
      name: "create_routine",
      label: "新增定时任务",
      description: `新增一个定时任务。执行时间用 cron 表达式，如「0 9 * * *」每天 9 点；只运行一次就填具体时间；多个执行时间就传多个。${groupId ? (isGroupTopic ? "在这个话题里创建的归这个话题，到执行时间交给群主在这里处理。" : "在群里创建的归这个群，到执行时间交给群主在这里处理。") : ""}`,
      parameters: Type.Object({
        name: Type.String({ description: "定时任务名称，如「每日简报」" }),
        instruction: Type.String({ description: "到执行时间要执行的内容" }),
        schedules: Type.Array(Type.String({ description: "cron 表达式或具体时间" }), { description: SCHEDULES_DESCRIPTION }),
        check: Type.Optional(checkParam(!!groupId, whichComputer())),
        once: Type.Optional(Type.Boolean({ description: ONCE_DESCRIPTION })),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const target = targetOf(groupId ? undefined : params.assistantId);
        if ("error" in target) return fail(target.error);
        try {
          const routine = routines.create({
            assistantId: target.id,
            ...(groupId ? { groupId } : {}),
            ...(isAssistantTopic && target.id === assistantId ? { topicId: place!.topicId } : {}),
            name: String(params.name),
            instruction: String(params.instruction),
            instructionBy: assistantId,
            schedules: (params.schedules as string[]) ?? [],
            ...(params.check ? { check: newCheck(params.check) } : {}),
            ...(params.once ? { once: true } : {}),
          });
          await note("routine", t("新增{whose}定时任务 · {name} · {schedules}", { whose: whoseRoutine(target.id), name: routine.name, schedules: routine.schedules.map((schedule) => cronText(schedule, currentLocale())).join("、") }));
          profileChanged(target.id);
          return ok(`定时任务「${routine.name}」已创建${isGroupTopic || isAssistantTopic ? "，到执行时间会在这个话题里执行" : ""}${routineFact(routine.schedules, routine.check, routine.once, !!groupId)}。它的目录是 ${routines.checkDir(routine)}，检查脚本在这里运行；脚本要用的其他文件，可以分派任务写到这个目录。${await trialFact(routine)}`);
        } catch (error) {
          return routineFail(error);
        }
      },
    },
    {
      name: "update_routine",
      label: "修改定时任务",
      description: "修改一个定时任务：名称、内容、执行时间（schedules 会整体替换）、检查脚本、启用状态。",
      parameters: Type.Object({
        routineId: Type.String(),
        name: Type.Optional(Type.String()),
        instruction: Type.Optional(Type.String()),
        schedules: Type.Optional(Type.Array(Type.String({ description: "cron 表达式或具体时间" }), { description: SCHEDULES_DESCRIPTION })),
        active: Type.Optional(Type.Boolean()),
        check: Type.Optional(Type.Union([checkParam(!!groupId, whichComputer("还在原来的地方"), false), Type.Null()], { description: `${checkDescription()}。传 null 去掉检查。` })),
        once: Type.Optional(Type.Boolean({ description: ONCE_DESCRIPTION })),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        try {
          const found = store.routine(String(params.routineId));
          if (!found || (groupId ? !sameGroup(groupId, found.groupId) : !!found.groupId || found.assistantId !== target.id)) return fail(`没有这个定时任务：${params.routineId}。${routinesLeft(target.id)}`);
          const instruction = params.instruction ? String(params.instruction) : undefined;
          const routine = routines.update(String(params.routineId), {
            ...(params.name ? { name: String(params.name) } : {}),
            ...(instruction ? { instruction } : {}),
            // 修改了内容：这份是当前助手填写的，到执行时间时写明是谁填写的
            ...(instruction && instruction !== found.instruction ? { instructionBy: assistantId } : {}),
            ...(params.schedules ? { schedules: params.schedules as string[] } : {}),
            ...(typeof params.active === "boolean" ? { active: params.active } : {}),
            ...(params.check === null ? { check: null } : params.check ? { check: found.check ? params.check as RoutineCheck : newCheck(params.check) } : {}),
            ...(typeof params.once === "boolean" ? { once: params.once } : {}),
          });
          await note("routine", t("修改{whose}定时任务 · {name} · {schedules}", { whose: whoseRoutine(target.id), name: routine.name, schedules: routine.schedules.map((schedule) => cronText(schedule, currentLocale())).join("、") }));
          profileChanged(target.id);
          const where = routinePlace(routine);
          return ok(`已修改${where ? `「${routine.name}」（${where}）` : ""}${routineFact(routine.schedules, routine.check, routine.once, !!groupId)}。目录是 ${routines.checkDir(routine)}。${params.check ? await trialFact(routine) : ""}`);
        } catch (error) {
          return routineFail(error);
        }
      },
    },
    {
      name: "delete_routine",
      label: "删除定时任务",
      description: "删除一个定时任务。",
      parameters: Type.Object({
        routineId: Type.String(),
        ...(assistant().primary && !groupId ? { assistantId: Type.Optional(Type.String({ description: "可选，改哪个助手的；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        try {
          const found = store.routine(String(params.routineId));
          if (!found || (groupId ? !sameGroup(groupId, found.groupId) : !!found.groupId || found.assistantId !== target.id)) return fail(`没有这个定时任务：${params.routineId}。${routinesLeft(target.id)}`);
          routines.remove(String(params.routineId));
          await note("routine", t("删除了{whose}定时任务「{name}」", { whose: whoseRoutine(target.id), name: found.name }));
          profileChanged(target.id);
          // 删完还剩哪些写清楚：模型以为有重复、删掉的其实是唯一一条时，看得出来
          const where = routinePlace(found);
          return ok(`已删除「${found.name}」${where ? `（${where}）` : ""}。${routinesLeft(target.id)}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    ...buildWebhookTools(runtime, assistantId, place),
    {
      name: "send_file",
      label: "发送文件",
      description: "把一个文件（任务交来的文件、截图、任务生成的图）作为卡片发到对话里，图片直接显示。",
      parameters: Type.Object({ path: Type.String({ description: "文件路径；相对路径以你的工作目录为准" }) }),
      execute: async (_id, params: any) => {
        let requested: string;
        try { requested = await here(String(params.path)); }
        catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
        const delegationId = router.currentDelegation(assistantId, place);
        const sandbox = sandboxFor(runtime.home);
        if (sandbox.kind === "container" && relative(runtime.home, requested).startsWith("..")) {
          // 数据目录外的（多半在 /tmp）只有容器里看得到：读出来存一份再发
          const copy = join(assistantFilesDir(runtime.home, assistantId, "sent"), randomUUID().slice(0, 8), basename(requested));
          const data = await sandbox.readFile(requested);
          mkdirSync(dirname(copy), { recursive: true });
          writeFileSync(copy, data);
          requested = copy;
        }
        // 迁移后的老路径直接换到新位置（不给模型提示），卡片里存新路径
        let path = existsSync(requested) ? requested : resolveMovedPath(runtime.home, requested);
        if (!existsSync(path)) return fail(`文件不存在：${requested}`);
        const sensitive = checkSensitivePath(path, runtime.home);
        if (sensitive) return fail(`${sensitive}：${path}`);
        // 页面只读得到 Hob 自己的目录和任务工作目录：外部目录（含绑定的项目目录）文件复制一份进 files/sent/ 再发，同时拦截敏感文件
        const homeScope = lookupFile(runtime.home, path, []);
        if (!homeScope.ok && homeScope.error !== OUTSIDE_HOB) return fail(`${homeScope.error}：${path}`);
        if (!homeScope.ok) {
          const workScope = lookupFile(runtime.home, path, [...store.jobs().flatMap((job) => localCwd(job.cwd) ?? []), cwd]);
          if (!workScope.ok && workScope.error !== OUTSIDE_HOB) return fail(`${workScope.error}：${path}`);
          if (!statSync(path).isFile()) return fail(`这是目录，不是文件：${path}`);
          const copy = join(assistantFilesDir(runtime.home, assistantId, "sent"), randomUUID().slice(0, 8), basename(path));
          mkdirSync(dirname(copy), { recursive: true });
          copyFileSync(path, copy);
          path = copy;
        }
        let name = basename(path);
        let meta = fileMeta(path);
        if (isInPagesDir(relative(runtime.home, resolve(path))) && extname(path).toLowerCase() === ".html") {
          const html = await readFile(path, "utf8");
          const title = html.match(/<title>([\s\S]*?)<\/title>/)?.[1];
          const summary = html.match(/<header class="hd"><h1>[\s\S]*?<\/h1><p>([\s\S]*?)<\/p><\/header>/)?.[1];
          const unescape = (value: string) => value.replace(/&(amp|lt|gt|quot);/g, (_, key: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[key]!);
          if (title !== undefined && summary !== undefined) { name = unescape(title); meta = unescape(summary); }
        }
        await router.addItem(assistantId, { kind: "file", path, name, ...(meta ? { meta } : {}) }, place);
        if (delegationId) runtime.delegations.addFile(delegationId, path);
        return ok("已发送。");
      },
    },
    {
      name: "set_avatar",
      label: "更换头像",
      description: "更换头像。头像是助手挑来用的样子，几个助手可以用同一个；换了以后，所有形象里都跟着变。用 sprite 换成一个已有的头像；用 prop_art 自画火苗手上的一件东西，做成新头像换上；用 character 填当前这一套里一张图的 id，换成那张图对应的头像；用 generate 新做一个头像，并在当前这一套里画它的图。主助手还可以传 assistant 给其他助手更换。",
      parameters: Type.Object({
        sprite: Type.Optional(
          Type.String({
            description: `头像 id：预设的有 ${presetFaceList()}；自定义的有 ${customFaceList()}。填 custom 并同时给 prop_art 是自画一个；已画过时只填 custom 就是换回自己最近画的那个。`,
          }),
        ),
        color: Type.Optional(
          Type.String({ description: `可选：代表色，${COLOR_IDS.join(" ")} 之一；不填保持现在的颜色` }),
        ),
        prop_art: propArtSchema,
        character: Type.Optional(Type.String({ description: `当前这一套里一张图的 id，换成它对应的头像：${characterListOf(currentAvatarSeriesOf(runtime))}` })),
        generate: Type.Optional(Type.Boolean({ description: "填 true：新做一个头像换上，并在当前这一套里画它的图，要几分钟，画好自动显示" })),
        assistant: Type.Optional(Type.String({ description: "仅主助手：要更换头像的助手 id；不填是自己" })),
      }),
      execute: async (_id, params: any) => {
        const target = store.assistant(String(params.assistant ?? assistantId));
        if (!target) return fail(`没有这个助手：${params.assistant}`);
        if (target.id !== assistantId && !assistant().primary) return fail("只有主助手能给其他助手更换头像。");
        // 按调用那一刻的当前系列校验（会话中途可能换过系列）
        const seriesId = runtime.settings.settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES;
        const series = getAvatarSeries(seriesId);
        const drawsProps = series.supportsProps;
        const given = [params.sprite !== undefined && params.sprite !== "", params.character !== undefined && params.character !== "", params.generate !== undefined].filter(Boolean).length;
        if (given === 0) {
          return fail(drawsProps ? t("sprite、character、generate 一个都没填：填 sprite（内置头像 id 或 custom）。") : t("sprite、character、generate 一个都没填：用 sprite 换头像，用 character 选当前这一套里的一张图，或填 generate 新做一个头像。"));
        }
        if (given > 1) {
          const names = [params.sprite !== undefined && params.sprite !== "" ? "sprite" : "", params.character !== undefined && params.character !== "" ? "character" : "", params.generate !== undefined ? "generate" : ""].filter(Boolean);
          return fail(t("sprite、character、generate 只能填一个，收到 {n} 个：{given}。", { n: given, given: names.join("、") }));
        }
        if (params.generate !== undefined) {
          if (params.generate !== true) return fail(t("generate 填 true，收到「{value}」。", { value: String(params.generate) }));
          if (!canGenerateAvatars(series)) {
            return fail(drawsProps ? t("当前是火苗系列，用 sprite 换头像；generate 用于能画图的系列。") : t("这套系列不能画图：没有给头像画图的设计（世界描述、画风、基准）；用 sprite 或 character 换一个已有的头像。"));
          }
          if (!imageConfigured(runtime.settings.settings.image)) return fail(t("图像生成还没配置：去 设置 → 图像生成 配置以后再生成。"));
          // 新做一个自定义头像（空手），助手指向它，开始画它在当前这一套里的图；标志物照新建助手的做法在后台写
          const color = (typeof params.color === "string" && Object.hasOwn(COLORS, params.color) ? params.color : parseSprite(target.sprite)?.color ?? "orange") as ColorId;
          const created = runtime.faces.create({ name: `${target.name}的头像`, createdBy: target.id });
          const next = { ...target, sprite: spriteForFace(created.id, color) };
          store.saveAssistant(next);
          bus.emit({ type: "faces", faces: [...runtime.faces.list()] });
          bus.emit({ type: "assistant", assistant: runtime.router.summary(next) });
          void runtime.assistantLook.writeInBackground(target.id);
          const started = runtime.avatarDesign.generateForFace(seriesId, created.id);
          await note("info", t("已更换头像 · {assistant} · {description}", { assistant: target.name, description: t("新做头像 · {color}", { color: COLORS[color].name }) }));
          if (started.error) return ok(t("已换成新头像；画图没开始：{reason}。可以在 设置 → 外观 → 头像系列 → {series} 里重试。", { reason: started.error, series: avatarName(series) }));
          return ok(t("已换成新头像，已开始画它在「{series}」里的图，画好会自动换上。", { series: avatarName(series) }));
        }
        if (params.character !== undefined) {
          const id = String(params.character);
          if (series.supportsProps) return fail(t("当前是火苗系列，这一套里没有可挑的图；用 sprite 换头像。"));
          const character = series.characters.find((c) => c.id === id);
          if (!character) return fail(t("当前头像系列「{series}」里没有这张图「{id}」。可选：{list}", { series: avatarName(series), id, list: characterListOf(series) }));
          if (!character.face || !faceById(character.face)) return fail(t("图片「{id}」未记录所属头像（缺少 face），无法使用；请通过 sprite 更换其他头像。", { id }));
          const nextColor = (parseSprite(target.sprite)?.color ?? "orange") as ColorId;
          const next = { ...target, sprite: spriteForFace(character.face, nextColor) };
          store.saveAssistant(next);
          bus.emit({ type: "assistant", assistant: runtime.router.summary(next) });
          await note("info", t("已更换头像 · {assistant} · {description}", { assistant: target.name, description: `${avatarName(series)} · ${avatarName(character)}` }));
          return ok(t("已换成「{name}」这个头像。", { name: avatarName(character) }));
        }
        const parsed = parseSprite(String(params.sprite ?? ""));
        if (!parsed) {
          return fail(
            `sprite 要是预设头像 id 之一（${presetFaceList()}）、自定义头像 id（${customFaceList()}）或 custom，收到「${params.sprite}」。`,
          );
        }
        const oldParsed = parseSprite(target.sprite);
        const color = typeof params.color === "string" ? params.color : undefined;
        if (color !== undefined && !Object.hasOwn(COLORS, color)) {
          return fail(`color 要是 ${COLOR_IDS.join(" ")} 之一，收到「${color}」。`);
        }
        // 换头像不填颜色就保持助手现在的颜色：代表色跟着助手，不跟着头像
        const nextColor = (color ?? oldParsed?.color ?? "orange") as ColorId;
        let faceId = parsed.face;
        let custom: CustomProp | undefined;
        if (params.prop_art !== undefined) {
          if (parsed.face !== "custom") return fail("sprite 是已有头像时不要传 prop_art；要自画一件就把 sprite 填 custom。");
          const checked = validateCustomProp(params.prop_art);
          if (!checked.ok) return fail(`prop_art 画得不对：${checked.error}；照着原因改好，再调用一次。`);
          custom = checked.prop;
        }
        if (parsed.face === "custom") {
          // 不带 prop_art：换回这个助手以前画的那件
          const previous = lastFaceOf(target.id);
          if (!custom) {
            if (!previous) return fail("sprite 是 custom 但还没有画过的头像：要给 prop_art（art、pal、dx）画一件。");
            faceId = previous.id;
          } else {
            // 自画：正在用的头像只有这个助手在用就原地改它，不然新建一个
            const current = faceById(oldParsed?.face);
            const sole = current && !current.preset && assistantsUsingFace(store.assistants(), current.id).length === 1;
            if (sole) {
              runtime.faces.save({ ...current, flame: custom });
              faceId = current.id;
            } else {
              faceId = runtime.faces.create({ flame: custom, name: `${target.name}的头像`, createdBy: target.id }).id;
            }
            runtime.bus.emit({ type: "faces", faces: [...runtime.faces.list()] });
          }
        } else {
          if (!faceById(parsed.face)) return fail(`没有这个头像：「${parsed.face}」。可选的头像 id：预设的有 ${presetFaceList()}；自定义的有 ${customFaceList()}。`);
        }
        const sprite = spriteForFace(faceId, nextColor);
        const next = { ...target, sprite };
        store.saveAssistant(next);
        bus.emit({ type: "assistant", assistant: runtime.router.summary(next) });
        // 换到一个在这一套里还没有图的头像：开关开着、能生成就给它补画一张
        void ensureFacePicture(runtime, next);
        const face = faceById(faceId);
        const desc =
          face && !face.preset
            ? `自画头像 · ${COLORS[nextColor].name}`
            : `${face?.name ?? faceId} · ${COLORS[nextColor].name}`;
        await note("info", t("已更换头像 · {assistant} · {description}", { assistant: target.name, description: desc }));
        return ok(t("已更换头像。"));
      },
    },
  ];

  if (assistant().abilities?.image !== false && imageConfigured(runtime.settings.settings.image)) {
    tools.push({
      name: "generate_image",
      label: "生成图片",
      description: "按文字生成或修改图片，直接显示在对话里：生成时有进度卡片，生成后自动显示。返回的路径可以作为之后修改图片的参考图。",
      parameters: Type.Object({
        prompt: Type.String({ description: "要画什么，越具体越好" }),
        size: Type.Optional(Type.String({ description: "尺寸，如 1024x1024；不填用设置里的默认" })),
        refs: Type.Optional(Type.Array(Type.String(), { description: "参考图的绝对路径（改图、按图生成的时候给）" })),
      }),
      execute: async (_id, params: any, signal) => {
        const config = runtime.settings.settings.image;
        const delegationId = router.currentDelegation(assistantId, place);
        const prompt = String(params.prompt ?? "");
        const size = params.size ? String(params.size) : config.source === "openai" ? config.size : undefined;
        const item = await router.addItem(assistantId, { kind: "image", status: "pending", prompt, ...(size ? { size } : {}), startedAt: new Date().toISOString() }, place);
        try {
          const path = await generateImage({ home: runtime.home, dir: join(runtime.home, "assistants", assistantId, "files", "images"), config, signal }, {
            prompt,
            ...(params.size ? { size: String(params.size) } : {}),
            ...(Array.isArray(params.refs) && params.refs.length ? { refs: params.refs.map(String) } : {}),
          });
          await router.updateImage(assistantId, item.id, { status: "done", path }, place);
          if (delegationId) runtime.delegations.addFile(delegationId, path);
          return ok(`图片已经显示在对话里。路径：${path}，之后修改图片可以作为参考图。`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await router.updateImage(assistantId, item.id, { status: "failed", error: message }, place);
          return fail(message);
        }
      },
    });
  }

  const resolveHandoffFiles = async (raw: unknown): Promise<{ files: string[] } | { error: string }> => {
    if (!Array.isArray(raw)) return { files: [] };
    const files: string[] = [];
    for (const entry of raw) {
      const trimmed = typeof entry === "string" ? entry.trim() : "";
      if (!trimmed) continue;
      let path: string;
      try { path = await here(trimmed); }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
      const sensitive = checkSensitivePath(path, runtime.home);
      if (sensitive) return { error: `${sensitive}：${path}` };
      files.push(path);
    }
    return { files };
  };

  if (assistant().abilities?.exec !== false) tools.push(...appTools(runtime, assistantId, place, cwd, undefined, boundComputer));

  {
    tools.push(
      overviewTool(runtime),
      ...buildAdminTools(runtime, assistantId, place, { primary: assistant().primary }),
      ...buildSettingsTools(runtime, assistantId, place, { primary: assistant().primary }),
      {
        name: "message_assistant",
        label: "转交其他助手",
        description: "把一件事转给另一个助手（见「助手」一节），由它负责到底。对方只看得到你写的 note 和 files 里的文件；它的回复和结果会回到这里。",
        parameters: Type.Object({
          assistantId: Type.String({ description: "目标助手 id" }),
          note: Type.String({ description: HANDOFF_NOTE_DESCRIPTION }),
          files: Type.Optional(Type.Array(Type.String({ description: "要交给对方的文件路径" }))),
        }),
        execute: async (_id, params: any, signal) => {
          const targetId = String(params.assistantId);
          const target = store.assistant(targetId);
          if (!target) return fail(`没有这个助手：${targetId}`);
          if (targetId === assistantId) return fail("不能转交给自己。");
          const currentDelegationId = router.currentDelegation(assistantId, place);
          if (currentDelegationId) {
            const current = store.delegation(currentDelegationId);
            const sourceName = current ? nameOf(current.from) : "发起委派的助手";
            return fail(`你在处理「${sourceName}」转来的事：不归你管就用 hand_back 交回它，由它再转。`);
          }
          if (groupId) {
            const liveGroup = store.group(groupId);
            if (!liveGroup || liveGroup.ownerId !== assistantId) {
              return fail("只有群主能把事转交给群外助手。");
            }
            const parentGroup = liveGroup.parentId ? store.group(liveGroup.parentId) : liveGroup;
            if (parentGroup?.members.includes(targetId)) {
              return fail(`「${target.name}」是本群成员，直接在群里 @ 它或用 start_job（assistantId 填「${targetId}」）指派即可，不用转交。`);
            }
            if (target.primary && !assistant().primary) {
              return fail(`群里不能转交给主助手「${target.name}」，请转给具体负责这件事的群外助手。`);
            }
            if (liveGroup.handover?.by === targetId) {
              return fail(`这个话题是「${target.name}」交给这个群的：要交回或汇报进展，请用 report_back，不要回转给它造成循环。`);
            }
          } else {
            // 转给主助手的事它没法再往下转（转交中不能再转交，它也没有 hand_back），交回才能由它接着转
            if (target.primary && !assistant().primary) return fail(`要交给「${target.name}」，用 hand_back：它会接过去，转给合适的助手。`);
          }
          try {
            const note = String(params.note ?? "").trim();
            if (!note) return fail("note 不能为空：写清交接说明后再调用一次。");
            const resolvedFiles = await resolveHandoffFiles(params.files);
            if ("error" in resolvedFiles) return fail(resolvedFiles.error);
            const { files } = resolvedFiles;
            const unfinished = readTodos(sessionTodos(runtime.home, assistantId, place)).filter((item) => item.status !== "done");
            const carried = unfinished.length
              ? `${note}\n\n「${assistant().name}」转交前列过的待办，没做完的：\n${unfinished.map((item) => `· ${item.text}`).join("\n")}`
              : note;
            const origin = router.turnOrigin(assistantId, place);
            if (groupId) {
              await runtime.delegations.start(assistantId, targetId, carried, files, signal, undefined, {
                fromGroupId: groupId,
                ...(origin.externalDriven ? { externalDriven: true } : {}),
              });
            } else if (origin.externalDriven) {
              await runtime.delegations.start(assistantId, targetId, carried, files, signal, place?.topicId, { externalDriven: true });
            } else if (place?.topicId) {
              await runtime.delegations.start(assistantId, targetId, carried, files, signal, place.topicId);
            } else {
              await runtime.delegations.start(assistantId, targetId, carried, files, signal);
            }
            signal?.throwIfAborted();
            if (!unfinished.length) return endTurn(`已转交给「${target.name}」。`);
            await handOffTodos(runtime, assistantId, place);
            return endTurn(`已转交给「${target.name}」。你手上那份待办（没做完 ${unfinished.length} 项）一起交过去了，已经清掉。`);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        },
      },
      {
        name: "message_group",
        label: "交给群",
        description: "把一件事交给一个群处理：在群里创建一个话题，你写的 note 是话题的第一条，由群主接手。群主关闭话题时写的结论会回到这里。topic 填你交给过这个群的话题 id，就转到那个话题，由群主接着办（已关闭的会重新打开）。",
        parameters: Type.Object({
          groupId: Type.String({ description: "群 id（见「群」一节）。" }),
          title: Type.Optional(Type.String({ description: "话题名，写这件事，如「相册备份出错」，最多 40 字。转到已有话题时不填。" })),
          topic: Type.Optional(Type.String({ description: "可选。你交给过这个群的话题 id。创建新话题时不填。" })),
          note: Type.String({ description: HANDOFF_NOTE_DESCRIPTION }),
          files: Type.Optional(Type.Array(Type.String({ description: "要交给群的文件路径" }))),
          cwd: Type.Optional(Type.String({ description: "可选，仅目标群未绑定工作目录时可用，为新话题指定工作目录（绝对路径，创建后不可修改）。" })),
        }),
        execute: async (_id, params: any, signal) => {
          const id = String(params.groupId ?? "").trim();
          const group = store.group(id);
          if (!group) {
            const all = store.groups().filter((item) => !item.parentId).map((item) => `${item.name}（${item.id}）`);
            return fail(`没有这个群：${id}。现有的群：${all.length ? all.join("、") : "还没有"}`);
          }
          if (group.parentId) return fail(`${id} 是话题，不是群：groupId 填群 id，会在群里创建一个新话题。`);
          if (groupId && sameGroup(groupId, group.id)) return fail(`你就在群「${group.name}」里，不用交给它。`);
          const title = typeof params.title === "string" ? params.title.trim() : "";
          const targetTopicId = typeof params.topic === "string" ? params.topic.trim() : "";
          if (!title && !targetTopicId) return fail("title 和 topic 要填一个：创建新话题填 title，转到已有话题填 topic。");
          if (title && targetTopicId) return fail("title 和 topic 只能填一个：创建新话题填 title，转到已有话题填 topic。");
          if (title && [...title].length > 40) return fail(`title 最多 40 字，现在 ${[...title].length} 字：写成一句话，如「相册备份出错」。`);
          const note = String(params.note ?? "").trim();
          if (!note) return fail("note 不能为空：写清交接说明后再调用一次。");
          const resolvedFiles = await resolveHandoffFiles(params.files);
          if ("error" in resolvedFiles) return fail(resolvedFiles.error);
          const { files } = resolvedFiles;
          try {
            signal?.throwIfAborted();
            const origin = router.turnOrigin(assistantId, place);
            if (targetTopicId) {
              const target = store.group(targetTopicId);
              if (!target || target.parentId !== group.id || target.handover?.by !== assistantId) {
                const mine = store
                  .groups()
                  .filter((item) => item.parentId === group.id && item.handover?.by === assistantId)
                  .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
                const list = mine.length ? mine.map((item) => `${item.name}（${item.id}）`).join("、") : "还没有";
                return fail(`「${targetTopicId}」不是你交给这个群的话题。你交给这个群的话题：${list}`);
              }
              const currentCwd = resolveWorkspaceCwd(store, runtime.home, assistantId, { groupId: target.id }).bound;
              if (isWorkspaceCwdChanged(params.cwd, currentCwd)) return fail(existingTopicCwdImmutable(target.name, currentCwd));
              const { topic, item } = runtime.groups.handOverExisting(target.id, assistantId, {
                text: note,
                files,
                ...(place?.topicId ? { fromTopicId: place.topicId } : {}),
                ...(origin.externalDriven ? { externalDriven: true } : {}),
              });
              const delegationId = router.currentDelegation(assistantId, place);
              if (delegationId) runtime.delegations.addTopic(delegationId, topic.id);
              void runtime.groups
                .deliverEvent(topic.id, topic.ownerId, handoverEvent(nameOf(assistantId)), item.id, {
                  workDone: true,
                  userInitiated: false,
                  ...(origin.externalDriven ? { externalDriven: true } : {}),
                  bypassBusy: false,
                })
                .catch((error) => console.error("交给群的事件没送到：", error));
              return endTurn(`已转到群「${group.name}」的话题「${topic.name}」（${topic.id}），群主「${nameOf(topic.ownerId)}」接着办。有了结论会回到这里。`);
            }
            await runtime.computers.checkCwd(params.cwd, assistantId);
            const { topic, item } = runtime.groups.handOver(group.id, title, assistantId, {
              text: note,
              files,
              ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
              ...(place?.topicId ? { fromTopicId: place.topicId } : {}),
              ...(origin.externalDriven ? { externalDriven: true } : {}),
            });
            const cancel = () => {
              const current = store.group(topic.id);
              if (current && !current.closedAt && !runtime.groups.summary(topic.id).busy?.length) {
                runtime.groups.closeByOwner(topic.id, t("交接调用已中止"));
              }
            };
            signal?.addEventListener("abort", cancel, { once: true });
            try {
              // 这次说话所在的对话里落一张话题卡：进度、等你回答、结论都在卡上
              await router.addItem(assistantId, { kind: "topic", topicId: topic.id }, place);
              signal?.throwIfAborted();
            } finally {
              signal?.removeEventListener("abort", cancel);
            }
            const delegationId = router.currentDelegation(assistantId, place);
            if (delegationId) runtime.delegations.addTopic(delegationId, topic.id);
            void runtime.groups
              .deliverEvent(topic.id, topic.ownerId, handoverEvent(nameOf(assistantId)), item.id, {
                workDone: true,
                userInitiated: false,
                ...(origin.externalDriven ? { externalDriven: true } : {}),
                bypassBusy: false,
              })
              .catch((error) => console.error("交给群的事件没送到：", error));
            return endTurn(`已交给群「${group.name}」：创建了话题「${topic.name}」（${topic.id}），群主「${nameOf(topic.ownerId)}」接手。有了结论会回到这里。`);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }
  if (!assistant().primary) {
    tools.push({
      name: "hand_back",
      label: "交回",
      description: "把不归你管的事交回：别人转给你的，交回转来的那位；用户直接找你的，交回 Hob，由它转给合适的助手。",
      parameters: Type.Object({ text: Type.String({ description: "用户要什么" }), reason: Type.String({ description: "为什么不归你，一句话" }) }),
      execute: async (_id, params: any, signal) => {
        const text = String(params.text ?? "").trim();
        const reason = String(params.reason ?? "").trim();
        if (!text || !reason) return fail("请写清用户要求和交回原因。");
        try {
          const origin = router.turnOrigin(assistantId, place);
          const delegationId = router.currentDelegation(assistantId, place);
          if (delegationId) {
            const delegation = store.delegation(delegationId);
            const destinationName = delegation ? nameOf(delegation.from) : "发起委派的助手";
            runtime.delegations.returnTo(delegationId, text, reason, origin.externalDriven ? { externalDriven: true } : undefined);
            return endTurn(`已交回「${destinationName}」。`);
          }
          const destination = store.assistant("hob");
          if (!destination) return fail("主助手不存在，暂时无法交回。");
          await router.ensure(destination.id);
          signal?.throwIfAborted();
          const handbackId = newId("hb-");
          await router.addItem(assistantId, { kind: "note", icon: "info", text: `已交回「${destination.name}」：${reason}`, handbackId }, place);
          signal?.throwIfAborted();
          await router.addForwarded(destination.id, text, handbackId, assistantId);
          signal?.throwIfAborted();
          await router.event(destination.id, `转自「${assistant().name}」：${text}\n交回原因：${reason}`, {
            userInitiated: origin.userInitiated && !origin.externalDriven,
            ...(origin.externalDriven ? { externalDriven: true } : {}),
          });
          return endTurn(`已交回「${destination.name}」。`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  // 自动话题互转防死循环护栏（同群 + 同助手共用）：允许 A→B 单向与 A→B→A 一次回传，拦住继续往返或超 3 跳。
  const MAX_TOPIC_HANDOFF_HOPS = 3;
  const checkTopicHandoffLoop = (chain: readonly string[] | undefined, targetId?: string): string | undefined => {
    const list = chain ?? [];
    if (list.length >= MAX_TOPIC_HANDOFF_HOPS) {
      return `话题之间的自动转交已达上限（${MAX_TOPIC_HANDOFF_HOPS} 跳），请停下向用户说明情况，或用 report_back 交给上级统筹处理。`;
    }
    if (targetId && list.includes(targetId)) {
      const isSingleReturn = list.length === 1 && list[0] === targetId;
      if (!isSingleReturn) {
        return `本轮自动转交已到达过话题「${targetId}」，不能继续往返互转造成死循环；请停下向用户说明，或用 report_back 交给上级统筹处理。`;
      }
    }
    return undefined;
  };

  // 群主在群里管理话题（综合与话题均注册 open_topic 与 close_topic）；不是群主的成员没有这些工具。
  const ownerGroup = groupId ? store.group(groupId) : undefined;
  if (ownerGroup && ownerGroup.ownerId === assistantId) {
    const gid = ownerGroup.id;
    const ownerParentId = ownerGroup.parentId ?? gid;
    const parentHasBoundCwd = Boolean(lockedByParent({ kind: "group", groupId: ownerParentId }, "cwd", store));
    /** 每次都现查：群主在中途换了，旧会话里的调用也要挡住。 */
    const notOwner = (): string | null => {
      const group = store.group(gid);
      if (!group) return "这个群和话题只在群里用。";
      if (group.ownerId !== assistantId) return "只有群主能创建话题和关闭话题。";
      return null;
    };
    /** 这个群进行中的话题，报错时列出来。 */
    const topicList = (): string => {
      const topics = runtime.groups.activeTopics(ownerGroup.parentId ?? gid);
      return topics.length ? topics.map((topic) => `${topic.name}（${topic.id}）`).join("、") : "还没有";
    };
    tools.push({
      name: "close_topic",
      label: "关闭话题",
      description: "关闭话题：这件事完成了，或者用户不要了。",
      parameters: Type.Object({
        topic: Type.Optional(Type.String({ description: "话题 id。在话题里关这个话题时不填。" })),
        note: Type.Optional(Type.String({ description: "给用户的结论，或者为什么不做了，会显示在综合的话题卡上。" })),
      }),
      execute: async (_id, params: any) => {
        const problem = notOwner();
        if (problem) return fail(problem);
        const live = store.group(gid);
        const given = typeof params.topic === "string" ? params.topic.trim() : "";
        const targetId = given || (live?.parentId ? gid : "");
        if (!targetId) return fail(`topic 不能为空：在综合里关哪个话题就填哪个。这个群进行中的话题：${topicList()}`);
        const topic = store.group(targetId);
        const parentId = live?.parentId ?? gid;
        if (!topic || topic.parentId !== parentId) return fail(`「${targetId}」不是这个群的话题。这个群进行中的话题：${topicList()}`);
        try {
          const closed = runtime.groups.closeByOwner(topic.id, params.note);
          // 关的是自己所在的话题：这里的事办完了，本轮到此为止（和转交、交回一样），不再多请求一轮模型
          return targetId === gid ? endTurn(`话题「${closed.name}」已关闭。`) : ok(`话题「${closed.name}」已关闭。`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    });
    tools.push({
      name: "open_topic",
      label: "创建话题",
      description: ownerGroup.parentId
        ? "把当前话题里的事转到同群另一个话题（填 topic），或者在同群拆出一个新话题（填 title），并在综合里留一条只读记录、不打扰综合。"
        : "创建一个话题，把你的交接说明放进话题，由群主接手。topic 填已有话题的 id，就转到那个话题（已关闭的会重新打开）。",
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: "新话题的名字，写这件事，如「相册备份出错」。转到已有话题时不填。" })),
        topic: Type.Optional(Type.String({ description: "已有话题的 id。创建新话题时不填。" })),
        note: Type.String({ description: HANDOFF_NOTE_DESCRIPTION }),
        files: Type.Optional(Type.Array(Type.String({ description: "要交给话题的文件路径" }))),
        ...(parentHasBoundCwd ? {} : {
          cwd: Type.Optional(Type.String({ description: "仅创建新话题（填 title）时可选，话题的工作目录（绝对路径，创建后不可修改）。" })),
        }),
      }),
      execute: async (_id, params: any) => {
        const problem = notOwner();
        if (problem) return fail(problem);
        const live = store.group(gid)!;
        const parentId = live.parentId ?? gid;
        const inTopic = Boolean(live.parentId);
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const topicId = typeof params.topic === "string" ? params.topic.trim() : "";
        if (!title && !topicId) return fail("title 和 topic 要填一个：创建新话题填 title，转到已有话题填 topic。");
        if (title && topicId) return fail("title 和 topic 只能填一个：创建新话题填 title，转到已有话题填 topic。");
        if (title && [...title].length > 40) return fail(`title 最多 40 字，现在 ${[...title].length} 字：写成一句话，如「相册备份出错」。`);
        const note = typeof params.note === "string" ? params.note.trim() : "";
        if (!note) return fail("note 不能为空：写清交接说明后再调用一次。");
        const resolvedFiles = await resolveHandoffFiles(params.files);
        if ("error" in resolvedFiles) return fail(resolvedFiles.error);
        const { files } = resolvedFiles;

        const origin = router.turnOrigin(assistantId, place);
        const nextChain = inTopic ? [...(origin.topicHandoffChain ?? []), gid] : undefined;
        try {
          if (topicId) {
            if (inTopic && topicId === gid) return fail("不能转到当前话题自己。");
            const target = store.group(topicId);
            if (!target || target.parentId !== parentId) return fail(`「${topicId}」不是这个群的话题。这个群进行中的话题：${topicList()}`);
            if (inTopic) {
              const loopError = checkTopicHandoffLoop(origin.topicHandoffChain, topicId);
              if (loopError) return fail(loopError);
            }
            const currentCwd = resolveWorkspaceCwd(store, runtime.home, assistantId, { groupId: target.id }).bound;
            if (isWorkspaceCwdChanged(params.cwd, currentCwd)) return fail(existingTopicCwdImmutable(target.name, currentCwd));
            const forwardedFrom = inTopic ? { groupId: gid, assistantId } : { assistantId };
            const event = inTopic
              ? `这个话题收到来自话题「${live.name}」（${live.id}）的转交，用户会在这里看你接着办。如需回传可直接 open_topic（topic 填「${live.id}」），需要综合统筹时用 report_back。\n\n${note}`
              : `这个话题是你从综合创建的，用户已经切到这里等你接着办，这件事还没开始做。上面是交接说明。\n\n${note}`;
            // 交接写入成功后再重新打开已关闭的话题，避免写失败留下已重开的半成品
            runtime.groups.appendItem(topicId, "user", { kind: "user", text: note, ...(files.length ? { files } : {}), forwardedFrom });
            runtime.groups.note(gid, assistantId, t("转到了话题「{name}」", { name: target.name }), "info", undefined, topicId);
            if (inTopic) {
              runtime.groups.note(parentId, assistantId, t("话题「{from}」转到了话题「{to}」", { from: live.name, to: target.name }), "info", undefined, topicId);
            }
            const topic = target.closedAt ? runtime.groups.reopen(topicId) : target;
            void runtime.groups
              .deliverEvent(topicId, assistantId, event, "", {
                workDone: true,
                ...origin,
                ...(nextChain?.length ? { topicHandoffChain: nextChain } : {}),
              })
              .catch((error) => console.error("转到话题的事件没送到：", error));
            return endTurn(`已转到话题「${topic.name}」（${topic.id}），接下来在话题里处理。`);
          }
          if (inTopic) {
            const loopError = checkTopicHandoffLoop(origin.topicHandoffChain);
            if (loopError) return fail(loopError);
          }
          await runtime.computers.checkCwd(params.cwd, assistantId);
          const topic = runtime.groups.createTopic(parentId, title, assistantId, !parentHasBoundCwd && params.cwd !== undefined ? { cwd: params.cwd } : undefined);
          const forwardedFrom = inTopic ? { groupId: gid, assistantId } : { assistantId };
          const event = inTopic
            ? `这个话题是从话题「${live.name}」（${live.id}）拆出来的新话题，用户已经切到这里等你接着办。如需回传可直接 open_topic（topic 填「${live.id}」），需要综合统筹时用 report_back。\n\n${note}`
            : `这个话题是你从综合创建的，用户已经切到这里等你接着办，这件事还没开始做。上面是交接说明。\n\n${note}`;
          runtime.groups.appendItem(topic.id, "user", { kind: "user", text: note, ...(files.length ? { files } : {}), forwardedFrom });
          if (inTopic) {
            runtime.groups.note(gid, assistantId, t("转到了话题「{name}」", { name: topic.name }), "info", undefined, topic.id);
          }
          void runtime.groups
            .deliverEvent(topic.id, assistantId, event, "", {
              workDone: true,
              ...origin,
              ...(nextChain?.length ? { topicHandoffChain: nextChain } : {}),
            })
            .catch((error) => console.error("创建话题的事件没送到：", error));
          return endTurn(t("话题「{name}」（{id}）已创建，交接说明已转过去，接下来在话题里处理。", { name: topic.name, id: topic.id }));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  const hasAssistantTopics = !groupId && !assistant().primary && Boolean(assistant().topics);
  if (hasAssistantTopics) {
    const assistantHasBoundCwd = Boolean(lockedByParent({ kind: "assistant", assistantId }, "cwd", store));
    const activeAssistantTopicList = (): string => {
      const topics = store
        .assistantTopics(assistantId)
        .filter((topic) => !topic.closedAt)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return topics.length ? topics.map((topic) => `${topic.name}（${topic.id}）`).join("、") : "还没有";
    };
    const resolveAssistantTopic = (rawTopic: unknown, missingMessage: string): AssistantTopic | { error: string } => {
      const given = typeof rawTopic === "string" ? rawTopic.trim() : "";
      const targetId = given || (isAssistantTopic ? place!.topicId! : "");
      if (!targetId) return { error: `${missingMessage}进行中的话题：${activeAssistantTopicList()}` };
      if (!isValidTopicId(targetId)) return { error: `「${targetId}」不是你的话题。进行中的话题：${activeAssistantTopicList()}` };
      const target = store.assistantTopic(assistantId, targetId);
      if (!target || target.assistantId !== assistantId || target.id !== targetId) {
        return { error: `「${targetId}」不是你的话题。进行中的话题：${activeAssistantTopicList()}` };
      }
      return target;
    };

    tools.push(
      {
        name: "close_topic",
        label: "关闭话题",
        description: "关闭话题：这件事办完了，或者用户不做了。",
        parameters: Type.Object({
          topic: Type.Optional(Type.String({ description: "话题 id。在话题里关这个话题时不填。" })),
          note: Type.String({ description: "这件事的结论，或者为什么不做了。会显示在话题上，主对话里的你也会收到。" }),
        }),
        execute: async (_id, params: any) => {
          const resolved = resolveAssistantTopic(params.topic, "topic 不能为空：在主对话里关哪个话题就填哪个。");
          if ("error" in resolved) return fail(resolved.error);
          const closeNote = typeof params.note === "string" ? params.note.trim() : "";
          if (!closeNote) return fail("note 不能为空：写清这件事的结论或为什么不做了后再调用一次。");
          try {
            const closed = await runtime.assistantTopics.close(assistantId, resolved.id, closeNote);
            return isAssistantTopic && resolved.id === place!.topicId
              ? endTurn(`话题「${closed.name}」已关闭。`)
              : ok(`话题「${closed.name}」已关闭。`);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        },
      },
      {
        name: "rename_topic",
        label: "修改话题名",
        description: "修改话题名。",
        parameters: Type.Object({
          topic: Type.Optional(Type.String({ description: "话题 id。在话题里改这个话题时不填。" })),
          title: Type.String({ description: "新名字，最多 40 字。" }),
        }),
        execute: async (_id, params: any) => {
          const resolved = resolveAssistantTopic(params.topic, "topic 不能为空：在主对话里改哪个话题就填哪个。");
          if ("error" in resolved) return fail(resolved.error);
          try {
            const renamed = runtime.assistantTopics.rename(assistantId, resolved.id, params.title);
            return ok(`话题已改名为「${renamed.name}」。`);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );

    tools.push({
      name: "open_topic",
      label: "创建话题",
      description: isAssistantTopic
        ? "把当前话题里的事转到另一个话题（填 topic），或者拆出一个新话题（填 title），并在主对话里留一条只读记录、不打扰主对话。"
        : "创建一个话题，把你的交接说明放进去，接下来在话题里处理。topic 填已有话题的 id，就转到那个话题（已关闭的会重新打开）。话题是一段独立的对话，主对话里说过什么话题里看不到，要用到的都写进 note。",
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: "新话题的名字，写这件事，如「下月搬家」。转到已有话题时不填。" })),
        topic: Type.Optional(Type.String({ description: "已有话题的 id。创建新话题时不填。" })),
        note: Type.String({ description: HANDOFF_NOTE_DESCRIPTION }),
        files: Type.Optional(Type.Array(Type.String({ description: "要交给话题的文件路径" }))),
        ...(assistantHasBoundCwd ? {} : {
          cwd: Type.Optional(Type.String({ description: "仅创建新话题时可选，话题的工作目录（绝对路径，创建后不可修改）。" })),
        }),
      }),
      execute: async (_id, params: any) => {
        const liveAssistant = assistant();
        if (liveAssistant.primary || !liveAssistant.topics) return fail("这个助手没有开启多话题。");
        const sourceTopic = isAssistantTopic ? store.assistantTopic(assistantId, place!.topicId!) : undefined;
        const sourceTopicId = place?.topicId;
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const topicId = typeof params.topic === "string" ? params.topic.trim() : "";
        if (!title && !topicId) return fail("title 和 topic 要填一个：创建新话题填 title，转到已有话题填 topic。");
        if (title && topicId) return fail("title 和 topic 只能填一个：创建新话题填 title，转到已有话题填 topic。");
        if (title && [...title].length > 40) return fail(`title 最多 40 字，现在 ${[...title].length} 字：写成一句话，如「下月搬家」。`);
        const noteText = typeof params.note === "string" ? params.note.trim() : "";
        if (!noteText) return fail("note 不能为空：写清交接说明后再调用一次。");

        if (isAssistantTopic && topicId && topicId === sourceTopicId) {
          return fail("不能转到当前话题自己。");
        }

        const resolvedFiles = await resolveHandoffFiles(params.files);
        if ("error" in resolvedFiles) return fail(resolvedFiles.error);
        const { files } = resolvedFiles;
        const origin = router.turnOrigin(assistantId, place);
        if (isAssistantTopic) {
          const loopError = checkTopicHandoffLoop(origin.topicHandoffChain, topicId || undefined);
          if (loopError) return fail(loopError);
        }
        const nextChain = isAssistantTopic ? [...(origin.topicHandoffChain ?? []), sourceTopicId!] : undefined;
        const delegationId = router.currentDelegation(assistantId, place);
        const delegationConflict = (): string | undefined => {
          if (!delegationId) return undefined;
          const current = store.internalDelegation(delegationId);
          const hereLabel = isAssistantTopic ? "当前话题" : "主对话";
          const hasHereJob = store.jobs().some(
            (job) =>
              (job.topicId || undefined) === (sourceTopicId || undefined) &&
              (job.delegationId === delegationId || current?.jobIds.includes(job.id)) &&
              ["queued", "running", "waiting"].includes(job.status),
          );
          if (hasHereJob) {
            return `这件转交已经在${hereLabel}派了进行中的任务，等任务结束后再决定是否转到其他话题，或继续在${hereLabel}处理。`;
          }
          const hasHereApproval = store.pendingApprovals().some(
            (approval) =>
              approval.status === "pending" &&
              (approval.topicId || undefined) === (sourceTopicId || undefined) &&
              !approval.groupId &&
              (current?.approvalIds?.includes(approval.id) ||
                (approval.jobId && (current?.jobIds.includes(approval.jobId) || store.job(approval.jobId)?.delegationId === delegationId))),
          );
          if (hasHereApproval) {
            return `这件转交已经在${hereLabel}向用户发了待答提问，等用户答复后再决定是否转到其他话题，或继续在${hereLabel}处理。`;
          }
          const hasHereGroupTopic = Object.entries(current?.topics ?? {}).some(([tid, status]) => {
            if (status !== "pending") return false;
            const fromTid = store.group(tid)?.handover?.fromTopicId || undefined;
            return fromTid === (sourceTopicId || undefined);
          });
          if (hasHereGroupTopic) {
            return `这件转交已经在${hereLabel}交给群处理，等群返回结论后再决定是否转到其他话题，或继续在${hereLabel}处理。`;
          }
          return undefined;
        };
        const conflict = delegationConflict();
        if (conflict) return fail(conflict);

        try {
          let targetTopic: AssistantTopic;
          let createdNew = false;
          let shouldReopen = false;
          if (topicId) {
            const resolved = resolveAssistantTopic(topicId, "");
            if ("error" in resolved) return fail(resolved.error);
            const currentCwd = resolveWorkspaceCwd(store, runtime.home, assistantId, { topicId: resolved.id }).bound;
            if (isWorkspaceCwdChanged(params.cwd, currentCwd)) return fail(existingTopicCwdImmutable(resolved.name, currentCwd));
            targetTopic = resolved;
            shouldReopen = Boolean(resolved.closedAt);
          } else {
            const normalizedCwd = params.cwd !== undefined ? normalizeWorkspaceCwdInput(params.cwd) : undefined;
            const cwdLocker = lockedByParent({ kind: "assistant", assistantId }, "cwd", store);
            if (cwdLocker && normalizedCwd) return fail(topicCwdLockedByAssistant(resolveCwd(cwdLocker, store).value!));
            const created = await runtime.assistantTopics.create(assistantId, {
              title,
              createdBy: "assistant",
              publish: false,
              ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
            });
            targetTopic = created.topic;
            createdNew = true;
          }

          try {
            const postCreateConflict = delegationConflict();
            if (postCreateConflict) throw new Error(postCreateConflict);
            const movingRecord = delegationId ? store.internalDelegation(delegationId) : undefined;
            const movingFrom =
              movingRecord &&
              !movingRecord.reportedAt &&
              !movingRecord.pendingResult &&
              movingRecord.status !== "interrupted" &&
              movingRecord.status !== "returned" &&
              !movingRecord.turnFinished
                ? { assistantId: movingRecord.from, name: nameOf(movingRecord.from), delegationId: movingRecord.id }
                : undefined;
            await router.addTopicHandoff(assistantId, targetTopic.id, noteText, files, sourceTopicId, movingFrom);
            if (createdNew) {
              // 话题卡始终落在主对话里，不唤醒主对话
              await router.addItem(assistantId, { kind: "topic", topicId: targetTopic.id });
              if (isAssistantTopic) {
                await router.addItem(
                  assistantId,
                  { kind: "note", icon: "info", text: t("转到了话题「{name}」", { name: targetTopic.name }), targetTopicId: targetTopic.id },
                  place,
                );
              }
            } else {
              await router.addItem(
                assistantId,
                { kind: "note", icon: "info", text: t("转到了话题「{name}」", { name: targetTopic.name }), targetTopicId: targetTopic.id },
                place,
              );
              if (isAssistantTopic) {
                // 主对话补一行只读记录，不唤醒主对话模型
                await router.addItem(assistantId, {
                  kind: "note",
                  icon: "info",
                  text: t("话题「{from}」转到了话题「{to}」", { from: sourceTopic?.name ?? sourceTopicId!, to: targetTopic.name }),
                  targetTopicId: targetTopic.id,
                });
              }
            }
          } catch (error) {
            if (createdNew) {
              router.forgetSession(assistantId, { topicId: targetTopic.id });
              runtime.store.deleteAssistantTopic(assistantId, targetTopic.id);
            }
            throw error;
          }

          if (createdNew) {
            runtime.assistantTopics.publish(assistantId, targetTopic.id);
          } else if (shouldReopen) {
            targetTopic = runtime.assistantTopics.reopen(assistantId, targetTopic.id);
          }

          const movedDelegation = delegationId ? runtime.delegations.moveToTopic(delegationId, targetTopic.id) : undefined;
          if (movedDelegation) {
            router.clearCurrentDelegation(assistantId, place);
          }
          const delegationSuffix = movedDelegation
            ? `这件转交的事接下来在话题里处理，结果从话题回给「${nameOf(movedDelegation.from)}」。`
            : "";

          const filesSuffix = files.length ? `（附件：${files.join("、")}）` : "";
          const eventText = isAssistantTopic
            ? createdNew
              ? `这个话题是从话题「${sourceTopic?.name ?? sourceTopicId!}」（${sourceTopicId!}）拆出来的新话题，用户已经切到这里等你接着办。如需回传可直接 open_topic（topic 填「${sourceTopicId!}」），需要主对话统筹时用 report_back。交接说明：${noteText}${filesSuffix}`
              : `这个话题收到来自话题「${sourceTopic?.name ?? sourceTopicId!}」（${sourceTopicId!}）的转交，用户会在这里看你接着办。如需回传可直接 open_topic（topic 填「${sourceTopicId!}」），需要主对话统筹时用 report_back。交接说明：${noteText}${filesSuffix}`
            : createdNew
              ? `这个话题是你从主对话创建的，用户已经切到这里等你接着办，这件事还没开始做。交接说明：${noteText}${filesSuffix}`
              : `你从主对话把一件事转到了这个话题，用户会在这里看你接着办。交接说明：${noteText}${filesSuffix}`;
          const nextDetails = {
            workDone: true,
            ...origin,
            ...(nextChain?.length ? { topicHandoffChain: nextChain } : {}),
          };
          if (movedDelegation) {
            void router
              .relay(assistantId, eventText, movedDelegation.id, nextDetails, undefined, { topicId: targetTopic.id })
              .catch((error: unknown) => {
                runtime.delegations.turnEnded(movedDelegation.id, error instanceof Error ? error.message : String(error), true);
              });
          } else {
            void router
              .event(assistantId, eventText, nextDetails, { topicId: targetTopic.id })
              .catch((error) => console.error("转到话题的事件没送到：", error));
          }

          const baseReply = createdNew
            ? t("话题「{name}」（{id}）已创建，交接说明已转过去，接下来在话题里处理。", { name: targetTopic.name, id: targetTopic.id })
            : `已转到话题「${targetTopic.name}」（${targetTopic.id}），接下来在话题里处理。`;
          return endTurn(`${baseReply}${delegationSuffix}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  const reportBackKind = currentGroup
    ? (currentGroup.parentId && currentGroup.ownerId === assistantId
      ? (currentGroup.handover ? "group-handover" : "group-topic")
      : undefined)
    : (!assistant().primary
      ? (isAssistantTopic ? "assistant-topic" : "one-on-one")
      : undefined);

  if (reportBackKind) {
    const reportBackDescription =
      reportBackKind === "group-topic"
        ? "把这个话题的结果、进展，或者要综合来定的事交回综合。综合里的你会收到并接着安排；话题不关，这里还能接着办。"
        : reportBackKind === "group-handover"
          ? `把这个话题的结果、进展，或者要「${nameOf(currentGroup!.handover!.by)}」来定的事交回给它。它会收到并接着处理；话题不关，这里还能接着办。`
          : reportBackKind === "assistant-topic"
            ? "把这个话题的结果、进展，或者要主对话来定的事交回主对话。主对话里的你会收到并接着安排；话题不关，这里还能接着办。"
            : "把转来的事的新结果交回最近一次把事转给你的助手。它会收到并接着处理。";

    const formatReportNote = (source: string, body: string, attached: string[]): { text: string; detail?: string } => {
      const withFiles = attached.length
        ? t("{text}（附件：{files}）", { text: body, files: attached.map((file) => basename(file)).join("、") })
        : body;
      const isLong = withFiles.split("\n").length > 2 || [...withFiles].length > 180;
      if (!isLong) return { text: t("{source} 交回：{text}", { source, text: withFiles }) };
      const firstLine = withFiles.split("\n").map((line) => line.trim()).find(Boolean) ?? withFiles;
      const preview = [...firstLine].length > 80 ? `${[...firstLine].slice(0, 80).join("")}…` : `${firstLine}…`;
      return { text: t("{source} 交回：{text}", { source, text: preview }), detail: withFiles };
    };
    const missingAssistantName = (id: string) => store.assistant(id)?.name ?? store.archivedAssistantName(id) ?? id;
    const shortDelegation = (value: string) => {
      const clean = value.replace(/\s+/g, " ").trim();
      return [...clean].length > 20 ? `${[...clean].slice(0, 20).join("")}…` : clean;
    };

    tools.push({
      name: "report_back",
      label: "汇报",
      description: reportBackDescription,
      parameters: Type.Object({
        text: Type.String({ description: "要对方知道什么：结果、做到哪了、要它定什么。对方看不到这里的对话，要用到的都写进来。" }),
        files: Type.Optional(Type.Array(Type.String({ description: "要一起交回的文件路径" }))),
      }),
      execute: async (_id, params: any) => {
        const reportText = typeof params.text === "string" ? params.text.trim() : "";
        if (!reportText) return fail("text 不能为空：写清结果、进展或要对方定什么，再调用一次。");
        const resolvedFiles = await resolveHandoffFiles(params.files);
        if ("error" in resolvedFiles) return fail(resolvedFiles.error);
        const { files } = resolvedFiles;
        const origin = router.turnOrigin(assistantId, place);
        const externalFlag = origin.externalDriven ? { externalDriven: true as const } : {};

        if (groupId) {
          const live = store.group(groupId);
          if (!live || !live.parentId) return fail("这个群和话题只在群里用。");
          if (live.ownerId !== assistantId) return fail("只有群主能向上一层汇报。");
          if (live.handover) {
            const targetId = live.handover.by;
            const target = store.assistant(targetId);
            if (!target) return fail(`「${missingAssistantName(targetId)}」已经不在了，交不回去：结果直接告诉用户。`);
            const targetPlace = live.handover.fromTopicId ? { topicId: live.handover.fromTopicId } : undefined;
            const host = store.group(live.parentId);
            const groupName = host?.name ?? live.parentId;
            if (targetPlace?.topicId) {
              await router.reopenForEvent(
                targetId,
                targetPlace,
                t("群「{group}」的话题「{name}」交回了进展，话题已重新打开", { group: groupName, name: live.name }),
              );
            }
            const formatted = formatReportNote(live.name, reportText, files);
            await router.addItem(
              targetId,
              {
                kind: "note",
                icon: "info",
                text: formatted.text,
                ...(formatted.detail ? { detail: formatted.detail } : {}),
                targetGroupId: live.id,
                ...(files.length ? { files } : {}),
              },
              targetPlace,
            );
            const eventText = `群「${groupName}」的话题「${live.name}」（${live.id}）交回：${reportText}\n话题里看不到你这边说的话：要群里接着做什么，用 message_group 填 topic: ${live.id} 转过去。`;
            void router
              .event(targetId, eventText, { workDone: true, ...externalFlag, ...(files.length ? { files } : {}) }, targetPlace)
              .catch((error) => console.error("话题交回事件没送到：", error));
            return ok(`已交回「${target.name}」。`);
          }
          const host = store.group(live.parentId);
          if (!host) return fail("所属的群已经不在了，交不回去：结果直接告诉用户。");
          const owner = store.assistant(host.ownerId);
          if (!owner) return fail(`「${missingAssistantName(host.ownerId)}」已经不在了，交不回去：结果直接告诉用户。`);
          const formatted = formatReportNote(live.name, reportText, files);
          runtime.groups.note(host.id, assistantId, formatted.text, "info", formatted.detail, live.id, files);
          const eventText = `话题「${live.name}」（${live.id}）交回：${reportText}\n话题里看不到综合说的话：要它接着做什么，或者要别的话题配合，用 open_topic 填 topic 转过去。`;
          void runtime.groups
            .deliverEvent(host.id, host.ownerId, eventText, "", { workDone: true, ...externalFlag, ...(files.length ? { files } : {}) })
            .catch((error) => console.error("话题交回综合的事件没送到：", error));
          return ok("已交回综合。");
        }

        if (isAssistantTopic) {
          const liveTopic = store.assistantTopic(assistantId, topicId!);
          if (!liveTopic) return fail("这个话题已经不在了，交不回去：结果直接告诉用户。");
          const formatted = formatReportNote(liveTopic.name, reportText, files);
          await router.addItem(assistantId, {
            kind: "note",
            icon: "info",
            text: formatted.text,
            ...(formatted.detail ? { detail: formatted.detail } : {}),
            targetTopicId: liveTopic.id,
            ...(files.length ? { files } : {}),
          });
          const eventText = `话题「${liveTopic.name}」（${liveTopic.id}）交回：${reportText}\n话题里看不到主对话说的话：要它接着做什么，或者要别的话题配合，用 open_topic 填 topic 转过去。`;
          void router
            .event(assistantId, eventText, { workDone: true, ...externalFlag, ...(files.length ? { files } : {}) })
            .catch((error) => console.error("助手话题交回主对话的事件没送到：", error));
          return ok("已交回主对话。");
        }

        // 只有这一轮就在办转来的事，结果才会自动回去；用户另起的一轮里要它带话，照样交过去
        const working = store.delegation(router.currentDelegation(assistantId) ?? "");
        if (working) return ok(`你在办「${missingAssistantName(working.from)}」转来的事，这一轮说完，结果会自动回到它那里，不用另外交回。`);
        const latest = store
          .delegations()
          .filter((record) => record.to === assistantId && !record.toTopicId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (!latest) return fail("这里没有别的助手转来的事，没有可以交回的地方：结果直接告诉用户。");
        const selfName = assistant().name;
        const formatted = formatReportNote(selfName, reportText, files);
        if (latest.fromGroupId) {
          const targetGroup = store.group(latest.fromGroupId);
          if (!targetGroup) return fail("原来的群已经不在了，交不回去：结果直接告诉用户。");
          const recipient = targetGroup.members.includes(latest.from) ? latest.from : targetGroup.ownerId;
          const host = targetGroup.parentId ? store.group(targetGroup.parentId) : targetGroup;
          const groupLabel = host?.name ?? targetGroup.name;
          if (targetGroup.parentId && targetGroup.closedAt) {
            runtime.groups.reopenForResult(
              targetGroup.id,
              t("「{name}」交回了进展，话题已重新打开", { name: selfName }),
            );
          }
          runtime.groups.note(targetGroup.id, recipient, formatted.text, "info", formatted.detail, undefined, files);
          const eventText = `「${selfName}」交回（之前转给它的「${shortDelegation(latest.text)}」）：${reportText}\n要它接着做什么，用 message_assistant 再转给它。`;
          void runtime.groups
            .deliverEvent(targetGroup.id, recipient, eventText, "", {
              workDone: true,
              ...externalFlag,
              ...(files.length ? { files } : {}),
            })
            .catch((error) => console.error("单聊交回群转交方的事件没送到：", error));
          return ok(`已交回群「${groupLabel}」。`);
        }
        const target = store.assistant(latest.from);
        if (!target) return fail(`「${missingAssistantName(latest.from)}」已经不在了，交不回去：结果直接告诉用户。`);
        const targetPlace = latest.fromTopicId ? { topicId: latest.fromTopicId } : undefined;
        if (targetPlace?.topicId) {
          await router.reopenForEvent(
            target.id,
            targetPlace,
            t("「{name}」交回了进展，话题已重新打开", { name: selfName }),
          );
        }
        await router.addItem(
          target.id,
          {
            kind: "note",
            icon: "info",
            text: formatted.text,
            ...(formatted.detail ? { detail: formatted.detail } : {}),
            ...(files.length ? { files } : {}),
          },
          targetPlace,
        );
        const eventText = `「${selfName}」交回（你之前转给它的「${shortDelegation(latest.text)}」）：${reportText}\n要它接着做什么，用 message_assistant 再转给它。`;
        void router
          .event(target.id, eventText, { workDone: true, ...externalFlag, ...(files.length ? { files } : {}) }, targetPlace)
          .catch((error) => console.error("单聊交回转交方的事件没送到：", error));
        return ok(`已交回「${target.name}」。`);
      },
    });
  }

  tools.push(updateTodosTool(runtime, { assistantId, ...(place ? { place } : {}) }), findKnowledgeTool(runtime), searchKnowledgeTool(runtime, assistantId), ...searchTools(runtime.home, () => runtime.settings.settings.search, () => runtime.settings.settings.providers, () => runtime.settings.settings.general));
  return tools;
}

export type { Routine };
