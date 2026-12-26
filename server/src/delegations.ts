import { t } from "../../shared/i18n.ts";
import type { Delegation, Place } from "../../shared/types.ts";
import { filterSafeFiles } from "./files.ts";
import { newId } from "./ids.ts";
import { jobResultEvent } from "./jobs.ts";
import type { HobRuntime } from "./runtime.ts";
import { publicDelegation, type StoredDelegation } from "./store.ts";

/** 转交状态由接手助手的回合、任务、群话题和审批共同决定。 */
export class DelegationManager {
  recovering = false;
  /** 用户没点卡片、直接打字回应了提问的转交：读到那句话的一轮还没开始，先不收尾。 */
  readonly answering = new Set<string>();
  private delivering = new Set<string>();

  constructor(private readonly runtime: HobRuntime) {
    runtime.bus.subscribe((event) => {
      if (this.recovering) return;
      if (event.type === "job" && event.job.delegationId) this.update(event.job.delegationId);
      if (event.type === "group_removed") this.topicEnded(event.id, "群话题已归档，未收到结论。", { failed: true });
      if (event.type === "approval") {
        for (const delegation of runtime.store.delegations()) {
          if (delegation.approvalIds?.includes(event.approval.id) || (event.approval.jobId && delegation.jobIds.includes(event.approval.jobId))) this.update(delegation.id);
        }
      }
    });
  }

  async start(
    from: string,
    to: string,
    text: string,
    files: string[] = [],
    signal?: AbortSignal,
    fromTopicId?: string,
    options?: { externalDriven?: boolean; fromGroupId?: string },
  ): Promise<Delegation> {
    const source = this.runtime.store.assistant(from);
    const target = this.runtime.store.assistant(to);
    if (!source || !target || from === to) throw new Error("目标助手不存在或不能转交给自己。");
    const fromGroupId = options?.fromGroupId || undefined;
    const sourceGroup = fromGroupId ? this.runtime.store.group(fromGroupId) : undefined;
    if (fromGroupId && !sourceGroup) throw new Error(`群不存在：${fromGroupId}`);
    signal?.throwIfAborted();
    const externalDriven = Boolean(options?.externalDriven);
    const stored: StoredDelegation = {
      id: newId("dg-"),
      from,
      to,
      text,
      ...(files.length ? { files } : {}),
      createdAt: new Date().toISOString(),
      status: "running",
      jobIds: [],
      approvalIds: [],
      ...(fromGroupId ? { fromGroupId } : fromTopicId ? { fromTopicId } : {}),
      ...(externalDriven ? { externalDriven: true } : {}),
    };
    const delegation = publicDelegation(stored);
    this.runtime.store.saveDelegation(stored);
    const fromPlace = !fromGroupId && fromTopicId ? { topicId: fromTopicId } : undefined;
    try {
      if (fromGroupId) {
        this.runtime.groups.appendItem(fromGroupId, from, { kind: "delegation", delegationId: delegation.id });
        this.publishGroup(fromGroupId);
      } else {
        await this.runtime.router.addItem(from, { kind: "delegation", delegationId: delegation.id }, fromPlace);
      }
      signal?.throwIfAborted();
      await this.runtime.router.addForwarded(to, text, delegation.id, from, files);
      signal?.throwIfAborted();
    } catch (error) {
      this.turnEnded(delegation.id, error instanceof Error ? error.message : String(error), true);
      throw error;
    }
    this.runtime.bus.emit({ type: "delegation", delegation });
    const relayDetails = files.length || externalDriven
      ? { ...(files.length ? { files } : {}), ...(externalDriven ? { externalDriven: true } : {}) }
      : undefined;
    let relayPrefix = `转自「${source.name}」：`;
    if (sourceGroup) {
      if (sourceGroup.parentId) {
        const hostName = this.runtime.store.group(sourceGroup.parentId)?.name ?? sourceGroup.parentId;
        relayPrefix = `转自群「${hostName}」话题「${sourceGroup.name}」的「${source.name}」：`;
      } else {
        relayPrefix = `转自群「${sourceGroup.name}」综合的「${source.name}」：`;
      }
    }
    void this.runtime.router.relay(to, `${relayPrefix}${text}`, delegation.id, relayDetails, text).catch((error: unknown) => {
      this.turnEnded(delegation.id, error instanceof Error ? error.message : String(error), true);
    });
    return delegation;
  }

