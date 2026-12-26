// 在聊天里答卡片：平台放得下输入项就用输入项，只有按钮就把每一项变成按钮，再不行给一个网页，
// 最后还能直接回复文字。按下按钮以后走的是和网页一样的保存、提交。助手的提问（Approval）先换成一样的卡片再处理。
import { CUSTOM_OPTION_VALUE, describeCardActions, type Card, type CardElement, type CardState } from "simple-intelligent-ui";
import { cardFields, expandCard, type CardActionNode, type CardFieldNode, type ExpandedCard } from "simple-intelligent-ui/render";
import { currentLocale, t } from "../../../shared/i18n.ts";
import type { AnswerApprovalBody, Approval, ApprovalAnswer, ApprovalOption } from "../../../shared/types.ts";
import type { ChannelButton, ChannelCapabilities } from "./types.ts";

export type ChatCardRecord = Pick<CardState, "status" | "values" | "result" | "feedback" | "actions">;

/** 聊天里的一张卡：没有 record 的只展示。 */
export interface ChatCard {
  /** 按钮编号里用它找回这张卡 */
  id: string;
  card: Card;
  record?: ChatCardRecord;
  /** 要登录 Hob 才能操作的（密码、装应用、浏览器接管）：聊天里只给标题和链接 */
  login?: boolean;
}

/** 按钮菜单停在哪：正在选第几个输入项，或者正在确认第几个动作。 */
export type CardFocus = { field: number } | { confirm: number };

/** native 输入项在消息里或弹窗里；buttons 每项变成按钮；page 打开网页填；reply 直接回复文字；none 没有要操作的 */
export type CardPlan = "none" | "native" | "buttons" | "page" | "reply" | "login";

export const cardView = (source: ChatCard): ExpandedCard =>
  expandCard(source.card, { locale: currentLocale() === "en" ? "en" : "zh", ...(source.record ? { record: source.record } : {}) });

export const viewActions = (view: ExpandedCard): CardActionNode[] => {
  const walk = (nodes: ExpandedCard["nodes"]): CardActionNode[] => nodes.flatMap((node) =>
    node.type === "actions" ? node.actions
    : node.type === "component" ? walk(node.fallback)
    : node.type === "details" || node.type === "quote" ? walk(node.nodes)
    : node.type === "list" ? node.items.flatMap((item) => walk(item.nodes)) : []);
  return walk(view.nodes);
};

export function cardPlan(source: ChatCard, view: ExpandedCard, caps: ChannelCapabilities, page: boolean): CardPlan {
  if (source.login || view.secret) return "login";
  if (!source.record || view.state !== "open") return "none";
  const fields = cardFields(view.nodes), actions = viewActions(view).filter((action) => action.id).length;
  if (!fields.length && !actions) return "none";
  const { buttons, fields: native } = caps, max = buttons?.max ?? 0;
  if (!fields.length) return actions <= max ? "buttons" : "reply";
  const long = fields.some((field) => field.kind === "text" && String(field.value ?? "").length > (native?.prefill ?? Infinity));
  const options = fields.reduce((sum, field) => sum + (choicesOf(field)?.length ?? 0), 0);
  if (native && !long && options <= (native.options ?? Infinity) && fields.length <= native.max && fields.every((field) => native.kinds.includes(field.kind)) && actions + (native.dialog ? 1 : 0) <= max) return "native";
  const typed = fields.filter((field) => !choicesOf(field) && field.kind !== "toggle").length;
  // 消息改不了的平台每按一次要重发一条；要打字的项多了一个个问、改一段长文字要整段重打，都麻烦：能打开网页就用网页
  const awkward = page && (!caps.edit || typed > 1 || long);
  if (!awkward && fields.length + actions <= max && fields.every((field) => (choicesOf(field)?.length ?? 0) + 1 <= max)) return "buttons";
  return page ? "page" : "reply";
}

/** 能一个个点的选项；要打字的返回 undefined。 */
export function choicesOf(field: CardFieldNode): { label: string; value: unknown }[] | undefined {
  if (field.options) return [...field.options, ...(field.allowCustom ? [{ label: field.placeholder || t("自己写"), value: CUSTOM_OPTION_VALUE }] : [])];
  const { kind, min, max, step = 1 } = field;
  if (kind !== "number" || min === undefined || max === undefined || step <= 0 || (max - min) / step > 10) return undefined;
  return Array.from({ length: Math.floor((max - min) / step) + 1 }, (_, index) => {
    const value = Number((min + index * step).toFixed(6));
    return { label: `${value}${field.unit ? ` ${field.unit}` : ""}`, value };
  });
}

