import { restrictLoginScope } from "./login-auto.ts";
import { t } from "../../shared/i18n.ts";
import { allowAlwaysRuleText, askFirstRuleText, matchesRememberRule } from "../../shared/rules.ts";
import { parseSprite } from "../../shared/sprites.ts";
import { faceById } from "../../shared/faces.ts";
import { spriteForFace } from "./faces.ts";
import { ensureFacePicture } from "./avatar-auto.ts";
import { EMBLEM_MAX, clampLookText } from "../../shared/look.ts";
import type { AnswerApprovalBody, Approval, ApprovalAnswer, ApprovalQuestion, Assistant, CardActionRequest, CardElement, CardRecord, CardValuesRequest, Draft, FillLoginCandidate, LoginEntryApproval, LoginFlowState } from "../../shared/types.ts";
import { applyCardAction, applyCardValues, cardAnswerText, cardElementChildren, cardPlainText, cardTitle, checkNumericFieldValue, CUSTOM_OPTION_VALUE, freezeCard, isCardField, validateCard } from "simple-intelligent-ui";
import { newId } from "./ids.ts";
import { placeOf, sessionKey } from "./place.ts";
import { checkAssistantModels } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { clampDuty } from "./text.ts";
import { monthDayText } from "./time.ts";
import { cronToChinese } from "../../shared/cron-text.ts";
import { validate } from "./routines.ts";
import { MAX_APP_CARD_ACTION_BODY_BYTES, MAX_CARD_ACTION_BODY_BYTES, MAX_CARD_FIELD_BYTES, MAX_CARD_RECORD_BYTES, MAX_CARD_VALUES_BODY_BYTES, publicCardRecord, type PluginCardSettlement } from "./cards.ts";
import { answerAppEnvCard, answerAppInstallCard } from "./app-cards.ts";
import { answerConfirmCard, answerSetupCard } from "./setup-cards.ts";
import { desktopProfile } from "./desktop-tools.ts";
import {
  applyBrowserPermissions,
  applyFedCmDecision,
  formatPermissionNames,
  handleHttpAuthOnCurrentPage,
} from "./desktop-browser-ui.ts";
import { DesktopScreenError } from "./desktop-screens.ts";
import { candidateId, fillCandidate, fillLoginPage, findMatchingCredential, hideSecrets, isIsolatedScreen, MAX_LOGIN_NOTES, pageInfo, presentPasskeyLogin, registerPasskey, rememberAutoLogin, savedUriFor, settlePasskeyOutcome, siteNameOf, type LoginDesktopTarget } from "./login.ts";
import { cancelLoginFlowForApproval, LoginTargetMismatchError, recheckSelfLoginOutcome } from "./login-flow.ts";
import { disposePasskeySessionByKey, type PasskeyOutcome } from "./passkey.ts";
import { credentialUriText } from "./uri-match.ts";
import { generateSaveAndFill, newPasswordModeText, passwordCharactersText, NewPasswordError } from "./new-password.ts";
import { CWD_IMMUTABLE, PRIMARY_CWD_FORBIDDEN, isWorkspaceCwdChanged, normalizeWorkspaceCwdInput, validateWorkspaceCwd } from "./workspace.ts";
import { answerAppReleaseApproval } from "./app-publish.ts";
import { deliverApprovalAnswer, resumeApprovalDelegation } from "./approval-answer.ts";
import { setTopicRule } from "./topic-config.ts";
import { redactDesktopProxySecrets } from "./desktop-proxy.ts";
import { saveSecretField } from "./settings-areas.ts";

export interface ActionResult {
  status: number;
  body: unknown;
}

/** 其他想法的长度上限（字）。 */
export const MAX_ANSWER_TEXT = 1000;

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isValidTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

function isValidDateTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return false;
  if (!isValidDate(match[1]!) || !isValidTime(match[2]!)) return false;
  if (match[3] !== undefined) {
    const sec = Number(match[3]);
    if (sec < 0 || sec > 59) return false;
  }
  return true;
}

/** 一张卡问了几个问题时的答案：每个问题都要有，缺一个就不收。 */
function readAnswers(questions: ApprovalQuestion[], input: AnswerApprovalBody): { answers: ApprovalAnswer[] } | { error: string } {
  const given = Array.isArray(input.answers) ? input.answers : [];
  const answers: ApprovalAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const n = index + 1;
    const item = given[index];
    const key = item?.key;
    const text = typeof item?.text === "string" ? item.text.trim() : "";
    if (question.input) {
      if (key) return { error: `第 ${n} 个问题是填空题，不能按选项回答` };
      if (!text) return { error: `第 ${n} 个问题还没答：请填写「${question.title}」。` };
      if (text.length > MAX_ANSWER_TEXT) return { error: `第 ${n} 个问题的回答最多 ${MAX_ANSWER_TEXT} 字` };
      if (question.input === "number" && !Number.isFinite(Number(text))) {
        return { error: `第 ${n} 个问题需要填写有效数字：「${text}」不是数字。` };
      }
      if (question.input === "date" && !isValidDate(text)) {
        return { error: `第 ${n} 个问题需要填写合法日期（YYYY-MM-DD）：「${text}」格式不对。` };
      }
      if (question.input === "time" && !isValidTime(text)) {
        return { error: `第 ${n} 个问题需要填写合法时间（HH:MM）：「${text}」格式不对。` };
      }
      answers.push({ text });
      continue;
    }
    const option = key ? question.options.find((choice) => choice.key === key) : undefined;
    if (key && !option) return { error: `第 ${n} 个问题没有这个选项：${key}` };
    if (!option && !text) return { error: `第 ${n} 个问题还没答：「${question.title}」要选一个选项，或者自己写一句。` };
    if (text.length > MAX_ANSWER_TEXT) return { error: `第 ${n} 个问题的回答最多 ${MAX_ANSWER_TEXT} 字` };
    answers.push(option ? { key: option.key } : { text });
  }
  return { answers };
}

/** 多问题卡回给助手的文字：一行一个问题，没按推荐答的标出推荐的是哪个；填空题直接写答案值。 */
function answersText(approval: Approval, questions: ApprovalQuestion[], answers: ApprovalAnswer[], note: string): string {
  const lines = [`用户回答了「${approval.title}」：`];
  questions.forEach((question, index) => {
    const answer = answers[index]!;
    if (question.input) {
      lines.push(`${index + 1}. ${question.title}：${answer.text ?? ""}`);
    } else if (answer.key) {
      const label = question.options.find((option) => option.key === answer.key)?.label ?? "";
      const tip = question.recommended && question.recommended !== answer.key ? `（推荐的是 ${question.recommended}）` : "";
      lines.push(`${index + 1}. ${question.title}：选了 ${answer.key}：${label}${tip}`);
    } else {
      lines.push(`${index + 1}. ${question.title}：没有选给出的选项，而是回复：${answer.text}`);
    }
  });
  if (note) lines.push(`补充：${note}`);
  return lines.join("\n");
}

/** 答案的去向：转交回合回到目标助手，群里回到群会话，其余回到这个助手的对话。 */
async function routeAnswer(runtime: HobRuntime, approval: Approval, reply: string, delegationId?: string, deliveryId?: string): Promise<void> {
  if (delegationId) {
    void runtime.router.relay(approval.assistantId, reply, delegationId, { userInitiated: true, ...(deliveryId ? { deliveryId } : {}) }).catch(() => runtime.delegations.turnEnded(delegationId, "目标助手处理失败", true));
  } else await runtime.router.answerEvent(approval.assistantId, reply, placeOf(approval), deliveryId);
}

function cardElements(card: CardRecord): CardElement[] {
  const result: CardElement[] = [];
  const visit = (elements: readonly CardElement[]) => {
    for (const element of elements) {
      result.push(element);
      visit(cardElementChildren(element));
    }
  };
  visit(card.card.body.elements);
  return result;
}

function cardText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { content?: unknown }).content === "string") return (value as { content: string }).content;
  return "";
}

function cardField(card: CardRecord, name: string | undefined): { label: string; element?: CardElement } | undefined {
  if (!name) return undefined;
  const element = cardElements(card).find(item => isCardField(item) && item.name === name);
  if (!element) return undefined;
  const raw = element as unknown as { label?: unknown; text?: unknown };
  return { label: cardText(raw.label) || cardText(raw.text) || name, element };
}

function cardOption(card: CardRecord, name: string | undefined, selected: unknown): string {
  const field = cardField(card, name)?.element as unknown as { options?: { text?: unknown; value?: unknown }[] } | undefined;
  const values = Array.isArray(field?.options) ? field.options : [];
  const selectedValues = Array.isArray(selected) ? selected : [selected];
  const labels = selectedValues.map((value) => values.find((option) => option.value === value)?.text).map(cardText).filter(Boolean);
  return labels.length ? labels.join("、") : selectedValues.map((value) => value == null ? "（没填）" : String(value)).join("、");
}

function cardValue(value: unknown): string {
  if (value === undefined || value === null || value === "") return "（没填）";
  if (typeof value === "boolean") return value ? "开" : "关";
  if (Array.isArray(value)) return value.length ? value.map(cardValue).join("、") : "（没填）";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function cardDefaultValues(card: CardRecord): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const element of cardElements(card)) {
    const raw = element as unknown as Record<string, unknown>;
    if (typeof raw.name !== "string" || !raw.name) continue;
    if (element.tag === "input" && raw.default_value !== undefined) values[raw.name] = raw.default_value;
    else if (element.tag === "select_static" && raw.initial_option !== undefined) values[raw.name] = raw.initial_option;
    else if (element.tag === "multi_select_static" && Array.isArray(raw.initial_options)) values[raw.name] = [...raw.initial_options];
    else if (["date_picker", "picker_time", "picker_datetime"].includes(element.tag)) {
      const init = raw.initial_date ?? raw.initial_time ?? raw.initial_datetime;
      if (init !== undefined) values[raw.name] = init;
    } else if (element.tag === "checker") values[raw.name] = element.checked ?? false;
    else if (element.tag === "slider") values[raw.name] = element.default_value ?? element.min ?? 0;
    else if (element.tag === "rating") values[raw.name] = element.default_value ?? "";
  }
  return values;
}

function dynamicCodeFence(text: string): string {
  let maxRun = 2;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

/** 格式化可能包含多行的字段值：单行直接返回，多行用自适应长度的代码围栏独立成块，避免与说明文字混在一起。 */
export function formatBoundedCardValue(value: string, indent = "  "): { multiline: boolean; text: string } {
  const normalized = value.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) return { multiline: false, text: normalized };
  const fence = dynamicCodeFence(normalized);
  const body = normalized.split("\n").map((line) => `${indent}${line}`).join("\n");
  return { multiline: true, text: `\n${indent}${fence}text\n${body}\n${indent}${fence}` };
}

/** 判断草稿里是否存在需要随本次修改清掉的遗留 __custom 值。 */
function hasStaleCustomValues(card: CardRecord, values: Record<string, unknown>): boolean {
  for (const element of cardElements(card)) {
    if (element.tag !== "select_static" || !element.allow_custom || typeof element.name !== "string" || !element.name) continue;
    const customKey = `${element.name}__custom`;
    if (values[element.name] !== CUSTOM_OPTION_VALUE && Object.prototype.hasOwnProperty.call(values, customKey)) {
      return true;
    }
  }
  return false;
}

/** calc 是只读中间量。用包的纯文本模板按本次快照求值，和界面共用公式、空值和密码策略。 */
export function cardCalculations(card: CardRecord, values: Record<string, unknown>): string[] {
  const calcs = card.card.body.elements.filter(el => el.tag === "calc");
  if (!calcs.length || card.secret || card.owner.type !== "assistant") return [];
  const fields = cardElements(card).filter(isCardField);
  const content = calcs.map(el => `${el.name}={${el.name}}`).join("\n");
  const text = cardPlainText({ body: { elements: [{ tag: "markdown", content }, ...calcs, ...fields] } }, { mode: "current", values });
  return text.split("\n", calcs.length).map(line => `- 计算结果：${line}`);
}

function recordObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function submittedValues(input: CardActionRequest): string[] {
  const values: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value);
      if (text) values.push(text);
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (recordObject(value)) {
      Object.values(value).forEach(collect);
    }
  };
  collect(input.form_value);
  const action = input.action;
  collect(action.value);
  collect(action.option);
  collect(action.options);
  collect(action.checked);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function redactSubmittedText(text: string, values: string[]): string {
  return values.reduce((result, value) => result.split(value).join("***"), text);
}

function pluginText(response: { content?: { type?: string; text?: string }[] }, runtime: HobRuntime, pluginId: string, redact: (text: string) => string = (text) => text): string {
  return (response.content ?? []).filter((block) => block.type === "text" && typeof block.text === "string").map((block) => redact(runtime.plugins.redact(pluginId, block.text!))).join("\n").trim();
}

function pluginFeedback(meta: Record<string, unknown>, redact: (text: string) => string = (text) => text): { toast?: { type: "info" | "success" | "error" | "warning"; content: string }; errors?: Record<string, string> } {
  const result: { toast?: { type: "info" | "success" | "error" | "warning"; content: string }; errors?: Record<string, string> } = {};
  const toast = meta["hob/toast"];
  if (recordObject(toast) && ["info", "success", "error", "warning"].includes(String(toast.type)) && typeof toast.content === "string") {
    result.toast = { type: toast.type as "info" | "success" | "error" | "warning", content: redact(toast.content) };
  }
  const errors = meta["hob/errors"];
  if (recordObject(errors)) {
    const fields = Object.fromEntries(Object.entries(errors).filter(([, value]) => typeof value === "string").map(([name, value]) => [name, redact(value as string)])) as Record<string, string>;
    if (Object.keys(fields).length) result.errors = fields;
  }
  return result;
}

function pluginCard(value: unknown): { card?: CardRecord["card"]; unsupported?: number; error?: string } {
  const validation = validateCard(value, { mode: "plugin" });
  if (!validation.ok) return { error: validation.error.error };
  let card = validation.value.card;
  if (validation.value.unsupportedCount) {
    card = { ...card, body: { ...card.body, elements: [...card.body.elements, { tag: "div", text: t("有 {count} 个组件 Hob 显示不了", { count: validation.value.unsupportedCount }) }] } };
  }
  return { card, unsupported: validation.value.unsupportedCount };
}

