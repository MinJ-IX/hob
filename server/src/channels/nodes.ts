// 渠道要对一个对话做的事：发消息、停下、改名、关闭、换模型……四种对话在 Hob 里各有各的入口，在这里合成一套。
import { replyPlainText } from "simple-intelligent-ui";
import { t } from "../../../shared/i18n.ts";
import type { AppSummary, Delegation, Group, Item, Job, ModelPick, ModelSettings, Place, SendMessageBody, ThinkingLevel } from "../../../shared/types.ts";
import { updateAssistant } from "../actions.ts";
import { assistantFilesDir } from "../config.ts";
import { assistantTopicModelPick, fitThinking, groupDefaultModelPick, nameOf, thinkingLevelsOf, usableRefs } from "../models.ts";
import { groupNodeOf, nodeOf, sameNode, type OwnerNode } from "../ownership.ts";
import { openUrl } from "../push.ts";
import { plainText } from "../../../shared/plain-text.ts";
import type { HobRuntime } from "../runtime.ts";
import { short } from "./card-chat.ts";

export type TopicNode = Extract<OwnerNode, { kind: "assistantTopic" | "groupTopic" }>;

/** 群和群话题在 Hob 里用同一个 id 找。 */
export const groupIdOf = (node: OwnerNode): string | undefined => (node.kind === "group" ? node.groupId : node.kind === "groupTopic" ? node.topicId : undefined);
export const isTopic = (node: OwnerNode): node is TopicNode => node.kind === "assistantTopic" || node.kind === "groupTopic";

export const placeOf = (node: Extract<OwnerNode, { assistantId: string }>): Place => (node.kind === "assistantTopic" ? { topicId: node.topicId } : {});

/** 这个对话在 Hob 里的地址，接在 Hob 自己的网址后面。 */
export const nodePath = (node: OwnerNode): string => ("assistantId" in node ? openUrl(node.assistantId, placeOf(node)) : openUrl("", { groupId: groupIdOf(node)! }));

/** 对话现在叫什么、关了没有；已经不在了返回 undefined。 */
export function nodeState(runtime: HobRuntime, node: OwnerNode): { name: string; closed: boolean } | undefined {
  const { store } = runtime;
  const found = node.kind === "assistant" ? store.assistant(node.assistantId)
    : node.kind === "assistantTopic" ? store.assistant(node.assistantId) && store.assistantTopic(node.assistantId, node.topicId)
    : store.group(groupIdOf(node)!);
  if (!found || ("parentId" in found && Boolean(found.parentId)) !== (node.kind === "groupTopic")) return undefined;
  return { name: found.name, closed: Boolean("closedAt" in found && found.closedAt) };
}

export function childTopics(runtime: HobRuntime, node: OwnerNode): TopicNode[] {
  if (node.kind === "assistant") return runtime.store.assistantTopics(node.assistantId).map((topic) => ({ kind: "assistantTopic", assistantId: node.assistantId, topicId: topic.id }));
  if (node.kind === "group") return runtime.store.groups().filter((group) => group.parentId === node.groupId).map((topic) => ({ kind: "groupTopic", topicId: topic.id }));
  return [];
}

export function publishNode(runtime: HobRuntime, node: OwnerNode): void {
  if (node.kind === "assistantTopic") return runtime.assistantTopics.publish(node.assistantId, node.topicId);
  if (node.kind !== "assistant") return runtime.groups.publish(groupIdOf(node)!);
  const assistant = runtime.store.assistant(node.assistantId);
  if (assistant) runtime.bus.emit({ type: "assistant", assistant: runtime.router.summary(assistant) });
}

export const sendToNode = (runtime: HobRuntime, node: OwnerNode, body: SendMessageBody): Promise<Item> =>
  "assistantId" in node ? runtime.router.send(node.assistantId, body, placeOf(node)) : runtime.groups.send(groupIdOf(node)!, body);

export const markVia = (runtime: HobRuntime, node: OwnerNode, itemId: string, via: string): void => {
  if ("assistantId" in node) runtime.router.markItemVia(node.assistantId, itemId, via, placeOf(node));
  else runtime.groups.markItemVia(groupIdOf(node)!, itemId, via);
};

/** 收到的附件放哪。 */
export const uploadsDir = (runtime: HobRuntime, node: OwnerNode): string =>
  "assistantId" in node ? assistantFilesDir(runtime.home, node.assistantId, "uploads") : runtime.store.groupFiles(groupIdOf(node)!, "uploads");

/** 最近一条说完的回复；刚建好的话题串里先放它。 */
export function lastReply(runtime: HobRuntime, node: OwnerNode): { item: Item; speaker?: string } | undefined {
  const { items } = "assistantId" in node ? runtime.router.items(node.assistantId, { limit: 50 }, placeOf(node)) : runtime.groups.items(groupIdOf(node)!, { limit: 50 });
  const item = items.findLast((entry) => entry.kind === "assistant" && !entry.streaming && !entry.holdCards?.length && replyPlainText(entry.text).trim());
  return item && { item, ...("speaker" in item ? { speaker: item.speaker as string } : {}) };
}