/** 一项现在填的是什么，写成文字；没填返回空串。 */
export function fieldText(field: CardFieldNode, values: Record<string, unknown> = {}): string {
  const { value } = field;
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) return "";
  if (value === CUSTOM_OPTION_VALUE) return String(values[`${field.name}__custom`] ?? "").trim();
  if (typeof value === "boolean") return value ? t("开") : t("关");
  const label = (item: unknown) => field.options?.find((option) => option.value === String(item))?.label ?? String(item);
  return Array.isArray(value) ? value.map(label).join("、") : `${label(value)}${field.unit ? ` ${field.unit}` : ""}`;
}

/** 编号只有卡片 id 和第几个，不存盘，重启以后老消息上的按钮照样能用。 */
const token = (id: string, op: string) => `${id}.${op}`;
export const fieldToken = (id: string, index: number): string => token(id, `f${index}`);

/** 消息底下的按钮，按组分行。文字和 blocks 里已经说明的不重复。 */
export function cardButtons(source: ChatCard, view: ExpandedCard, plan: CardPlan, caps: ChannelCapabilities, focus?: CardFocus): ChannelButton[][] {
  if (plan !== "buttons" && plan !== "native") return [];
  const { id } = source, fields = cardFields(view.nodes);
  const known = source.record?.actions ?? describeCardActions(source.card);
  const actions = viewActions(view).filter((action) => action.id);
  const back: ChannelButton = { label: t("返回"), token: token(id, "m") };
  if (focus && "confirm" in focus) {
    const action = actions.find((item) => item.id === known[focus.confirm]?.id);
    if (action) return [[{ label: t("确认{action}", { action: action.label }), token: token(id, `y${focus.confirm}`), style: action.style ?? "primary" }, back]];
  }
  const option = (field: CardFieldNode, index: number): ChannelButton[] => (choicesOf(field) ?? []).map((choice, at) => {
    const on = Array.isArray(field.value) ? field.value.includes(choice.value) : field.value === choice.value;
    return { label: `${on ? "✓ " : ""}${choice.label}`, token: token(id, `o${index}.${at}`) };
  });
  if (focus && "field" in focus && fields[focus.field]) return [option(fields[focus.field]!, focus.field), [back]];

  const form = plan === "native" && caps.fields?.dialog && fields.length ? fields : undefined;
  const submits = actions.some((action) => action.submit);
  const main = actions.map((action): ChannelButton => ({
    label: action.label,
    token: token(id, `a${known.findIndex((item) => item.id === action.id)}`),
    ...(action.style ? { style: action.style } : {}),
    ...(action.confirm && caps.buttons?.confirm ? { confirm: action.confirm } : {}),
    ...(form && (action.submit || !submits) ? { form } : {}),
  }));
  if (plan === "native") return [form && !main.length ? [{ label: t("填写"), token: token(id, "s"), form }] : main];

  const toggle = (field: CardFieldNode, index: number): ChannelButton => ({ label: `${field.value ? "☑" : "☐"} ${field.label}`, token: token(id, `o${index}.0`) });
  const choosing = fields.filter((field) => choicesOf(field));
  const total = fields.length - 1 + main.length + (choosing[0] ? choicesOf(choosing[0])!.length : 0);
  // 只有一项要选、又放得下：选项直接摆出来，不用先点开
  const direct = choosing.length === 1 && total <= (caps.buttons?.max ?? 0) ? choosing[0] : undefined;
  return [
    ...(direct ? [option(direct, fields.indexOf(direct))] : []),
    fields.flatMap((field, index): ChannelButton[] => {
      if (field === direct) return [];
      if (field.kind === "toggle") return [toggle(field, index)];
      const value = fieldText(field, source.record?.values);
      return [{ label: `${choicesOf(field) ? "" : "✎ "}${field.label}${value ? `：${short(value, 16)}` : ""}`, token: token(id, choicesOf(field) ? `f${index}` : `t${index}`) }];
    }),
    main,
  ];
}

export const short = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** 在问用户要的那一项：他的下一条消息就是答案。action：填完直接提交这个动作（快捷选择里的「自己写」）。 */
export interface CardAsk {
  id: string;
  field: number;
  name: string;
  action?: string;
}

