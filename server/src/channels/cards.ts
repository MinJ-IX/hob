// 聊天里的卡片在 Hob 里存在哪：普通卡片是 CardRecord，助手的提问是 Approval，命令的选单当场拼出来。
// 找到它、存用户填的、交上去，都在这里换成同一套（CardPort），按下以后走的是和网页一样的路。
import { describeCardActions, type Card } from "simple-intelligent-ui";
import { answerApproval, answerCard, createFromDraft, dismissDraft, saveCardValues } from "../actions.ts";
import { t } from "../../../shared/i18n.ts";
import type { CardRecord, Draft } from "../../../shared/types.ts";
import { parseNodeKey } from "../ownership.ts";
import type { HobRuntime } from "../runtime.ts";
import { approvalAnswer, approvalCard, short, type CardPort, type ChatCard } from "./card-chat.ts";
import { menuCard, pickMenu } from "./commands.ts";
import type { ChannelManager } from "./manager.ts";
import { problem } from "./nodes.ts";
import type { ChannelPost } from "./store.ts";

export const isMenu = (cardId: string): boolean => cardId.startsWith("/");

export const recordCard = (record: CardRecord, draft?: Record<string, unknown>): ChatCard => ({
  id: record.id,
  card: record.card,
  record: draft && record.status === "open" ? { ...record, values: { ...record.values, ...draft } } : record,
  login: Boolean(record.secret || record.appInstall || record.appEnv || record.setup),
});

export const isDraft = (cardId: string): boolean => cardId.startsWith("draft:");

/** 新助手的草稿：看一眼写了什么，点一下就建。要改哪里直接跟助手说。 */
export function draftCard(draft: Draft): ChatCard {
  const rows: [string, string | undefined][] = [
    [t("职责"), draft.dutyLong || draft.duty], [t("工作目录"), draft.cwd], [t("对话方式"), draft.topics ? t("多话题") : t("单会话")],
    [t("补充提示词"), draft.instructions && short(draft.instructions, 300)], [t("定时任务"), draft.routinesText], [t("执行前确认"), draft.askFirst.join("、")],
  ];
  const options = [{ value: "create", text: t("创建") }, { value: "dismiss", text: t("不创建") }], pending = draft.status === "pending";
  const values = { pick: draft.status === "created" ? "create" : "dismiss" };
  return {
    id: `draft:${draft.id}`,
    card: { header: { title: t("新助手：{name}", { name: draft.name }) }, body: { elements: [
      { tag: "markdown", content: rows.flatMap(([name, value]) => (value ? [`**${name}**：${value}`] : [])).join("\n\n") },
      { tag: "select_static", name: "pick", ...(pending ? {} : { label: t("选择") }), options },
    ] } } as Card,
    record: { status: pending ? "open" : "done", ...(pending ? {} : { values, result: { action: {}, values } }) },
  };
}

export function findCard(channels: ChannelManager, post: ChannelPost, id: string): ChatCard | undefined {
  const { store } = channels.runtime;
  if (isMenu(id)) return menuCard(channels, post, id);
  if (isDraft(id)) { const draft = store.draft(id.slice(6)); return draft && draftCard(draft); }
  const approval = store.approval(id);
  if (approval) return approvalCard(approval, post.values);
  const record = store.card(id);
  return record && recordCard(record, post.values);
}

export function cardPort(channels: ChannelManager, post: ChannelPost): CardPort {
  const { runtime, store } = channels;
  /** 网页那边存不了草稿的（提问、插件的卡）：填到一半的先记在这条消息上 */
  const keepsOwn = (id: string) => Boolean(runtime.store.approval(id)) || runtime.store.card(id)?.owner.type === "plugin";
  return {
    find: (id) => findCard(channels, post, id),
    save: async (id, values) => {
      if (!keepsOwn(id)) return problem(saveCardValues(runtime, id, { values }));
      store.savePost(Object.assign(post, { values: { ...post.values, ...values } }));
      return undefined;
    },
    answer: async (id, actionId, given) => {
      if (isMenu(id)) return pickMenu(channels, parseNodeKey(post.node)!, post.line, id, actionId);
      if (isDraft(id)) {
        const create = describeCardActions(findCard(channels, post, id)!.card).find((action) => action.id === actionId)?.optionValue === "create";
        return problem(create ? await createFromDraft(runtime, id.slice(6)) : dismissDraft(runtime, id.slice(6)));
      }
      const values = { ...post.values, ...given }, approval = runtime.store.approval(id);
      return problem(approval
        ? await answerApproval(runtime as HobRuntime, id, approvalAnswer(approval, actionId, values))
        : await answerCard(runtime, id, { action: {}, action_id: actionId, form_value: values }));
    },
  };
}