function nextCardVersion(record: CardRecord): number {
  return (record.version ?? 0) + 1;
}

/** 把一张还开着的插件卡结算掉：锁成 done，写上结果或作废原因，推给界面。已经不是 open 的（用户刚答过）不动。 */
export function settlePluginCard(runtime: HobRuntime, cardId: string, settlement: PluginCardSettlement): CardRecord | undefined {
  const current = runtime.store.card(cardId);
  if (!current || current.status !== "open") return undefined;
  let next: CardRecord;
  if ("result" in settlement) {
    next = { ...current, status: "done", version: nextCardVersion(current), updatedAt: new Date().toISOString() };
    delete next.feedback;
    next.result = settlement.result;
  } else {
    const base: CardRecord = { ...current };
    delete base.feedback;
    next = freezeCard(base, settlement.unavailable) as CardRecord;
  }
  runtime.store.saveCard(next);
  runtime.bus.emit({ type: "card", card: next });
  return next;
}

/**
 * 插件更新后，它更新前出的、还没处理的卡作废：卡片内容是出卡时旧版定下的，字段和回调可能已经变了。
 * 给了 reason（进程重启）时只作废表单卡：挂着的请求没了；回调卡不靠进程里的状态，照常能点。
 */
export function retirePluginCards(runtime: HobRuntime, pluginId: string, reason?: string): void {
  for (const card of runtime.store.cards()) {
    if (card.status !== "open" || card.processing || card.owner.type !== "plugin" || card.owner.pluginId !== pluginId) continue;
    if (reason && !card.plugin?.elicitation) continue;
    settlePluginCard(runtime, card.id, {
      unavailable: reason ?? t("{plugin} 更新了，这张卡是更新前出的，已作废。还需要的话，请助手重新发起。", { plugin: card.plugin?.pluginName ?? pluginId }),
    });
  }
}

const pluginCardCalls = new WeakMap<HobRuntime, Set<string>>();
/** 记录每张卡最近若干次 PATCH 版本对应的 clientId，用于区分本页在途保存与其他设备的改动。 */
const cardPatchClients = new WeakMap<HobRuntime, Map<string, Array<{ version: number; clientId?: string }>>>();

function recordCardPatchClient(runtime: HobRuntime, cardId: string, version: number, clientId?: string): void {
  let byCard = cardPatchClients.get(runtime);
  if (!byCard) {
    byCard = new Map();
    cardPatchClients.set(runtime, byCard);
  }
  const list = byCard.get(cardId) ?? [];
  list.push({ version, ...(clientId ? { clientId } : {}) });
  if (list.length > 20) list.splice(0, list.length - 20);
  byCard.set(cardId, list);
}

function versionsOnlyFromSameClient(runtime: HobRuntime, cardId: string, fromVersion: number, toVersion: number, clientId?: string): boolean {
  if (!clientId || fromVersion >= toVersion) return false;
  const list = cardPatchClients.get(runtime)?.get(cardId);
  if (!list?.length) return false;
  for (let ver = fromVersion + 1; ver <= toVersion; ver += 1) {
    const entry = list.find((item) => item.version === ver);
    if (!entry || entry.clientId !== clientId) return false;
  }
  return true;
}

async function answerPluginCard(runtime: HobRuntime, record: CardRecord, input: CardActionRequest): Promise<ActionResult> {
  const plugin = record.plugin;
  if (!plugin || record.owner.type !== "plugin") return { status: 400, body: { error: "插件卡片没有可用的回调工具" } };
  if (plugin.elicitation) {
    const outcome = runtime.plugins.answerElicitation(record.id, input);
    if (!outcome.found) {
      const error = t("这项确认已失效，请让助手重新发起。");
      return { status: 409, body: { error, card: settlePluginCard(runtime, record.id, { unavailable: error }) } };
    }
    if (!outcome.ok) {
      const next: CardRecord = { ...record, version: nextCardVersion(record), feedback: { errors: outcome.errors }, updatedAt: new Date().toISOString() };
      runtime.store.saveCard(next);
      runtime.bus.emit({ type: "card", card: next });
      return { status: 200, body: { card: next } };
    }
    return { status: 200, body: { card: settlePluginCard(runtime, record.id, { result: outcome.cardResult }) } };
  }
  if (!plugin.callbackTool) return { status: 400, body: { error: "插件卡片没有可用的回调工具" } };
  const pluginId = record.owner.type === "plugin" ? record.owner.pluginId : "";
  const installed = runtime.plugins.store.list().find((item) => item.id === pluginId);
  const service = runtime.plugins.states(pluginId).find((item) => item.name === plugin.service);
  const unavailable = t("{plugin} 当前不可用", { plugin: plugin.pluginName });
  if (!installed?.enabled || !service || !["connected", "idle", "connecting"].includes(service.status)) {
    const next = { ...record, version: nextCardVersion(record), feedback: { unavailable }, updatedAt: new Date().toISOString() };
    runtime.store.saveCard(next);
    runtime.bus.emit({ type: "card", card: next });
    return { status: 409, body: { error: unavailable, card: next } };
  }
  const calls = pluginCardCalls.get(runtime) ?? new Set<string>();
  pluginCardCalls.set(runtime, calls);
  if (record.processing || calls.has(record.id)) return { status: 409, body: { error: t("这张卡正在处理中") } };
  calls.add(record.id);
  const processing: CardRecord = { ...record, version: nextCardVersion(record), processing: true, updatedAt: new Date().toISOString() };
  runtime.store.saveCard(processing);
  runtime.bus.emit({ type: "card", card: processing });
  const action = { ...(input.action as Record<string, unknown>), ...(input.form_value ? { form_value: input.form_value } : {}) } as Record<string, unknown>;
  const redact = (text: string) => redactSubmittedText(runtime.plugins.redact(pluginId, text), submittedValues(input));
  const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || (typeof action.name === "string" ? action.name : undefined) || "按钮";
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      runtime.plugins.call(pluginId, plugin.service, plugin.callbackTool, { card_id: record.id, action }, controller.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("插件回调超过 60 秒未返回")); }, 60_000); }),
    ]);
    const meta = recordObject(response._meta) ? response._meta : {};
    const feedback = pluginFeedback(meta, redact);
    let nextCard = record.card;
    if (meta["hob/card"] !== undefined) {
      const parsed = pluginCard(meta["hob/card"]);
      if (parsed.error) {
        feedback.toast = { type: "error", content: redact(`插件返回的卡片格式不对：${parsed.error}`) };
      } else if (parsed.card) {
        nextCard = parsed.card;
      }
    }
    if (response.isError) {
      feedback.toast = { type: "error", content: pluginText(response, runtime, pluginId, redact) || "插件调用失败" };
    }
    const nextPlugin = nextCard.config && recordObject(nextCard.config) && typeof nextCard.config.callback_tool === "string"
      ? { ...plugin, callbackTool: nextCard.config.callback_tool }
      : plugin;
    const latest = runtime.store.card(record.id) ?? processing;
    const next: CardRecord = { ...record, card: nextCard, plugin: nextPlugin, version: nextCardVersion(latest), updatedAt: new Date().toISOString() };
    if (Object.keys(feedback).length) next.feedback = feedback;
    else delete next.feedback;
    runtime.store.saveCard(next);
    runtime.bus.emit({ type: "card", card: next });
    const text = pluginText(response, runtime, pluginId, redact);
    if (text) await runtime.router.answerEvent(record.owner.assistantId, `用户在 ${plugin.pluginName} 的卡片「${cardTitle(record.card) || "未命名"}」上点了「${buttonText}」，${plugin.pluginName} 返回：${text}`, placeOf(record));
    return { status: 200, body: { card: next } };
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    const latest = runtime.store.card(record.id) ?? processing;
    const next: CardRecord = { ...record, version: nextCardVersion(latest), feedback: { toast: { type: "error", content: message } }, updatedAt: new Date().toISOString() };
    runtime.store.saveCard(next);
    runtime.bus.emit({ type: "card", card: next });
    return { status: 200, body: { card: next } };
  } finally {
    if (timer) clearTimeout(timer);
    calls.delete(record.id);
    const current = runtime.store.card(record.id);
    if (current?.processing) {
      const cleared: CardRecord = { ...current, version: nextCardVersion(current), updatedAt: new Date().toISOString() };
      delete cleared.processing;
      runtime.store.saveCard(cleared);
      runtime.bus.emit({ type: "card", card: cleared });
    }
  }
}

export function cardFieldLabel(card: CardRecord, name: string): string {
  if (name.endsWith("__custom")) {
    const base = name.slice(0, -8);
    const label = cardField(card, base)?.label ?? base;
    return `${label}（自定义）`;
  }
  return cardField(card, name)?.label ?? name;
}

export function formatCardFieldValue(card: CardRecord, name: string, value: unknown): string {
  const element = cardField(card, name)?.element;
  if (element && ["select_static", "multi_select_static", "overflow"].includes(element.tag)) {
    return cardOption(card, name, value);
  }
  if (element?.tag === "slider" && element.unit && typeof value === "number") return `${value} ${element.unit}`;
  if (element?.tag === "rating" && typeof value === "number") return `${value}/5`;
  return cardValue(value);
}

function validateCardFieldValue(card: CardRecord, name: string, value: unknown, options: { strict?: boolean } = {}): string | undefined {
  const strict = Boolean(options.strict);
  if (name.endsWith("__custom")) {
    const baseName = name.slice(0, -8);
    const base = cardField(card, baseName)?.element;
    if (!base || base.tag !== "select_static" || !base.allow_custom) return `卡片字段「${name}」不存在`;
    if (typeof value !== "string") return `卡片字段「${name}」的值无效`;
    return undefined;
  }
  const element = cardField(card, name)?.element;
  if (!element) return `卡片字段「${name}」不存在`;
  switch (element.tag) {
    case "slider":
    case "rating": {
      const error = checkNumericFieldValue(element, value, { strict });
      if (!error) return;
      const reasons = { required: "是必填项", number: "需要数字", range: "超出范围", step: "不在有效刻度上" };
      return `卡片字段「${name}」${reasons[error]}`;
    }
    case "checker":
      if (typeof value !== "boolean") return `卡片字段「${name}」需要布尔值`;
      return undefined;
    case "multi_select_static": {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return `卡片字段「${name}」需要字符串数组`;
      const allowed = new Set(element.options.map((opt) => opt.value));
      for (const item of value) {
        if (!allowed.has(item)) return `卡片字段「${name}」包含无效选项：${item}`;
      }
      if (strict && element.required && value.length === 0) return `卡片字段「${name}」是必填项`;
      return undefined;
    }
    case "select_static":
    case "overflow": {
      if (typeof value !== "string") return `卡片字段「${name}」需要字符串`;
      if (value === "") {
        if (strict && element.tag === "select_static" && element.required) return `卡片字段「${name}」是必填项`;
        return undefined;
      }
      if (value === CUSTOM_OPTION_VALUE) {
        if (element.tag === "select_static" && element.allow_custom) return undefined;
        return `卡片字段「${name}」不支持自定义选项`;
      }
      if (!element.options.some((opt) => opt.value === value)) {
        return `卡片字段「${name}」没有这个选项：${value}`;
      }
      return undefined;
    }
    case "date_picker":
      if (typeof value !== "string") return `卡片字段「${name}」需要字符串`;
      if (value === "") return strict && element.required ? `卡片字段「${name}」是必填项` : undefined;
      if (!isValidDate(value)) return `卡片字段「${name}」需要有效日期（YYYY-MM-DD）`;
      return undefined;
    case "picker_time":
      if (typeof value !== "string") return `卡片字段「${name}」需要字符串`;
      if (value === "") return strict && element.required ? `卡片字段「${name}」是必填项` : undefined;
      if (!isValidTime(value)) return `卡片字段「${name}」需要有效时间（HH:MM）`;
      return undefined;
    case "picker_datetime":
      if (typeof value !== "string") return `卡片字段「${name}」需要字符串`;
      if (value === "") return strict && element.required ? `卡片字段「${name}」是必填项` : undefined;
      if (!isValidDateTime(value)) return `卡片字段「${name}」需要有效日期时间`;
      return undefined;
    case "input":
      if (element.input_type === "number") {
        if (value === "") return strict && element.required ? `卡片字段「${name}」是必填项` : undefined;
        let num: number;
        if (typeof value === "number") num = value;
        else if (typeof value === "string" && value.trim() !== "") num = Number(value);
        else return `卡片字段「${name}」需要数字`;
        if (!Number.isFinite(num)) return `卡片字段「${name}」需要数字`;
        if (element.min !== undefined && num < element.min) return `卡片字段「${name}」不能小于 ${element.min}`;
        if (element.max !== undefined && num > element.max) return `卡片字段「${name}」不能大于 ${element.max}`;
        return undefined;
      }
      if (typeof value !== "string") return `卡片字段「${name}」的值无效`;
      if (value.trim() === "") return strict && element.required ? `卡片字段「${name}」是必填项` : undefined;
      if (element.max_length !== undefined && [...value].length > element.max_length) {
        return `卡片字段「${name}」最多 ${element.max_length} 个字`;
      }
      if (strict && element.min_length !== undefined && [...value].length < element.min_length) {
        return `卡片字段「${name}」至少 ${element.min_length} 个字`;
      }
      return undefined;
    default:
      return `卡片字段「${name}」不支持修改`;
  }
}

function jsonByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function checkFieldByteLimit(name: string, value: unknown): string | undefined {
  if (jsonByteLength(value) > MAX_CARD_FIELD_BYTES) {
    return `卡片字段「${name}」内容不能超过 ${MAX_CARD_FIELD_BYTES} 字节`;
  }
  return undefined;
}