/** 按了按钮以后：notice 是给用户的一句话，ask 是接着问，focus 是菜单停在哪；changed 表示卡片存了新内容。 */
export interface CardOutcome {
  notice?: string;
  ask?: CardAsk;
  focus?: CardFocus;
  changed?: boolean;
}

/** 卡片存在哪、怎么存，由 Hob 提供；返回的文字是没成功的原因。 */
export interface CardPort {
  find(id: string): ChatCard | undefined;
  save(id: string, values: Record<string, unknown>): Promise<string | undefined>;
  answer(id: string, actionId: string, values: Record<string, unknown>): Promise<string | undefined>;
}

export async function pressCard(pressed: string, given: Record<string, unknown> | undefined, port: CardPort, caps: ChannelCapabilities): Promise<CardOutcome> {
  const [, id = "", op = "", a = "", b = ""] = /^(.+)\.([afmosty])(\d*)(?:\.(\d+))?$/.exec(pressed) ?? [];
  const source = port.find(id), index = Number(a);
  if (!source?.record) return { notice: t("未找到该卡片。") };
  const view = cardView(source);
  if (view.state !== "open") return { notice: view.state === "expired" ? t("该卡片已过期。") : t("该卡片已提交。") };
  if (op === "m") return {};
  const fields = cardFields(view.nodes), field = fields[index];
  const { values, error } = readValues(fields, given ?? {});
  if (error) return { notice: error };
  const save = async (next: Record<string, unknown>, focus?: CardFocus): Promise<CardOutcome> => {
    const failed = await port.save(id, next);
    return failed ? { notice: failed } : { changed: true, ...(focus ? { focus } : {}) };
  };

  if (op === "s" || (op === "f" && given)) return save(values);
  if (op === "f") return field ? { focus: { field: index } } : {};
  if (op === "t") return field ? { ask: { id, field: index, name: field.name }, notice: askText(field) } : {};
  if (op === "o" && field) {
    if (field.kind === "toggle") return save({ [field.name]: !field.value });
    const choice = choicesOf(field)?.[Number(b)];
    if (!choice) return {};
    if (choice.value === CUSTOM_OPTION_VALUE) return { ask: { id, field: index, name: `${field.name}__custom` }, notice: askText(field) };
    if (field.kind !== "choices") return save({ [field.name]: choice.value });
    const now = Array.isArray(field.value) ? field.value : [];
    const next = now.includes(choice.value) ? now.filter((item) => item !== choice.value) : [...now, choice.value];
    return save({ [field.name]: next }, choosingAlone(fields) ? undefined : { field: index });
  }
  if (op !== "a" && op !== "y") return {};
  const known = source.record.actions ?? describeCardActions(source.card);
  const action = viewActions(view).find((item) => item.id === known[index]?.id);
  if (!action?.id) return { notice: t("未找到该卡片。") };
  if (op === "a" && action.confirm && !caps.buttons?.confirm) return { focus: { confirm: index }, notice: [action.confirm.title, action.confirm.text].filter(Boolean).join("\n") };
  if (action.choice?.value === CUSTOM_OPTION_VALUE) return { ask: { id, field: 0, name: `${action.choice.field}__custom`, action: action.id }, notice: t("请直接发送回答。") };
  return submit(id, action, values, fields, port, source.record.values);
}

const choosingAlone = (fields: CardFieldNode[]) => fields.filter((field) => choicesOf(field)).length === 1;

async function submit(id: string, action: CardActionNode, values: Record<string, unknown>, fields: CardFieldNode[], port: CardPort, saved?: Record<string, unknown>): Promise<CardOutcome> {
  if (action.submit) {
    const all = { ...saved, ...values };
    const missing = fields.filter((field) => field.required && !fieldText({ ...field, value: values[field.name] ?? field.value }, all));
    if (missing.length) return { notice: t("尚未填写：{names}", { names: missing.map((field) => field.label).join("、") }) };
  }
  const failed = await port.answer(id, action.id!, values);
  return failed ? { notice: failed } : { changed: true };
}

/** 平台交回来的值按输入项的种类理顺：有的平台所有值都是字符串。 */
function readValues(fields: CardFieldNode[], given: Record<string, unknown>): { values: Record<string, unknown>; error?: string } {
  const values: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(given)) {
    if (name.endsWith("__custom")) { values[name] = String(raw ?? "").trim(); continue; }
    const field = fields.find((item) => item.name === name);
    if (!field) continue;
    if (field.kind === "choices") values[name] = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
    else if (field.kind === "toggle") values[name] = raw === true || raw === "true";
    else if (raw === null || raw === undefined || raw === "") values[name] = "";
    else if (raw === CUSTOM_OPTION_VALUE && field.allowCustom) values[name] = raw;
    else {
      const read = readField(field, String(raw));
      if (read.error) return { values, error: read.error };
      values[name] = read.value;
    }
  }
  // 只写了自己的答案、没选「自己写」，也算
  for (const { name } of fields) if (values[`${name}__custom`] && !values[name]) values[name] = CUSTOM_OPTION_VALUE;
  return { values };
}