export const isBusy = (runtime: HobRuntime, node: OwnerNode): boolean =>
  "assistantId" in node ? runtime.router.isBusy(node.assistantId, placeOf(node)) : runtime.router.busyMembers(groupIdOf(node)!).length > 0;

export const stopNode = (runtime: HobRuntime, node: OwnerNode): Promise<void> =>
  "assistantId" in node ? runtime.router.stop(node.assistantId, placeOf(node)) : runtime.groups.stop(groupIdOf(node)!);

export async function renameTopic(runtime: HobRuntime, node: TopicNode, title: string): Promise<void> {
  if (node.kind === "assistantTopic") runtime.assistantTopics.rename(node.assistantId, node.topicId, title);
  else runtime.groups.update(node.topicId, { name: title });
}

export async function closeTopic(runtime: HobRuntime, node: TopicNode, note?: string): Promise<void> {
  if (node.kind === "assistantTopic") await runtime.assistantTopics.close(node.assistantId, node.topicId, note);
  else runtime.groups.closeByUser(node.topicId, note);
}

export async function reopenTopic(runtime: HobRuntime, node: TopicNode): Promise<void> {
  if (node.kind === "assistantTopic") runtime.assistantTopics.reopen(node.assistantId, node.topicId);
  else runtime.groups.reopen(node.topicId);
}

/** 开一个话题。给了 first 就把它当第一条消息发进去；ready 在发之前、话题刚建好时叫一声。 */
export async function createTopic(runtime: HobRuntime, parent: OwnerNode, title: string | undefined, ready: (topic: TopicNode) => void, first?: SendMessageBody): Promise<Item | undefined> {
  if (parent.kind === "assistant") {
    const topicOf = (topicId: string): TopicNode => ({ kind: "assistantTopic", assistantId: parent.assistantId, topicId });
    const { topic, item } = await runtime.assistantTopics.create(parent.assistantId, { ...(title ? { title } : {}), ...first, ...(first ? { beforeSend: (id: string) => ready(topicOf(id)) } : {}) });
    if (!first) ready(topicOf(topic.id));
    return item;
  }
  const topic: TopicNode = { kind: "groupTopic", topicId: runtime.groups.createTopic(groupIdOf(parent)!, title ?? topicTitle(first?.text ?? ""), "user").id };
  ready(topic);
  return first && sendToNode(runtime, topic, first);
}

/** 群话题要有名字：没起名的取第一条消息开头。 */
const topicTitle = (text: string): string => short(plainText(text.split("\n").find((row) => row.trim()) ?? "").trim(), 20) || t("新话题");

export const nodeJobs = (runtime: HobRuntime, node: OwnerNode): Job[] =>
  runtime.store.jobs().filter((job) => ["queued", "running", "waiting"].includes(job.status) && sameNode(nodeOf(job.assistantId, job, runtime.store), node));

/** 转交是从哪个对话交出来的。 */
export const delegationNode = (runtime: HobRuntime, { from, fromGroupId, fromTopicId }: Delegation): OwnerNode =>
  nodeOf(from, { ...(fromGroupId ? { groupId: fromGroupId } : {}), ...(fromTopicId ? { topicId: fromTopicId } : {}) }, runtime.store);

const nodeDelegations = (runtime: HobRuntime, node: OwnerNode): Delegation[] =>
  runtime.store.delegations().filter((delegation) => ["running", "waiting"].includes(delegation.status) && sameNode(delegationNode(runtime, delegation), node));

/** 交给群的一件事（群话题）是从哪个对话交出来的；结论送回去了就没有。 */
export const handoverNode = ({ handover }: Group): OwnerNode | undefined =>
  handover && !handover.result ? nodeOf(handover.by, handover.fromTopicId ? { topicId: handover.fromTopicId } : {}) : undefined;

const nodeHandovers = (runtime: HobRuntime, node: OwnerNode): Group[] =>
  runtime.store.groups().filter((group) => { const from = !group.closedAt && handoverNode(group); return Boolean(from) && sameNode(from as OwnerNode, node); });

/** 这个对话里还在进行的，写成 job:t-12ab 这样（见 progress.ts）。 */
export const runningIds = (runtime: HobRuntime, node: OwnerNode): string[] => [
  ...nodeJobs(runtime, node).map(({ id }) => `job:${id}`),
  ...nodeDelegations(runtime, node).map(({ id }) => `delegation:${id}`),
  ...nodeHandovers(runtime, node).map(({ id }) => `topic:${id}`),
  ...nodeApps(runtime, node).map(({ id }) => `app:${id}`),
];

const nodeApps = (runtime: HobRuntime, node: OwnerNode): Pick<AppSummary, "id" | "name">[] =>
  runtime.apps.list().filter((app) => (app.running || app.status === "running") && sameNode(nodeOf(app.assistantId, app.place, runtime.store), node));

