// 渠道界面共用的：一条线路叫什么、现在什么状态、能和谁聊、一个对话现在走哪条线路。
import { t } from "../../shared/i18n.ts";
import type { AssistantSummary, AssistantTopicSummary, ChannelLineView, ChannelPlatformView, ChannelsView, GroupSummary, OwnerNodeRef } from "../../shared/types.ts";

export interface ChannelNodes {
  assistants: readonly AssistantSummary[];
  assistantTopics?: readonly AssistantTopicSummary[];
  groups: readonly GroupSummary[];
}

export const nodeKey = (node: OwnerNodeRef): string =>
  node.kind === "assistant" ? `assistant:${node.assistantId}`
  : node.kind === "assistantTopic" ? `assistantTopic:${node.assistantId}:${node.topicId}`
  : node.kind === "group" ? `group:${node.groupId}`
  : `groupTopic:${node.topicId}`;

export const platformName = (id: string, platforms: readonly ChannelPlatformView[] = []): string => platforms.find((item) => item.id === id)?.name ?? id;

export const lineName = (line: Pick<ChannelLineView, "platform" | "botName" | "name">, platforms?: readonly ChannelPlatformView[]): string => line.name || line.botName || platformName(line.platform, platforms);

export const lineStatus = (state: ChannelLineView["status"]["state"]): string =>
  ({ online: t("在线"), connecting: t("连接中"), error: t("出错"), disabled: t("已停用") })[state];

/** 上级对话：话题跟着它走。 */
function parentOf(node: OwnerNodeRef, { groups }: ChannelNodes): OwnerNodeRef | undefined {
  if (node.kind === "assistantTopic") return { kind: "assistant", assistantId: node.assistantId };
  const groupId = node.kind === "groupTopic" ? groups.find((item) => item.id === node.topicId)?.parentId : undefined;
  return groupId ? { kind: "group", groupId } : undefined;
}

/** 对话自己的名字；full 时话题前面带上级的名字。 */
export function nodeName(node: OwnerNodeRef, nodes: ChannelNodes, full = false): string {
  const own = node.kind === "assistant" ? nodes.assistants.find((item) => item.id === node.assistantId)?.name ?? node.assistantId
    : node.kind === "assistantTopic" ? nodes.assistantTopics?.find((item) => item.assistantId === node.assistantId && item.id === node.topicId)?.name ?? node.topicId
    : nodes.groups.find((item) => item.id === (node.kind === "group" ? node.groupId : node.topicId))?.name ?? (node.kind === "group" ? node.groupId : node.topicId);
  const parent = full ? parentOf(node, nodes) : undefined;
  return parent ? `${nodeName(parent, nodes)} · ${own}` : own;
}

const lineOf = (node: OwnerNodeRef, lines: readonly ChannelLineView[]) => lines.find((line) => line.node && nodeKey(line.node) === nodeKey(node));

/** 一个对话现在走哪条线路：自己绑的，或者上级绑的（follows 是那个上级）。 */
export function lineOfNode(node: OwnerNodeRef, lines: readonly ChannelLineView[], nodes: ChannelNodes): { line?: ChannelLineView; follows?: OwnerNodeRef } {
  const parent = parentOf(node, nodes), above = parent && lineOf(parent, lines);
  return above ? { line: above, follows: parent } : { line: lineOf(node, lines) };
}

export interface ChannelTarget {
  value: string;
  label: string;
  meta?: string;
  disabled?: boolean;
  node: OwnerNodeRef | null;
}

/** 一条线路能和谁聊：所有助手、群和它们没关的话题；别的线路占了的、跟着上级走的选不了，并写明原因。 */
export function channelTargets(lineId: string, { lines, platforms }: Pick<ChannelsView, "lines" | "platforms">, nodes: ChannelNodes): ChannelTarget[] {
  const others = lines.filter((line) => line.id !== lineId);
  const target = (node: OwnerNodeRef, kind: string): ChannelTarget => {
    const { line, follows } = lineOfNode(node, others, nodes);
    return {
      node, value: nodeKey(node), label: nodeName(node, nodes, true), disabled: Boolean(line),
      meta: follows ? t("跟随「{name}」", { name: nodeName(follows, nodes) }) : line ? t("已连接 {line}", { line: lineName(line, platforms) }) : kind,
    };
  };
  return [
    { node: null, value: "", label: t("暂不选择") },
    ...nodes.assistants.flatMap(({ id, topics }) => [
      target({ kind: "assistant", assistantId: id }, t("助手")),
      ...(topics ? (nodes.assistantTopics ?? []).filter((topic) => topic.assistantId === id && !topic.closedAt).map((topic) => target({ kind: "assistantTopic", assistantId: id, topicId: topic.id }, t("话题"))) : []),
    ]),
    ...nodes.groups.filter((group) => !group.parentId).flatMap(({ id }) => [
      target({ kind: "group", groupId: id }, t("群")),
      ...nodes.groups.filter((topic) => topic.parentId === id && !topic.closedAt).map((topic) => target({ kind: "groupTopic", topicId: topic.id }, t("话题"))),
    ]),
  ];
}
