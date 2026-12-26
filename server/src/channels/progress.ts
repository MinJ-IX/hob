// 正在办的事在聊天里的样子。任务、转交、应用、新话题在网页上各是一张会变的卡，这里各是一条会变的消息，底下有能做的操作；
// 助手这一轮正在做什么，是回复的位置上先占着的几行字。
import { stripVTControlCharacters } from "node:util";
import { activityParts, fmtDuration, waitingText } from "../../../shared/activity-text.ts";
import { t } from "../../../shared/i18n.ts";
import { redactSensitiveText } from "../../../shared/redact.ts";
import type { AppSummary, Delegation, Item, Job, JobStatus, JobStep, RouterActivity, TodoItem } from "../../../shared/types.ts";
import { nodeKey, nodeOf, sameNode, type OwnerNode } from "../ownership.ts";
import type { HobRuntime } from "../runtime.ts";
import { readInside } from "../sandbox/workspace.ts";
import { readSecrets } from "../secrets.ts";
import { readTodos, sessionTodos } from "../todos.ts";
import { short } from "./card-chat.ts";
import type { ChannelLive, ChannelManager } from "./manager.ts";
import { closeTopic, delegationNode, groupIdOf, handoverNode, nodeJobs, nodePath, nodeState, placeOf, runningIds, stopNode, type TopicNode } from "./nodes.ts";
import type { ChannelBlock, ChannelButton } from "./types.ts";

const JOB_STATUS: Record<JobStatus, () => string> = {
  queued: () => t("排队中"), running: () => t("进行中"), waiting: () => t("等助手回复"), done: () => t("已完成"), stuck: () => t("受阻"), failed: () => t("失败"), stopped: () => t("已停止"),
};
const DELEGATION_STATUS: Record<Delegation["status"], () => string> = {
  running: () => t("进行中"), waiting: () => t("等你处理"), done: () => t("已完成"), stuck: () => t("受阻"), interrupted: () => t("已中断"), returned: () => t("已退回"), takenOver: () => t("已被你接手"),
};
const APP_STATUS: Record<AppSummary["status"], () => string> = { running: () => t("运行中"), stopped: () => t("已停止"), failed: () => t("出错") };

const facts = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(" · ");

/** 消息上记着它说的是哪件事，如 job:t-12ab；不是这几种就没有。 */
export function progressId(item: Item): string | undefined {
  switch (item.kind) {
    case "job": return `job:${item.jobId}`;
    case "delegation": return `delegation:${item.delegationId}`;
    case "app": return `app:${item.appId}`;
    case "topic": return `topic:${item.topicId}`;
    default: return undefined;
  }
}
export const isProgress = (id: string): boolean => /^(job|delegation|app|topic):/.test(id);

const active = ({ status }: Job): boolean => status === "queued" || status === "running" || status === "waiting";
const oneLine = (home: string, text: string, max = 100): string => short(forChat(home, text).trim().split("\n")[0]!, max);

/** 用了多久：还在做的写已用，做完的写用时。 */
const took = (from: string, now: number, ended?: number): string =>
  ended === undefined ? t("已用 {duration}", { duration: fmtDuration(now - Date.parse(from)) }) : t("用时 {duration}", { duration: fmtDuration(ended) });

/** 任务到哪了：状态、用时、做了几步。 */
function jobFacts(store: HobRuntime["store"], job: Job, now: number): string {
  const { reads, commands, edits } = job.stats, steps = reads + commands + edits;
  return facts(
    waitingText(job, (id) => store.job(id)?.title) ?? JOB_STATUS[job.status](),
    job.status === "running" ? took(job.startedAt ?? job.createdAt, now) : !active(job) && job.durationMs !== undefined && took("", now, job.durationMs),
    steps > 0 && t("{n} 次操作", { n: steps }),
  );
}

/** 命令和它的输出是原样抄的，要经过聊天平台的服务器：存着的密钥，和看着像令牌、密码、私钥的都盖住，网址只留域名。 */
export const forChat = (home: string, text: string): string => redactSensitiveText(text, Object.values(readSecrets(home)).filter((value) => value.length >= 8), true).replace(/\[REDACTED(_URL)?\]/g, "••••••");

/** 任务最近做的几步，最后一步是现在在做的。 */
function jobSteps(home: string, job: Job, count: number): string[] {
  const steps = job.status === "running" ? job.activity.slice(-count) : [];
  return steps.map((step, index) => {
    const [verb, text] = activityParts(step);
    return `${index === steps.length - 1 ? "▸" : "·"} ${short(forChat(home, step.verb === "说" ? text : `${verb} ${text}`).split("\n")[0]!, 100)}`;
  });
}