/** 保存助手卡片的字段值：只存值并同步给其他设备，不叫醒模型。 */
export function saveCardValues(runtime: HobRuntime, cardId: string, input: CardValuesRequest): ActionResult {
  const { store, bus } = runtime;
  const record = store.card(cardId);
  if (!record) return { status: 404, body: { error: "卡片不存在" } };
  if (record.owner.type !== "assistant" || record.secret || record.appInstall || record.appEnv || record.setup || record.confirm) return { status: 400, body: { error: "这张卡片不支持保存字段值" } };
  if (record.status !== "open") return { status: 409, body: { error: "这张卡片已操作" } };
  if (!input || !recordObject(input.values)) return { status: 400, body: { error: "卡片字段值无效" } };
  if (jsonByteLength(input) > MAX_CARD_VALUES_BODY_BYTES) {
    return { status: 413, body: { error: `卡片存值请求不能超过 ${MAX_CARD_VALUES_BODY_BYTES} 字节` } };
  }

  const entries = Object.entries(input.values);
  for (const [name, value] of entries) {
    const sizeErr = checkFieldByteLimit(name, value);
    if (sizeErr) return { status: 413, body: { error: sizeErr } };
    const error = validateCardFieldValue(record, name, value);
    if (error) return { status: 400, body: { error } };
  }

  const defaults = cardDefaultValues(record);
  const prevValues = record.values ?? {};
  const changedValues: Record<string, unknown> = {};
  for (const [name, value] of entries) {
    const effectivePrev = Object.prototype.hasOwnProperty.call(prevValues, name) ? prevValues[name] : defaults[name];
    if (JSON.stringify(effectivePrev) !== JSON.stringify(value)) {
      changedValues[name] = value;
    }
  }
  const hasChanged = Object.keys(changedValues).length > 0;
  if (!hasChanged && !hasStaleCustomValues(record, prevValues)) {
    return { status: 200, body: { card: record } };
  }

  const now = new Date().toISOString();
  const applied = applyCardValues(
    record,
    record.card,
    { values: changedValues, ...(input.clientId ? { clientId: input.clientId } : {}) },
    { now },
  );
  if ("conflict" in applied) return { status: 409, body: { error: "这张卡片已操作" } };
  const updated = applied.record as CardRecord;
  if (jsonByteLength(updated) > MAX_CARD_RECORD_BYTES) {
    return { status: 413, body: { error: `卡片记录总大小不能超过 ${MAX_CARD_RECORD_BYTES} 字节` } };
  }
  store.saveCard(updated);
  recordCardPatchClient(runtime, cardId, updated.version!, typeof input.clientId === "string" && input.clientId.trim() ? input.clientId.trim() : undefined);
  bus.emit({ type: "card", card: updated });
  return { status: 200, body: { card: updated } };
}

/** 用户操作助手发的卡片：按按钮（或快捷提问点选项）时锁卡、带上整张卡的值，并以事件消息回到原来的助手。 */
export async function answerCard(runtime: HobRuntime, cardId: string, input: CardActionRequest): Promise<ActionResult> {
  const { store, bus, router } = runtime;
  const record = store.card(cardId);
  if (!record) return { status: 404, body: { error: "卡片不存在" } };
  if (record.status !== "open") return { status: 409, body: { error: "这张卡片已操作", card: publicCardRecord(record) } };
  if (!input || !recordObject(input.action)) return { status: 400, body: { error: "卡片操作无效" } };
  const isAppCard = Boolean(record.appInstall || record.appEnv);
  const maxBodyBytes = isAppCard ? MAX_APP_CARD_ACTION_BODY_BYTES : MAX_CARD_ACTION_BODY_BYTES;
  if (jsonByteLength(input) > maxBodyBytes) {
    return { status: 413, body: { error: `卡片操作请求不能超过 ${maxBodyBytes} 字节` } };
  }
  if (input.form_value !== undefined && !recordObject(input.form_value)) return { status: 400, body: { error: "卡片字段值无效" } };
  if (input.action_id !== undefined && typeof input.action_id !== "string") return { status: 400, body: { error: "卡片动作标识无效" } };
  if (input.version !== undefined && (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 0)) {
    return { status: 400, body: { error: "卡片版本号无效" } };
  }
  if (record.owner.type === "plugin") return answerPluginCard(runtime, record, input);
  if (record.owner.type !== "assistant") return { status: 400, body: { error: "卡片主人无效" } };
  if (record.secret) return answerSecretCard(runtime, record, input);
  if (record.appInstall) return answerAppInstallCard(runtime, record, input);
  if (record.appEnv) return answerAppEnvCard(runtime, record, input);
  if (record.setup) return answerSetupCard(runtime, record, input);
  if (record.confirm) return answerConfirmCard(runtime, record, input);
  if (input.form_value) {
    for (const [fieldName, fieldVal] of Object.entries(input.form_value)) {
      const sizeErr = checkFieldByteLimit(fieldName, fieldVal);
      if (sizeErr) return { status: 413, body: { error: sizeErr } };
    }
  }
  const now = new Date().toISOString();
  const outcome = applyCardAction(record, record.card, input, {
    now,
    isSameClientVersion: (clientVersion, currentVersion, clientId) =>
      versionsOnlyFromSameClient(runtime, cardId, clientVersion, currentVersion, clientId),
  });
  if ("conflict" in outcome) {
    return {
      status: 409,
      body: {
        error: "卡片已被其他地方修改，请确认最新内容后再提交",
        code: "version_conflict",
        card: publicCardRecord(record),
      },
    };
  }
  if ("error" in outcome) {
    return { status: 400, body: { error: outcome.error } };
  }
  const text = cardAnswerText(record.card, outcome.record, { locale: "zh" });
  const pendingDelivery = { id: newId("cev-"), text, createdAt: now };
  const answered: CardRecord = {
    ...(outcome.record as CardRecord),
    pendingDelivery,
  };
  if (jsonByteLength(publicCardRecord(answered)) > MAX_CARD_RECORD_BYTES) {
    return { status: 413, body: { error: `卡片记录总大小不能超过 ${MAX_CARD_RECORD_BYTES} 字节` } };
  }
  store.saveCard(answered);
  const publicAnswered = { ...answered };
  delete publicAnswered.pendingDelivery;
  bus.emit({ type: "card", card: publicAnswered });
  await router.deliverCardAnswer(answered.id);
  return { status: 200, body: { card: publicAnswered } };
}

/** 密钥填写卡（request_secret）：只写服务端凭据，值和原输入绝不进卡片记录或对话。 */
async function answerSecretCard(runtime: HobRuntime, record: CardRecord, input: CardActionRequest): Promise<ActionResult> {
  const { store, bus, router } = runtime;
  const secretSpec = record.secret!;
  const action = input.action;
  const kind = typeof action.kind === "string" ? action.kind : "";
  if (kind === "cancel") {
    const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("取消");
    const now = new Date().toISOString();
    const answered: CardRecord = {
      ...record,
      version: nextCardVersion(record),
      status: "done",
      result: { action, buttonText },
      pendingDelivery: { id: newId("cev-"), text: `用户取消了填写「${secretSpec.label}」。`, createdAt: now },
      updatedAt: now,
    };
    store.saveCard(answered);
    const publicAnswered = { ...answered };
    delete publicAnswered.pendingDelivery;
    bus.emit({ type: "card", card: publicAnswered });
    await router.deliverCardAnswer(answered.id);
    return { status: 200, body: { card: publicAnswered } };
  }

  const fields = input.form_value && typeof input.form_value === "object" ? input.form_value : {};
  const isDesktopProxyCreds = secretSpec.area === "desktop" && secretSpec.field.startsWith("proxy:");
  let payloadToSave: string;
  let redactInputs: Array<string | { username?: string; password?: string }> = [];
  const maskedFields: Record<string, string> = isDesktopProxyCreds
    ? { username: "••••••", password: "••••••" }
    : { secret: "••••••" };

  if (isDesktopProxyCreds) {
    const username = typeof fields.username === "string" ? fields.username : "";
    const password = typeof fields.password === "string" ? fields.password : "";
    if (!username.trim() && !password) {
      const next: CardRecord = {
        ...record,
        version: nextCardVersion(record),
        feedback: { errors: { username: t("请填写用户名或密码"), password: t("请填写用户名或密码") } },
        updatedAt: new Date().toISOString(),
      };
      store.saveCard(next);
      bus.emit({ type: "card", card: next });
      return { status: 200, body: { card: next } };
    }
    payloadToSave = JSON.stringify({ username: username.trim(), password });
    redactInputs = [{ username: username.trim(), password }, username, password];
  } else {
    const rawValue = typeof fields.secret === "string" ? fields.secret : "";
    if (!rawValue.trim()) {
      const next: CardRecord = { ...record, version: nextCardVersion(record), feedback: { errors: { secret: t("这是必填项") } }, updatedAt: new Date().toISOString() };
      store.saveCard(next);
      bus.emit({ type: "card", card: next });
      return { status: 200, body: { card: next } };
    }
    payloadToSave = rawValue;
    redactInputs = [rawValue.trim(), rawValue];
  }

  let outcome: { label: string; testResult?: string };
  try {
    outcome = await saveSecretField(
      { runtime, home: runtime.home, releaseSessions: () => router.releaseSessions() },
      secretSpec.area,
      secretSpec.field,
      payloadToSave,
    );
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message = redactDesktopProxySecrets(rawMsg, redactInputs);
    const feedbackErrors: Record<string, string> = isDesktopProxyCreds
      ? { username: message, password: message }
      : { secret: message };
    const next: CardRecord = { ...record, version: nextCardVersion(record), feedback: { errors: feedbackErrors }, updatedAt: new Date().toISOString() };
    store.saveCard(next);
    bus.emit({ type: "card", card: next });
    return { status: 200, body: { card: next } };
  }

  const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("保存");
  const cleanRecord = { ...record };
  delete cleanRecord.feedback;
  const now = new Date().toISOString();
  const reply = outcome.testResult
    ? `用户已填写并保存「${outcome.label}」。${outcome.testResult}`
    : `用户已填写并保存「${outcome.label}」。`;
  const answered: CardRecord = {
    ...cleanRecord,
    version: nextCardVersion(record),
    status: "done",
    result: { action, buttonText, fields: maskedFields, values: maskedFields },
    pendingDelivery: { id: newId("cev-"), text: reply, createdAt: now },
    updatedAt: now,
  };
  store.saveCard(answered);
  const publicAnswered = { ...answered };
  delete publicAnswered.pendingDelivery;
  bus.emit({ type: "card", card: publicAnswered });
  await router.deliverCardAnswer(answered.id);
  return { status: 200, body: { card: publicAnswered } };
}

/** 登录卡的答案记下以后：推给界面；任务里问的叫醒任务，其余回到助手（转交回合回到目标助手，群里回到群会话），按审批 id 去重避免重复唤醒。 */
async function settleLoginAnswer(runtime: HobRuntime, approval: Approval, answered: Approval, reply: string): Promise<void> {
  const { store, bus } = runtime;
  store.saveApproval(answered);
  if (answered.groupId) runtime.groups.publish(answered.groupId);
  const delegationId = resumeApprovalDelegation(runtime, approval);
  bus.emit({ type: "approval", approval: answered });
  await deliverApprovalAnswer(runtime, approval, answered, reply, { deliveryId: `login-answer:${approval.id}`, ...(delegationId ? { delegationId } : {}) });
}

function approvalScreenId(approval: Approval): string {
  return approval.browserHandoff?.screenId ?? approval.login?.screenId ?? approval.browserUi?.screenId ?? desktopProfile(approval.assistantId);
}

function checkApprovalScreen(runtime: HobRuntime, approval: Approval): { screenId: string } | { error: ActionResult } {
  const screenId = approvalScreenId(approval);
  const meta = runtime.desktopScreens.resolve(screenId);
  const goneError = (): { error: ActionResult } => ({
    error: { status: 409, body: { error: t("这个登录请求对应的云桌面屏幕已关闭或销毁，无法继续在此屏幕上操作。") } },
  });
  if (!meta || meta.assistantId !== approval.assistantId) {
    return goneError();
  }
  if (approval.source === "router") {
    if (approval.groupId) {
      const group = runtime.store.group(approval.groupId);
      if (!group || !group.members.includes(approval.assistantId)) return goneError();
    } else if (approval.topicId) {
      if (!runtime.store.assistantTopic(approval.assistantId, approval.topicId)) return goneError();
    }
  }
  if (meta.kind === "ephemeral" && meta.owner) {
    if (approval.source === "router") {
      const expectedKey = sessionKey(approval.assistantId, placeOf(approval));
      if (meta.owner.kind !== "session" || meta.owner.sessionKey !== expectedKey) {
        return goneError();
      }
    } else if (approval.source === "job") {
      if (meta.owner.kind !== "job" || (approval.jobId && meta.owner.jobId !== approval.jobId)) {
        return goneError();
      }
    }
  }
  return { screenId };
}

/** 审批执行通过后，在唤醒 Router 继续下一步浏览器动作前将对应会话绑定（及已打开会话）精确对齐到原屏幕。 */
async function syncRouterScreenForLoginApproval(runtime: HobRuntime, approval: Approval, screenId: string): Promise<void> {
  if (approval.source !== "router" || (!approval.login && !approval.browserUi && !approval.browserHandoff)) return;
  const meta = runtime.desktopScreens.resolve(screenId);
  if (!meta || meta.assistantId !== approval.assistantId) return;
  const place = placeOf(approval);
  const sKey = sessionKey(approval.assistantId, place);
  if (meta.kind === "ephemeral" && meta.owner && (meta.owner.kind !== "session" || meta.owner.sessionKey !== sKey)) {
    return;
  }
  runtime.desktopScreens.setSessionScreen(sKey, meta.id);
  const liveDesktop = runtime.router.sessionDesktop(approval.assistantId, place);
  if (liveDesktop && !liveDesktop.isDisposed && liveDesktop.screenId !== meta.id) {
    await liveDesktop.switchScreen(meta.id);
  }
}

/** 在异步审批执行前后核对审批与关联任务是否已终止，避免 stop/cancel 与在途审批竞态。 */
function cancelIfJobStopped(runtime: HobRuntime, approval: Approval): ActionResult | undefined {
  const latest = runtime.store.approval(approval.id);
  const jobEnded = Boolean(approval.source === "job" && approval.jobId && runtime.jobs?.isStoppingOrEnded?.(approval.jobId));
  if (!latest || latest.status !== "pending" || jobEnded) {
    if (latest?.status === "pending") runtime.jobs?.expireApproval?.(approval.id);
    return {
      status: 409,
      body: { error: jobEnded ? t("关联任务已结束，这个审批已失效") : t("这个审批已失效") },
    };
  }
  return undefined;
}