/** 请用户打字填一项时说的话。 */
export function askText(field: CardFieldNode): string {
  const example = { date: "2026-03-05", time: "09:30", datetime: "2026-03-05 09:30" }[field.kind as string];
  return [t("请发送「{name}」。", { name: field.label }), field.hint, field.placeholder, example && t("格式示例：{example}", { example })].filter(Boolean).join("\n");
}

const pad = (text: string) => text.padStart(2, "0");

/** 用户打的字 → 这一项的值；读不懂就说清要什么样的。 */
export function readField(field: CardFieldNode, input: string, now = new Date()): { value?: unknown; error?: string } {
  const text = input.trim();
  switch (field.kind) {
    case "number": {
      const value = Number(text.replace(/[,，\s]/g, "").replace(field.unit ?? "", ""));
      if (!text || !Number.isFinite(value)) return { error: t("「{name}」须填写数字。", { name: field.label }) };
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
        return { error: t("「{name}」须在 {min} 到 {max} 之间。", { name: field.label, min: String(field.min ?? "−∞"), max: String(field.max ?? "∞") }) };
      }
      return { value };
    }
    case "date":
    case "time":
    case "datetime": {
      const day = /(?:(\d{4})\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})/.exec(text), clock = /(\d{1,2})\s*[:：点]\s*(\d{1,2})?/.exec(day ? text.replace(day[0], "") : text);
      const date = day && `${day[1] ?? now.getFullYear()}-${pad(day[2]!)}-${pad(day[3]!)}`, time = clock && `${pad(clock[1]!)}:${pad(clock[2] ?? "0")}`;
      const good = (!date || new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date)) && (!time || /^([01]\d|2[0-3]):[0-5]\d$/.test(time));
      const value = field.kind === "date" ? date : field.kind === "time" ? time : date && time ? `${date} ${time}` : undefined;
      return good && value ? { value } : { error: askText(field) };
    }
    case "text":
      if (field.maxLength && text.length > field.maxLength) return { error: t("「{name}」最多 {max} 个字。", { name: field.label, max: String(field.maxLength) }) };
      if (field.minLength && text.length < field.minLength) return { error: t("「{name}」至少 {min} 个字。", { name: field.label, min: String(field.minLength) }) };
      return { value: text };
    default: {
      const labels = field.options ?? [], parts = field.kind === "choices" ? text.split(/[,，、;；\s]+/).filter(Boolean) : [text];
      const picked = parts.map((part) => labels.find((option) => option.label === part || option.value === part)?.value);
      if (picked.every(Boolean)) return { value: field.kind === "choices" ? picked : picked[0] };
      return { error: t("「{name}」可选：{options}", { name: field.label, options: labels.map((option) => option.label).join("、") }) };
    }
  }
}

/** 用户发来了被问的那一项。 */
export async function answerAsk(ask: CardAsk, text: string, port: CardPort): Promise<CardOutcome> {
  const source = port.find(ask.id), view = source?.record && cardView(source);
  if (!view || view.state !== "open") return { notice: t("该卡片已提交。") };
  if (ask.action) {
    const failed = await port.answer(ask.id, ask.action, { [ask.name]: text.trim() });
    return failed ? { notice: failed, ask } : { changed: true };
  }
  const field = cardFields(view.nodes)[ask.field];
  if (!field) return {};
  const custom = ask.name !== field.name;
  const read = custom ? { value: text.trim() } : readField(field, text);
  if (read.error) return { notice: read.error, ask };
  const failed = await port.save(ask.id, custom ? { [field.name]: CUSTOM_OPTION_VALUE, [ask.name]: read.value } : { [field.name]: read.value });
  return failed ? { notice: failed, ask } : { changed: true };
}

