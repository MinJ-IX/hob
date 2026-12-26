import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { assistantDir, assistantTopicDir, groupDir, groupFilesDir } from "./config.ts";
import { userDb, type UserDb } from "./db.ts";
import { importJsonFiles } from "./storage-files.ts";
import { newId } from "./ids.ts";
import { SessionLog } from "./session-log.ts";
import { ensureWorkDir, relinkWorkDirs, removeWorkDirs } from "./sandbox/workspace.ts";
import type { GroupHeadInfo, SessionHeadInfo } from "./session-tail.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { isValidTopicId } from "./place.ts";
import {
  effectiveRules,
  emptyRuleOverrides,
  layerOverrides,
  normalizeRuleOverrides,
  normalizeRules,
  type TopicConfigHost,
} from "./topic-config.ts";
import { readGroupDefaultModel, readGroupMemberModel } from "../../shared/group-models.ts";
import type { Locale } from "../../shared/i18n.ts";
import { t } from "../../shared/i18n.ts";
import type {
  Approval,
  Assistant,
  AssistantTopic,
  CardRecord,
  Delegation,
  Draft,
  EffectiveRule,
  Group,
  GroupItem,
  GroupReplyMode,
  Job,
  ModelPick,
  Place,
  Routine,
  Rule,
  RuleOverrides,
  TopicOverrides,
  WorklogEntry,
  StarredMessage,
  ConversationRef,
} from "../../shared/types.ts";

function cleanRule(rule: Rule): Rule {
  return { id: rule.id, text: rule.text, changedAt: rule.changedAt };
}

function cleanRuleOverrides(overrides: RuleOverrides): RuleOverrides {
  return {
    own: overrides.own.map(cleanRule),
    changed: Object.fromEntries(
      Object.entries(overrides.changed).map(([id, entry]) => [id, { text: entry.text, changedAt: entry.changedAt }]),
    ),
    hidden: { ...overrides.hidden },
  };
}

type StoredRecord<T> = T & { _hobRevision?: number };
function withoutRevision<T>(item: StoredRecord<T>): T {
  const { _hobRevision: _revision, ...value } = item;
  return value as T;
}

function withoutRoutineFields(item: StoredRecord<Routine>): Routine {
  const { _hobRevision: _revision, skill: _skill, userWords: _userWords, ...value } = item as StoredRecord<Routine> & { skill?: unknown; userWords?: unknown };
  return value as Routine;
}

/**
 * 同一条记录只留最新的一份。现在的写入放在事务里，一条只会在一处；以前写到一半断电，旧数据里可能在两处都有，
 * 那时靠 _hobRevision 和文件时间认新旧。
 */
function latest<T extends { id: string }>(rows: { at: number; item: StoredRecord<T> }[]): StoredRecord<T>[] {
  const found = new Map<string, { at: number; item: StoredRecord<T> }>();
  for (const row of rows) {
    if (typeof row.item?.id !== "string") continue;
    const old = found.get(row.item.id);
    if (!old || ((row.item._hobRevision ?? 0) - (old.item._hobRevision ?? 0) || row.at - old.at) > 0) found.set(row.item.id, row);
  }
  return [...found.values()].map((row) => row.item);
}

const LIVE = "assistants";
const ARCHIVED = "archive/assistants";
const GROUPS = "groups";
const ARCHIVED_GROUPS = "archive/groups";

export type StoredDelegation = Delegation & {
  pendingResult?: string;
  resultFiles?: string[];
  topics?: Record<string, "pending" | "done" | "failed">;
  externalDriven?: boolean;
};
export function publicDelegation(record: StoredDelegation): Delegation {
  const { pendingResult: _pending, resultFiles: _files, topics: _topics, externalDriven: _externalDriven, ...visible } = record;
  return visible;
}

export type StoredReactions = Record<string, Record<string, string>>;

export function reactionsList(map: Record<string, string> | undefined): { by: string; emoji: string }[] | undefined {
  if (!map) return undefined;
  const list = Object.entries(map).map(([by, emoji]) => ({ by, emoji }));
  return list.length ? list : undefined;
}

/** 助手的本地状态（不属于前后端契约，存未读位置、单聊表情回应、尾部摘要和进行中标记）。 */
export interface AssistantState {
  readAt?: string;
  reactions?: StoredReactions;
  head?: SessionHeadInfo;
  inFlight?: boolean;
}

/** 群的本地状态：已读到哪条；每个成员上一轮给到时间线的哪一条（assistantId → 条目 id）；表情回应；尾部摘要；进行中成员。 */
export interface GroupState {
  readAt?: string;
  seen?: Record<string, string>;
  reactions?: StoredReactions;
  head?: GroupHeadInfo;
  inFlight?: Record<string, boolean>;
}

/**
 * HOB_HOME 下的全部 JSON / JSONL 数据。文件都小，直接同步读写，写入走临时文件 + rename。
 *
 * v2 布局里任务和审批、定时都跟着所属助手放（assistants/<id>/jobs|approvals.json|routines.json），
 * 进不到目录的地方要知道 jobId 落在哪个助手下面，所以这里维护一份内存索引，启动时扫一遍、
 * 新建任务时登记；不存索引文件，免得和实际目录对不上。
 */