function approvalDesktopTarget(runtime: HobRuntime, approval: Approval, screenId: string): LoginDesktopTarget {
  return {
    screenId,
    approvalId: approval.id,
    ...(approval.source === "job" && approval.jobId ? { ownerJobId: approval.jobId } : {}),
    place: placeOf(approval),
    assertScreenUnchanged: () => {
      const checked = checkApprovalScreen(runtime, approval);
      if ("error" in checked) {
        const errBody = checked.error.body as { error?: unknown } | undefined;
        const message = typeof errBody?.error === "string"
          ? errBody.error
          : t("这个登录请求对应的云桌面屏幕已关闭或销毁，无法继续在此屏幕上操作。");
        throw new Error(message);
      }
      if (approval.source === "job" && approval.jobId && runtime.jobs?.isStoppingOrEnded?.(approval.jobId)) {
        throw new Error(t("关联任务已结束，这个审批已失效"));
      }
      const latest = runtime.store.approval(approval.id);
      if (!latest || latest.status !== "pending") {
        throw new Error(t("这个审批已失效"));
      }
    },
  };
}

/** 用户在卡上点「我自己登录」：同一张卡换成自己登录卡的样子，还挂着等用户登完，不回模型。 */
function switchLoginToSelf(runtime: HobRuntime, approval: Approval): ActionResult {
  const { store, bus } = runtime;
  const login = approval.login!;
  if (!login.fillLogin && !login.entry) return { status: 400, body: { error: "这张卡没有「我自己登录」" } };
  if (login.fillLogin?.passkey?.register) return { status: 400, body: { error: "添加通行密钥的卡没有「我自己登录」" } };
  const checked = checkApprovalScreen(runtime, approval);
  if ("error" in checked) return checked.error;
  cancelLoginFlowForApproval(runtime, approval.id);
  void disposePasskeySessionByKey(runtime, approval.id);
  const switched: Approval = {
    ...approval,
    login: {
      ...login,
      screenId: checked.screenId,
      ...(login.fillLogin ? { fillLogin: { ...login.fillLogin, state: "self" } } : {}),
      ...(login.entry ? { entry: { ...login.entry, state: "self" } } : {}),
    },
  };
  store.saveApproval(switched);
  if (switched.groupId) runtime.groups.publish(switched.groupId);
  bus.emit({ type: "approval", approval: switched });
  return { status: 200, body: { approval: switched } };
}

/** 填登录批准卡的答案：凭据只在这次 CDP 操作里取用，不进入审批记录。 */
async function answerFillLoginApproval(runtime: HobRuntime, approval: Approval, input: AnswerApprovalBody): Promise<ActionResult> {
  const fill = approval.login?.fillLogin;
  if (!fill) return { status: 400, body: { error: "登录批准卡数据不完整" } };
  const option = input.key ? approval.options.find((item) => item.key === input.key) : undefined;
  // 换成自己登录卡以后，用户点的是「已登录」（选项 A）：必须先复查当前页面，绝不凭点击直接报成功
  if (fill.state === "self") {
    if (!option) return { status: 400, body: { error: "没有这个选项" } };
    if (option.key !== "A") return { status: 400, body: { error: "这张卡在等用户自己登录" } };
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    const cancelled = cancelIfJobStopped(runtime, approval);
    if (cancelled) return cancelled;
    const recheck = await recheckSelfLoginOutcome(runtime, approval, checked.screenId, pageInfo);
    const cancelledAfter = cancelIfJobStopped(runtime, approval);
    if (cancelledAfter) return cancelledAfter;
    await syncRouterScreenForLoginApproval(runtime, approval, checked.screenId);
    const answered: Approval = {
      ...approval,
      status: "answered",
      chosen: option.key,
      login: { ...approval.login!, flow: recheck.flow },
      answeredAt: new Date().toISOString(),
    };
    await settleLoginAnswer(runtime, approval, answered, recheck.reply);
    return { status: 200, body: { approval: answered } };
  }
  const wantsAlways = input.key === "C" || Boolean(option?.always);
  if (wantsAlways) {
    if (fill.passkey?.register) {
      return { status: 400, body: { error: t("添加通行密钥不支持「这个网站以后都允许」，请改选「允许」或「不允许」。") } };
    }
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    if (isIsolatedScreen(runtime, checked.screenId)) {
      return { status: 400, body: { error: t("独立登录屏幕不支持「这个网站以后都允许」，请改选「这次允许」或「不允许」。") } };
    }
  }
  if (!option) return { status: 400, body: { error: "没有这个选项" } };
  const uniqueIds = new Set(fill.candidates.map(candidateId));
  const selectedId = input.candidateId || fill.chosenId || (uniqueIds.size === 1 ? candidateId(fill.candidates[0]!) : undefined);
  const candidate = selectedId ? fill.candidates.find((item) => candidateId(item) === selectedId) : undefined;
  if (option.key !== "A" && !candidate) return { status: 400, body: { error: "请选择要填写的账号" } };
  let reply: string;
  let nextFill = { ...fill, ...(selectedId ? { chosenId: selectedId } : {}) };
  let nextFlow: LoginFlowState | undefined;
  let approvedScreenId: string | undefined;
  if (option.key === "A") {
    nextFill = { ...nextFill, state: "rejected", result: "已拒绝" };
    nextFlow = {
      phase: "rejected",
      reason: "user_rejected",
      host: fill.host,
      ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}),
      updatedAt: new Date().toISOString(),
    };
    reply = `用户没有允许在 ${fill.host} ${fill.passkey?.register ? "添加通行密钥" : fill.passkey ? "用通行密钥登录" : "填写登录"}。`;
  } else {
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    const { screenId } = checked;
    approvedScreenId = screenId;
    const target = approvalDesktopTarget(runtime, approval, screenId);
    const allowAlways = option.key === "C" || Boolean(option.always);
    if (fill.passkey?.register) {
      // 添加通行密钥：挂上空的认证器，马上告诉模型去点「添加」；网站创建好或超时以后再收尾（存钥匙、改卡、告诉模型）
      try {
        const text = await registerPasskey(runtime, approval.assistantId, candidate!, fill.host, fill.pageUrl, approval.id, (outcome) => settlePasskeyApproval(runtime, approval, candidate!, fill.host, outcome, "register"), {
          ...target,
          ...(fill.target ? { targetBinding: fill.target } : {}),
          expectedUsername: candidate!.username,
        });
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) {
          await disposePasskeySessionByKey(runtime, approval.id);
          return cancelled;
        }
        nextFill = { ...nextFill, state: "filled", result: "认证器已挂上 · 等网站创建通行密钥" };
        nextFlow = {
          phase: "approved",
          reason: "passkey_mounted",
          host: fill.host,
          ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}),
          username: candidate!.username,
          updatedAt: new Date().toISOString(),
        };
        reply = text;
      } catch (error) {
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) return cancelled;
        const reason = error instanceof Error ? error.message : String(error);
        const flowReason = error instanceof LoginTargetMismatchError ? error.reason : "passkey_disconnected";
        nextFill = { ...nextFill, state: "failed", result: `没有挂上：${reason}` };
        nextFlow = { phase: "failed", reason: flowReason, host: fill.host, ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}), siteError: reason, updatedAt: new Date().toISOString() };
        reply = `用户允许了在 ${fill.host} 添加通行密钥，但没有挂上认证器：${reason}`;
      }
    } else if (fill.passkey) {
      // 用通行密钥登录：把这条登录的通行密钥挂到云桌面的浏览器上，马上告诉模型去点登录按钮；网站回应或超时以后再收尾（存计数、改卡、必要时告诉原任务或助手）
      try {
        const { scope, text } = await presentPasskeyLogin(runtime, approval.assistantId, candidate!, fill.host, fill.pageUrl, approval.id, (outcome) => settlePasskeyApproval(runtime, approval, candidate!, fill.host, outcome), {
          ...target,
          ...(fill.target ? { targetBinding: fill.target } : {}),
          expectedUsername: candidate!.username,
        });
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) {
          await disposePasskeySessionByKey(runtime, approval.id);
          return cancelled;
        }
        if (allowAlways) rememberAutoLogin(runtime,candidate!,scope,{methods:["passkey"],autoSubmit:false});
        nextFill = { ...nextFill, state: "filled", result: "通行密钥已挂上 · 等网站验证" };
        nextFlow = {
          phase: "approved",
          reason: "passkey_mounted",
          host: fill.host,
          ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}),
          username: candidate!.username,
          updatedAt: new Date().toISOString(),
        };
        reply = text;
      } catch (error) {
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) return cancelled;
        const reason = error instanceof Error ? error.message : String(error);
        const flowReason = error instanceof LoginTargetMismatchError ? error.reason : "passkey_disconnected";
        nextFill = { ...nextFill, state: "failed", result: `没有出示：${reason}` };
        nextFlow = { phase: "failed", reason: flowReason, host: fill.host, ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}), siteError: reason, updatedAt: new Date().toISOString() };
        reply = `用户允许了用通行密钥登录 ${fill.host}，但没有出示：${reason}`;
      }
    } else {
      // 严格遵循卡片上写明的批准范围：旧版无 scope 的仅填表审批卡绝不静默扩权为自动提交或代填验证码
      const grant = restrictLoginScope(fill.scope ?? { methods: ["password"], autoSubmit: false }, candidate!);
      const autoSubmit = grant.autoSubmit === true;
      const allowTotp = grant.methods.includes("totp") && Boolean(runtime.plugins.fillsTotp?.(candidate!.provider));
      try {
        const result = await fillCandidate(runtime, approval.assistantId, candidate!, fill.host, fill.pageUrl, {
          ...target,
          ...(fill.target ? { targetBinding: fill.target } : {}),
          expectedUsername: candidate!.username,
          authorization: { autoSubmit, allowTotp, allowPassword: grant.methods.includes("password") },
        });
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) return cancelled;
        const flow = result.flow;
        nextFlow = flow;
        const failed = flow?.phase === "failed" || flow?.phase === "cancelled";
        const resultText = failed ? flow.siteError ?? t("登录未完成")
          : flow?.reason === "filled_only" ? t("已填写，未提交") : t("已提交登录 · 待核实页面状态");
        nextFill = { ...nextFill, state: failed ? "failed" : "filled", result: resultText };
        if (allowAlways && !failed) rememberAutoLogin(runtime,candidate!,result.scope,grant);
        reply = result.text;
      } catch (error) {
        const cancelled = cancelIfJobStopped(runtime, approval);
        if (cancelled) return cancelled;
        const reason = error instanceof Error ? error.message : String(error);
        const flowReason = error instanceof LoginTargetMismatchError ? error.reason : "site_rejected";
        nextFill = { ...nextFill, state: "failed", result: `没有填写：${reason}` };
        nextFlow = {
          phase: "failed",
          reason: flowReason,
          host: fill.host,
          ...(fill.pageUrl ? { pageUrl: fill.pageUrl } : {}),
          username: candidate!.username,
          siteError: reason,
          updatedAt: new Date().toISOString(),
        };
        reply = `用户允许了在 ${fill.host} 登录，但没有填上：${reason}`;
      }
    }
  }
  const finalCancelled = cancelIfJobStopped(runtime, approval);
  if (finalCancelled) return finalCancelled;
  if (approvedScreenId) await syncRouterScreenForLoginApproval(runtime, approval, approvedScreenId);
  const answered: Approval = {
    ...approval,
    status: "answered",
    chosen: option.key,
    login: { ...approval.login!, fillLogin: nextFill, ...(nextFlow ? { flow: nextFlow } : {}) },
    answeredAt: new Date().toISOString(),
  };
  await settleLoginAnswer(runtime, approval, answered, reply);
  return { status: 200, body: { approval: answered } };
}

/**
 * 通行密钥挂出去以后网站回应、拒绝或超时：
 * - 先落盘卡片结果与脱敏流程状态（绝不把浏览器签名误写成已登录）；
 * - 后到的需要调用方知晓的结果（站点拒绝、仍需验证、注册完成、计数保存失败、超时、断连）精准送回原任务或原助手，且按审批 id 去重不重复唤醒；
 * - 显式取消、审批已失效或关联任务已结束时静默清理，不再覆盖卡面或唤醒调用方。
 */
async function settlePasskeyApproval(runtime: HobRuntime, approval: Approval, candidate: FillLoginCandidate, host: string, outcome: PasskeyOutcome, purpose: "present" | "register" = "present"): Promise<void> {
  if (outcome.kind === "cancelled") return;
  const currentBefore = runtime.store.approval(approval.id);
  if (!currentBefore || currentBefore.status === "expired") return;
  if (approval.source === "job" && approval.jobId && runtime.jobs?.isStoppingOrEnded?.(approval.jobId)) return;

  const { result, tell, flow } = await settlePasskeyOutcome(runtime, approval.assistantId, candidate, host, outcome, purpose);
  const current = runtime.store.approval(approval.id);
  const fill = current?.login?.fillLogin;
  if (!current || current.status === "expired") return;
  if (current.status === "answered" && fill) {
    const next: Approval = { ...current, login: { ...current.login!, fillLogin: { ...fill, result }, flow } };
    runtime.store.saveApproval(next);
    if (next.groupId) runtime.groups.publish(next.groupId);
    runtime.bus.emit({ type: "approval", approval: next });
  }
  if (!tell) return;
  const deliveryKey = `passkey:${approval.id}:${outcome.kind}`;
  if (approval.source === "job" && approval.jobId) {
    runtime.jobs?.deliverLoginOutcome?.(approval.jobId, tell, { approvalId: approval.id, deliveryKey });
    return;
  }
  if (approval.source !== "job") {
    void routeAnswer(runtime, approval, tell, undefined, deliveryKey).catch((error) => {
      console.error("通行密钥审批结果回送失败：", error instanceof Error ? error.message : error);
    });
  }
}

