// 用户在聊天里发的命令（/status、/model……）。Hob 直接办，不进对话、不花模型；不认识的照普通消息进对话。
// 要选的那几个写成一张只有选项的卡片，和助手发的卡片走同一套：有按钮的平台点按钮，没有的回复编号。
import type { Card } from "simple-intelligent-ui";
import { t } from "../../../shared/i18n.ts";
import { isThinkingLevel, thinkingText } from "../../../shared/thinking.ts";
import type { ThinkingLevel, UsageView } from "../../../shared/types.ts";
import { fitThinking } from "../models.ts";
import { nodeKey, parseNodeKey, resolveCwd, type OwnerNode } from "../ownership.ts";
import { nodeTitle, supportsTopics } from "./binding.ts";
import type { ChatCard } from "./card-chat.ts";
import type { ChannelManager } from "./manager.ts";
import { childTopics, closeTopic, contextUsage, createTopic, groupIdOf, isBusy, isTopic, nodeModels, nodeState, renameTopic, runningIds, setNodeModel, stopNode, type NodeModels } from "./nodes.ts";
import { nodeTodos, runningNow, stopRunning, todoLines, workingLines } from "./progress.ts";
import type { ChannelLine, ChannelPost } from "./store.ts";

export const MAX_TOPIC_TITLE = 40;
/** 「现在说的话题」是它：下一条消息开新话题 */
export const NEXT_TOPIC = "new";

interface Command {
  name: string;
  usage: string;
  description: string;
  /** 话题：能开话题的对话才有；topic：正在说的是话题才有意义 */
  for?: "topics" | "topic" | "pointer";
}

const COMMANDS: Command[] = [
  { name: "help", usage: "/help", description: "查看可用命令" },
  { name: "status", usage: "/status", description: "查看当前对话状态" },
  { name: "model", usage: "/model [名字] [思考档]", description: "查看或切换模型" },
  { name: "think", usage: "/think [思考档]", description: "查看或切换思考档" },
  { name: "tasks", usage: "/tasks", description: "查看和停止进行中的事项" },
  { name: "usage", usage: "/usage", description: "查看今天和近 7 天用量" },
  { name: "stop", usage: "/stop", description: "停止当前回复" },
  { name: "new", usage: "/new [标题]", description: "创建新话题", for: "topics" },
  { name: "topics", usage: "/topics", description: "切换当前话题", for: "pointer" },
  { name: "title", usage: "/title 名字", description: "修改当前话题标题", for: "topic" },
  { name: "close", usage: "/close", description: "关闭当前话题", for: "topic" },
];
const NAMES = new Set(["start", ...COMMANDS.map((command) => command.name)]);

