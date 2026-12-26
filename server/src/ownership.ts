// 归属树（领域对象）：统一表达「全局 → 助手 / 群 → 话题」的归属关系与配置继承。
//
// 节点（四种对话节点 + 树根 "global"）：
// - assistant（a:<aid>）：单会话助手的单聊，或多话题助手的主对话
// - assistantTopic（at:<aid>:<tid>）：助手话题，父节点是所属助手
// - group（g:<gid>）：群的综合
// - groupTopic（gt:<tid>）：群话题，父节点是所属群
//
// 属性分类（详见 docs/architecture.md「归属树」）：
// 1. 继承，可覆盖：自己设了用自己的，没设往上找，直到全局/默认（模型、群话题的回应方式）
// 2. 继承，上级定了就锁住：上级设了，下级只能跟随；上级没设，下级可自己设（工作目录、渠道）
// 3. 合并：上级的加本级的，本级可改写、停用上级某条（规则有 own/changed/hidden 语义，由 topic-config.ts 负责，不硬塞进这里）
// 4. 在哪建归哪 / 固定在一层：用 Place 记出处（定时、任务、应用、卡片、提问）或固定归某层（技能、记忆、补充提示词等）
import type { Assistant, AssistantTopic, Group, GroupReplyMode, Place } from "../../shared/types.ts";

export interface AssistantNode {
  kind: "assistant";
  assistantId: string;
}

export interface AssistantTopicNode {
  kind: "assistantTopic";
  assistantId: string;
  topicId: string;
}

export interface GroupNode {
  kind: "group";
  groupId: string;
}

export interface GroupTopicNode {
  kind: "groupTopic";
  topicId: string;
}

/** 归属树上的四种对话节点引用（纯对象、可直接序列化存入渠道绑定等持久化数据）。 */
export type OwnerNode = AssistantNode | AssistantTopicNode | GroupNode | GroupTopicNode;

/** 归属链上的节点：四种对话节点加上树根 `"global"`。 */
export type ChainNode = OwnerNode | "global";

/** 属性值的解析来源：某个对话节点、全局配置或系统默认。 */
export type ValueSource = OwnerNode | "global" | "default";

/** 统一的属性解析结果：`source` 为生效来源，`inherited` 为不算当前层时的值与来源。 */
export interface ResolvedValue<T, S = ValueSource> {
  value: T;
  source: S;
  inherited?: { value: T; source: S };
}

/** 「继承，上级定了就锁住」类属性：工作目录与渠道。 */
export type LockableProp = "cwd" | "channel";

/** 归属树查询所需的最小只读 Store 接口。 */
export interface OwnershipStore {
  assistant(id: string): Assistant | undefined;
  assistantTopic(aid: string, tid: string): AssistantTopic | undefined;
  group(id: string): Group | undefined;
  /** 可选：查直接绑在某个对话节点上的渠道线路 id（供 resolveChannel / lockedBy(..., "channel") 使用）。 */
  channelLineId?(node: OwnerNode): string | undefined;
}

/** 节点的稳定字符串键：`a:<aid>`、`at:<aid>:<tid>`、`g:<gid>`、`gt:<tid>`。 */
export function nodeKey(node: OwnerNode): string {
  switch (node.kind) {
    case "assistant":
      return `a:${node.assistantId}`;
    case "assistantTopic":
      return `at:${node.assistantId}:${node.topicId}`;
    case "group":
      return `g:${node.groupId}`;
    case "groupTopic":
      return `gt:${node.topicId}`;
  }
}

/** 从稳定字符串键解析回节点引用；格式不合法时返回 undefined。 */
export function parseNodeKey(key: string): OwnerNode | undefined {
  if (typeof key !== "string" || !key) return undefined;
  const parts = key.split(":");
  switch (parts[0]) {
    case "a":
      return parts.length === 2 && parts[1] ? { kind: "assistant", assistantId: parts[1] } : undefined;
    case "at":
      return parts.length === 3 && parts[1] && parts[2]
        ? { kind: "assistantTopic", assistantId: parts[1], topicId: parts[2] }
        : undefined;
    case "g":
      return parts.length === 2 && parts[1] ? { kind: "group", groupId: parts[1] } : undefined;
    case "gt":
      return parts.length === 2 && parts[1] ? { kind: "groupTopic", topicId: parts[1] } : undefined;
    default:
      return undefined;
  }
}

/** 判断两个节点引用是否指向同一个对话节点。 */
export function sameNode(a: OwnerNode | null | undefined, b: OwnerNode | null | undefined): boolean {
  if (!a || !b) return false;
  return nodeKey(a) === nodeKey(b);
}