/** 录入卡的「保存并登录」：密码只在这一次请求、提供者的 save 和 CDP 填写之间经过，不进审批记录、事件、日志和回给模型的文字。 */
async function answerLoginEntryApproval(runtime: HobRuntime, approval: Approval, input: AnswerApprovalBody): Promise<ActionResult> {
  const { store } = runtime;
  const entry = approval.login?.entry;
  if (!entry) return { status: 400, body: { error: "登录录入卡数据不完整" } };
  const option = input.key ? approval.options.find((item) => item.key === input.key) : undefined;
  if (!option) return { status: 400, body: { error: "没有这个选项" } };
  const site = approval.login!.site;
  if (entry.state === "self") {
    if (option.key !== "A") return { status: 400, body: { error: "这张卡在等用户自己登录" } };
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    const cancelled = cancelIfJobStopped(runtime, approval);
    if (cancelled) return cancelled;
    const recheck = await recheckSelfLoginOutcome(runtime, approval, checked.screenId, pageInfo);
    const cancelledAfter = cancelIfJobStopped(runtime, approval);
    if (cancelledAfter) return cancelledAfter;
    await syncRouterScreenForLoginApproval(runtime, approval, checked.screenId);
    const answered: Approval = {
      ...approval,
      status: "answered",
      chosen: option.key,
      login: { ...approval.login!, flow: recheck.flow },
      answeredAt: new Date().toISOString(),
    };
    await settleLoginAnswer(runtime, approval, answered, recheck.reply);
    return { status: 200, body: { approval: answered } };
  }
  let reply: string;
  let next: LoginEntryApproval;
  let nextFlow: LoginFlowState | undefined;
  let approvedScreenId: string | undefined;
  if (option.key === "A") {
    const withoutError = { ...entry };
    delete withoutError.error;
    next = { ...withoutError, state: "rejected", result: "没有登录" };
    nextFlow = {
      phase: "rejected",
      reason: "user_rejected",
      host: entry.host,
      ...(entry.pageUrl ? { pageUrl: entry.pageUrl } : {}),
      updatedAt: new Date().toISOString(),
    };
    reply = `用户没有登录 ${entry.host}。`;
  } else {
    const username = typeof input.username === "string" ? input.username.trim() : "";
    const password = typeof input.password === "string" ? input.password : "";
    const notes = typeof input.notes === "string" ? input.notes.trim() : "";
    if (!username || !password) return { status: 400, body: { error: "用户名和密码都要填。" } };
    if (notes.length > MAX_LOGIN_NOTES) return { status: 400, body: { error: t("备注最多 {n} 字", { n: MAX_LOGIN_NOTES }) } };
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    approvedScreenId = checked.screenId;
    const target = approvalDesktopTarget(runtime, approval, checked.screenId);
    const chosen = entry.providers.find((item) => item.provider === (input.provider ?? entry.providers[0]?.provider));
    const provider = chosen && runtime.plugins.credentialProviders(approval.assistantId, "save").find((item) => item.pluginId === chosen.provider);
    if (!chosen || !provider) {
      const message = `${chosen?.providerName ?? "密码管理器"} 的凭据保存工具现在不可用。`;
      const failed: Approval = { ...approval, login: { ...approval.login!, entry: { ...entry, error: message } } };
      store.saveApproval(failed);
      if (failed.groupId) runtime.groups.publish(failed.groupId);
      runtime.bus.emit({ type: "approval", approval: failed });
      return { status: 400, body: { error: message } };
    }
    // 存进密码管理器的名称用助手写的网站名（去掉「」这类引号）；网址带非标准端口时保留协议和端口
    const baseName = siteNameOf(site, entry.host);
    const baseUri = savedUriFor(entry.host, entry.pageUrl);
    const existing = await findMatchingCredential(runtime, approval.assistantId, provider.pluginId, entry.pageUrl, entry.host, username).catch(() => undefined);
    const cancelledBeforeSave = cancelIfJobStopped(runtime, approval);
    if (cancelledBeforeSave) return cancelledBeforeSave;
    const name = existing?.name || baseName;
    const savedUris = existing?.uris.length ? existing.uris.map(credentialUriText) : [baseUri];
    const candidateUris = existing?.uris.length ? existing.uris : [baseUri];
    let savedId: string;
    try {
      const saved = await runtime.plugins.callCredential(provider, { ...(existing ? { id: existing.id } : {}), name, uris: savedUris, username, password, ...(notes ? { notes } : {}) });
      savedId = typeof saved.id === "string" ? saved.id : existing?.id ?? "";
      if (!savedId) throw new Error("密码管理器没有返回已保存条目的 id。");
    } catch (error) {
      const cancelledOnSaveErr = cancelIfJobStopped(runtime, approval);
      if (cancelledOnSaveErr) return cancelledOnSaveErr;
      // 没存上：卡上写原因，表单保持可填，不回模型；密码先脱敏再存给界面
      const message = `${provider.providerName} 没有保存：${hideSecrets(error, [password])}`;
      const failed: Approval = { ...approval, login: { ...approval.login!, entry: { ...entry, error: message } } };
      store.saveApproval(failed);
      if (failed.groupId) runtime.groups.publish(failed.groupId);
      runtime.bus.emit({ type: "approval", approval: failed });
      return { status: 400, body: { error: message } };
    }
    const cancelledBeforeFill = cancelIfJobStopped(runtime, approval);
    if (cancelledBeforeFill) return cancelledBeforeFill;
    const candidate = { service: provider.service, provider: provider.pluginId, providerName: provider.providerName, id: savedId, uris: candidateUris };
    const autoSubmit = Boolean(entry.scope?.autoSubmit);
    try {
      const result = await fillLoginPage(runtime, approval.assistantId, candidate, entry.host, async () => ({ username, password }), entry.pageUrl, {
        ...target,
        ...(entry.target ? { targetBinding: entry.target } : {}),
        expectedUsername: username,
        authorization: { autoSubmit, allowTotp: false },
      });
      const cancelledAfterFill = cancelIfJobStopped(runtime, approval);
      if (cancelledAfterFill) return cancelledAfterFill;
      const withoutError = { ...entry };
      delete withoutError.error;
      const flow = result.flow;
      nextFlow = flow;
      if (!flow || flow.reason === "filled_only") {
        next = { ...withoutError, provider: provider.pluginId, username, twoStep: result.kind === "username", state: "filled", result: result.kind === "username" ? "已填好用户名" : "已填好" };
        reply = result.kind === "username"
          ? `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，并填好用户名 ${username}，点下一步后再调一次 login 填密码。`
          : `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，并填好 ${username} 的账号和密码，接下来点登录按钮。`;
      } else if (flow.phase === "completed") {
        next = { ...withoutError, provider: provider.pluginId, username, twoStep: false, state: "filled", result: "已提交登录，页面已离开登录页" };
        reply = `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，${result.text}`;
      } else if (flow.phase === "failed") {
        next = { ...withoutError, provider: provider.pluginId, username, twoStep: false, state: "failed", result: flow.siteError ? `网站未通过验证：${flow.siteError}` : "网站未通过验证" };
        reply = `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，${result.text}`;
      } else if (flow.phase === "cancelled") {
        next = { ...withoutError, provider: provider.pluginId, username, twoStep: false, state: "failed", result: flow.reason === "user_takeover" ? "用户接管了云桌面，已暂停自动登录" : "已停止自动登录" };
        reply = `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，但${result.text}`;
      } else {
        next = { ...withoutError, provider: provider.pluginId, username, twoStep: result.kind === "username", state: "filled", result: flow.phase === "needs_verification" || flow.phase === "needs_user" ? "已提交密码 · 仍需进一步验证" : "已填写并提交 · 待核实页面状态" };
        reply = `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，${result.text}`;
      }
    } catch (error) {
      const cancelledOnFillErr = cancelIfJobStopped(runtime, approval);
      if (cancelledOnFillErr) return cancelledOnFillErr;
      const reason = hideSecrets(error, [password]);
      const flowReason = error instanceof LoginTargetMismatchError ? error.reason : "site_rejected";
      next = { ...entry, provider: provider.pluginId, username, state: "failed", result: reason };
      nextFlow = {
        phase: "failed",
        reason: flowReason,
        host: entry.host,
        ...(entry.pageUrl ? { pageUrl: entry.pageUrl } : {}),
        username,
        siteError: reason,
        updatedAt: new Date().toISOString(),
      };
      reply = `用户在卡片上填了 ${entry.host} 的账号，Hob 已存进${provider.providerName}，但没有填上：${reason}`;
    }
  }
  const finalCancelled = cancelIfJobStopped(runtime, approval);
  if (finalCancelled) return finalCancelled;
  if (approvedScreenId) await syncRouterScreenForLoginApproval(runtime, approval, approvedScreenId);
  const answered: Approval = {
    ...approval,
    status: "answered",
    chosen: option.key,
    login: { ...approval.login!, entry: next, ...(nextFlow ? { flow: nextFlow } : {}) },
    answeredAt: new Date().toISOString(),
  };
  await settleLoginAnswer(runtime, approval, answered, reply);
  return { status: 200, body: { approval: answered } };
}

/** 答复生成新密码批准卡：密码只在生成、保存和 CDP 填写的这次调用里经过。 */
async function answerFillNewPasswordApproval(runtime: HobRuntime, approval: Approval, input: AnswerApprovalBody): Promise<ActionResult> {
  const { store, bus } = runtime;
  const fill = approval.login?.fillNewPassword;
  if (!fill) return { status: 400, body: { error: "新密码批准卡数据不完整" } };
  const option = input.key ? approval.options.find((item) => item.key === input.key) : undefined;
  if (!option) return { status: 400, body: { error: "没有这个选项" } };
  const folder = fill.mode === "register" ? (input.folder !== undefined ? input.folder : fill.folder) : undefined;
  if (fill.mode === "register" && folder && !fill.folders.includes(folder)) return { status: 400, body: { error: "没有这个文件夹选项" } };
  const storedFolder = fill.mode === "register" ? folder : fill.candidate?.folder;
  let reply: string;
  let nextFill = { ...fill };
  const mode = newPasswordModeText(fill.mode);
  const characters = passwordCharactersText(fill.characters);
  const folderText = storedFolder || "未分类";
  let approvedScreenId: string | undefined;
  if (option.key === "A") {
    nextFill = { ...nextFill, state: "rejected", result: "已拒绝" };
    reply = `用户没有允许在 ${fill.host} ${mode}。`;
  } else {
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    approvedScreenId = checked.screenId;
    const target = approvalDesktopTarget(runtime, approval, checked.screenId);
    try {
      await generateSaveAndFill(runtime, approval.assistantId, fill, folder, target);
      const cancelled = cancelIfJobStopped(runtime, approval);
      if (cancelled) return cancelled;
      nextFill = { ...nextFill, state: "filled", ...(fill.mode === "register" && folder ? { folder } : {}), result: `已填写，已存进 ${fill.providerName}「${folderText}」` };
      reply = `用户允许了在 ${fill.host} ${mode}，Hob 已生成 ${fill.length} 位新密码（${characters}），存进 ${fill.providerName}「${folderText}」的「${fill.name}」，并填好了密码框。接下来提交表单；网站不接受这个密码的话，照页面提示的要求再调一次 fill_new_password，会更新同一条，不会多存。`;
    } catch (error) {
      const cancelled = cancelIfJobStopped(runtime, approval);
      if (cancelled) return cancelled;
      const reason = error instanceof NewPasswordError && error.saved
        ? `新密码已经存进 ${error.providerName}「${error.itemName}」；${error.message}`
        : error instanceof Error ? error.message : String(error);
      nextFill = { ...nextFill, state: "failed", result: `没有完成：${reason}` };
      reply = `用户允许了在 ${fill.host} ${mode}，但没有完成：${reason}`;
    }
  }
  const finalCancelled = cancelIfJobStopped(runtime, approval);
  if (finalCancelled) return finalCancelled;
  if (approvedScreenId) await syncRouterScreenForLoginApproval(runtime, approval, approvedScreenId);
  const answered: Approval = { ...approval, status: "answered", chosen: option.key, login: { ...approval.login!, fillNewPassword: nextFill }, answeredAt: new Date().toISOString() };
  store.saveApproval(answered);
  if (answered.groupId) runtime.groups.publish(answered.groupId);
  const delegationId = resumeApprovalDelegation(runtime, approval);
  bus.emit({ type: "approval", approval: answered });
  await deliverApprovalAnswer(runtime, approval, answered, reply, delegationId ? { delegationId } : {});
  return { status: 200, body: { approval: answered } };
}

