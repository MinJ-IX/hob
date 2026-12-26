// 渠道绑定规则（设计稿第四节）：
// - 双向唯一：一个节点最多绑一条线路，一条线路最多绑一个节点
// - 上级锁住：助手或群绑了线路，其下话题跟随上级，不能单独绑
// - 群 / 多话题助手接管：下级话题已单独绑线路时，不带 takeover 回 409 列出将被接管的话题；带 takeover 解绑那些话题并接管
// - 归档解绑：归档助手或群时自动解绑（含下级话题的线路）
// - 只有多话题助手和群能带话题；单会话助手和话题本身没有下级
import { t } from "../../../shared/i18n.ts";
import type {
  AssistantTopic,
  ChannelSummaryBadge,
  ChannelTakeoverTopic,
  Group,
} from "../../../shared/types.ts";
import {
  lockedBy,
  nodeKey,
  resolveChannel,
  sameNode,
  type OwnerNode,
  type OwnershipStore,
} from "../ownership.ts";
import type { ChannelLine, ChannelStore } from "./store.ts";

export interface BindingHostStore extends OwnershipStore {
  assistantTopics(aid: string): AssistantTopic[];
  groups(): Group[];
}

export type BindChannelResult =
  | {
      ok: true;
      line: ChannelLine;
      previousNode?: OwnerNode;
      takenOver: ChannelTakeoverTopic[];
      affectedNodes: OwnerNode[];
    }
  | {
      ok: false;
      status: 400 | 404 | 409;
      error: string;
      takeover?: ChannelTakeoverTopic[];
    };

/** 构造带渠道查找的 OwnershipStore（供 resolveChannel / lockedBy(..., "channel") 使用）。 */
export function createChannelOwnershipStore(
  store: OwnershipStore,
  channelStore: ChannelStore,
  options?: { ignoreLineId?: string },
): OwnershipStore {
  return {
    assistant: (id) => store.assistant(id),
    assistantTopic: (aid, tid) => store.assistantTopic(aid, tid),
    group: (id) => store.group(id),
    channelLineId: (node) => {
      const id = channelStore.lineByNode(node)?.id;
      if (id && options?.ignoreLineId && id === options.ignoreLineId) return undefined;
      return id;
    },
  };
}

/** 只有多话题助手和群能带话题；单会话助手、话题本身没有下级。 */
export function supportsTopics(node: OwnerNode, store: OwnershipStore): boolean {
  switch (node.kind) {
    case "assistant":
      return Boolean(store.assistant(node.assistantId)?.topics);
    case "group": {
      const group = store.group(node.groupId);
      return Boolean(group && !group.parentId);
    }
    case "assistantTopic":
    case "groupTopic":
      return false;
  }
}

export function nodeTitle(node: OwnerNode, store: OwnershipStore): string {
  switch (node.kind) {
    case "assistant":
      return store.assistant(node.assistantId)?.name ?? node.assistantId;
    case "assistantTopic": {
      const assistant = store.assistant(node.assistantId);
      const topic = store.assistantTopic(node.assistantId, node.topicId);
      if (assistant && topic) return `${assistant.name} · ${topic.name}`;
      return topic?.name ?? node.topicId;
    }
    case "group":
      return store.group(node.groupId)?.name ?? node.groupId;
    case "groupTopic":
      return store.group(node.topicId)?.name ?? node.topicId;
  }
}

export function validateOwnerNode(
  node: OwnerNode,
  store: OwnershipStore,
): { ok: true } | { ok: false; status: 400 | 404; error: string } {
  switch (node.kind) {
    case "assistant":
      return store.assistant(node.assistantId)
        ? { ok: true }
        : { ok: false, status: 404, error: t("助手不存在：{id}", { id: node.assistantId }) };
    case "assistantTopic": {
      if (!store.assistant(node.assistantId)) {
        return { ok: false, status: 404, error: t("助手不存在：{id}", { id: node.assistantId }) };
      }
      return store.assistantTopic(node.assistantId, node.topicId)
        ? { ok: true }
        : { ok: false, status: 404, error: t("话题不存在：{id}", { id: node.topicId }) };
    }
    case "group": {
      const group = store.group(node.groupId);
      if (!group) return { ok: false, status: 404, error: t("群不存在：{id}", { id: node.groupId }) };
      if (group.parentId) return { ok: false, status: 400, error: t("该对话是群内话题，不是群。") };
      return { ok: true };
    }
    case "groupTopic": {
      const topic = store.group(node.topicId);
      if (!topic) return { ok: false, status: 404, error: t("话题不存在：{id}", { id: node.topicId }) };
      if (!topic.parentId) return { ok: false, status: 400, error: t("该对话是群，不是群内话题。") };
      return { ok: true };
    }
  }
}