/** 从指定会话（单聊主对话或助手话题）交给群、尚未关闭的话题，供 nowBlock / hasPendingWork / todosBusy 共用。 */
export function openHandedOverTopics(store: { groups?: () => Group[] }, assistantId: string, place?: Place): Group[] {
  if (place?.groupId) return [];
  const topicId = place?.topicId || undefined;
  return (store.groups?.() ?? [])
    .filter(
      (group) =>
        group.parentId !== undefined &&
        !group.closedAt &&
        group.handover?.by === assistantId &&
        (group.handover.fromTopicId || undefined) === topicId,
    )
    .sort((a, b) => (a.handover?.at ?? a.createdAt).localeCompare(b.handover?.at ?? b.createdAt));
}

export class Store {
  /** jobId → 任务目录（含归档助手目录里的），相对数据目录 */
  private jobIndex: Map<string, string> | null = null;
  /** status === "pending" 的审批内存索引（首次读取或 saveApproval 时维护，免得 bootstrap 每次读全部审批） */
  private pendingApprovalMap: Map<string, Approval> | null = null;
  private get db(): UserDb {
    return userDb(this.home);
  }
  /** 任务保存后的回调，供 JobManager 同步维护内存活动任务表。 */
  onJobChange?: (job: Job) => void;

  constructor(
    readonly home: string,
    private readonly memory: MemoryRegistry = memoryRegistry,
  ) {}

  init(locale?: Locale): void {
    mkdirSync(join(this.home, "assistants"), { recursive: true });
    importJsonFiles(this.home);
    if (!locale || this.db.has("rules.json")) return;
    const changedAt = new Date().toISOString();
    const defaults = [
      "删除或覆盖文件、数据和备份之前，先问我。",
      "对外发消息、发邮件、发布内容，或者付费、充值、改计费之前，先问我。",
      "停止或重启别人正在用的服务和设备之前，先问我。",
      "改网络、防火墙、登录方式这类可能让我连不上的设置之前，先问我。",
      "过去的记录是线索不是现状：动手前先核实实际状态。",
      "改配置、改数据前先留好退路（备份或记下原值）；改完用实际效果验证，不只看命令返回。",
      "凭据（密码、密钥、令牌、Cookie）只在用的时候读取，不回显，不写进文件和报告，也不存起来。",
    ];
    this.saveGlobalRules(defaults.map((text) => ({ id: newId("r-"), text: t(text, {}, locale), changedAt })));
  }

  /** Apply the defaults that depend on the first interface language. */
  initializeDefaults(locale: Locale): void {
    if (this.db.has("rules.json")) return;
    this.init(locale);
    const primary = this.assistant("hob");
    if (primary && ((locale === "en" && primary.duty === "主助手") || (locale === "zh-CN" && primary.duty === "Main assistant"))) {
      this.saveAssistant({ ...primary, duty: t("主助手", {}, locale) });
    }
  }