/** 答复长期云桌面屏幕删除确认卡：仅选 A 执行删除（仍复检归属与占用），选 B 保留。 */
async function answerDesktopScreenDeleteApproval(
  runtime: HobRuntime,
  approval: Approval,
  input: AnswerApprovalBody,
): Promise<ActionResult> {
  const { store, bus } = runtime;
  const spec = approval.desktopScreenDelete;
  if (!spec) return { status: 400, body: { error: "屏幕删除确认卡数据不完整" } };
  if (input.key !== "A" && input.key !== "B") {
    return { status: 400, body: { error: "没有这个选项" } };
  }
  const latest = store.approval(approval.id);
  if (!latest || latest.status !== "pending") {
    return { status: 409, body: { error: latest?.status === "expired" ? t("这个审批已失效") : "这个审批已答复" } };
  }
  const delegation = approval.source === "job"
    ? undefined
    : store.delegations().find((item) => item.approvalIds?.includes(approval.id));
  const delegationId = delegation && runtime.delegations.resume(delegation.id) ? delegation.id : undefined;

  if (input.key === "B") {
    const answered: Approval = {
      ...latest,
      status: "answered",
      chosen: "B",
      answeredAt: new Date().toISOString(),
    };
    store.saveApproval(answered);
    if (answered.groupId) runtime.groups.publish(answered.groupId);
    bus.emit({ type: "approval", approval: answered });
    await routeAnswer(
      runtime,
      approval,
      `用户取消了删除长期屏幕「${spec.name}」（${spec.screenId}），该屏幕已保留。`,
      delegationId,
    );
    return { status: 200, body: { approval: answered } };
  }

  const meta = runtime.desktopScreens.resolve(spec.screenId);
  if (!meta) {
    const answered: Approval = {
      ...latest,
      status: "answered",
      chosen: "A",
      answeredAt: new Date().toISOString(),
    };
    store.saveApproval(answered);
    if (answered.groupId) runtime.groups.publish(answered.groupId);
    bus.emit({ type: "approval", approval: answered });
    await routeAnswer(
      runtime,
      approval,
      `用户确认了删除长期屏幕「${spec.name}」（${spec.screenId}），该屏幕此前已删除。`,
      delegationId,
    );
    return { status: 200, body: { approval: answered } };
  }
  if (meta.assistantId !== approval.assistantId || meta.kind !== "named") {
    return { status: 409, body: { error: t("目标屏幕归属或类型不匹配，无法删除。") } };
  }

  const requestingDesktop = runtime.router.sessionDesktop(approval.assistantId, placeOf(approval));
  try {
    await runtime.desktopScreens.assertDeletable(meta.id, { ignoreSession: requestingDesktop });
  } catch (error) {
    if (error instanceof DesktopScreenError) {
      return { status: error.status, body: { error: error.message } };
    }
    return { status: 502, body: { error: error instanceof Error ? error.message : String(error) } };
  }

  const primaryId = runtime.desktopScreens.primaryScreenId(approval.assistantId);
  const switchedSelf = requestingDesktop?.screenId === meta.id;
  if (switchedSelf) {
    await requestingDesktop.switchScreen(primaryId);
  }
  try {
    await runtime.desktopScreens.deleteScreen(meta.id);
  } catch (error) {
    if (switchedSelf && !requestingDesktop.isDisposed && runtime.desktopScreens.resolve(meta.id)) {
      await requestingDesktop.switchScreen(meta.id).catch(() => undefined);
    }
    if (error instanceof DesktopScreenError) {
      return { status: error.status, body: { error: error.message } };
    }
    return { status: 502, body: { error: error instanceof Error ? error.message : String(error) } };
  }

  // 同屏幕若还有其他待答删除确认卡，一并标记失效避免重复卡片滞留
  for (const pending of store.pendingApprovals()) {
    if (pending.id === approval.id || pending.status !== "pending") continue;
    if (pending.desktopScreenDelete?.screenId !== meta.id) continue;
    const expired: Approval = { ...pending, status: "expired" };
    store.saveApproval(expired);
    bus.emit({ type: "approval", approval: expired });
  }

  const answered: Approval = {
    ...latest,
    status: "answered",
    chosen: "A",
    answeredAt: new Date().toISOString(),
  };
  store.saveApproval(answered);
  if (answered.groupId) runtime.groups.publish(answered.groupId);
  bus.emit({ type: "approval", approval: answered });
  await routeAnswer(
    runtime,
    approval,
    `用户确认删除了长期屏幕「${meta.name ?? spec.name}」（${meta.id}），已删除并清除其浏览器数据。${switchedSelf ? `当前会话已切回主屏（${primaryId}）。` : ""}`,
    delegationId,
  );
  return { status: 200, body: { approval: answered } };
}

/** 浏览器原生界面批准卡选「我自己处理」：原地换成「在浏览器打开」交接卡，继续挂起等用户在云桌面点「完成」，不先回模型。 */
function switchBrowserUiToHandoff(
  runtime: HobRuntime,
  approval: Approval,
  screenId: string,
  task: string,
  url?: string,
): ActionResult {
  const switched: Approval = {
    ...approval,
    title: t("在浏览器打开"),
    detail: task,
    options: [{ key: "A", label: t("已完成") }],
    recommended: "A",
    browserUi: { ...approval.browserUi!, state: "self" },
    browserHandoff: {
      task,
      ...(url ? { url } : {}),
      screenId,
    },
  };
  runtime.store.saveApproval(switched);
  if (switched.groupId) runtime.groups.publish(switched.groupId);
  runtime.bus.emit({ type: "approval", approval: switched });
  return { status: 200, body: { approval: switched } };
}

/** 通用「在浏览器打开」交接卡的答复：用户在云桌面顶栏点「完成」后核实状态（若需）并唤醒助手继续。 */
async function answerBrowserHandoffApproval(runtime: HobRuntime, approval: Approval, input: AnswerApprovalBody): Promise<ActionResult> {
  const handoff = approval.browserHandoff;
  if (!handoff) return { status: 400, body: { error: t("浏览器交接卡数据不完整") } };
  const option = input.key ? approval.options.find((item) => item.key === input.key) : undefined;
  if (!option) return { status: 400, body: { error: t("没有这个选项") } };
  if (option.key !== "A") return { status: 400, body: { error: t("这张卡在等你在云桌面完成操作") } };

  const earlyCancelled = cancelIfJobStopped(runtime, approval);
  if (earlyCancelled) return earlyCancelled;

  const checked = checkApprovalScreen(runtime, approval);
  if ("error" in checked) return checked.error;
  const screenId = checked.screenId;

  let nextUi = approval.browserUi ? { ...approval.browserUi } : undefined;
  let reply: string;

  if (handoff.verifyHttpAuthUrl) {
    const verified = await handleHttpAuthOnCurrentPage(runtime, screenId, handoff.verifyHttpAuthUrl);
    if (verified.ok) {
      if (nextUi) nextUi = { ...nextUi, state: "self", result: t("已在云桌面通过认证") };
      reply = `已核实 ${verified.url} 已离开 401（HTTP ${verified.status}），用户在云桌面完成了「${handoff.task}」，请继续查看页面。`;
    } else {
      if (nextUi) nextUi = { ...nextUi, state: "failed", result: verified.error };
      reply = `用户在云桌面点击了完成（「${handoff.task}」），但核实页面尚未通过 HTTP 认证：${verified.error}`;
    }
  } else {
    if (nextUi) nextUi = { ...nextUi, state: "self", result: t("已在云桌面处理") };
    reply = `用户已在云桌面浏览器完成：${handoff.task}。请检查当前页面状态并继续。`;
  }

  const finalCancelled = cancelIfJobStopped(runtime, approval);
  if (finalCancelled) return finalCancelled;
  await syncRouterScreenForLoginApproval(runtime, approval, screenId);
  const answered: Approval = {
    ...approval,
    status: "answered",
    chosen: option.key,
    ...(nextUi ? { browserUi: nextUi } : {}),
    answeredAt: new Date().toISOString(),
  };
  await settleLoginAnswer(runtime, approval, answered, reply);
  return { status: 200, body: { approval: answered } };
}