export function childTopicNodes(node: OwnerNode, store: BindingHostStore): OwnerNode[] {
  if (node.kind === "assistant") {
    return store
      .assistantTopics(node.assistantId)
      .map((topic) => ({ kind: "assistantTopic" as const, assistantId: node.assistantId, topicId: topic.id }));
  }
  if (node.kind === "group") {
    return store
      .groups()
      .filter((group) => group.parentId === node.groupId)
      .map((topic) => ({ kind: "groupTopic" as const, topicId: topic.id }));
  }
  return [];
}

/** 查绑定到某个群或助手时，会被接管的下级话题（已单独绑定其他线路的话题）。 */
export function findTakeoverTopics(
  node: OwnerNode,
  lineId: string,
  store: BindingHostStore,
  channelStore: ChannelStore,
): ChannelTakeoverTopic[] {
  if (node.kind !== "group" && node.kind !== "assistant") return [];
  const list: ChannelTakeoverTopic[] = [];
  for (const other of channelStore.lines()) {
    if (other.id === lineId || !other.node) continue;
    if (node.kind === "group" && other.node.kind === "groupTopic") {
      const topic = store.group(other.node.topicId);
      if (topic && topic.parentId === node.groupId) {
        list.push({
          node: other.node,
          topicId: topic.id,
          name: topic.name,
          lineId: other.id,
          platform: other.platform,
          ...(other.botName ? { botName: other.botName } : {}),
        });
      }
    } else if (node.kind === "assistant" && other.node.kind === "assistantTopic") {
      if (other.node.assistantId === node.assistantId) {
        const topic = store.assistantTopic(node.assistantId, other.node.topicId);
        list.push({
          node: other.node,
          topicId: other.node.topicId,
          name: topic?.name ?? other.node.topicId,
          lineId: other.id,
          platform: other.platform,
          ...(other.botName ? { botName: other.botName } : {}),
        });
      }
    }
  }
  return list;
}

function dedupeNodes(nodes: readonly OwnerNode[]): OwnerNode[] {
  const seen = new Set<string>();
  const out: OwnerNode[] = [];
  for (const node of nodes) {
    const key = nodeKey(node);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(node);
  }
  return out;
}

/** 能不能把线路接到这个对话上：能就没有返回值。lineId 是要接的那条，还没建就不填。带 takeover 的失败可以接管下级话题后再接。 */
export function bindProblem(params: {
  lineId?: string;
  node: OwnerNode;
  store: BindingHostStore;
  channelStore: ChannelStore;
}): Extract<BindChannelResult, { ok: false }> | undefined {
  const { lineId = "", node, store, channelStore } = params;
  const valid = validateOwnerNode(node, store);
  if (!valid.ok) return valid;
  if (sameNode(channelStore.line(lineId)?.node, node)) return undefined;

  // 一个节点最多绑一条线路
  const existingOnNode = channelStore.lineByNode(node);
  if (existingOnNode && existingOnNode.id !== lineId) {
    return {
      ok: false,
      status: 409,
      error: t("「{name}」已连接其他线路，请先解除连接。", { name: nodeTitle(node, store) }),
    };
  }

  // 上级绑了线路，话题不能单独绑（忽略当前线路自身原先绑在上级的情况，允许把同一条线路从上级改绑到下级）
  const ownershipStore = createChannelOwnershipStore(store, channelStore, { ignoreLineId: lineId });
  const locker = lockedBy(node, "channel", ownershipStore);
  if (locker) {
    return {
      ok: false,
      status: 409,
      error: t("该话题跟随「{name}」，不能单独连接线路。", { name: nodeTitle(locker, store) }),
    };
  }

  // 绑群或多话题助手时，检查是否有下级话题单独绑着其他线路
  const takenOver = findTakeoverTopics(node, lineId, store, channelStore);
  if (takenOver.length > 0) {
    return {
      ok: false,
      status: 409,
      error: t("{n} 个下级话题已单独连接线路，确认后将改为跟随。", { n: takenOver.length }),
      takeover: takenOver,
    };
  }
  return undefined;
}