export function parseCommand(text: string, botName?: string): { name: string; args: string } | undefined {
  const [, name = "", mention, args = ""] = /^\/([a-zA-Z]+)(?:@(\S+))?(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  if (!NAMES.has(name.toLowerCase()) || (mention && botName && mention.toLowerCase() !== botName.replace(/^@/, "").toLowerCase())) return undefined;
  return { name: name.toLowerCase(), args: args.trim() };
}

export function commandsFor(channels: ChannelManager, line: ChannelLine): Command[] {
  const { node } = line;
  if (!node) return COMMANDS.slice(0, 1);
  const topics = supportsTopics(node, channels.runtime.store), threads = channels.live(line.id)?.caps.threads;
  return COMMANDS.filter(({ for: need }) => !need || (need === "topic" ? topics || isTopic(node) : topics && (need === "topics" || !threads)));
}

/** 回一句话，或者一张选单（menu 是它的编号）。 */
export type CommandReply = { text: string } | { menu: string };

export async function runCommand(channels: ChannelManager, line: ChannelLine, node: OwnerNode | undefined, name: string, args: string): Promise<CommandReply> {
  const { runtime, store } = channels;
  if (name === "start") return { text: t("已连接，可直接发送消息。发送 /help 查看可用命令。") };
  if (name === "help") return { text: [t("可用命令："), ...commandsFor(channels, line).map(({ usage, description }) => `- ${usage}：${t(description)}`)].join("\n") };
  if (!line.node || !node) return { text: t("该线路尚未选择对话对象，请在 Hob 的「设置 → 渠道」中选择。") };
  await runtime.models.get();
  switch (name) {
    case "status":
      return { text: status(channels, line, node) };
    case "model":
      return args ? { text: await changeModel(channels, node, args) } : { menu: "/model" };
    case "think":
      return args ? { text: await changeModel(channels, node, args, true) } : { menu: "/think" };
    case "tasks":
      return runningIds(runtime, node).length ? { menu: "/tasks" } : { text: t("当前没有进行中的事项。") };
    case "usage":
      return { text: await usage(channels, node) };
    case "stop": {
      // 没有在回复：多半是想停后台的事
      if (!isBusy(runtime, node)) return runningIds(runtime, node).length ? { menu: "/tasks" } : { text: t("当前没有进行中的回复。") };
      await stopNode(runtime, node);
      const { length } = runningIds(runtime, node);
      return { text: length ? t("已停止当前回复。仍有 {count} 项在进行，发送 /tasks 可查看和停止。", { count: String(length) }) : t("已停止。") };
    }
    case "new": {
      const root = line.node, title = args.slice(0, MAX_TOPIC_TITLE);
      if (!supportsTopics(root, runtime.store)) return { text: t("该对话不支持话题。") };
      const threads = channels.live(line.id)?.caps.threads;
      // 没写标题、也没有话题串可以先建：等下一条消息来了再建，名字照那条消息起
      if (!title && !threads) { store.setCurrent(line.id, NEXT_TOPIC); return { text: t("发送下一条消息后将创建新话题。") }; }
      await createTopic(runtime, root, title || t("新话题"), (topic) => {
        store.setDestination(topic, { to: line.id }, channels.nowIso());
        if (!threads) store.setCurrent(line.id, nodeKey(topic));
      });
      return { text: threads ? t("已创建新话题「{title}」。", { title: title || t("新话题") }) : t("已创建新话题「{title}」，后续消息将进入该话题。发送 /topics 可切换话题。", { title }) };
    }
    case "topics":
      return supportsTopics(line.node, runtime.store) ? { menu: "/topics" } : { text: t("该对话不支持话题。") };
    case "title":
    case "close": {
      if (!isTopic(node)) return { text: t("当前不在话题中。") };
      if (name === "title") {
        if (!args) return { text: t("请在命令后填写标题，例如：/title 周末计划") };
        await renameTopic(runtime, node, args.slice(0, MAX_TOPIC_TITLE));
        return { text: t("已重命名为「{title}」。", { title: args.slice(0, MAX_TOPIC_TITLE) }) };
      }
      if (nodeState(runtime, node)?.closed) return { text: t("该话题已关闭。") };
      await closeTopic(runtime, node, args || undefined);
      if (store.current(line.id) === nodeKey(node)) store.setCurrent(line.id, undefined);
      return { text: t("话题已关闭。") };
    }
    default:
      return { text: "" };
  }
}

// ---------- 选单 ----------

interface Menu {
  title: string;
  text?: string;
  options: { id: string; label: string }[];
}

function menuOf(channels: ChannelManager, line: ChannelLine | undefined, node: OwnerNode, id: string): Menu {
  const { runtime } = channels, tick = (on: boolean, label: string) => `${on ? "✓ " : ""}${label}`;
  if (id === "/tasks") {
    const running = runningNow(channels, line?.id ?? "", node), todos = nodeTodos(runtime, node);
    return {
      title: t("进行中的事项"),
      text: running.length ? [...running.map(({ text }) => text), ...(todos.length ? ["", t("待办："), ...todoLines(todos).map((row) => `- ${row}`)] : [])].join("\n") : t("当前没有进行中的事项。"),
      options: running.filter(({ stoppable }) => stoppable).map(({ id: item, name }) => ({ id: item, label: t("停止「{name}」", { name }) })),
    };
  }
  if (id === "/topics" && line?.node) {
    const now = channels.currentNode(line);
    return {
      title: t("切换话题"),
      options: [line.node, ...childTopics(runtime, line.node).filter((topic) => !nodeState(runtime, topic)?.closed)].map((item) => ({
        id: nodeKey(item),
        label: tick(Boolean(now) && nodeKey(now!) === nodeKey(item), item === line.node ? mainName(item) : nodeState(runtime, item)!.name),
      })),
    };
  }
  const models = nodeModels(runtime, node);
  if (!models) return { title: t("模型"), options: [] };
  const { current, options, own } = models;
  if (id === "/think") {
    const levels = options.find((option) => option.ref === current?.ref)?.levels ?? [];
    return { title: t("思考档"), text: modelText(models), options: levels.map((level) => ({ id: level, label: tick(level === current?.thinking, thinkingText(level)) })) };
  }
  return {
    title: t("模型"), text: modelText(models),
    options: [...options.map((option) => ({ id: option.ref, label: tick(option.ref === current?.ref, option.name) })), ...(own ? [{ id: "follow", label: t("跟随上级设置") }] : [])],
  };
}

const mainName = (node: OwnerNode): string => (node.kind === "group" ? t("综合") : t("主对话"));

/** 发出去时有哪几项记在消息上：后来列表变了，老消息上第三个按钮指的还是当时那一个。 */
export const menuList = (channels: ChannelManager, line: ChannelLine, node: OwnerNode, id: string): string[] => menuOf(channels, line, node, id).options.map((option) => option.id);

export function menuCard(channels: ChannelManager, post: ChannelPost, id: string): ChatCard {
  const list = (post.values?.list as string[] | undefined) ?? [];
  const menu = menuOf(channels, channels.store.line(post.line), parseNodeKey(post.node)!, id), options = menu.options.filter((option) => list.includes(option.id));
  return {
    id,
    card: { header: { title: menu.title }, body: { elements: [
      ...(menu.text ? [{ tag: "markdown", content: menu.text }] : []),
      ...(options.length ? [{ tag: "select_static", name: "pick", options: options.map((option) => ({ text: option.label, value: option.id, action_id: option.id })) }] : []),
    ] } } as Card,
    record: { status: "open", actions: list.map((value) => ({ id: value, kind: "choice", label: value, fieldName: "pick", optionValue: value })) },
  };
}

/** 选了选单里的一项；返回没办成的原因。 */
export async function pickMenu(channels: ChannelManager, node: OwnerNode, lineId: string, id: string, picked: string): Promise<string | undefined> {
  const { runtime, store } = channels;
  if (id === "/topics") { store.setCurrent(lineId, picked); return undefined; }
  if (id === "/tasks") return await stopRunning(channels, node, picked) ? undefined : t("该项已停止运行。");
  const { current, options } = nodeModels(runtime, node) ?? { options: [] };
  if (id === "/think") return current ? setNodeModel(runtime, node, { ref: current.ref, thinking: picked as ThinkingLevel }) : t("当前没有可用的模型。");
  if (picked === "follow") return setNodeModel(runtime, node, null);
  const option = options.find((item) => item.ref === picked);
  return option ? setNodeModel(runtime, node, { ref: option.ref, thinking: option.thinking }) : t("该模型当前不可用。");
}

// ---------- 文字 ----------

const modelText = ({ current, source }: NodeModels): string =>
  current ? t("当前模型：{name}，思考：{level}（{source}）", { name: current.name, level: thinkingText(current.thinking), source }) : t("当前：{source}", { source });

function status(channels: ChannelManager, line: ChannelLine, node: OwnerNode): string {
  const { runtime } = channels, { store } = runtime, models = nodeModels(runtime, node), usage = contextUsage(runtime, node);
  const cwd = resolveCwd(node, store).value, count = (value: number) => (value >= 1000 ? `${Math.round(value / 1000)}k` : String(value));
  const running = runningIds(runtime, node).length, doing = channels.outbox.doingNow(node), todos = nodeTodos(runtime, node);
  return [
    `**${nodeTitle(node, store)}**`,
    ...(doing ? workingLines(runtime.home, doing, todos, channels.now()) : [isBusy(runtime, node) ? t("正在回复") : t("空闲"), ...todoLines(todos)]),
    ...(models ? [modelText(models)] : []),
    ...(usage ? [t("上下文：{used} / {total}（{percent}%）", { used: count(usage.tokens), total: count(usage.contextWindow), percent: String(usage.percent) })] : []),
    ...(running ? [t("进行中的事项：{count} 个", { count: String(running) })] : []),
    ...(cwd ? [t("工作目录：{path}", { path: cwd })] : []),
  ].join("\n");
}

/** /model 名字 [思考档]、/think 思考档；名字写一部分就行。 */
async function changeModel(channels: ChannelManager, node: OwnerNode, args: string, onlyLevel = false): Promise<string> {
  const { runtime } = channels, { current, options } = nodeModels(runtime, node) ?? { options: [] };
  const levelOf = (word: string): ThinkingLevel | undefined => {
    const said = word.toLowerCase();
    return isThinkingLevel(said) ? said : (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).find((level) => [thinkingText(level), thinkingText(level, "zh-CN")].includes(word));
  };
  const match = (said: string) => {
    const word = said.toLowerCase();
    const exact = options.filter((option) => [option.ref, option.ref.split("/").slice(1).join("/"), option.name].some((name) => name.toLowerCase() === word));
    return exact.length ? exact : options.filter((option) => `${option.ref}\n${option.name}`.toLowerCase().includes(word));
  };
  const words = args.split(/\s+/), last = levelOf(words.at(-1)!);
  let found = onlyLevel ? [] : match(args), level: ThinkingLevel | undefined;
  if (!found.length && last) {
    level = last;
    found = words.length > 1 ? match(words.slice(0, -1).join(" ")) : options.filter((option) => option.ref === current?.ref);
  }
  if (!found.length) return onlyLevel ? t("没有该思考档。发送 /think 查看可用的思考档。") : t("未找到「{name}」。发送 /model 查看可用模型。", { name: args });
  if (found.length > 1) return t("有多个匹配项，请填写更完整的名称：{names}", { names: found.map((option) => option.name).join("、") });
  const [option] = found as [NodeModels["options"][number]];
  if (level && !option.levels.includes(level)) return t("{name} 不支持该思考档，可选：{options}", { name: option.name, options: option.levels.map((item) => thinkingText(item)).join("、") });
  const thinking = level ?? fitThinking(option.levels, option.thinking);
  return await setNodeModel(runtime, node, { ref: option.ref, thinking }) ?? t("已切换为 {name}，思考：{level}。", { name: option.name, level: thinkingText(thinking) });
}

async function usage(channels: ChannelManager, node: OwnerNode): Promise<string> {
  const { runtime } = channels, group = groupIdOf(node), members = new Set(group ? runtime.store.group(group)?.members : "assistantId" in node ? [node.assistantId] : []);
  const sum = (view: UsageView) => {
    let tokens = 0, cost = 0, unpriced = false;
    for (const row of view.rows.filter((item) => members.has(item.assistantId))) {
      const price = view.prices.models[row.model]?.price;
      tokens += row.input + row.output + row.cacheRead + row.cacheWrite;
      if (price) cost += (row.input * price.input + row.output * price.output + row.cacheRead * price.cacheRead + row.cacheWrite * price.cacheWrite) / 1e6;
      else unpriced = true;
    }
    return t("{tokens} token，约 ${cost}", { tokens: tokens >= 1e6 ? `${(tokens / 1e6).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`, cost: cost.toFixed(2) }) + (unpriced ? t("（未计入没有单价的模型）") : "");
  };
  const [today, week] = await Promise.all([runtime.usage.view({ range: "today" }), runtime.usage.view({ range: "week" })]);
  return [
    group ? t("该群成员合计用量：") : t("该助手合计用量："),
    t("今天：{usage}", { usage: sum(today) }),
    t("近 7 天：{usage}", { usage: sum(week) }),
  ].join("\n");
}