export interface NodeModels {
  current?: { ref: string; name: string; thinking: ThinkingLevel };
  /** 现在这个是跟着谁的：自己设的，还是上级、全局的 */
  source: string;
  own: boolean;
  options: { ref: string; name: string; levels: ThinkingLevel[]; thinking: ThinkingLevel }[];
}

/** 模型清单要先读好（await runtime.models.get()）。 */
export function nodeModels(runtime: HobRuntime, node: OwnerNode): NodeModels | undefined {
  const { store, models: catalog } = runtime, settings: ModelSettings = runtime.settings.settings.models;
  const build = (refs: readonly string[], pick: ModelPick | undefined, source: string, own: boolean): NodeModels => ({
    ...(pick?.ref ? { current: { ref: pick.ref, name: nameOf(pick.ref, catalog), thinking: pick.thinking } } : {}),
    source, own,
    options: refs.map((ref) => {
      const levels = thinkingLevelsOf(catalog.find(ref));
      return { ref, name: nameOf(ref, catalog), levels, thinking: fitThinking(levels, settings.roster.find((entry) => entry.ref === ref)?.thinking ?? "off") };
    }),
  });
  if ("assistantId" in node) {
    const assistant = store.assistant(node.assistantId), topic = node.kind === "assistantTopic" ? store.assistantTopic(node.assistantId, node.topicId) : undefined;
    if (!assistant || (node.kind === "assistantTopic" && !topic)) return undefined;
    const { pick, source } = assistantTopicModelPick(assistant, topic, catalog, settings, "conversation");
    return build(usableRefs(settings, assistant, catalog), pick, source === "global" ? t("跟随全局") : source === "topic" ? t("本话题的设置") : topic ? t("跟随「{name}」", { name: assistant.name }) : t("本助手的设置"), source === (topic ? "topic" : "assistant"));
  }
  const group = store.group(groupIdOf(node)!);
  if (!group) return undefined;
  const parent = group.parentId ? store.group(group.parentId) : undefined;
  const resolved = groupDefaultModelPick(parent ?? group, parent ? group.overrides ?? {} : undefined, catalog, settings), { source } = resolved;
  return build(settings.roster.map((entry) => entry.ref).filter((ref) => catalog.find(ref)), resolved.source === "eachMember" ? undefined : resolved.pick, source === "eachMember" ? t("各成员使用各自的模型") : source === "topic" ? t("本话题的设置") : parent ? t("跟随「{name}」", { name: parent.name }) : t("本群的设置"), source === (parent ? "topic" : "group"));
}

/** 换模型；pick 为 null 是改回跟随上级。返回没成功的原因。 */
export async function setNodeModel(runtime: HobRuntime, node: OwnerNode, pick: ModelPick | null): Promise<string | undefined> {
  try {
    if (node.kind === "assistantTopic") { await runtime.assistantTopics.updateConfig(node.assistantId, node.topicId, { models: { conversation: pick } }); return undefined; }
    if (node.kind !== "assistant") { await runtime.groups.updateModels(groupIdOf(node)!, { default: pick }); return undefined; }
    const { conversation: _old, ...rest } = runtime.store.assistant(node.assistantId)?.models ?? {};
    const roster = new Set(runtime.settings.settings.models.roster.map((entry) => entry.ref));
    // 名单里已经没有的旧选择一起去掉，不然整份保存会被拒绝
    const { work, allowed } = rest;
    const result = await updateAssistant(runtime, node.assistantId, { models: { ...(pick ? { conversation: pick } : {}), ...(work && roster.has(work.ref) ? { work } : {}), ...(allowed ? { allowed: allowed.filter((ref) => roster.has(ref)) } : {}) } });
    return problem(result);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 接口层的返回 → 没成功的原因。 */
export const problem = ({ status, body }: { status: number; body: unknown }): string | undefined =>
  status < 400 ? undefined : String((body as { error?: unknown } | undefined)?.error ?? status);

/** 推送的目标标识（shared/push-target.ts 的写法）→ 哪个对话。 */
export function nodeOfTarget(runtime: HobRuntime, target: string): OwnerNode | undefined {
  const [, kind, id = "", topicId] = /^(group|assistant):([^@]+)(?:@(.+))?$/.exec(target) ?? [];
  if (kind === "assistant") return nodeOf(id, topicId ? { topicId } : undefined);
  const group = kind && runtime.store.group(id);
  return group ? groupNodeOf(group) : undefined;
}

/** 还能用的上下文占了多少；这个会话没打开就没有。群里看群主的，没有就看第一个有的成员。 */
export function contextUsage(runtime: HobRuntime, node: OwnerNode): { tokens: number; contextWindow: number; percent: number } | undefined {
  if ("assistantId" in node) return runtime.router.contextUsage(node.assistantId, placeOf(node));
  const group = runtime.store.group(groupIdOf(node)!);
  for (const id of group ? new Set([group.ownerId, ...group.members]) : []) {
    const usage = runtime.router.contextUsage(id, { groupId: group!.id });
    if (usage) return usage;
  }
  return undefined;
}