  private publishGroup(groupId: string | undefined): void {
    if (!groupId) return;
    const group = this.runtime.store.group(groupId);
    if (!group) return;
    this.runtime.groups.publish(groupId);
    if (group.parentId) this.runtime.groups.publish(group.parentId);
  }

  retry(record: Delegation): Promise<Delegation> {
    let files = record.files;
    if (!files) {
      // 旧版只把附件记在接手助手的转来消息上。
      const forwarded = this.runtime.router.messageHistory(record.to).find((item) => item.kind === "user" && item.from?.delegationId === record.id);
      if (forwarded?.kind === "user") files = forwarded.files;
    }
    const stored = this.runtime.store.internalDelegation(record.id);
    const options = stored?.externalDriven || record.fromGroupId
      ? {
          ...(stored?.externalDriven ? { externalDriven: true } : {}),
          ...(record.fromGroupId ? { fromGroupId: record.fromGroupId } : {}),
        }
      : undefined;
    return this.start(record.from, record.to, record.text, files, undefined, record.fromGroupId ? undefined : record.fromTopicId, options);
  }

  /** 用户停掉它（在哪一边停都一样）：接手的助手这一轮、它派的任务、在等的提问都停下，结果只告诉发起的助手一句。 */
  async stop(id: string): Promise<boolean> {
    const { store, router, jobs } = this.runtime, record = store.internalDelegation(id);
    if (!record || record.reportedAt || record.pendingResult || !["running", "waiting"].includes(record.status)) return false;
    const place = record.toTopicId ? { topicId: record.toTopicId } : undefined, working = router.currentDelegation(record.to, place) === id;
    const told = `用户停止了转交给「${store.assistant(record.to)?.name ?? record.to}」的事，不用再接着办，也不用重新转交。原请求：${record.text}`;
    const delegation: StoredDelegation = { ...record, status: "interrupted", endedAt: new Date().toISOString(), pendingResult: told };
    store.saveDelegation(delegation);
    this.runtime.bus.emit({ type: "delegation", delegation: publicDelegation(delegation) });
    this.publishGroup(delegation.fromGroupId);
    this.deliverResult(delegation);
    if (working) {
      router.clearCurrentDelegation(record.to, place);
      await router.stop(record.to, place);
    }
    if (record.approvalIds?.some((approvalId) => store.approval(approvalId)?.status === "pending")) router.expirePendingApprovals(record.to, place);
    for (const jobId of record.jobIds) if (["queued", "running", "waiting"].includes(store.job(jobId)?.status ?? "")) await jobs.stop(jobId);
    return true;
  }