/** 一步的输出最后两行。推过来的只有开头 4 KB，更长的全文在任务目录里。 */
export function outputTail(home: string, { output = "", outputPath }: JobStep): string[] {
  let text = output;
  if (outputPath) try { text = readInside(home, outputPath).subarray(-16_384).toString(); } catch { return []; }
  return forChat(home, stripVTControlCharacters(text)).split(/[\r\n]+/).filter((row) => row.trim()).slice(-2).map((row) => short(row.trim(), 100));
}

/** 正在办的事隔多久改一次消息：刚开始勤一点，越久越稀，有的平台按次数算。没人在办就没有。 */
export function pace({ store, router }: HobRuntime, id: string, now: number): number | undefined {
  const [kind, ref = ""] = id.split(/:(.*)/s), job = kind === "job" ? store.job(ref) : undefined, delegation = kind === "delegation" ? store.delegation(ref) : undefined;
  const since = job?.status === "running" ? job.startedAt ?? job.createdAt
    : delegation?.status === "running" ? delegation.createdAt
    : kind === "topic" ? Object.values(router.groupActivity(ref)).map(({ startedAt }) => startedAt).sort()[0] : undefined;
  if (!since) return undefined;
  const age = now - Date.parse(since);
  return age < 60_000 ? 3000 : age < 600_000 ? 10_000 : 60_000;
}

const topicOf = (id: string, node: OwnerNode): TopicNode => (id.startsWith("tp-") && "assistantId" in node ? { kind: "assistantTopic", assistantId: node.assistantId, topicId: id } : { kind: "groupTopic", topicId: id });

/** 一件事现在的样子。 */
interface Progress {
  name: string;
  title: string;
  rows: (string | undefined | false)[];
  /** 一开始就定了的几行：交了什么、网址。改不了消息的平台只写这些 */
  fixed?: string[];
  going?: boolean;
  buttons?: { label: string; action: "stop" | "retry" | "go" }[];
  open?: { label: string; url: string };
}

const STOP = () => ({ label: t("停止"), action: "stop" as const });