/** 浏览器原生界面批准卡（FedCM / 网页权限 / HTTP 基本认证）的答复与执行。密码不进审批记录或模型消息。 */
async function answerBrowserUiApproval(runtime: HobRuntime, approval: Approval, input: AnswerApprovalBody): Promise<ActionResult> {
  const browserUi = approval.browserUi;
  if (!browserUi) return { status: 400, body: { error: t("浏览器原生界面批准卡数据不完整") } };
  const option = input.key ? approval.options.find((item) => item.key === input.key) : undefined;
  if (!option) return { status: 400, body: { error: t("没有这个选项") } };

  // 在触发任何浏览器 CDP 副作用之前先核对关联任务是否已终止
  const earlyCancelled = cancelIfJobStopped(runtime, approval);
  if (earlyCancelled) return earlyCancelled;

  let nextUi = { ...browserUi };
  let reply: string;
  let approvedScreenId: string | undefined;

  if (browserUi.kind === "fedcm" && browserUi.fedcm) {
    const fedcm = browserUi.fedcm;
    const checked = checkApprovalScreen(runtime, approval);
    if ("error" in checked) return checked.error;
    const screenId = checked.screenId;

    if (fedcm.dialogType === "ConfirmIdpLogin") {
      if (option.key === "A") {
        approvedScreenId = screenId;
        const res = await applyFedCmDecision(runtime, approval.assistantId, screenId, { action: "confirm_idp_login", expectedDialogId: fedcm.dialogId });
        if (res.ok) {
          nextUi = { ...nextUi, state: "done", result: t("已确认继续") };
          reply = res.summary;
        } else {
          nextUi = { ...nextUi, state: "failed", result: res.error };
          reply = `用户批准继续联合登录，但执行失败：${res.error}`;
        }
      } else {
        await applyFedCmDecision(runtime, approval.assistantId, screenId, { action: "dismiss", expectedDialogId: fedcm.dialogId });
        nextUi = { ...nextUi, state: "rejected", result: t("已取消") };
        reply = `用户取消了 ${browserUi.origin} 的联合登录确认。`;
      }
    } else if (fedcm.dialogType === "Error") {
      if (option.key === "A") {
        approvedScreenId = screenId;
        const res = await applyFedCmDecision(runtime, approval.assistantId, screenId, { action: "dismiss", expectedDialogId: fedcm.dialogId });
        nextUi = { ...nextUi, state: res.ok ? "done" : "failed", result: res.ok ? t("已关闭提示") : res.error };
        reply = res.ok ? res.summary : `关闭联合登录提示失败：${res.error}`;
      } else {
        return switchBrowserUiToHandoff(
          runtime,
          approval,
          screenId,
          t("在 {origin} 查看浏览器联合登录提示", { origin: browserUi.origin }),
        );
      }
    } else {
      const selectedAccount = option.key === "A"
        ? fedcm.accounts[0]
        : option.key === "B" && fedcm.accounts.length >= 2
          ? fedcm.accounts[1]
          : undefined;
      if (!selectedAccount) {
        if (fedcm.accounts.length === 0 && option.key === "A") {
          await applyFedCmDecision(runtime, approval.assistantId, screenId, { action: "dismiss", expectedDialogId: fedcm.dialogId });
          nextUi = { ...nextUi, state: "done", result: t("已关闭弹窗") };
          reply = "已关闭 FedCM 弹窗。";
        } else if (fedcm.accounts.length === 0) {
          return switchBrowserUiToHandoff(
            runtime,
            approval,
            screenId,
            t("在 {origin} 处理浏览器联合登录弹窗", { origin: browserUi.origin }),
          );
        } else {
          await applyFedCmDecision(runtime, approval.assistantId, screenId, { action: "dismiss", expectedDialogId: fedcm.dialogId });
          nextUi = { ...nextUi, state: "rejected", result: t("已取消") };
          reply = `用户取消了 ${browserUi.origin} 的联合登录账号选择。`;
        }
      } else {
        approvedScreenId = screenId;
        const res = await applyFedCmDecision(
          runtime,
          approval.assistantId,
          screenId,
          { action: "select", accountId: selectedAccount.accountId, accountIndex: selectedAccount.index, expectedDialogId: fedcm.dialogId },
        );
        if (res.ok) {
          nextUi = {
            ...nextUi,
            fedcm: { ...fedcm, chosenAccountId: selectedAccount.accountId },
            state: "done",
            result: t("已选 {account}", { account: selectedAccount.email || selectedAccount.name || selectedAccount.accountId }),
          };
          reply = `${res.summary}请检查页面登录结果。`;
        } else {
          nextUi = { ...nextUi, state: "failed", result: res.error };
          reply = `用户选定了联合登录账号，但浏览器操作失败：${res.error}`;
        }
      }
    }
  } else if (browserUi.kind === "permission" && browserUi.permission) {
    const perm = browserUi.permission;
    const label = formatPermissionNames(perm.permissions);
    if (option.key === "C") {
      const checked = checkApprovalScreen(runtime, approval);
      if ("error" in checked) return checked.error;
      return switchBrowserUiToHandoff(
        runtime,
        approval,
        checked.screenId,
        t("在 {origin} 处理浏览器权限（{permissions}）", { origin: browserUi.origin, permissions: label }),
        browserUi.pageUrl,
      );
    }
    if (option.key !== "A") {
      nextUi = { ...nextUi, state: "rejected", result: t("未修改权限") };
      reply = `用户没有批准修改 ${browserUi.origin} 的网页权限（${label}）。`;
    } else {
      const checked = checkApprovalScreen(runtime, approval);
      if ("error" in checked) return checked.error;
      approvedScreenId = checked.screenId;
      const res = await applyBrowserPermissions(
        runtime,
        approval.assistantId,
        checked.screenId,
        browserUi.origin,
        perm.permissions,
        perm.setting,
      );
      if (res.ok) {
        nextUi = {
          ...nextUi,
          state: "done",
          result: perm.setting === "denied"
            ? t("已拒绝：{permissions}（约 {minutes} 分钟有效，断开即失效）", { permissions: label, minutes: res.expiresInMinutes })
            : t("已允许：{permissions}（约 {minutes} 分钟有效，断开即失效）", { permissions: label, minutes: res.expiresInMinutes }),
        };
        reply = `用户已批准，Hob 已将 ${browserUi.origin} 的浏览器权限（${label}）设为 ${perm.setting}（由当前会话持有，空闲约 ${res.expiresInMinutes} 分钟或浏览器断开后会失效）。请重试页面操作或刷新检查权限状态。`;
      } else {
        nextUi = { ...nextUi, state: "failed", result: res.error };
        reply = `用户批准了权限设置，但浏览器设置失败：${res.error}`;
      }
    }
  } else if (browserUi.kind === "http_auth" && browserUi.httpAuth) {
    const auth = browserUi.httpAuth;
    const candidates = auth.candidates ?? [];
    const chosenCandidate = candidates.length >= 1
      ? (option.key === "A" ? candidates[0] : option.key === "B" && candidates.length >= 2 ? candidates[1] : undefined)
      : undefined;

    if (candidates.length >= 1 && !chosenCandidate) {
      nextUi = { ...nextUi, state: "rejected", result: t("已取消") };
      reply = `用户取消了 ${browserUi.origin} 的 HTTP 认证。`;
    } else if (candidates.length === 0 && option.key !== "A") {
      nextUi = { ...nextUi, state: "rejected", result: t("已取消") };
      reply = `用户取消了 ${browserUi.origin} 的 HTTP 认证。`;
    } else {
      const checked = checkApprovalScreen(runtime, approval);
      if ("error" in checked) return checked.error;
      approvedScreenId = checked.screenId;

      if (chosenCandidate) {
        const reader = runtime.plugins.credentialProviders(approval.assistantId, "secret").find((p) => p.pluginId === chosenCandidate.provider);
        if (!reader) {
          nextUi = { ...nextUi, state: "failed", result: t("找不到对应的凭据提供者") };
          reply = `用户批准了 ${browserUi.origin} 的 HTTP 认证，但找不到提供者「${chosenCandidate.providerName}」。`;
        } else {
          try {
            const secret = await runtime.plugins.callCredential(reader, { id: chosenCandidate.id });
            const username = typeof secret.username === "string" && secret.username ? secret.username : chosenCandidate.username;
            const password = typeof secret.password === "string" ? secret.password : "";
            if (!username || !password) {
              nextUi = { ...nextUi, state: "failed", result: t("凭据条目缺少用户名或密码") };
              reply = `用户批准了 ${browserUi.origin} 的 HTTP 认证，但该密码库条目缺少用户名或密码。`;
            } else {
              const res = await handleHttpAuthOnCurrentPage(runtime, checked.screenId, auth.url, { username, password });
              if (res.ok) {
                nextUi = { ...nextUi, httpAuth: { ...auth, chosenId: candidateId(chosenCandidate), username }, state: "done", result: t("已通过 HTTP 认证（{username}）", { username }) };
                reply = `用户批准了 HTTP 认证，Hob 已用账号「${username}」完成 ${res.url} 的浏览器认证（HTTP ${res.status}）。请继续查看页面内容。`;
              } else {
                nextUi = { ...nextUi, state: "failed", result: res.error };
                reply = `用户批准了 HTTP 认证，但认证未通过：${res.error}`;
              }
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            nextUi = { ...nextUi, state: "failed", result: msg };
            reply = `读取密码库条目失败：${msg}`;
          }
        }
      } else {
        // 无密码库候选：核实页面确实已离开 401 / 错误页，再通知模型继续
        const verified = await handleHttpAuthOnCurrentPage(runtime, checked.screenId, auth.url);
        if (verified.ok) {
          nextUi = { ...nextUi, state: "self", result: t("已在云桌面通过认证") };
          reply = `已核实 ${verified.url} 已离开 401（HTTP ${verified.status}），用户在云桌面完成了 HTTP 认证，请继续查看页面。`;
        } else {
          nextUi = { ...nextUi, state: "failed", result: verified.error };
          reply = `用户点击了已完成 HTTP 认证，但核实页面未通过：${verified.error}`;
        }
      }
    }
  } else {
    return { status: 400, body: { error: t("不支持的浏览器原生界面审批类型") } };
  }

  const finalCancelled = cancelIfJobStopped(runtime, approval);
  if (finalCancelled) return finalCancelled;
  if (approvedScreenId) await syncRouterScreenForLoginApproval(runtime, approval, approvedScreenId);
  const answered: Approval = {
    ...approval,
    status: "answered",
    chosen: option.key,
    browserUi: nextUi,
    answeredAt: new Date().toISOString(),
  };
  await settleLoginAnswer(runtime, approval, answered, reply);
  return { status: 200, body: { approval: answered } };
}

export async function answerApproval(runtime: HobRuntime, approvalId: string, input: AnswerApprovalBody): Promise<ActionResult> {
  const { store, bus, router, jobs } = runtime;
  const initial = store.approval(approvalId);
  if (!initial) return { status: 404, body: { error: "审批不存在" } };
  if (initial.status !== "pending") {
    return { status: 409, body: { error: initial.status === "expired" ? t("这个审批已失效") : "这个审批已答复" } };
  }
  const ownerJobId = initial.source === "job" ? initial.jobId : undefined;
  if (ownerJobId && jobs?.isStoppingOrEnded?.(ownerJobId)) {
    jobs.expireApproval(initial.id);
    return { status: 409, body: { error: t("关联任务已结束，这个审批已失效") } };
  }
  const releaseAnswer = jobs?.beginApprovalAnswer?.(initial.id, ownerJobId);
  if (releaseAnswer === null) {
    return { status: 409, body: { error: t("这个审批正在处理中") } };
  }
  try {
    const approval = store.approval(approvalId);
    if (!approval) return { status: 404, body: { error: "审批不存在" } };
    if (approval.status !== "pending") {
      return { status: 409, body: { error: approval.status === "expired" ? t("这个审批已失效") : "这个审批已答复" } };
    }
    if (ownerJobId && jobs?.isStoppingOrEnded?.(ownerJobId)) {
      jobs.expireApproval(approval.id);
      return { status: 409, body: { error: t("关联任务已结束，这个审批已失效") } };
    }
    if (approval.app) return await runtime.apps.answerAccess(approval, input.key);
    if (approval.appRelease) return await answerAppReleaseApproval(runtime, approval, input.key);
    if (approval.desktopScreenDelete) return await answerDesktopScreenDeleteApproval(runtime, approval, input);
    if (approval.browserHandoff) return await answerBrowserHandoffApproval(runtime, approval, input);
    if (approval.browserUi) return await answerBrowserUiApproval(runtime, approval, input);
    if (input.self && approval.login) return switchLoginToSelf(runtime, approval);
    if (approval.login?.fillNewPassword) return await answerFillNewPasswordApproval(runtime, approval, input);
    if (approval.login?.fillLogin) return await answerFillLoginApproval(runtime, approval, input);
    if (approval.login?.entry) return await answerLoginEntryApproval(runtime, approval, input);
    const questions = approval.questions?.length ? approval.questions : undefined;
    // 多问题卡：每个问题都要答（选了选项或自己写了一句都算），补充说明可有可无
    let answers: ApprovalAnswer[] = [];
    let note = "";
    if (questions) {
      const read = readAnswers(questions, input);
      if ("error" in read) return { status: 400, body: { error: read.error } };
      answers = read.answers;
      note = typeof input.text === "string" ? input.text.trim() : "";
      if (note.length > MAX_ANSWER_TEXT) return { status: 400, body: { error: `补充说明最多 ${MAX_ANSWER_TEXT} 字` } };
    }

    const option = questions ? undefined : input.key ? approval.options.find((item) => item.key === input.key) : undefined;
    if (!questions && input.key && !option) return { status: 400, body: { error: "没有这个选项" } };
    // 没选选项就是想自己写：空白和字数都有上限，不合格的不收
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!questions && !option) {
      if (!text) return { status: 400, body: { error: "其他想法不能为空" } };
      if (text.length > MAX_ANSWER_TEXT) return { status: 400, body: { error: `其他想法最多 ${MAX_ANSWER_TEXT} 字` } };
    }
    let selfLoginScreenId: string | undefined;
    let selfLoginRecheck: Awaited<ReturnType<typeof recheckSelfLoginOutcome>> | undefined;
    if (approval.login) {
      const checked = checkApprovalScreen(runtime, approval);
      if ("error" in checked) return checked.error;
      selfLoginScreenId = checked.screenId;
      if (option?.key === "A") {
        selfLoginRecheck = await recheckSelfLoginOutcome(runtime, approval, checked.screenId, pageInfo);
        const cancelledAfterRecheck = cancelIfJobStopped(runtime, approval);
        if (cancelledAfterRecheck) return cancelledAfterRecheck;
      }
    }

    const answered: Approval = {
      ...approval,
      status: "answered",
      ...(questions
        ? { answers, ...(note ? { answerText: note } : {}) }
        : option
          ? { chosen: option.key }
          : { answerText: text }),
      ...(selfLoginRecheck && approval.login ? { login: { ...approval.login, flow: selfLoginRecheck.flow } } : {}),
      answeredAt: new Date().toISOString(),
    };
    store.saveApproval(answered);
    // 话题里的提问卡答了：左栏和话题卡上的「等你」跟着变
    if (answered.groupId) runtime.groups.publish(answered.groupId);
    // 转交里 Router 问的：答案回到目标助手接着办，办完才算转交结束（任务里的提问由任务自己接着跑）
    const delegationId = resumeApprovalDelegation(runtime, approval);
    bus.emit({ type: "approval", approval: answered });

    if (option?.always) {
      const assistant = store.assistant(approval.assistantId);
      const remember = approval.ruleText?.trim() || option.label;
      const ruleText = allowAlwaysRuleText(remember);
      const matchesExisting = (text: string) => matchesRememberRule(text, remember);
      const group = approval.groupId ? store.group(approval.groupId) : undefined;
      const assistantTopic = !group && approval.topicId
        ? store.assistantTopic(approval.assistantId, approval.topicId)
        : undefined;
      if (group?.parentId) {
        const existing = store.groupRules(group.id).find((rule) => matchesExisting(rule.text));
        setTopicRule(store.groupTopicConfigHost(group.id), {
          ...(existing ? { id: existing.id } : {}),
          text: ruleText,
        });
      } else if (assistantTopic) {
        const existing = store.topicRules(approval.assistantId, assistantTopic.id).find((rule) => matchesExisting(rule.text));
        setTopicRule(store.assistantTopicConfigHost(approval.assistantId, assistantTopic.id), {
          ...(existing ? { id: existing.id } : {}),
          text: ruleText,
        });
      } else {
        const rules = group ? store.groupParentRules(group.id) : store.rules(approval.assistantId);
        const existing = rules.find((rule) => matchesExisting(rule.text));
        if (existing) {
          existing.text = ruleText;
          existing.changedAt = new Date().toISOString();
        } else {
          rules.push({ id: newId("r-"), text: ruleText, changedAt: new Date().toISOString() });
        }
        if (group) store.saveGroupRules(group.id, rules);
        else store.saveRules(approval.assistantId, rules);
      }
      await router.addItem(approval.assistantId, {
        kind: "note",
        icon: "rule",
        text: t("已记入{owner}的规则 · {rule}", {
          owner: group ? (group.parentId ? t("这个话题") : "本群") : assistantTopic ? t("这个话题") : (assistant?.name ?? approval.assistantId),
          rule: ruleText,
        }),
      }, placeOf(approval));
      bus.emit({ type: "profile", assistantId: approval.assistantId });
    }

    if (selfLoginScreenId && option?.key === "A") {
      await syncRouterScreenForLoginApproval(runtime, approval, selfLoginScreenId);
    }

    // 回给模型：自己写的那句要说明是用户写的、没选给出的选项；多问题卡一行一个问题；自己登录卡绝不凭点完成报成功，只送复查结果
    const reply = selfLoginRecheck
      ? selfLoginRecheck.reply
      : questions
        ? answersText(approval, questions, answers, note)
        : option
          ? `用户选择了 ${option.key}：${option.label}`
          : `用户没有选给出的选项，而是回复：${text}`;
    // 答案回到发起它的地方：任务里问的叫醒任务，其余回到提卡的会话（转交回合回到发起转交的助手）
    await deliverApprovalAnswer(runtime, approval, answered, reply, {
      ...(delegationId ? { delegationId } : {}),
      ...(selfLoginRecheck ? { deliveryId: `login-answer:${approval.id}` } : {}),
      ...(approval.source === "job"
        ? { jobReply: selfLoginRecheck ? selfLoginRecheck.reply : option ? `用户选择了：${option.label}` : reply }
        : {}),
    });

    return { status: 200, body: { approval: answered } };
  } finally {
    releaseAnswer?.();
  }
}

/** 改助手资料时能带的字段：没给就是不改。 */
export interface AssistantPatch {
  name?: unknown;
  duty?: unknown;
  dutyLong?: unknown;
  instructions?: unknown;
  sprite?: unknown;
  pinned?: unknown;
  pinOrder?: unknown;
  listOrder?: unknown;
  hidden?: unknown;
  notify?: unknown;
  models?: unknown;
  abilities?: unknown;
  knowledge?: unknown;
  cwd?: unknown;
  /** 标志物：写在这个助手指向的头像上（预设头像会被换成一个自定义头像）；模型写失败的原因走 faceError */
  look?: unknown;
  /** 上一次让模型选标志物失败的原因（空字符串 = 清掉） */
  faceError?: unknown;
}

/**
 * 改助手资料：HTTP 的 PATCH /api/assistants/:id 和主助手的 update_assistant 共用，
 * 校验、重开会话和事件推送都走这里。不合法的补丁不改任何东西。
 */