  /** 启动时先检查还是文件的那几份配置；数据库里的在导入时已经逐份核对过。 */
  validate(): void {
    this.globalRules();
    for (const path of ["system/config.json", "system/moves.json", ...this.memory.allConfigFiles()]) {
      const file = join(this.home, path);
      if (!existsSync(file)) continue;
      try {
        JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        throw new Error(`读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }

  stars(): StarredMessage[] {
    const stars = this.db.read<unknown>("system/stars.json", []);
    if (!Array.isArray(stars)) throw new Error("收藏数据格式无效");
    return stars as StarredMessage[];
  }

  saveStar(star: StarredMessage): StarredMessage {
    const all = this.stars();
    const existing = all.find((item) => item.conversation.kind === star.conversation.kind && item.conversation.id === star.conversation.id && item.itemId === star.itemId);
    if (existing) return existing;
    this.db.write("system/stars.json", [...all, star]);
    return star;
  }

  deleteStar(conversation: ConversationRef, itemId: string): void {
    const all = this.stars();
    const next = all.filter((item) => item.conversation.kind !== conversation.kind || item.conversation.id !== conversation.id || item.itemId !== itemId);
    if (next.length !== all.length) this.db.write("system/stars.json", next);
  }

  globalRules(): Rule[] {
    const rules = this.db.read<unknown>("rules.json", []);
    if (!Array.isArray(rules)) throw new Error("全局规则的数据格式无效");
    return normalizeRules(rules);
  }

  saveGlobalRules(rules: Rule[]): void {
    this.db.write("rules.json", rules.map(cleanRule));
  }

  // ---------- 助手 ----------
  private assistantDir(id: string): string {
    return assistantDir(this.home, id);
  }

  assistants(): Assistant[] {
    const out = this.db.items<Assistant>("profile.json", LIVE).map((row) => row.item);
    // 主助手永远在最前：新装时自带的助手和它同一毫秒建出来，按时间排会被目录顺序排到前面
    return out.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)) || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  }

  assistant(id: string): Assistant | undefined {
    return this.db.read<Assistant | null>(`${LIVE}/${id}/profile.json`, null) ?? undefined;
  }

  /** 归档目录里的助手档案。 */
  archivedAssistants(): Assistant[] {
    return this.db.items<Assistant | null>("profile.json", ARCHIVED)
      .flatMap(({ item }) => (item && typeof item.id === "string" && typeof item.name === "string" ? [item] : []));
  }

  /** 从归档目录查已归档助手的名字，给「对方已经不在了」的提示用。 */
  archivedAssistantName(id: string): string | undefined {
    const found = this.archivedAssistants().find((profile) => profile.id === id && profile.name.trim());
    return found?.name;
  }

  saveAssistant(assistant: Assistant): void {
    // 会话、任务和文件还在助手的目录里
    mkdirSync(join(this.home, LIVE, assistant.id), { recursive: true });
    this.db.write(`${LIVE}/${assistant.id}/profile.json`, assistant);
  }

  deleteAssistant(id: string): void {
    this.db.removeDir(`${LIVE}/${id}`);
    removeWorkDirs(this.home, this.assistantDir(id));
    rmSync(this.assistantDir(id), { recursive: true, force: true });
    this.jobIndex = null;
    this.pendingApprovalMap = null;
  }

  /** 新建话题没成功时撤掉：记录和目录一起删。 */
  deleteAssistantTopic(aid: string, tid: string): void {
    this.db.removeDir(`${LIVE}/${aid}/topics/${tid}`);
    rmSync(assistantTopicDir(this.home, aid, tid), { recursive: true, force: true });
  }

  /**
   * 归档助手：整个助手目录（含自己的任务、定时、审批、文件）移进 archive/assistants/<id>-<时间>/。
   * 同盘 rename，不复制也不删数据；数据库里的记录跟着换到同一个目录名下。
   */
  archiveAssistant(id: string, name: string, routines: Routine[] = []): string {
    const target = join(this.home, ARCHIVED, name);
    this.db.transaction(() => {
      if (routines.length) this.db.write(`${LIVE}/${id}/routines.json`, routines);
      this.moveDir(`${LIVE}/${id}`, `${ARCHIVED}/${name}`);
    });
    // 任务跟着搬走了，索引要重建
    this.jobIndex = null;
    this.pendingApprovalMap = null;
    return target;
  }

  /** 一个目录的记录和文件一起搬。放在事务里：文件搬不动，记录也不动。 */
  private moveDir(from: string, to: string): void {
    this.db.transaction(() => {
      this.db.moveDir(from, to);
      mkdirSync(dirname(join(this.home, to)), { recursive: true });
      // 有的助手、话题只有记录，还没有任何文件
      if (existsSync(join(this.home, from))) renameSync(join(this.home, from), join(this.home, to));
      relinkWorkDirs(this.home, join(this.home, from), join(this.home, to));
    });
  }

  state(id: string): AssistantState {
    return this.db.read<AssistantState>(`${LIVE}/${id}/state.json`, {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveState(id: string, patch: AssistantState): void {
    this.db.write(`${LIVE}/${id}/state.json`, { ...this.state(id), ...patch });
  }

  routerLog(id: string): SessionLog {
    return new SessionLog(this.home, `${LIVE}/${id}/router.jsonl`);
  }

  assistantTopics(aid: string): AssistantTopic[] {
    const out: AssistantTopic[] = [];
    for (const name of this.db.dirs(`${LIVE}/${aid}/topics`, "topic.json")) {
      try {
        const topic = this.assistantTopic(aid, name);
        if (topic) out.push(topic);
      } catch (error) {
        console.error(`跳过损坏的话题 ${aid}/${name}：`, error);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  assistantTopic(aid: string, tid: string): AssistantTopic | undefined {
    if (!isValidTopicId(tid)) return undefined;
    const path = `${LIVE}/${aid}/topics/${tid}/topic.json`;
    const raw = this.db.read<unknown>(path, null);
    if (raw === null) return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`话题的数据格式无效：${path}`);
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.assistantId !== "string" || typeof obj.name !== "string" || typeof obj.createdAt !== "string") {
      throw new Error(`话题的数据格式无效：${path}`);
    }
    return raw as AssistantTopic;
  }

  saveAssistantTopic(topic: AssistantTopic): void {
    mkdirSync(join(this.home, LIVE, topic.assistantId, "topics", topic.id), { recursive: true });
    this.db.write(`${LIVE}/${topic.assistantId}/topics/${topic.id}/topic.json`, topic);
  }

  assistantTopicById(tid: string): AssistantTopic | undefined {
    if (!isValidTopicId(tid)) return undefined;
    for (const assistant of this.assistants()) {
      const topic = this.assistantTopic(assistant.id, tid);
      if (topic && topic.assistantId === assistant.id && topic.id === tid) return topic;
    }
    return undefined;
  }

  assistantTopicLog(aid: string, tid: string): SessionLog {
    return new SessionLog(this.home, `${LIVE}/${aid}/topics/${tid}/router.jsonl`);
  }

  assistantTopicState(aid: string, tid: string): AssistantState {
    return this.db.read<AssistantState>(`${LIVE}/${aid}/topics/${tid}/state.json`, {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveAssistantTopicState(aid: string, tid: string, patch: AssistantState): void {
    this.db.write(`${LIVE}/${aid}/topics/${tid}/state.json`, { ...this.assistantTopicState(aid, tid), ...patch });
  }

  rules(id: string): Rule[] {
    return normalizeRules(this.db.read<unknown>(`${LIVE}/${id}/rules.json`, []));
  }

  saveRules(id: string, rules: Rule[]): void {
    this.db.write(`${LIVE}/${id}/rules.json`, rules.map(cleanRule));
  }

  groupMatches(filter: string, groupId?: string, exact = false): boolean {
    if (filter === "none") return !groupId;
    if (!groupId) return false;
    const target = this.group(filter), actual = this.group(groupId);
    if (!target || !actual) return false;
    if (exact) return target.id === actual.id;
    return (target.parentId ?? target.id) === (actual.parentId ?? actual.id);
  }

  groupParentRules(id: string): Rule[] {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    return normalizeRules(this.db.read<unknown>(`${GROUPS}/${group.parentId ?? group.id}/rules.json`, []));
  }

  private parseRuleOverrides(path: string, rawParent: unknown): RuleOverrides {
    const raw = this.db.read<unknown>(path, null);
    if (raw === null) return emptyRuleOverrides();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`话题规则覆盖的数据格式无效：${path}`);
    }
    return normalizeRuleOverrides(raw, rawParent);
  }

  assistantTopicRuleOverrides(aid: string, tid: string): RuleOverrides {
    if (!isValidTopicId(tid)) throw new Error("话题不存在");
    const rawParent = this.db.read<unknown>(`${LIVE}/${aid}/rules.json`, []);
    return this.parseRuleOverrides(`${LIVE}/${aid}/topics/${tid}/rule-overrides.json`, rawParent);
  }

  saveAssistantTopicRuleOverrides(aid: string, tid: string, overrides: RuleOverrides): void {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    this.db.write(`${LIVE}/${aid}/topics/${tid}/rule-overrides.json`, cleanRuleOverrides(overrides));
  }

  assistantTopicConfigHost(aid: string, tid: string): TopicConfigHost {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    return {
      parentRules: () => this.rules(aid),
      readOverrides: () => {
        const cur = this.assistantTopic(aid, tid);
        if (!cur || cur.assistantId !== aid || cur.id !== tid) throw new Error("话题不存在");
        return cur.overrides ?? {};
      },
      writeOverrides: (next) => {
        const cur = this.assistantTopic(aid, tid);
        if (!cur || cur.assistantId !== aid || cur.id !== tid) throw new Error("话题不存在");
        const { overrides: _old, ...rest } = cur;
        const cleanOverrides: TopicOverrides = {};
        if (next.models && (next.models.conversation || next.models.work)) {
          cleanOverrides.models = {
            ...(next.models.conversation ? { conversation: next.models.conversation } : {}),
            ...(next.models.work ? { work: next.models.work } : {}),
          };
        }
        const updated: AssistantTopic = {
          ...rest,
          ...(cleanOverrides.models ? { overrides: cleanOverrides } : {}),
        };
        this.saveAssistantTopic(updated);
      },
      readRuleOverrides: () => this.assistantTopicRuleOverrides(aid, tid),
      writeRuleOverrides: (next) => this.saveAssistantTopicRuleOverrides(aid, tid, next),
    };
  }

  topicRules(aid: string, tid: string): EffectiveRule[] {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    return effectiveRules(this.rules(aid), this.assistantTopicRuleOverrides(aid, tid));
  }

  groupRuleOverrides(id: string): RuleOverrides {
    const group = this.group(id);
    const rawParent = group
      ? this.db.read<unknown>(`${GROUPS}/${group.parentId ?? group.id}/rules.json`, [])
      : [];
    return this.parseRuleOverrides(`${GROUPS}/${id}/rule-overrides.json`, rawParent);
  }

  saveGroupRuleOverrides(id: string, overrides: RuleOverrides): void {
    const group = this.group(id);
    if (!group?.parentId) throw new Error("话题不存在");
    this.db.write(`${GROUPS}/${id}/rule-overrides.json`, cleanRuleOverrides(overrides));
  }

  groupTopicConfigHost(tid: string): TopicConfigHost {
    const own = this.db.read<Group | null>(`${GROUPS}/${tid}/group.json`, null);
    if (!own?.parentId) throw new Error("话题不存在");
    const parentId = own.parentId;
    return {
      parentRules: () => this.groupParentRules(parentId),
      readOverrides: () => {
        const cur = this.db.read<Group | null>(`${GROUPS}/${tid}/group.json`, null);
        return cur?.overrides ?? {};
      },
      writeOverrides: (next) => {
        const cur = this.group(tid);
        if (!cur) throw new Error("话题不存在");
        this.saveGroup({ ...cur, overrides: next });
      },
      readRuleOverrides: () => this.groupRuleOverrides(tid),
      writeRuleOverrides: (next) => this.saveGroupRuleOverrides(tid, next),
    };
  }

  groupRules(id: string): EffectiveRule[] {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    const parent = this.groupParentRules(group.parentId ?? group.id);
    if (!group.parentId) return parent.map((rule) => ({ ...rule, from: "parent" as const }));
    return effectiveRules(parent, this.groupRuleOverrides(group.id));
  }

  saveGroupRules(id: string, rules: Rule[]): void {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    this.db.write(`${GROUPS}/${group.parentId ?? group.id}/rules.json`, rules.map(cleanRule));
  }

  worklog(id: string, limit = 30): WorklogEntry[] {
    return this.db.lines<WorklogEntry>(`${LIVE}/${id}/worklog.jsonl`, limit).reverse();
  }

  addWorklog(id: string, entry: WorklogEntry): void {
    this.db.append(`${LIVE}/${id}/worklog.jsonl`, entry);
  }

  // ---------- 群 ----------
  private groupIds(): string[] {
    return this.db.dirs(GROUPS, "group.json");
  }

  groups(): Group[] {
    return this.groupIds()
      .flatMap((id) => { const group = this.group(id); return group ? [group] : []; })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * 读一个群。话题带 parentId，读出来时补上所属群的成员、群主和负责什么，
   * 再把话题的 overrides 叠上去；视图另外保留 overrides 原值。旧 workflow 字段保留在存的数据里但不进入视图。
   */
  group(id: string): Group | undefined {
    const own = this.db.read<Group | null>(`${GROUPS}/${id}/group.json`, null);
    if (!own) return undefined;
    if (!own.parentId) return own;
    const parent = this.db.read<Group | null>(`${GROUPS}/${own.parentId}/group.json`, null);
    // 所属的群不在了：当这个话题不存在，别处拿不到缺成员、缺群主的数据
    if (!parent) return undefined;
    const overrides: TopicOverrides = own.overrides ?? (own.replyMode ? { replyMode: own.replyMode } : {});
    const layered = layerOverrides(parent, overrides);
    return {
      id: own.id,
      name: own.name,
      purpose: parent.purpose,
      ownerId: parent.ownerId,
      members: parent.members,
      ...(layered.models ? { models: layered.models } : {}),
      ...(layered.memberModels ? { memberModels: layered.memberModels } : {}),
      ...(layered.replyMode ? { replyMode: layered.replyMode } : {}),
      ...(own.overrides !== undefined ? { overrides: own.overrides } : {}),
      createdAt: own.createdAt,
      parentId: own.parentId,
      ...(own.cwd ? { cwd: own.cwd } : {}),
      ...(own.createdBy ? { createdBy: own.createdBy } : {}),
      ...(own.pinnedAt ? { pinnedAt: own.pinnedAt } : {}),
      ...(own.closedAt ? { closedAt: own.closedAt } : {}),
      ...(own.closeNote ? { closeNote: own.closeNote } : {}),
      ...(own.handover ? { handover: own.handover } : {}),
    };
  }

  /**
   * 存一个群。话题只写自己的字段和 overrides 原值，不把视图上叠好的 replyMode/models/memberModels 固化回去；
   * 写群文件时顺手把 models/memberModels 规整成新形状（models.default / memberModels[*].model）。旧 workflow 若已经存在，原样保留。
   */
  saveGroup(group: Group): void {
    const cleanModels = (raw: unknown): { default?: ModelPick } | undefined => {
      const pick = readGroupDefaultModel(raw);
      return pick ? { default: pick } : undefined;
    };
    const cleanMemberModels = (raw: unknown): Record<string, { model?: ModelPick }> | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const cleaned: Record<string, { model?: ModelPick }> = {};
      for (const [aid, entry] of Object.entries(raw)) {
        const pick = readGroupMemberModel(entry);
        if (pick) cleaned[aid] = { model: pick };
      }
      return Object.keys(cleaned).length ? cleaned : undefined;
    };
    const path = `${GROUPS}/${group.id}/group.json`;
    mkdirSync(join(this.home, GROUPS, group.id), { recursive: true });
    if (!group.parentId) {
      const out = { ...group };
      const models = cleanModels(out.models);
      if (models) out.models = models;
      else delete out.models;
      const memberModels = cleanMemberModels(out.memberModels);
      if (memberModels) out.memberModels = memberModels;
      else delete out.memberModels;
      this.db.write(path, out);
      return;
    }
    const existing = this.db.read<Record<string, unknown> | null>(path, null);
    const legacyReplyMode = existing
      ? existing.replyMode === "owner" || existing.replyMode === "all"
        ? existing.replyMode
        : undefined
      : group.replyMode === "owner" || group.replyMode === "all"
        ? group.replyMode
        : undefined;
    const rawOverrides =
      group.overrides ??
      (existing && Object.prototype.hasOwnProperty.call(existing, "overrides")
        ? (existing.overrides as TopicOverrides)
        : legacyReplyMode
          ? { replyMode: legacyReplyMode }
          : {});
    const overrides: TopicOverrides = {
      ...(rawOverrides.replyMode !== undefined ? { replyMode: rawOverrides.replyMode } : {}),
    };
    const ovModels = cleanModels(rawOverrides.models);
    if (ovModels) overrides.models = ovModels;
    const ovMemberModels = cleanMemberModels(rawOverrides.memberModels);
    if (ovMemberModels) overrides.memberModels = ovMemberModels;
    this.db.write(path, {
      id: group.id,
      parentId: group.parentId,
      name: group.name,
      overrides,
      createdAt: group.createdAt,
      ...(group.cwd ? { cwd: group.cwd } : {}),
      ...(existing && Object.prototype.hasOwnProperty.call(existing, "workflow") ? { workflow: existing.workflow } : {}),
      ...(group.createdBy ? { createdBy: group.createdBy } : {}),
      ...(group.pinnedAt ? { pinnedAt: group.pinnedAt } : {}),
      ...(group.closedAt ? { closedAt: group.closedAt } : {}),
      ...(group.closeNote ? { closeNote: group.closeNote } : {}),
      ...(group.handover ? { handover: group.handover } : {}),
    });
  }

  /** 老数据里的群话题补一次 overrides（已经有 overrides 键的不再处理）。 */
  migrateTopicOverrides(): void {
    for (const id of this.groupIds()) {
      const path = `${GROUPS}/${id}/group.json`;
      const own = this.db.read<Record<string, unknown> | null>(path, null);
      if (!own || typeof own.parentId !== "string" || !own.parentId) continue;
      if (Object.prototype.hasOwnProperty.call(own, "overrides")) continue;
      const parent = this.db.read<Record<string, unknown> | null>(`${GROUPS}/${own.parentId}/group.json`, null);
      if (!parent) continue;
      const parentReplyMode = parent.replyMode ?? "owner";
      const overrides: TopicOverrides = {};
      if (own.replyMode !== undefined && own.replyMode !== parentReplyMode) {
        overrides.replyMode = own.replyMode as GroupReplyMode;
      }
      const { replyMode: _removed, ...rest } = own;
      this.db.write(path, { ...rest, overrides });
    }
  }

  /**
   * 归档群：整个群目录（时间线、成员会话、文件）同盘 rename 进 archive/groups/<gid>-<时间>/，
   * 话题跟着放进去，各自一个目录。
   */
  archiveGroup(id: string, name: string, topics: string[] = []): string {
    this.db.transaction(() => {
      this.moveDir(`${GROUPS}/${id}`, `${ARCHIVED_GROUPS}/${name}`);
      for (const topic of topics) this.moveDir(`${GROUPS}/${topic}`, `${ARCHIVED_GROUPS}/${name}/topics/${topic}`);
    });
    return join(this.home, ARCHIVED_GROUPS, name);
  }

  groupState(id: string): GroupState {
    return this.db.read<GroupState>(`${GROUPS}/${id}/state.json`, {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveGroupState(id: string, patch: GroupState): void {
    this.db.write(`${GROUPS}/${id}/state.json`, { ...this.groupState(id), ...patch });
  }

  groupTimeline(id: string): SessionLog {
    return new SessionLog(this.home, `${GROUPS}/${id}/timeline.jsonl`);
  }

  /** 一个成员在这个群里的会话。 */
  groupMemberLog(id: string, assistantId: string): SessionLog {
    return new SessionLog(this.home, `${GROUPS}/${id}/members/${assistantId}.jsonl`);
  }

  groupFiles(id: string, kind?: "uploads" | "images"): string {
    return groupFilesDir(this.home, id, kind);
  }

  /**
   * 群的时间线：追加写，同 id 后写的覆盖前面的（条目更新），顺序按第一次出现的先后。
   */
  groupItems(id: string): GroupItem[] {
    const items = new Map<string, GroupItem>();
    for (const line of this.groupTimeline(id).lines<GroupItem>()) {
      if (typeof line?.id !== "string" || !line.id) continue;
      items.set(line.id, line);
    }
    return [...items.values()];
  }

  appendGroupItem(id: string, item: GroupItem): void {
    this.groupTimeline(id).append(item);
  }

  // ---------- 定时和审批：跟着所属助手 ----------
  /** 每个助手名下的这种记录，在的排前面；archived 时带上归档助手的。 */
  private assistantItems<T>(name: string, archived: boolean): { dir: string; at: number; item: StoredRecord<T> }[] {
    return [...this.db.items<StoredRecord<T>>(name, LIVE), ...(archived ? this.db.items<StoredRecord<T>>(name, ARCHIVED) : [])];
  }

  /** 这个助手的记录放哪个目录：助手归档了就跟到归档目录。 */
  private ownerDir(assistantId: string): string {
    const live = `${LIVE}/${assistantId}`;
    if (this.db.has(`${live}/profile.json`)) return live;
    return this.db.items<{ id?: unknown } | null>("profile.json", ARCHIVED).find(({ item }) => item?.id === assistantId)?.dir ?? live;
  }

  /** 一条记录只放在一处：换了主人，原来那处的就拿掉。 */
  private putOwned(dir: string, name: string, item: { id: string }): void {
    this.db.transaction(() => {
      for (const old of this.db.itemsById(name, item.id)) {
        if (old.dir !== dir && !old.dir.startsWith(`${ARCHIVED_GROUPS}/`)) this.db.removeItem(`${old.dir}/${name}`, item.id);
      }
      this.db.putItem(`${dir}/${name}`, item);
    });
  }

  routines(): Routine[] {
    const topics = new Set(this.db.items<Group>("group.json", GROUPS).filter(({ item }) => item.parentId).map(({ dir }) => dir));
    return latest<Routine>([
      ...this.assistantItems<Routine>("routines.json", false),
      ...this.db.items<StoredRecord<Routine>>("routines.json", GROUPS).filter(({ dir }) => !topics.has(dir)),
    ]).map(withoutRoutineFields);
  }

  routine(id: string): Routine | undefined {
    return this.routines().find((r) => r.id === id);
  }

  saveRoutine(routine: Routine): void {
    const group = routine.groupId ? this.group(routine.groupId) : undefined;
    if (routine.groupId && !group) throw new Error("群不存在");
    this.putOwned(group ? `${GROUPS}/${group.parentId ?? group.id}` : this.ownerDir(routine.assistantId), "routines.json", withoutRoutineFields(routine));
  }

  /** 只从还在的助手和群里拿掉；归档目录里那份是历史，留着。 */
  deleteRoutine(id: string): void {
    this.db.transaction(() => {
      for (const { dir } of this.db.itemsById("routines.json", id)) {
        if (!dir.startsWith("archive/")) this.db.removeItem(`${dir}/routines.json`, id);
      }
    });
  }

  // ---------- 通用卡片 ----------
  cards(): CardRecord[] {
    return latest<CardRecord>([...this.assistantItems<CardRecord>("cards.json", true), ...this.db.items<StoredRecord<CardRecord>>("cards.json", GROUPS)])
      .map(withoutRevision<CardRecord>);
  }

  card(id: string): CardRecord | undefined {
    return latest<CardRecord>(this.db.itemsById<StoredRecord<CardRecord>>("cards.json", id).filter(({ dir }) => !dir.startsWith(`${ARCHIVED_GROUPS}/`)))
      .map(withoutRevision<CardRecord>)[0];
  }

  saveCard(card: CardRecord): void {
    this.putOwned(card.groupId && this.group(card.groupId) ? `${GROUPS}/${card.groupId}` : this.ownerDir(card.owner.assistantId), "cards.json", card);
  }

  // ---------- 审批 ----------
  approvals(): Approval[] {
    return latest<Approval>(this.assistantItems<Approval>("approvals.json", true)).map(withoutRevision<Approval>);
  }

  pendingApprovals(): Approval[] {
    if (!this.pendingApprovalMap) {
      const next = new Map<string, Approval>();
      for (const approval of this.approvals()) {
        if (approval.status === "pending") next.set(approval.id, approval);
      }
      this.pendingApprovalMap = next;
    }
    return [...this.pendingApprovalMap.values()];
  }

  approval(id: string): Approval | undefined {
    return latest<Approval>(this.db.itemsById<StoredRecord<Approval>>("approvals.json", id)).map(withoutRevision<Approval>)[0];
  }

  saveApproval(approval: Approval): void {
    this.putOwned(this.ownerDir(approval.assistantId), "approvals.json", approval);
    if (this.pendingApprovalMap) {
      if (approval.status === "pending") this.pendingApprovalMap.set(approval.id, approval);
      else this.pendingApprovalMap.delete(approval.id);
    }
  }

  // ---------- 委派 ----------
  internalDelegations(): StoredDelegation[] {
    return this.db.read<StoredDelegation[]>(`${LIVE}/hob/delegations.json`, []);
  }

  delegations(): Delegation[] {
    return this.internalDelegations().map(publicDelegation);
  }

  delegation(id: string): Delegation | undefined {
    return this.delegations().find((item) => item.id === id);
  }

  internalDelegation(id: string): StoredDelegation | undefined {
    return this.internalDelegations().find((item) => item.id === id);
  }

  saveDelegation(delegation: StoredDelegation): void {
    this.db.putItem(`${LIVE}/hob/delegations.json`, delegation);
  }

  // ---------- 草稿 ----------
  drafts(): Draft[] {
    return this.db.read<Draft[]>(`${LIVE}/hob/drafts.json`, []);
  }

  draft(id: string): Draft | undefined {
    return this.drafts().find((d) => d.id === id);
  }

  saveDraft(draft: Draft): void {
    this.db.putItem(`${LIVE}/hob/drafts.json`, draft);
  }

  // ---------- 任务 ----------
  /** 任务 id → 目录（在的助手和归档的助手都算），相对数据目录。 */
  private rebuildJobIndex(): Map<string, string> {
    const index = new Map<string, string>();
    for (const root of [LIVE, ARCHIVED]) {
      for (const dir of this.db.allDirs(root, "job.json")) index.set(dir.slice(dir.lastIndexOf("/") + 1), dir);
    }
    this.jobIndex = index;
    return index;
  }

  private findJobDir(id: string): string | undefined {
    return (this.jobIndex ?? this.rebuildJobIndex()).get(id) ?? this.rebuildJobIndex().get(id);
  }

  jobDir(id: string): string {
    return join(this.home, this.findJobDir(id) ?? `${LIVE}/hob/jobs/${id}`);
  }

  jobs(): Job[] {
    return [LIVE, ARCHIVED].flatMap((root) => this.db.items<Job | null>("job.json", root))
      .flatMap(({ item }) => (item ? [item] : []))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 同上，一个一个读，中间让别的请求先跑：上千个任务从磁盘上一口气读完要一秒左右。 */
  async jobsGently(): Promise<Job[]> {
    const out: Job[] = [];
    for (const dir of [LIVE, ARCHIVED].flatMap((root) => this.db.allDirs(root, "job.json"))) {
      const job = this.db.read<Job | null>(`${dir}/job.json`, null);
      if (job) out.push(job);
      await nextTurn();
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  job(id: string): Job | undefined {
    const dir = this.findJobDir(id);
    return dir ? this.db.read<Job | null>(`${dir}/job.json`, null) ?? undefined : undefined;
  }

  saveJob(job: Job): void {
    const dir = this.findJobDir(job.id) ?? `${LIVE}/${job.assistantId}/jobs/${job.id}`;
    this.db.write(`${dir}/job.json`, job);
    this.jobIndex ??= new Map();
    this.jobIndex.set(job.id, dir);
    this.onJobChange?.(job);
  }

  writeReport(jobId: string, text: string): string {
    const path = join(this.jobDir(jobId), "report.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  workerLog(jobId: string): SessionLog {
    return new SessionLog(this.home, `${relative(this.home, this.jobDir(jobId))}/worker.jsonl`);
  }

  /** 任务过程里超长输出的全文：落在任务目录下，页面按路径去拉。 */
  writeStepOutput(jobId: string, stepId: string, text: string): string {
    const safe = stepId.replace(/[^A-Za-z0-9._-]/g, "_");
    const path = join(this.jobDir(jobId), "steps", `${safe}.txt`);
    if (existsSync(path)) return path;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  /** 只返回任务工作目录路径，不创建目录（列文件、清理扫描用）。 */
  workDirPath(jobId: string, assistantId = "hob"): string {
    return join(this.home, this.findJobDir(jobId) ?? `${LIVE}/${assistantId}/jobs/${jobId}`, "work");
  }

  /**
   * 本机任务的默认工作目录：产出文件只能落在这里。
   * 建任务时记录还没写，任务目录还找不到，用 assistantId 定归属（不然会落到主助手名下）。
   */
  workDir(jobId: string, assistantId = "hob"): string {
    return ensureWorkDir(this.home, this.workDirPath(jobId, assistantId));
  }

  /** 旧群补充说明归档；助手和草稿的说明保留。 */
  migrateInstructions(): void {
    for (const { dir, item } of this.db.items<Record<string, unknown> | null>("group.json")) {
      if (!item || !Object.prototype.hasOwnProperty.call(item, "instructions")) continue;
      const { instructions, ...rest } = item;
      if (typeof instructions === "string" && instructions.trim()) {
        const archived = join(this.home, dir, "instructions.archived.md");
        mkdirSync(dirname(archived), { recursive: true });
        if (!existsSync(archived)) writeFileSync(archived, instructions);
      }
      this.db.write(`${dir}/group.json`, rest);
    }
    const drafts = this.db.read<Record<string, unknown>[]>(`${LIVE}/hob/drafts.json`, []);
    if (drafts.some((draft) => draft.instructions !== undefined && typeof draft.instructions !== "string")) {
      this.db.write(`${LIVE}/hob/drafts.json`, drafts.map((draft) => {
        if (draft.instructions === undefined || typeof draft.instructions === "string") return draft;
        const { instructions: _instructions, ...rest } = draft;
        return rest;
      }));
    }
  }

  /** 从已创建的草稿补全旧助手的详细职责，不覆盖已有值。 */
  migrateAssistantDuties(): void {
    const drafts = this.drafts();
    for (const assistant of this.assistants()) {
      if (assistant.dutyLong !== undefined) continue;
      const draft = drafts.find((item) => item.status === "created" && item.createdAssistantId === assistant.id && item.dutyLong);
      if (draft) this.saveAssistant({ ...assistant, dutyLong: draft.dutyLong });
    }
  }

  // ---------- 首次启动 ----------
  ensurePrimary(): Assistant {
    const existing = this.assistant("hob");
    if (existing) return existing;
    const hob: Assistant = {
      id: "hob",
      name: "Hob",
      duty: "主助手",
      sprite: "hob",
      primary: true,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: new Date().toISOString(),
    };
    this.saveAssistant(hob);
    return hob;
  }
}