/** 没有按钮的平台：用户回的正好是编号或选项原文，就当按了那个；别的话交给助手去理解。 */
export function matchReply(source: ChatCard, text: string): string | undefined {
  const view = cardView(source);
  if (!source.record || view.state !== "open" || cardFields(view.nodes).length) return undefined;
  const known = source.record.actions ?? describeCardActions(source.card);
  const actions = replyChoices(view), said = text.trim().replace(/[.。]$/, "");
  const action = actions[Number(said) - 1] ?? actions.find((item) => item.label === said);
  return action && token(source.id, `a${known.findIndex((item) => item.id === action.id)}`);
}

/** 写成编号让用户回复的那些；「自己写」不列，直接回复就是。 */
export const replyChoices = (view: ExpandedCard): CardActionNode[] => viewActions(view).filter((action) => action.id && action.choice?.value !== CUSTOM_OPTION_VALUE);

/** 助手的提问 → 一张同样内容的卡片。 */
export function approvalCard(approval: Approval, draft?: Record<string, unknown>): ChatCard {
  const { questions, options, detail, status } = approval;
  const fixed = Boolean(approval.app || approval.appRelease || approval.desktopScreenDelete);
  const choices = (items: ApprovalOption[], recommended?: string) => items.map((option) => ({ value: option.key, text: `${option.label}${option.key === recommended ? t("（推荐）") : ""}` }));
  const body: CardElement[] = detail ? [{ tag: "markdown", content: detail }] : [];
  const single = questions?.length === 1 && !questions[0]!.input ? questions[0] : undefined;
  // 只问一件事：选项直接摆出来，点一下就算答了
  if (single) body.push({ tag: "select_static", name: "q0", label: single.title, ...(single.why ? { hint: single.why } : {}), options: choices(single.options, single.recommended), allow_custom: true });
  else if (questions?.length) {
    body.push({
      tag: "form", name: "ask",
      elements: [
        ...questions.map((question, index): CardElement => {
          const base = { name: `q${index}`, label: question.title, required: true, ...(question.why ? { hint: question.why } : {}), ...(question.placeholder ? { placeholder: question.placeholder } : {}) };
          if (question.input === "date") return { ...base, tag: "date_picker" };
          if (question.input === "time") return { ...base, tag: "picker_time" };
          if (question.input) return { ...base, tag: "input", input_type: question.input === "multiline" ? "multiline_text" : question.input };
          return { ...base, tag: "select_static", options: choices(question.options, question.recommended), allow_custom: true };
        }),
        { tag: "button", text: t("提交"), type: "primary_filled", form_action_type: "submit" },
      ],
    });
  } else if (options.length) body.push({ tag: "select_static", name: "answer", ...(status === "pending" ? {} : { label: t("选择") }), options: choices(options, approval.recommended), ...(fixed ? {} : { allow_custom: true }) });
  const answers: ApprovalAnswer[] = questions ? approval.answers ?? [] : approval.chosen || approval.answerText ? [{ ...(approval.chosen ? { key: approval.chosen } : { text: approval.answerText! }) }] : [];
  const given = Object.fromEntries(answers.flatMap((answer, index) => {
    const name = questions ? `q${index}` : "answer", input = questions?.[index]?.input;
    return answer.key ? [[name, answer.key]] : input ? [[name, answer.text]] : [[name, CUSTOM_OPTION_VALUE], [`${name}__custom`, answer.text]];
  }));
  return {
    id: approval.id,
    card: { header: { title: approval.title }, body: { elements: body } } as Card,
    login: Boolean(approval.login || approval.browserUi || approval.browserHandoff),
    record: {
      status: status === "pending" ? "open" : "done",
      ...(status === "expired" ? {} : { values: status === "pending" ? draft ?? {} : given }),
      ...(status === "answered" ? { result: { action: {}, values: given } } : {}),
    },
  };
}

/** 那张卡片填的值 → 提问要的答案。 */
export function approvalAnswer(approval: Approval, actionId: string, given: Record<string, unknown>): AnswerApprovalBody {
  const chosen = describeCardActions(approvalCard(approval).card).find((action) => action.id === actionId);
  const values = chosen?.fieldName && chosen.optionValue !== undefined ? { ...given, [chosen.fieldName]: chosen.optionValue } : given;
  const read = (name: string): ApprovalAnswer => {
    const value = values[name];
    if (value === CUSTOM_OPTION_VALUE) return { text: String(values[`${name}__custom`] ?? "") };
    return { key: value as ApprovalOption["key"] };
  };
  if (approval.questions?.length) return { answers: approval.questions.map((question, index) => (question.input ? { text: String(values[`q${index}`] ?? "") } : read(`q${index}`))) };
  return read("answer");
}
