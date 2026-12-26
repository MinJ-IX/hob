// 助手管理入站 Webhook 的工具：show_webhook / create_webhook / update_webhook / delete_webhook。
// 权限对齐 create_routine：普通助手只能操作自己的 Webhook；主助手可传 assistantId 代管其他助手。
// 严格安全边界：仅当 userInitiated === true && !externalDriven（用户当面对话触发的轮次）时，
// 才允许创建/修改/删除 Webhook 或取回真实入站地址与密钥；外部/Webhook 触发轮次一律拒绝。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type { Place } from "../../shared/types.ts";
import {
  DEFAULT_ASSISTANT_MAX_PENDING_RUNS,
  DEFAULT_MAX_PENDING_RUNS,
  MAX_PENDING_RUNS_LIMIT,
  type WebhookCredential,
  type WebhookInput,
  type WebhookPatch,
  type WebhookView,
} from "../../shared/webhooks.ts";
import type { HobRuntime } from "./runtime.ts";

type Tool = ToolDefinition<any, any>;

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

const SECRET_USAGE_NOTE =
  "【保密与使用说明】上面的真实入站地址和密钥仅用于在当前合规轮次里直接写入发送方配置或本地脚本，绝不要在聊天回复、笔记、文档、任务说明或给其他助手的消息中复述真实密钥；对外说明或示例请使用 <WEBHOOK_SECRET> 占位符。";

export interface WebhookToolsOptions {
  /** 测试可注入轮次来源；默认读 runtime.router.turnOrigin(assistantId, place)。 */
  turnOrigin?: () => { userInitiated: boolean; externalDriven: boolean };
}