/** 由已读出的 Group 对象直接构造群或群话题节点。 */
export function groupNodeOf(group: Pick<Group, "id" | "parentId">): GroupNode | GroupTopicNode {
  return group.parentId ? { kind: "groupTopic", topicId: group.id } : { kind: "group", groupId: group.id };
}

/**
 * 把 `(assistantId, place)` 转为归属树节点。
 * 群节点没有助手：`place.groupId` 存在时返回 `group` 或 `groupTopic`（经 `store` 判断是否为群话题）。
 */
export function nodeOf(assistantId: string, place?: Place | null, store?: Pick<OwnershipStore, "group">): OwnerNode;
export function nodeOf(
  assistantId: undefined,
  place: { groupId: string },
  store?: Pick<OwnershipStore, "group">,
): GroupNode | GroupTopicNode;
export function nodeOf(
  assistantId: string | undefined,
  place?: Place | null,
  store?: Pick<OwnershipStore, "group">,
): OwnerNode;
export function nodeOf(
  assistantId: string | undefined,
  place?: Place | null,
  store?: Pick<OwnershipStore, "group">,
): OwnerNode {
  if (place?.groupId) {
    const group = store?.group(place.groupId);
    if (group?.parentId) return { kind: "groupTopic", topicId: place.groupId };
    return { kind: "group", groupId: place.groupId };
  }
  if (!assistantId) {
    throw new Error("非群会话必须提供 assistantId。");
  }
  if (place?.topicId) {
    return { kind: "assistantTopic", assistantId, topicId: place.topicId };
  }
  return { kind: "assistant", assistantId };
}

/** 把归属树节点转回会话地址 `Place`。 */
export function placeOfNode(node: OwnerNode): Place {
  switch (node.kind) {
    case "assistant":
      return {};
    case "assistantTopic":
      return { topicId: node.topicId };
    case "group":
      return { groupId: node.groupId };
    case "groupTopic":
      return { groupId: node.topicId };
  }
}

/** 返回节点的直接上级；助手和群的上级为 `"global"`。 */
export function parentOf(node: OwnerNode, store: Pick<OwnershipStore, "group">): ChainNode {
  switch (node.kind) {
    case "assistant":
    case "group":
      return "global";
    case "assistantTopic":
      return { kind: "assistant", assistantId: node.assistantId };
    case "groupTopic": {
      const parentId = store.group(node.topicId)?.parentId;
      return parentId && parentId !== node.topicId ? { kind: "group", groupId: parentId } : "global";
    }
  }
}

/** 返回从当前节点一路向上到 `"global"` 的归属链。 */
export function chainOf(node: OwnerNode, store: Pick<OwnershipStore, "group">): ChainNode[] {
  const chain: ChainNode[] = [node];
  const seen = new Set<string>([nodeKey(node)]);
  let current: OwnerNode = node;
  while (true) {
    const parent = parentOf(current, store);
    if (parent === "global") {
      chain.push("global");
      return chain;
    }
    const key = nodeKey(parent);
    if (seen.has(key)) {
      chain.push("global");
      return chain;
    }
    seen.add(key);
    chain.push(parent);
    current = parent;
  }
}

/**
 * 沿候选链求值，返回 `{ value, source, inherited }`。
 * `skipForInherited` 控制计算 `inherited`（不算自己这层）时跳过开头几项，默认为 1。
 */
export function resolveChain<T, S>(
  entries: readonly S[],
  read: (entry: S) => T | undefined,
  options: {
    fallback: { value: T; source: S };
    transform?: (value: T, source: S) => T;
    skipForInherited?: number;
  },
): ResolvedValue<T, S> {
  const pickFrom = (start: number): { value: T; source: S } => {
    for (let i = start; i < entries.length; i += 1) {
      const source = entries[i]!;
      const raw = read(source);
      if (raw !== undefined) {
        return { value: options.transform ? options.transform(raw, source) : raw, source };
      }
    }
    return {
      value: options.transform ? options.transform(options.fallback.value, options.fallback.source) : options.fallback.value,
      source: options.fallback.source,
    };
  };
  const chosen = pickFrom(0);
  const skip = options.skipForInherited ?? 1;
  const inherited = skip <= 0 ? { value: chosen.value, source: chosen.source } : pickFrom(skip);
  return {
    value: chosen.value,
    source: chosen.source,
    inherited,
  };
}