/** brief：几件事列在一起，每件少写几行。 */
function describe(channels: ChannelManager, lineId: string, node: OwnerNode, id: string, brief = false): Progress | undefined {
  const { runtime } = channels, { store, home } = runtime, [kind, ref = ""] = id.split(/:(.*)/s), base = channels.baseUrl(), now = channels.now();
  const details = (path: string) => (base ? { open: { label: t("查看详情"), url: base + path } } : {});
  const jobRows = (job: Job, count: number) => [...jobSteps(home, job, count), ...(job.status === "running" && count > 1 ? channels.outbox.outputOf(job.id) : [])];
  switch (kind) {
    case "job": {
      const job = store.job(ref);
      if (!job) return undefined;
      const place = job.groupId ? `/#/group/${job.groupId}` : `/#/chat/${job.assistantId}${job.topicId ? `/topic/${job.topicId}` : ""}`;
      return {
        name: job.title, title: t("任务：{title}", { title: job.title }), going: active(job),
        rows: [jobFacts(store, job, now), ...jobRows(job, brief ? 1 : 3), !active(job) && job.statusReason && short(forChat(home, job.statusReason), 300)],
        ...(active(job) ? { buttons: [STOP()] } : {}), ...details(`${place}/job/${ref}`),
      };
    }
    case "delegation": {
      const delegation = store.delegation(ref);
      if (!delegation) return undefined;
      const { to, status, toTopicId } = delegation, name = store.assistant(to)?.name ?? to, place = toTopicId ? { topicId: toTopicId } : undefined;
      const turn = status === "running" ? runtime.router.delegationTurn(ref, to, place) : undefined;
      const jobs = delegation.jobIds.flatMap((jobId) => store.job(jobId) ?? []), open = jobs.filter(active);
      const asked = delegation.approvalIds?.some((approvalId) => store.approval(approvalId)?.status === "pending");
      // 中断的可以重新转交；已经又交过一次的不再给
      const again = status === "interrupted" && !store.delegations().some((other) => other.to === to && other.text === delegation.text && other.createdAt > delegation.createdAt);
      return {
        name, title: t("交给「{name}」", { name }), fixed: [oneLine(home, delegation.text)], going: status === "running" || status === "waiting",
        rows: [
          facts(
            // 它手上有别的事，还没轮到
            status === "running" && !turn && !delegation.turnFinished ? t("排队中") : DELEGATION_STATUS[status](),
            (status === "running" || delegation.endedAt) && took(delegation.createdAt, now, delegation.endedAt ? Date.parse(delegation.endedAt) - Date.parse(delegation.createdAt) : undefined),
            (turn?.activity?.step ?? 0) > 1 && t("第 {n} 步", { n: turn!.activity!.step! }),
          ),
          turn?.said && !brief && oneLine(home, turn.said),
          turn?.activity ? `▸ ${stepText(home, turn.activity)}` : undefined,
          ...jobs.flatMap((job) => [`${job.title}（${jobFacts(store, job, now)}）`, ...jobRows(job, brief || open.length > 1 ? 1 : 3)]),
          status === "returned" && delegation.reply && oneLine(home, delegation.reply, 300),
        ],
        buttons: turn || open.length || asked ? [STOP()] : again ? [{ label: t("重新转交"), action: "retry" }] : [],
        ...details(nodePath(nodeOf(to, place))),
      };
    }
    case "app": {
      const found = runtime.apps.get(ref), app = found && runtime.apps.summary(found);
      if (!app) return { name: "", title: t("应用已删除"), rows: [] };
      const url = app.status === "running" && !app.unavailable ? app.url : undefined;
      return {
        name: app.name, title: t("应用：{name}", { name: app.name }), rows: [APP_STATUS[app.status](), app.unavailable], ...(url ? { fixed: [url], open: { label: t("打开"), url } } : {}),
        ...(app.status === "running" ? { buttons: [STOP()] } : {}),
      };
    }
    case "topic": {
      const topic = topicOf(ref, node), state = nodeState(runtime, topic), group = topic.kind === "groupTopic" ? store.group(ref) : undefined;
      if (!state) return undefined;
      // 就在这条线路上的话题：切过去说话；有话题串的平台，那边已经开出一个串了
      if (channels.lineOf(topic)?.id === lineId) {
        if (channels.live(lineId)?.caps.threads) return undefined;
        const here = channels.store.current(lineId) === nodeKey(topic);
        return {
          name: state.name, title: t("新话题：{name}", { name: state.name }), rows: [state.closed ? t("该话题已关闭。") : here && t("当前话题")],
          ...(state.closed || here ? {} : { buttons: [{ label: t("切换到该话题"), action: "go" }] }),
        };
      }
      if (!group) return undefined;
      // 交给群的：看得到群里谁在做什么
      const doing = Object.entries(runtime.router.groupActivity(ref)), last = runtime.groups.summary(group).last, nameOf = (who: string) => store.assistant(who)?.name ?? who;
      const asked = store.pendingApprovals().some(({ groupId }) => groupId === ref), jobs = nodeJobs(runtime, topic);
      return {
        name: state.name, title: t("交给群「{name}」", { name: store.group(group.parentId!)?.name ?? "" }), fixed: [state.name], going: !state.closed,
        rows: [
          state.closed ? t("已关闭") : asked ? DELEGATION_STATUS.waiting() : DELEGATION_STATUS.running(),
          !brief && !state.closed && last?.speaker && last.speaker !== "user" && last.speaker !== "system" && `${t("{name}：", { name: nameOf(last.speaker) })}${oneLine(home, last.text)}`,
          ...doing.map(([who, activity]) => `▸ ${t("{name}：", { name: nameOf(who) })}${stepText(home, activity)}`),
          ...jobs.map((job) => `${job.title}（${jobFacts(store, job, now)}）`),
        ],
        ...(state.closed || !handoverNode(group) ? {} : { buttons: [STOP()] }), ...details(nodePath(topic)),
      };
    }
    default:
      return undefined;
  }
}

/** 聊天里的那条消息；不在了，或者这个平台上不用说的，没有。live：平台改得了发过的消息，之后会跟着变。 */
export function progressOf(channels: ChannelManager, { caps, line }: ChannelLive, node: OwnerNode, id: string, live: boolean): { blocks: ChannelBlock[]; buttons: ChannelButton[] } | undefined {
  const found = describe(channels, line.id, node, id);
  // 之后改不了：开始时说一声，结果由助手来说
  if (!found || (!live && found.going === false && !found.fixed)) return undefined;
  const { title, fixed = [], going, open, buttons = [] } = found, canPress = live && caps.buttons;
  const rows = [...fixed, ...(live ? found.rows : going ? [t("已开始。发送 /tasks 可查看进度或停止任务。")] : []), !canPress && buttons.some(({ action }) => action === "go") && t("发送 /topics 可切换话题。")];
  return {
    blocks: [{ type: "text", spans: [{ text: title, bold: true }, ...rows.flatMap((row) => (row ? [{ text: `\n${row}` }] : []))] }],
    buttons: [
      ...(open && (canPress || open.label !== t("打开")) ? [{ label: open.label, url: open.url }] : []),
      ...(canPress ? buttons : []).map(({ label, action }) => ({ label, token: `${id}.${action}`, ...(action === "stop" ? { style: "danger" as const } : {}) })),
    ],
  };
}