export function buildWebhookTools(
  runtime: HobRuntime,
  assistantId: string,
  place?: Place,
  options: WebhookToolsOptions = {},
): Tool[] {
  const { store, router, webhooks } = runtime;
  const groupId = place?.groupId;
  const topicId = !groupId ? place?.topicId : undefined;
  const assistant = () => {
    const found = store.assistant(assistantId);
    if (!found) throw new Error(`助手不存在：${assistantId}`);
    return found;
  };
  const canActForOthers = () => Boolean(assistant().primary && !groupId);
  const nameOf = (id: string) => store.assistant(id)?.name ?? id;

  const targetOf = (given: unknown): { id: string } | { error: string } => {
    const id = typeof given === "string" ? given.trim() : "";
    if (!id) return { id: assistantId };
    if (!canActForOthers()) return { error: "只有主助手在单聊里才能代管其他助手的 Webhook。" };
    const found = store.assistant(id);
    return found ? { id: found.id } : { error: `没有这个助手：${id}` };
  };

  const whoseWebhook = (targetId: string) => (targetId === assistantId ? "" : t("「{name}」的", { name: nameOf(targetId) }));

  const note = (text: string) => router.addItem(assistantId, { kind: "note", icon: "webhook", text }, place);

  const assertDirectUserTurn = (action: "read_secret" | "mutate"): string | null => {
    const origin = options.turnOrigin ? options.turnOrigin() : router.turnOrigin(assistantId, place);
    if (origin.externalDriven) {
      return action === "read_secret"
        ? "当前轮次包含外部事件或 Webhook 触发内容，禁止读取 Webhook 密钥；请用户在与助手的直接对话中发起请求。"
        : "当前轮次包含外部事件或 Webhook 触发内容，禁止创建、修改或删除 Webhook；请用户在与助手的直接对话中发起操作。";
    }
    if (!origin.userInitiated) {
      return action === "read_secret"
        ? "仅在用户当面对话触发的轮次中才允许读取 Webhook 密钥；后台事件或非用户直接触发的轮次禁止读取。"
        : "仅在用户当面对话触发的轮次中才允许创建、修改或删除 Webhook；当前不是用户直接发起的对话轮次。";
    }
    return null;
  };

  const resolveOwned = (
    webhookId: string,
    givenAssistantId: unknown,
  ): { webhook: WebhookView } | { error: string } => {
    const found = webhooks.get(webhookId);
    const hasExplicitTarget = typeof givenAssistantId === "string" && givenAssistantId.trim().length > 0;
    const target = targetOf(givenAssistantId);
    if ("error" in target) return target;
    if (!found) return { error: `没有这条 Webhook：${webhookId}。${leftSummary(target.id)}` };
    if (hasExplicitTarget) {
      if (found.assistantId !== target.id) {
        return { error: `Webhook「${webhookId}」不属于「${nameOf(target.id)}」。${leftSummary(target.id)}` };
      }
      return { webhook: found };
    }
    if (!canActForOthers() && found.assistantId !== assistantId) {
      return { error: `没有权限操作其他助手的 Webhook：${webhookId}。${leftSummary(assistantId)}` };
    }
    return { webhook: found };
  };

  const formatLine = (webhook: WebhookView): string => {
    const status = webhook.enabled ? "启用中" : "已停用";
    const delivery = webhook.delivery === "job" ? "创建任务" : "发送消息";
    const auth = webhook.auth === "hmac" ? "HMAC-SHA256" : "Bearer";
    const limit = webhook.maxPendingRuns ?? DEFAULT_MAX_PENDING_RUNS;
    return `- ${webhook.name}（${webhook.id}）｜${status}｜${delivery}｜${auth}｜路径 ${webhook.endpointPath}｜密钥 ${webhook.secretMasked}｜单条并发 ${webhook.pendingRuns}/${limit}｜累计 ${webhook.deliveryCount} 次`;
  };

  const leftSummary = (targetId: string): string => {
    const list = webhooks.list().filter((item) => item.assistantId === targetId);
    const owner = targetId === assistantId ? "你" : `「${nameOf(targetId)}」`;
    if (!list.length) return `${owner}现在没有 Webhook。`;
    return `${owner}现有的 Webhook：${list.map((item) => `「${item.name}」（${item.id}）`).join("、")}。`;
  };

  const formatCredentialBlock = (cred: WebhookCredential): string => [
    `入站地址：${cred.url}`,
    `密钥（${cred.webhook.auth === "hmac" ? "HMAC-SHA256 签名密钥" : "Bearer 密钥"}）：${cred.secret}`,
    `curl 示例：\n${cred.curl}`,
    SECRET_USAGE_NOTE,
  ].join("\n");

  return [
    {
      name: "show_webhook",
      label: "查看 Webhook",
      description: `查看入站 Webhook。不填 webhookId 列出当前助手名下的 Webhook 与助手级 Webhook 总并发上限；填 webhookId 查看详情和最近投递记录；在用户当面对话的合规轮次里传 includeSecret: true 可私下取回真实入站地址和密钥用于写入发送方配置或本地脚本。${canActForOthers() ? "主助手在单聊里可传 assistantId 查看其他助手的 Webhook。" : ""}`,
      parameters: Type.Object({
        webhookId: Type.Optional(Type.String({ description: "可选，Webhook 的 id；不填列出全部" })),
        includeSecret: Type.Optional(Type.Boolean({ description: "可选，传 true 且指定 webhookId 时在用户当面对话轮次下取回真实入站地址与密钥（外部触发轮次禁止）" })),
        ...(canActForOthers() ? { assistantId: Type.Optional(Type.String({ description: "可选，操作哪个助手的 Webhook；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const webhookId = typeof params.webhookId === "string" ? params.webhookId.trim() : "";
        const includeSecret = params.includeSecret === true;
        if (!webhookId) {
          if (includeSecret) return fail("取回密钥需要同时指定 webhookId。");
          const target = targetOf(params.assistantId);
          if ("error" in target) return fail(target.error);
          const list = webhooks.list().filter((item) => item.assistantId === target.id);
          const totalLimit = webhooks.assistantLimit(target.id);
          const totalPending = webhooks.assistantPendingRuns(target.id);
          const head = `助手「${nameOf(target.id)}」的 Webhook（共 ${list.length} 条，助手总并发 ${totalPending}/${totalLimit}，默认上限 ${DEFAULT_ASSISTANT_MAX_PENDING_RUNS}）：`;
          if (!list.length) return ok(`${head}\n暂无 Webhook。`);
          return ok([head, ...list.map(formatLine)].join("\n"));
        }
        const resolved = resolveOwned(webhookId, params.assistantId);
        if ("error" in resolved) return fail(resolved.error);
        const found = resolved.webhook;
        const attempts = webhooks.attemptsFor(found.id).slice(0, 10);
        const totalLimit = webhooks.assistantLimit(found.assistantId);
        const totalPending = webhooks.assistantPendingRuns(found.assistantId);
        const lines: string[] = [
          `Webhook「${found.name}」（${found.id}）`,
          `归属助手：${nameOf(found.assistantId)}（${found.assistantId}）`,
          `状态：${found.enabled ? "启用中" : "已停用"}｜投递方式：${found.delivery === "job" ? "创建任务" : "发送消息"}｜鉴权：${found.auth === "hmac" ? "HMAC-SHA256" : "Bearer"}`,
          `入站路径：${found.endpointPath}｜密钥掩码：${found.secretMasked}`,
          `并发：单条 ${found.pendingRuns}/${found.maxPendingRuns ?? DEFAULT_MAX_PENDING_RUNS}｜助手总计 ${totalPending}/${totalLimit}｜累计投递 ${found.deliveryCount} 次`,
        ];
        if (found.eventTypes?.length) lines.push(`事件类型过滤：${found.eventTypes.join(", ")}`);
        if (found.payloadFilter && Object.keys(found.payloadFilter).length) {
          lines.push(`正文过滤：${Object.entries(found.payloadFilter).map(([k, v]) => `${k}=${v}`).join(", ")}`);
        }
        if (found.instruction.trim()) lines.push(`说明：${found.instruction.trim()}`);
        if (attempts.length) {
          lines.push("最近投递：");
          for (const attempt of attempts) {
            const extra = [attempt.eventName, attempt.runId, attempt.reason].filter(Boolean).join(" · ");
            lines.push(`- ${attempt.at}｜${attempt.outcome}（HTTP ${attempt.status}）${extra ? `｜${extra}` : ""}`);
          }
        } else {
          lines.push("最近投递：暂无记录。");
        }
        if (includeSecret) {
          const refused = assertDirectUserTurn("read_secret");
          if (refused) return fail(refused);
          const current = webhooks.currentSecret(found.id);
          if (!current) return fail(`没有这条 Webhook：${found.id}。`);
          if (current.secret) {
            lines.push("", formatCredentialBlock({
              webhook: current.webhook,
              url: current.url,
              secret: current.secret,
              curl: current.curl ?? "",
            }));
          } else {
            lines.push("", `密钥暂不可取回：${current.unavailableReason ?? "请使用 update_webhook 传 rotateSecret: true 换密钥后再取回。"}`);
          }
        }
        return ok(lines.join("\n"));
      },
    },
    {
      name: "create_webhook",
      label: "新增 Webhook",
      description: `新增一条入站 Webhook（仅用户当面对话轮次可用，外部/Webhook 触发轮次禁止调用）。创建后会私下返回真实入站地址与密钥用于直接写入发送方脚本或配置，绝不在对话或文件中复述。${canActForOthers() ? "主助手在单聊里可传 assistantId 为其他助手创建。" : ""}`,
      parameters: Type.Object({
        name: Type.String({ description: "Webhook 名称，如「手机脚本结束」" }),
        instruction: Type.Optional(Type.String({ description: "收到投递后要做的事（留空则让助手自行判断）" })),
        delivery: Type.Optional(Type.Union([Type.Literal("job"), Type.Literal("message")], { default: "job", description: "收到后做什么：job 起后台任务（默认），message 往对话投一条消息" })),
        auth: Type.Optional(Type.Union([Type.Literal("bearer"), Type.Literal("hmac")], { default: "bearer", description: "鉴权方式：bearer（默认）或 hmac" })),
        enabled: Type.Optional(Type.Boolean({ default: true, description: "是否立即启用，默认 true" })),
        eventTypes: Type.Optional(Type.Array(Type.String(), { description: "可选，只收这些事件类型" })),
        payloadFilter: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "可选，正文字段精确过滤（点号写路径）" })),
        maxPendingRuns: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PENDING_RUNS_LIMIT, description: `可选，单条同时没做完的任务上限（1–${MAX_PENDING_RUNS_LIMIT}，默认 ${DEFAULT_MAX_PENDING_RUNS}）` })),
        ...(canActForOthers() ? { assistantId: Type.Optional(Type.String({ description: "可选，操作哪个助手的 Webhook；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const refused = assertDirectUserTurn("mutate");
        if (refused) return fail(refused);
        const target = targetOf(params.assistantId);
        if ("error" in target) return fail(target.error);
        const delivery = params.delivery === "message" ? "message" : "job";
        const input: WebhookInput = {
          name: String(params.name ?? ""),
          assistantId: target.id,
          ...(params.instruction !== undefined ? { instruction: String(params.instruction) } : {}),
          delivery,
          ...(delivery === "message" && groupId ? { groupId } : {}),
          ...(delivery === "message" && !groupId && topicId && target.id === assistantId ? { topicId } : {}),
          ...(params.auth !== undefined ? { auth: params.auth } : {}),
          ...(params.enabled !== undefined ? { enabled: Boolean(params.enabled) } : {}),
          ...(params.eventTypes !== undefined ? { eventTypes: params.eventTypes as string[] } : {}),
          ...(params.payloadFilter !== undefined ? { payloadFilter: params.payloadFilter as Record<string, string> } : {}),
          ...(params.maxPendingRuns !== undefined ? { maxPendingRuns: Number(params.maxPendingRuns) } : {}),
        };
        try {
          const created = webhooks.create(input);
          await note(t("新增{whose} Webhook · {name}", { whose: whoseWebhook(target.id), name: created.webhook.name }));
          return ok([
            `已为「${nameOf(target.id)}」创建 Webhook「${created.webhook.name}」（${created.webhook.id}）。`,
            formatCredentialBlock(created),
          ].join("\n\n"));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "update_webhook",
      label: "修改 Webhook",
      description: `修改一条入站 Webhook 的配置（名称、说明、投递方式、鉴权、开关、事件/正文过滤、单条并发上限），也可传 rotateSecret: true 轮换密钥，或传 assistantMaxPendingRuns 调整该助手的 Webhook 总并发上限（1–${MAX_PENDING_RUNS_LIMIT}，传 null 恢复默认 ${DEFAULT_ASSISTANT_MAX_PENDING_RUNS}）。仅用户当面对话轮次可用。${canActForOthers() ? "主助手在单聊里可传 assistantId 代管其他助手。" : ""}`,
      parameters: Type.Object({
        webhookId: Type.Optional(Type.String({ description: "要修改的 Webhook id（仅调整助手级总并发上限时可省略）" })),
        name: Type.Optional(Type.String()),
        instruction: Type.Optional(Type.String()),
        delivery: Type.Optional(Type.Union([Type.Literal("job"), Type.Literal("message")])),
        auth: Type.Optional(Type.Union([Type.Literal("bearer"), Type.Literal("hmac")])),
        enabled: Type.Optional(Type.Boolean()),
        eventTypes: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
        payloadFilter: Type.Optional(Type.Union([Type.Record(Type.String(), Type.String()), Type.Null()])),
        maxPendingRuns: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: MAX_PENDING_RUNS_LIMIT }), Type.Null()])),
        rotateSecret: Type.Optional(Type.Boolean({ description: "传 true 轮换密钥并私下返回新凭据" })),
        assistantMaxPendingRuns: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: MAX_PENDING_RUNS_LIMIT }), Type.Null()], { description: `可选，调整该助手的 Webhook 总并发上限（1–${MAX_PENDING_RUNS_LIMIT}，传 null 恢复默认 ${DEFAULT_ASSISTANT_MAX_PENDING_RUNS}）` })),
        ...(canActForOthers() ? { assistantId: Type.Optional(Type.String({ description: "可选，操作哪个助手的 Webhook；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const refused = assertDirectUserTurn("mutate");
        if (refused) return fail(refused);
        const webhookId = typeof params.webhookId === "string" ? params.webhookId.trim() : "";
        const hasAssistantLimit = params.assistantMaxPendingRuns !== undefined;
        if (!webhookId && !hasAssistantLimit) {
          return fail("请提供 webhookId（修改某条 Webhook），或提供 assistantMaxPendingRuns（调整助手总并发上限）。");
        }
        try {
          const outputs: string[] = [];
          let targetAssistantId: string | undefined;
          let credential: WebhookCredential | undefined;

          if (webhookId) {
            const resolved = resolveOwned(webhookId, params.assistantId);
            if ("error" in resolved) return fail(resolved.error);
            const found = resolved.webhook;
            targetAssistantId = found.assistantId;

            const patch: WebhookPatch = {};
            if (params.name !== undefined) patch.name = String(params.name);
            if (params.instruction !== undefined) patch.instruction = String(params.instruction);
            if (params.delivery !== undefined) {
              patch.delivery = params.delivery;
              if (params.delivery === "job") {
                patch.groupId = null;
                patch.topicId = null;
              }
            }
            if (params.auth !== undefined) patch.auth = params.auth;
            if (params.enabled !== undefined) patch.enabled = Boolean(params.enabled);
            if (params.eventTypes !== undefined) patch.eventTypes = params.eventTypes;
            if (params.payloadFilter !== undefined) patch.payloadFilter = params.payloadFilter;
            if (params.maxPendingRuns !== undefined) patch.maxPendingRuns = params.maxPendingRuns;

            const hasTriggerChanges = Object.keys(patch).length > 0;
            let updatedView = found;
            if (hasTriggerChanges) {
              const res = webhooks.updateWithCredential(found.id, patch);
              if (!res) return fail(`没有这条 Webhook：${found.id}。`);
              updatedView = res.webhook;
              if (res.credential) credential = res.credential;
            }
            if (params.rotateSecret === true && !credential) {
              const rotated = webhooks.rotateSecret(found.id);
              if (!rotated) return fail(`没有这条 Webhook：${found.id}。`);
              updatedView = rotated.webhook;
              credential = rotated;
            }
            if (hasTriggerChanges || params.rotateSecret === true) {
              await note(t("修改{whose} Webhook · {name}", { whose: whoseWebhook(updatedView.assistantId), name: updatedView.name }));
              outputs.push(`已更新 Webhook「${updatedView.name}」（${updatedView.id}）。`);
            }
          }

          if (hasAssistantLimit) {
            const target = targetAssistantId ? { id: targetAssistantId } : targetOf(params.assistantId);
            if ("error" in target) return fail(target.error);
            const limitRes = webhooks.setAssistantLimit(target.id, params.assistantMaxPendingRuns as number | null);
            await note(t("调整{whose} Webhook 总并发上限为 {limit}", { whose: whoseWebhook(target.id), limit: limitRes.maxPendingRuns }));
            outputs.push(`已将「${nameOf(target.id)}」的 Webhook 总并发上限设为 ${limitRes.maxPendingRuns}${limitRes.customized ? "" : "（默认）"}。`);
          }

          if (credential) {
            outputs.push("", formatCredentialBlock(credential));
          }
          return ok(outputs.join("\n"));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    },
    {
      name: "delete_webhook",
      label: "删除 Webhook",
      description: `删除一条入站 Webhook（发送方会立刻收到 404）。仅用户当面对话轮次可用。${canActForOthers() ? "主助手在单聊里可传 assistantId 删除其他助手的 Webhook。" : ""}`,
      parameters: Type.Object({
        webhookId: Type.String({ description: "要删除的 Webhook id" }),
        ...(canActForOthers() ? { assistantId: Type.Optional(Type.String({ description: "可选，操作哪个助手的 Webhook；不填是你自己的" })) } : {}),
      }),
      execute: async (_id, params: any) => {
        const refused = assertDirectUserTurn("mutate");
        if (refused) return fail(refused);
        const webhookId = String(params.webhookId ?? "").trim();
        const resolved = resolveOwned(webhookId, params.assistantId);
        if ("error" in resolved) return fail(resolved.error);
        const found = resolved.webhook;
        const removed = webhooks.remove(found.id);
        if (!removed) return fail(`没有这条 Webhook：${webhookId}。`);
        await note(t("删除了{whose} Webhook「{name}」", { whose: whoseWebhook(found.assistantId), name: found.name }));
        return ok(`已删除 Webhook「${found.name}」（${found.id}）。${leftSummary(found.assistantId)}`);
      },
    },
  ];
}