export async function updateAssistant(runtime: HobRuntime, id: string, body: AssistantPatch): Promise<ActionResult> {
  const { store, bus, router } = runtime;
  const assistant = store.assistant(id);
  if (!assistant) return { status: 404, body: { error: "助手不存在" } };
  if (isWorkspaceCwdChanged(body.cwd, assistant.primary ? undefined : assistant.cwd)) {
    return { status: 400, body: { error: assistant.primary ? PRIMARY_CWD_FORBIDDEN : CWD_IMMUTABLE } };
  }
  if (body.instructions !== undefined && typeof body.instructions !== "string") return { status: 400, body: { error: "说明必须是文字。" } };
  // 标志物写在头像上：自定义头像原地改（共用的助手一起变），预设头像新建一个头像再指过去
  let emblemWrite: { emblem?: string; emblemBy?: "model" | "user" } | undefined;
  if (body.look !== undefined) {
    if (!body.look || typeof body.look !== "object" || Array.isArray(body.look)) return { status: 400, body: { error: t("头像特征无效。") } };
    const { emblem, error, emblemBy } = body.look as Record<string, unknown>;
    if ((emblem !== undefined && typeof emblem !== "string") || (error !== undefined && typeof error !== "string")) {
      return { status: 400, body: { error: t("标志物要是文字。") } };
    }
    if (emblemBy !== undefined && emblemBy !== "model" && emblemBy !== "user") {
      return { status: 400, body: { error: t("标志物来源无效。") } };
    }
    // 主助手是整套头像的基准，没有标志物
    if (!assistant.primary) {
      const text = clampLookText(emblem, EMBLEM_MAX);
      emblemWrite = text ? { emblem: text, emblemBy: emblemBy === "model" ? "model" : "user" } : {};
    }
  }
  let faceError: { value?: string } | undefined;
  if (body.faceError !== undefined) {
    if (typeof body.faceError !== "string") return { status: 400, body: { error: t("写标志物失败的原因要是文字。") } };
    faceError = { ...(body.faceError.trim() ? { value: body.faceError.trim() } : {}) };
  }
  if (body.knowledge !== undefined) {
    if (!Array.isArray(body.knowledge) || body.knowledge.some((item) => typeof item !== "string")) return { status: 400, body: { error: "知识库绑定无效。" } };
    const collections = (await runtime.knowledge.list()).collections;
    if (body.knowledge.some((item) => !collections.some((collection) => collection.id === item))) return { status: 400, body: { error: "知识库不存在。" } };
  }
  if (typeof body.sprite === "string" && body.sprite !== assistant.sprite) {
    const parsed = parseSprite(body.sprite);
    // 认不出、或者指向一个已经不存在的头像：渲染出来是空手火苗，不如拒
    if (!parsed || !faceById(parsed.face)) return { status: 400, body: { error: "头像无效。" } };
  }
  let models;
  let abilities;
  try {
    await runtime.models.get();
    ({ models, abilities } = checkAssistantModels(
      { ...(body.models ? { models: body.models as Assistant["models"] } : {}), ...(body.abilities ? { abilities: body.abilities as Assistant["abilities"] } : {}) },
      runtime.settings.settings.models.roster,
      runtime.models,
    ));
  } catch (error) {
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
  // 标志物写在头像上：自定义头像原地改（共用它的助手一起变），预设头像新建一个头像再指过去
  let faceWriteSprite: string | undefined;
  let facesChanged = false;
  if (emblemWrite) {
    const parsed = parseSprite(assistant.sprite);
    const face = faceById(parsed?.face);
    if (!emblemWrite.emblem) {
      // 清空：自定义头像上删掉；预设头像自带的是画图参考，不动它
      if (face && !face.preset) {
        const { emblem: _drop, emblemBy: _dropBy, ...rest } = face;
        runtime.faces.save(rest);
        facesChanged = true;
      }
    } else if (face && !face.preset) {
      runtime.faces.save({ ...face, emblem: emblemWrite.emblem, emblemBy: emblemWrite.emblemBy ?? "user" });
      facesChanged = true;
    } else {
      const created = runtime.faces.create({
        name: emblemWrite.emblem,
        emblem: emblemWrite.emblem,
        emblemBy: emblemWrite.emblemBy ?? "user",
        ...(face?.flame ? { flame: face.flame } : {}),
        createdBy: id,
      });
      faceWriteSprite = spriteForFace(created.id, parsed?.color ?? "orange");
      facesChanged = true;
    }
  }
  const next: Assistant = {
    ...assistant,
    ...(typeof body.name === "string" ? { name: body.name } : {}),
    ...(typeof body.duty === "string" ? { duty: clampDuty(body.duty) } : {}),
    ...(typeof body.dutyLong === "string" ? { dutyLong: body.dutyLong } : {}),
    ...(typeof body.instructions === "string" ? { instructions: body.instructions.trim() || undefined } : {}),
    ...(typeof body.sprite === "string" && !faceWriteSprite ? { sprite: body.sprite } : {}),
    ...(faceWriteSprite ? { sprite: faceWriteSprite } : {}),
    ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
    // 置顶区里的位置：拖动头像换位置后按 0、1、2… 存，取整且不为负
    ...(typeof body.pinOrder === "number" && Number.isFinite(body.pinOrder) ? { pinOrder: Math.max(0, Math.round(body.pinOrder)) } : {}),
    // 首页列表里的固定顺序：拖动助手行后按 0、1、2… 存，取整且不为负
    ...(typeof body.listOrder === "number" && Number.isFinite(body.listOrder) ? { listOrder: Math.max(0, Math.round(body.listOrder)) } : {}),
    ...(typeof body.hidden === "boolean" ? { hidden: body.hidden } : {}),
    ...(typeof body.notify === "boolean" ? { notify: body.notify } : {}),
    ...(models ? { models } : {}),
    ...(abilities ? { abilities } : {}),
    ...(Array.isArray(body.knowledge) ? { knowledge: [...new Set(body.knowledge as string[])] } : {}),
    ...(faceError ? { faceError: faceError.value } : emblemWrite ? { faceError: undefined } : {}),
  };
  // topics 只允许通过 /topic-mode 单向开启，PATCH 忽略该字段以保留原值
  store.saveAssistant(next);
  if (facesChanged) bus.emit({ type: "faces", faces: [...runtime.faces.list()] });
  // 换到一个在这一套里还没有图的头像：开关开着、能生成就给它补画一张（不挡保存）
  if (typeof body.sprite === "string" && body.sprite !== assistant.sprite) void ensureFacePicture(runtime, next);
  // 工具说明和注册取决于模型及助手能力，变化后重开会话
  if (models || abilities) router.releaseSessions();
  const summary = router.summary(next);
  bus.emit({ type: "assistant", assistant: summary });
  return { status: 200, body: { assistant: summary } };
}

/**
 * 单会话转多话题（无损 + 幂等 + 单向）：
 * 已有 topics 直接返回现状；主助手拒绝；首次开启写 profile.json、在主对话末尾追加分隔 note、释放会话句柄并推送事件。
 */
export async function enableAssistantTopics(runtime: HobRuntime, id: string): Promise<ActionResult> {
  const { store, bus, router } = runtime;
  const assistant = store.assistant(id);
  if (!assistant) return { status: 404, body: { error: "助手不存在" } };
  if (assistant.primary || assistant.id === "hob") {
    return { status: 400, body: { error: "主助手暂不支持多话题" } };
  }
  if (assistant.topics) {
    return { status: 200, body: router.summary(assistant) };
  }
  const next: Assistant = {
    ...assistant,
    topics: { enabledAt: new Date().toISOString() },
  };
  store.saveAssistant(next);
  await router.appendNoteAndRelease(id, t("已开启多话题，这里是主对话"));
  const summary = router.summary(next);
  bus.emit({ type: "assistant", assistant: summary });
  return { status: 200, body: summary };
}

export interface AssistantDraftValidationInput {
  name: string;
  routines: Draft["routines"];
  cwd?: unknown;
}

export type AssistantDraftValidationResult =
  | { ok: true; name: string; cwd?: string }
  | { ok: false; status: 400 | 409; error: string; toolError: string };

function sameAssistantName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function nextAssistantId(store: HobRuntime["store"]): string {
  const used = new Set([
    ...store.assistants().map((assistant) => assistant.id),
    ...store.archivedAssistants().map((assistant) => assistant.id),
  ]);
  for (let i = 0; i < 64; i += 1) {
    const id = newId("a-", 4);
    if (!used.has(id)) return id;
  }
  return newId("a-", 8);
}

/** 创建助手前的共享校验：名字、同名（含已归档）、定时表达式、工作目录。 */
export function validateAssistantDraft(runtime: HobRuntime, input: AssistantDraftValidationInput): AssistantDraftValidationResult {
  const name = input.name.trim();
  if (!name) {
    return {
      ok: false,
      status: 400,
      error: t("名称不能为空"),
      toolError: "助手名字不能为空：请填一个名字。",
    };
  }
  const activeDup = runtime.store.assistants().some((item) => sameAssistantName(item.name, name));
  const archivedDup = !activeDup && runtime.store.archivedAssistants().some((item) => sameAssistantName(item.name, name));
  if (activeDup || archivedDup) {
    return {
      ok: false,
      status: 409,
      error: t("已经有叫「{name}」的助手了", { name }),
      toolError: archivedDup
        ? `已经有叫「${name}」的助手了（已归档），换个名字再试。`
        : `已经有叫「${name}」的助手了，换个名字再试。`,
    };
  }

  // 先把全部定时校验一遍：有一条不合法就整个不建，说清是哪条
  for (const [index, item] of input.routines.entries()) {
    try { validate([item.schedule], runtime.settings.settings.general.timezone); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `第 ${index + 1} 条定时「${item.name}」：${detail}`;
      return { ok: false, status: 400, error: message, toolError: `${message}；请改好定时表达式再试。` };
    }
  }

  let cwd: string | undefined;
  try {
    const normalized = normalizeWorkspaceCwdInput(input.cwd);
    if (normalized) cwd = validateWorkspaceCwd(normalized, runtime.home);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 400, error: message, toolError: message };
  }

  return { ok: true, name, ...(cwd ? { cwd } : {}) };
}

/** 草稿 → 真正创建助手：带规则、定时任务，两边对话各写一行说明。 */
export async function createFromDraft(runtime: HobRuntime, draftId: string, options?: { topics?: boolean }): Promise<ActionResult> {
  const { store, bus, router, routines } = runtime;
  const draft = store.draft(draftId);
  if (!draft) return { status: 404, body: { error: "草稿不存在" } };
  if (draft.status !== "pending") return { status: 409, body: { error: "这个草稿已处理" } };
  try { await runtime.computers.checkCwd(draft.cwd); }
  catch (error) { return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } }; }
  const checked = validateAssistantDraft(runtime, {
    name: draft.name,
    routines: draft.routines,
    cwd: draft.cwd,
  });
  if (!checked.ok) return { status: checked.status, body: { error: checked.error } };
  const id = nextAssistantId(store);
  const { name, cwd } = checked;

  const now = new Date().toISOString();
  const topicsEnabled = options?.topics ?? draft.topics === true;
  const assistant: Assistant = {
    id,
    name,
    duty: draft.duty,
    dutyLong: draft.dutyLong,
    ...(typeof draft.instructions === "string" && draft.instructions.trim() ? { instructions: draft.instructions.trim() } : {}),
    ...(cwd ? { cwd } : {}),
    ...(topicsEnabled ? { topics: { enabledAt: now } } : {}),
    // 和已有助手撞了头像就换个颜色（自画的图案各不相同，不算撞）
    sprite: draft.sprite,
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    createdAt: now,
    splitFrom: {
      from: draft.assistantId,
      at: now,
    },
  };
  store.saveAssistant(assistant);
  runtime.computers.allow(cwd, assistant.id);

  store.saveRules(
    assistant.id,
    draft.askFirst.map((text) => ({
      id: newId("r-"),
      text: askFirstRuleText(text),
      changedAt: now,
    })),
  );
  const createdRoutines: string[] = [];
  const savedRoutines: Draft["routines"] = [];
  const failedRoutines: string[] = [];
  for (const item of draft.routines) {
    try {
      routines.create({ assistantId: assistant.id, name: item.name, instruction: item.instruction, schedules: [item.schedule] });
      savedRoutines.push(item);
      createdRoutines.push(`${item.name} · ${cronToChinese(item.schedule)}`);
    } catch (error) {
      failedRoutines.push(`${item.name}未建成：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const routineReport = [
    ...(createdRoutines.length ? [t("定时任务：{items}", { items: createdRoutines.join("、") })] : []),
    ...(failedRoutines.length ? [t("定时处理失败：{items}", { items: failedRoutines.join("、") })] : []),
  ];

  const splitNote = `${monthDayText(runtime.settings.settings.general.timezone)} ${t("由 Hob 创建")}`;
  await router.addItem(assistant.id, { kind: "note", icon: "split", text: splitNote });
  // 新助手自己的开场：固定模板，不过模型
  await router.addItem(assistant.id, {
    kind: "assistant",
    text: [t("我是{assistant}，负责{duty}。", { assistant: assistant.name, duty: assistant.duty }), ...routineReport].join(
      "\n",
    ),
  });
  await router.addItem(draft.assistantId, { kind: "note", icon: "split", text: t("已创建「{name}」", { name: assistant.name }) });

  const created: Draft = {
    ...draft,
    ...(options?.topics !== undefined ? { topics: options.topics } : {}),
    routines: savedRoutines,
    routinesText: createdRoutines.join("、"),
    status: "created",
    createdAssistantId: assistant.id,
  };
  store.saveDraft(created);
  bus.emit({ type: "draft", draft: created });
  bus.emit({ type: "assistant", assistant: router.summary(assistant) });
  // 头像：当前这一套里这个头像有没有图，没有就看开关和配置要不要补画（所有新建入口都从这里走）
  const avatar = ensureFacePicture(runtime, assistant);
  // 头像特征：建好以后在后台让模型写一次，不挡建助手；写失败不影响助手，原因记在设置页上看得到
  void runtime.assistantLook.writeInBackground(assistant.id);
  return { status: 200, body: { assistant: router.summary(assistant), routineReport, avatar } };
}

export function dismissDraft(runtime: HobRuntime, draftId: string): ActionResult {
  const draft = runtime.store.draft(draftId);
  if (!draft) return { status: 404, body: { error: "草稿不存在" } };
  if (draft.status !== "pending") return { status: 409, body: { error: "这个草稿已处理" } };
  const next: Draft = { ...draft, status: "dismissed" };
  runtime.store.saveDraft(next);
  runtime.bus.emit({ type: "draft", draft: next });
  return { status: 200, body: { draft: next } };
}

/**
 * 归档助手：整个目录（档案、对话、规则）移进 archive/，它的定时一并存进去再停掉。
 * 什么都不转给主助手。历史任务留在 jobs/，只补上助手名。
 */
export async function archiveAssistant(runtime: HobRuntime, id: string): Promise<ActionResult> {
  const { store, bus, router } = runtime;
  const target = store.assistant(id);
  if (!target) return { status: 404, body: { error: "助手不存在" } };
  if (target.primary) return { status: 400, body: { error: "主助手不能归档" } };
  const live = store
    .jobs()
    .filter((job) => job.assistantId === id && (job.status === "running" || job.status === "queued" || job.status === "waiting"));
  if (live.length) return { status: 409, body: { error: "请等任务结束后再归档" } };
  // 应用是这个助手替用户挂着的进程：助手归档了就停掉，记录跟着档案走
  runtime.apps.stopAssistant(id);

  // 这个助手挂着没答的审批：助手没了，卡片一并结束
  for (const approval of store.pendingApprovals()) {
    if (approval.assistantId !== id || approval.status !== "pending") continue;
    const expired: Approval = { ...approval, status: "expired" };
    store.saveApproval(expired);
    bus.emit({ type: "approval", approval: expired });
  }

  // 历史任务留在 jobs/：记下当时的助手名，详情页在助手没了以后照样显示
  for (const job of store.jobs()) {
    if (job.assistantId !== id || job.assistantName) continue;
    store.saveJob({ ...job, assistantName: target.name });
  }

  router.forget(id);
  // 它自己做的头像：没人再用的可以删；它生成的图跟着头像走，不随助手删（别的助手可能已经指向同一个头像）
  // 助手走了：从它所在的群里移出，群主换人；群里没人了就一起归档
  await runtime.groups.assistantArchived(id);
  const routines = store.routines().filter((routine) => routine.assistantId === id);
  // 先停表并从列表里拿掉（归档后这条定时就不再属于还在的助手了）
  for (const routine of routines) runtime.routines.remove(routine.id);
  runtime.channels.unbindAssistant(id);
  store.archiveAssistant(id, `${id}-${new Date().toISOString().replace(/[:.]/g, "-")}`, routines);
  await runtime.desktopScreens.cleanupAssistant(id);
  bus.emit({ type: "assistant_removed", id });
  return { status: 200, body: { ok: true } };
}