/** 这个对话里进行中的每件事，给 /tasks 用。 */
export const runningNow = (channels: ChannelManager, lineId: string, node: OwnerNode): { id: string; name: string; text: string; stoppable: boolean }[] =>
  runningIds(channels.runtime, node).flatMap((id) => {
    const found = describe(channels, lineId, node, id, true);
    return found ? [{ id, name: found.name, text: [`- **${found.title}**`, ...(id.startsWith("app:") ? [] : found.fixed ?? []), ...found.rows].filter(Boolean).join("\n  "), stoppable: Boolean(found.buttons?.some(({ action }) => action === "stop")) }] : [];
  });

/** 停掉这个对话里的一件事；已经不在进行了返回 false。 */
export async function stopRunning({ runtime }: ChannelManager, node: OwnerNode, id: string): Promise<boolean> {
  if (!runningIds(runtime, node).includes(id)) return false;
  const [kind, ref = ""] = id.split(/:(.*)/s), topic: TopicNode = { kind: "groupTopic", topicId: ref };
  if (kind === "job") await runtime.jobs.stop(ref);
  else if (kind === "delegation") return runtime.delegations.stop(ref);
  else if (kind === "app") runtime.apps.stop(runtime.apps.get(ref)!);
  else { await stopNode(runtime, topic); await closeTopic(runtime, topic); }
  return true;
}

/** 按了底下的按钮，返回要跟他说的一句。只动这个对话自己的。 */
export async function pressProgress(channels: ChannelManager, lineId: string, node: OwnerNode, token: string): Promise<string> {
  const { runtime, store } = channels, [, id = "", action] = /^(.+)\.(\w+)$/.exec(token) ?? [], ref = id.slice(id.indexOf(":") + 1);
  if (action === "go") {
    const topic = topicOf(ref, node), state = nodeState(runtime, topic);
    if (!state || state.closed || channels.lineOf(topic)?.id !== lineId) return t("该话题已关闭。");
    store.setCurrent(lineId, nodeKey(topic));
    return t("已切换到话题「{name}」。", { name: state.name });
  }
  if (action === "retry") {
    const delegation = runtime.store.delegation(ref);
    if (!delegation || !sameNode(delegationNode(runtime, delegation), node) || !describe(channels, lineId, node, id)?.buttons?.some((button) => button.action === "retry")) return t("此事已重新转交，或已不能重新转交。");
    await runtime.delegations.retry(delegation);
    return t("已重新转交。");
  }
  return await stopRunning(channels, node, id) ? t("已停止。") : t("该项已停止运行。");
}

/** 这个对话里的待办清单 */
export const nodeTodos = (runtime: HobRuntime, node: OwnerNode): TodoItem[] =>
  readTodos("assistantId" in node ? sessionTodos(runtime.home, node.assistantId, placeOf(node)) : sessionTodos(runtime.home, "", { groupId: groupIdOf(node)! }));

export const todoLines = (todos: readonly TodoItem[]): string[] => todos.map(({ status, text }) => `${{ todo: "☐", doing: "▸", done: "☑" }[status]} ${text}`);

/** 正在做的这一步。模型想的内容不给看，只说在思考。 */
const stepText = (home: string, { state, label }: RouterActivity): string => (state === "thinking" && label !== t("模型没有响应，正在重试") ? t("正在思考…") : oneLine(home, label, 120));

/** 助手这一轮在做什么。 */
export function workingLines(home: string, activity: RouterActivity, todos: readonly TodoItem[], now: number): string[] {
  const { step = 0, startedAt } = activity, more = facts(step > 1 && t("第 {n} 步", { n: step }), startedAt && now - Date.parse(startedAt) >= 10_000 && took(startedAt, now));
  return [stepText(home, activity), ...(more ? [more] : []), ...(todos.some(({ status }) => status !== "done") ? todoLines(todos) : [])];
}