  addJob(id: string, jobId: string): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.jobIds.includes(jobId)) return;
    this.runtime.store.saveDelegation({ ...record, jobIds: [...record.jobIds, jobId] });
  }

  addFile(id: string, path: string): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.reportedAt || record.pendingResult || record.resultFiles?.includes(path)) return;
    this.runtime.store.saveDelegation({ ...record, resultFiles: [...(record.resultFiles ?? []), path] });
  }

  addTopic(id: string, topicId: string): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.reportedAt || record.pendingResult || record.topics?.[topicId] === "pending") return;
    this.runtime.store.saveDelegation({ ...record, topics: { ...record.topics, [topicId]: "pending" } });
  }

  private forTopic(topicId: string): StoredDelegation | undefined {
    return this.runtime.store.internalDelegations().find((record) => record.topics?.[topicId] === "pending" && !record.pendingResult && !record.reportedAt);
  }

  pendingDelegationForTopic(topicId: string): string | undefined {
    return this.forTopic(topicId)?.id;
  }

  resumeForTopic(topicId: string): string | undefined {
    const record = this.forTopic(topicId);
    return record && this.resume(record.id) ? record.id : undefined;
  }

  topicEnded(topicId: string, result: string, options: { files?: string[]; failed?: boolean } = {}): void {
    const record = this.forTopic(topicId);
    if (!record) return;
    const reply = [record.reply, result].filter(Boolean).join("\n");
    const files = filterSafeFiles(options.files, this.runtime.home);
    this.runtime.store.saveDelegation({
      ...record, reply,
      topics: { ...record.topics, [topicId]: options.failed ? "failed" : "done" },
      ...(files.length ? { resultFiles: filterSafeFiles([...(record.resultFiles ?? []), ...files], this.runtime.home) } : {}),
    });
    this.update(record.id);
  }

  addApproval(id: string, approvalId: string): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record) return;
    this.runtime.store.saveDelegation({ ...record, approvalIds: [...(record.approvalIds ?? []), approvalId] });
    this.update(id);
  }

  /** 将进行中的转交挪到目标助手的指定话题：持久化 toTopicId 并立即推给发起方卡片。 */
  moveToTopic(id: string, topicId: string): Delegation | undefined {
    const record = this.runtime.store.internalDelegation(id);
    if (
      !record ||
      record.reportedAt ||
      record.pendingResult ||
      record.status === "interrupted" ||
      record.status === "returned" ||
      record.turnFinished
    ) {
      return undefined;
    }
    const next: StoredDelegation = { ...record, toTopicId: topicId };
    this.runtime.store.saveDelegation(next);
    const pub = publicDelegation(next);
    this.runtime.bus.emit({ type: "delegation", delegation: pub });
    return pub;
  }

  turnEnded(id: string, reply: string, failed = false): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.turnFinished) return;
    const replies = [record.reply, reply].filter(Boolean).join("\n");
    this.runtime.store.saveDelegation({ ...record, reply: replies, turnFinished: true, ...(failed ? { turnFailed: true } : {}) });
    this.update(id);
  }

  /**
   * 转交里派的任务结束了、或用户答了转交里的提问：结果先回到目标助手，它这一轮可能接着再派任务、再问用户。
   * 这一轮跑完、名下没有在跑的任务，转交才算结束，Hob 才收到结果；
   * 否则目标助手还在处理时 Hob 就会收到「已结束」，另开任务和它冲突。
   * 调用方要在发出 job/approval 事件之前调用，再用 router.relay 把结果送给目标助手。
   * 返回 false 表示转交已经回流过（或已退回），结果按普通事件处理。
   */
  resume(id: string): boolean {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.reportedAt || record.pendingResult || record.status === "returned" || record.status === "interrupted") return false;
    const { turnFailed: _failed, ...rest } = record;
    this.runtime.store.saveDelegation({ ...rest, turnFinished: false });
    return true;
  }

  returnTo(id: string, text: string, reason: string, options?: { externalDriven?: boolean }): void {
    const record = this.runtime.store.internalDelegation(id);
    if (!record || record.turnFinished) throw new Error("转交已结束，无法退回");
    this.runtime.store.saveDelegation({
      ...record,
      status: "returned",
      reply: `退回：${reason}`,
      returnedText: text,
      turnFinished: true,
      ...(options?.externalDriven || record.externalDriven ? { externalDriven: true } : {}),
    });
    this.update(id);
  }

  update(id: string): void {
    const { store, bus } = this.runtime;
    const record = store.internalDelegation(id);
    if (!record || record.reportedAt || record.status === "interrupted") return;
    if (record.pendingResult) { this.deliverResult(record); return; }
    const jobs = record.jobIds.map((jobId) => store.job(jobId));
    const waiting = jobs.some((job) => job?.status === "waiting") || store.pendingApprovals().some((approval) => approval.status === "pending" && (record.approvalIds?.includes(approval.id) || (approval.jobId && record.jobIds.includes(approval.jobId))));
    const topics = Object.values(record.topics ?? {});
    const active = this.answering.has(id) || topics.includes("pending") || jobs.some((job) => job && ["queued", "running", "waiting"].includes(job.status));
    const failed = topics.includes("failed") || record.turnFailed || jobs.some((job) => !job || job.status === "stuck" || job.status === "failed");
    const status = record.status === "returned" ? "returned" : waiting ? "waiting" : !record.turnFinished || active ? "running" : failed ? "stuck" : "done";
    const complete = record.turnFinished && !active && !waiting;
    const now = new Date().toISOString();
    const next: StoredDelegation = { ...record, status, ...(complete ? { endedAt: now } : {}) };
    if (complete) {
      const files = filterSafeFiles([...(record.resultFiles ?? []), ...jobs.flatMap((job) => job?.files ?? [])], this.runtime.home);
      if (files.length) next.resultFiles = files;
      const reports = jobs.map((job) => {
        if (!job) return "任务记录丢失";
        return jobResultEvent(job);
      });
      const name = store.assistant(record.to)?.name ?? record.to;
      const message = record.status === "returned"
        ? `转交给「${name}」的事已退回：${record.reply}。原请求：${record.text}\n交回内容：${record.returnedText ?? record.text}\n「${name}」已退回过一次。`
        : record.turnFailed
          ? `转交给「${name}」的事没有办完，中途出错停下了。\n${record.reply}`
          : `转交给「${name}」的事已结束：${record.reply || "（没有回复）"}`;
      next.pendingResult = `${message}\n${reports.join("\n")}`;
    }
    store.saveDelegation(next);
    bus.emit({ type: "delegation", delegation: publicDelegation(next) });
    this.publishGroup(next.fromGroupId);
    if (next.pendingResult) this.deliverResult(next);
  }

  private markReported(id: string, expectedPending: string): void {
    const current = this.runtime.store.internalDelegation(id);
    if (!current || current.reportedAt || current.pendingResult !== expectedPending) return;
    const { pendingResult: _pending, ...rest } = current;
    const next = { ...rest, reportedAt: new Date().toISOString() };
    this.runtime.store.saveDelegation(next);
    this.runtime.bus.emit({ type: "delegation", delegation: publicDelegation(next) });
    this.publishGroup(next.fromGroupId);
  }

  private deliverResult(record: StoredDelegation): void {
    if (!record.pendingResult || this.delivering.has(record.id)) return;
    this.delivering.add(record.id);
    const urgent = record.status === "stuck" || record.status === "interrupted";
    const files = filterSafeFiles(record.resultFiles, this.runtime.home);
    if (record.fromGroupId) {
      const live = this.runtime.store.group(record.fromGroupId);
      if (!live) {
        console.error(`群转交结果无法投递（群 ${record.fromGroupId} 已归档或不存在，delegation=${record.id}），标记已结束`);
        this.markReported(record.id, record.pendingResult);
        this.delivering.delete(record.id);
        return;
      }
      const recipient = live.members.includes(record.from) ? record.from : live.ownerId;
      const deliveryId = `delegation:${record.id}`;
      const expectedPending = record.pendingResult;
      void (async () => {
        if (this.runtime.router.hasDeliveredEvent(recipient, { groupId: live.id }, deliveryId)) {
          this.markReported(record.id, expectedPending);
          return;
        }
        const name = this.runtime.store.assistant(record.to)?.name ?? record.to;
        if (live.parentId && live.closedAt) {
          this.runtime.groups.reopenForResult(live.id, t("「{name}」交回了转交的结果，话题已重新打开", { name }));
        }
        await this.runtime.groups.deliverEvent(live.id, recipient, expectedPending, "", {
          workDone: true,
          userInitiated: false,
          ...(record.externalDriven ? { externalDriven: true } : {}),
          bypassBusy: urgent,
          ...(files.length ? { files } : {}),
          deliveryId,
          onDelivered: () => this.markReported(record.id, expectedPending),
        });
        if (this.runtime.router.hasDeliveredEvent(recipient, { groupId: live.id }, deliveryId)) {
          this.markReported(record.id, expectedPending);
        } else {
          console.error(`群转交结果投递未完成（delegation=${record.id}, group=${live.id}），保留待投递状态`);
        }
      })().catch((error) => console.error("群转交结果投递失败：", error)).finally(() => this.delivering.delete(record.id));
      return;
    }
    const fromPlace = record.fromTopicId ? { topicId: record.fromTopicId } : undefined;
    const deliverPromise = record.externalDriven
      ? this.runtime.router.delegationResult(record.from, record.id, record.pendingResult, urgent, fromPlace, files.length ? files : undefined, true)
      : files.length
        ? this.runtime.router.delegationResult(record.from, record.id, record.pendingResult, urgent, fromPlace, files)
        : this.runtime.router.delegationResult(record.from, record.id, record.pendingResult, urgent, fromPlace);
    void deliverPromise.then((received) => {
      if (!received) {
        console.error(`转交结果投递未完成（delegation=${record.id}, from=${record.from}），保留待投递状态`);
        return;
      }
      this.markReported(record.id, record.pendingResult!);
    }).catch((error) => console.error("转交结果投递失败：", error)).finally(() => this.delivering.delete(record.id));
  }

  recover(): void {
    this.recovering = false;
    for (const record of this.runtime.store.internalDelegations()) {
      if (record.pendingResult && !record.reportedAt) { this.deliverResult(record); continue; }
      if (record.reportedAt || !["running", "waiting", "returned"].includes(record.status)) continue;
      const pendingTopics = Object.entries(record.topics ?? {}).filter(([, status]) => status === "pending");
      if (pendingTopics.length) {
        // 进程里的旧回合已停止，话题仍能接着处理。已送到的结论可能还没从委派的等待清单上划掉。
        this.runtime.store.saveDelegation({ ...record, turnFinished: true });
        for (const [id] of pendingTopics) {
          const handover = this.runtime.store.group(id)?.handover;
          if (!handover) this.topicEnded(id, "群话题已归档，未收到结论。", { failed: true });
          else if (handover.deliveredAt && handover.result) this.topicEnded(id, handover.result, { files: handover.resultFiles });
        }
        continue;
      }
      if (record.jobIds.some((id) => { const job = this.runtime.store.job(id); return job && ["running", "queued", "waiting"].includes(job.status); })) continue;
      // 目标助手在等用户选：审批卡重启后还在，答了照常继续，不算中断
      if (record.approvalIds?.some((id) => this.runtime.store.approval(id)?.status === "pending")) continue;
      if (record.topics && record.turnFinished) { this.update(record.id); continue; }
      const now = new Date().toISOString();
      const next: Delegation = { ...record, status: "interrupted", endedAt: now, reportedAt: now };
      this.runtime.store.saveDelegation(next);
      this.runtime.bus.emit({ type: "delegation", delegation: publicDelegation(next) });
      const name = this.runtime.store.assistant(record.to)?.name ?? record.to;
      if (record.fromGroupId) {
        const live = this.runtime.store.group(record.fromGroupId);
        if (!live) continue;
        const recipient = live.members.includes(record.from) ? record.from : live.ownerId;
        this.publishGroup(live.id);
        void (async () => {
          if (live.parentId && live.closedAt) {
            this.runtime.groups.reopenForResult(live.id, t("「{name}」交回了转交的结果，话题已重新打开", { name }));
          }
          await this.runtime.groups.deliverEvent(
            live.id,
            recipient,
            `转交给「${name}」的事因服务重启中断`,
            "",
            {
              workDone: true,
              userInitiated: false,
              bypassBusy: true,
              ...(record.externalDriven ? { externalDriven: true } : {}),
              deliveryId: `delegation-interrupted:${record.id}`,
            },
          );
        })().catch((error) => console.error("群中断转交通知投递失败：", error));
        continue;
      }
      const fromPlace = record.fromTopicId ? { topicId: record.fromTopicId } : undefined;
      void (async () => {
        if (record.fromTopicId) {
          await this.runtime.router.reopenForEvent(
            record.from,
            fromPlace,
            t("「{name}」交回了转交的结果，话题已重新打开", { name }),
          );
        }
        await this.runtime.router.event(
          record.from,
          `转交给「${name}」的事因服务重启中断`,
          { urgent: true, ...(record.externalDriven ? { externalDriven: true } : {}) },
          fromPlace,
        );
      })().catch((error) => console.error("中断转交通知投递失败：", error));
    }
  }
}