/**
 * 绑定或解绑线路（node === null 表示解绑）。
 * 规则：双向唯一、上级锁住下级、绑上级时下级已绑线路则需 takeover=true 才接管。
 */
export function bindChannelLine(params: {
  lineId: string;
  node: OwnerNode | null;
  takeover?: boolean;
  store: BindingHostStore;
  channelStore: ChannelStore;
}): BindChannelResult {
  const { lineId, node, takeover, store, channelStore } = params;
  const line = channelStore.line(lineId);
  if (!line) return { ok: false, status: 404, error: t("线路不存在。") };

  const previousNode = line.node;

  if (node === null) {
    if (!previousNode) {
      return { ok: true, line, takenOver: [], affectedNodes: [] };
    }
    const next: ChannelLine = { ...line };
    delete next.node;
    channelStore.saveLine(next);
    const affectedNodes = dedupeNodes([previousNode, ...childTopicNodes(previousNode, store)]);
    return { ok: true, line: next, previousNode, takenOver: [], affectedNodes };
  }

  const problem = bindProblem({ lineId, node, store, channelStore });
  if (problem && !(takeover && problem.takeover)) return problem;

  if (sameNode(previousNode, node)) {
    return { ok: true, line, previousNode, takenOver: [], affectedNodes: [] };
  }

  const takenOver = findTakeoverTopics(node, lineId, store, channelStore);

  // 接管：解绑下级话题的原线路
  for (const item of takenOver) {
    const other = channelStore.line(item.lineId);
    if (!other) continue;
    const updated: ChannelLine = { ...other };
    delete updated.node;
    channelStore.saveLine(updated);
  }

  const next: ChannelLine = { ...line, node };
  channelStore.saveLine(next);

  const affected: OwnerNode[] = [node, ...childTopicNodes(node, store)];
  if (previousNode) affected.push(previousNode, ...childTopicNodes(previousNode, store));
  for (const item of takenOver) affected.push(item.node);

  return {
    ok: true,
    line: next,
    ...(previousNode ? { previousNode } : {}),
    takenOver,
    affectedNodes: dedupeNodes(affected),
  };
}

/** 归档助手时解绑该助手及其所有话题上的线路。 */
export function unbindArchivedAssistant(assistantId: string, channelStore: ChannelStore): ChannelLine[] {
  const unbound: ChannelLine[] = [];
  for (const line of channelStore.lines()) {
    const node = line.node;
    if (!node) continue;
    if (
      (node.kind === "assistant" && node.assistantId === assistantId) ||
      (node.kind === "assistantTopic" && node.assistantId === assistantId)
    ) {
      const next: ChannelLine = { ...line };
      delete next.node;
      channelStore.saveLine(next);
      unbound.push(next);
    }
  }
  return unbound;
}

/** 归档群时解绑该群及其所有话题上的线路。 */
export function unbindArchivedGroup(
  groupId: string,
  topicIds: readonly string[],
  channelStore: ChannelStore,
): ChannelLine[] {
  const topicSet = new Set(topicIds);
  const unbound: ChannelLine[] = [];
  for (const line of channelStore.lines()) {
    const node = line.node;
    if (!node) continue;
    if (
      (node.kind === "group" && node.groupId === groupId) ||
      (node.kind === "groupTopic" && topicSet.has(node.topicId))
    ) {
      const next: ChannelLine = { ...line };
      delete next.node;
      channelStore.saveLine(next);
      unbound.push(next);
    }
  }
  return unbound;
}

/** 解析节点在摘要上要显示的 channel 标记（自己绑了无 follow，跟随上级带 follow: true）。 */
export function channelBadgeForNode(
  node: OwnerNode,
  store: OwnershipStore,
  channelStore: ChannelStore,
): ChannelSummaryBadge | undefined {
  const ownershipStore = createChannelOwnershipStore(store, channelStore);
  const resolved = resolveChannel(node, ownershipStore);
  if (!resolved.value) return undefined;
  const line = channelStore.line(resolved.value);
  if (!line) return undefined;
  const follow =
    resolved.source !== "global" &&
    resolved.source !== "default" &&
    !sameNode(resolved.source, node);
  return {
    platform: line.platform,
    lineId: line.id,
    ...(follow ? { follow: true } : {}),
  };
}