/** 读取单个节点自身绑定的工作目录（不含上级继承；主助手不支持绑定，始终忽略）。 */
function ownCwd(node: OwnerNode, store: OwnershipStore): string | undefined {
  switch (node.kind) {
    case "assistant": {
      const assistant = store.assistant(node.assistantId);
      return assistant && !assistant.primary && assistant.cwd ? assistant.cwd : undefined;
    }
    case "assistantTopic": {
      const topic = store.assistantTopic(node.assistantId, node.topicId);
      return topic?.cwd || undefined;
    }
    case "group": {
      const group = store.group(node.groupId);
      return group && !group.parentId && group.cwd ? group.cwd : undefined;
    }
    case "groupTopic": {
      const topic = store.group(node.topicId);
      return topic?.cwd || undefined;
    }
  }
}

function ownChannel(node: OwnerNode, store: OwnershipStore): string | undefined {
  return store.channelLineId?.(node);
}

function ownLockableValue(node: OwnerNode, prop: LockableProp, store: OwnershipStore): string | undefined {
  switch (prop) {
    case "cwd":
      return ownCwd(node, store);
    case "channel":
      return ownChannel(node, store);
  }
}

/**
 * 检查在 `parent` 下新建下级节点时，锁住类属性是否会被 `parent`（或其上级）锁住。
 * 若被锁住，返回锁住它的最顶层上级节点。
 */
export function lockedByParent(parent: OwnerNode, prop: LockableProp, store: OwnershipStore): OwnerNode | undefined {
  const chain = chainOf(parent, store);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const entry = chain[i]!;
    if (entry === "global") continue;
    if (ownLockableValue(entry, prop, store) !== undefined) return entry;
  }
  return undefined;
}

/**
 * 锁住类属性检查：若 `node` 的某个上级已设定 `prop`，返回那个上级节点；否则返回 undefined。
 */
export function lockedBy(node: OwnerNode, prop: LockableProp, store: OwnershipStore): OwnerNode | undefined {
  const parent = parentOf(node, store);
  return parent === "global" ? undefined : lockedByParent(parent, prop, store);
}

/**
 * 解析节点生效的绑定工作目录（锁住类属性：上级优先于本级）。
 * 未绑定任何外部目录时返回 `{ value: undefined, source: "default", inherited: ... }`。
 */
export function resolveCwd(node: OwnerNode, store: OwnershipStore): ResolvedValue<string | undefined> {
  const locker = lockedBy(node, "cwd", store);
  if (locker) {
    const value = ownCwd(locker, store);
    return { value, source: locker, inherited: { value, source: locker } };
  }
  const own = ownCwd(node, store);
  if (own !== undefined) {
    return {
      value: own,
      source: node,
      inherited: { value: undefined, source: "default" },
    };
  }
  return {
    value: undefined,
    source: "default",
    inherited: { value: undefined, source: "default" },
  };
}

/**
 * 解析节点生效的渠道线路 id（锁住类属性：上级优先于本级）。
 * 未绑定且上级未绑定时返回 `{ value: undefined, source: "default", inherited: ... }`。
 */
export function resolveChannel(node: OwnerNode, store: OwnershipStore): ResolvedValue<string | undefined> {
  const locker = lockedBy(node, "channel", store);
  if (locker) {
    const value = ownChannel(locker, store);
    return { value, source: locker, inherited: { value, source: locker } };
  }
  const own = ownChannel(node, store);
  if (own !== undefined) {
    return {
      value: own,
      source: node,
      inherited: { value: undefined, source: "default" },
    };
  }
  return {
    value: undefined,
    source: "default",
    inherited: { value: undefined, source: "default" },
  };
}

function ownReplyMode(node: OwnerNode, store: Pick<OwnershipStore, "group">): GroupReplyMode | undefined {
  if (node.kind === "group") {
    return store.group(node.groupId)?.replyMode;
  }
  if (node.kind === "groupTopic") {
    const topic = store.group(node.topicId);
    if (!topic) return undefined;
    if (topic.overrides !== undefined) return topic.overrides.replyMode;
    const parent = topic.parentId ? store.group(topic.parentId) : undefined;
    const parentEffective: GroupReplyMode = parent?.replyMode ?? "owner";
    return topic.replyMode !== undefined && topic.replyMode !== parentEffective ? topic.replyMode : undefined;
  }
  return undefined;
}

/** 解析群或群话题生效的回应方式（`groupTopic` → `group` → 默认 `"owner"`）。 */
export function resolveReplyMode(
  node: OwnerNode,
  store: Pick<OwnershipStore, "group">,
): ResolvedValue<GroupReplyMode> {
  const chain = chainOf(node, store);
  return resolveChain<GroupReplyMode, ValueSource>(
    chain,
    (entry) => (entry === "global" || entry === "default" ? undefined : ownReplyMode(entry, store)),
    { fallback: { value: "owner", source: "default" } },
  );
}
