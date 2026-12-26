// 平台上来的：配对、命令、按钮、回复卡片，剩下的就是跟助手说的话。只认线路的主人，别人的一律不理。
import { createHash, timingSafeEqual } from "node:crypto";
import { t } from "../../../shared/i18n.ts";
import type { AnswerApprovalBody } from "../../../shared/types.ts";
import { answerApproval } from "../actions.ts";
import { saveUploadStream } from "../files.ts";
import { nodeKey, parseNodeKey, type OwnerNode } from "../ownership.ts";
import { checkDisk } from "../quota.ts";
import { supportsTopics } from "./binding.ts";
import { line as textLine } from "./blocks.ts";
import { answerAsk, cardPlan, cardView, matchReply, pressCard, viewActions, type CardAsk, type CardOutcome } from "./card-chat.ts";
import { cardPort, findCard, isMenu } from "./cards.ts";
import { menuList, NEXT_TOPIC, parseCommand, runCommand } from "./commands.ts";
import type { ChannelLive, ChannelManager } from "./manager.ts";
import { createTopic, nodeState, problem, sendToNode, uploadsDir } from "./nodes.ts";
import { isProgress, pressProgress } from "./progress.ts";
import type { ChannelLine, ChannelPost } from "./store.ts";
import type { ChannelInbound, ChatRef } from "./types.ts";

/** prompt：问他的那句话，底下有「取消」按钮 */
interface Asked { ask: CardAsk; post: string; prompt?: { id: string; text: string } }
type Message = Extract<ChannelInbound, { kind: "message" }>;
type Action = Extract<ChannelInbound, { kind: "action" }>;

/** 一个附件最多收这么大 */
const MAX_FILE = 100 * 1024 * 1024;

/** 边收边数：太大的、他的空间放不下的，马上停。 */
async function* counted(body: AsyncIterable<Uint8Array>, home: string): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const part of body) {
    if ((size += part.length) > MAX_FILE) throw new Error(t("超过 100 MB，请到 Hob 网页上传"));
    checkDisk(home, part.length);
    yield part;
  }
}

const sameChat = (a: ChatRef | undefined, b: ChatRef): boolean => a?.chatId === b.chatId && a.threadId === b.threadId;

export class ChannelInbox {
  /** 正在问用户要哪一项：这个聊天里他的下一条消息就是答案 */
  private readonly asks = new Map<string, Asked>();

  constructor(private readonly channels: ChannelManager) {}

  async receive(lineId: string, event: ChannelInbound): Promise<void> {
    const line = this.channels.store.line(lineId), live = this.channels.live(lineId);
    if (!line || !live) return;
    if (!line.owner) { if (event.kind === "message") await this.pair(line, event); return; }
    if (event.kind === "thread") return this.channels.mirror.threadEvent(line, event);
    if (event.from.userId !== line.owner.userId) return;
    this.channels.outbox.spoke(lineId);
    try {
      await (event.kind === "message" ? this.message(live, event) : this.action(live, event));
    } catch (error) {
      const reason = this.channels.reason(lineId, error);
      console.error(`渠道 ${lineId} 处理收到的消息失败：${reason}`);
      await this.channels.say(lineId, event.chat, t("处理失败：{reason}", { reason }));
    }
  }

  /** 还没有主人：私聊里发来对的配对码，就认他做主人。 */
  private async pair(line: ChannelLine, event: Message): Promise<unknown> {
    if (!event.private || !line.pairing) return;
    const say = (text: string) => this.channels.say(line.id, event.chat, text);
    if (Date.parse(line.pairing.expiresAt) <= this.channels.now()) return say(t("配对码已过期，请在 Hob 的「设置 → 渠道」中重新生成后发送。"));
    // 配对链接打开后，有的平台发来的是「/start 配对码」
    const given = event.text.trim().replace(/^\/start(@\S+)?\s*/i, "").toUpperCase(), hash = (text: string) => createHash("sha256").update(text).digest();
    if (!timingSafeEqual(hash(given), hash(line.pairing.code))) {
      return say(/^[A-Z0-9]{4,32}$/.test(given) ? t("配对码不正确，请核对 Hob 中显示的配对码后重新发送。") : t("请发送 Hob 中显示的配对码以完成配对。"));
    }
    const { pairing: _done, ...rest } = line;
    this.channels.store.saveLine({ ...rest, owner: { ...event.from, chatId: event.chat.chatId } });
    this.channels.changed();
    await say(line.node ? t("配对成功，可直接发送消息。发送 /help 查看可用命令。") : t("配对成功。请在 Hob 的「设置 → 渠道」中为该线路选择对话对象。"));
    this.channels.settle(line.id);
  }

  private async message(live: ChannelLive, event: Message): Promise<unknown> {
    const { runtime, store } = this.channels, { chat } = event;
    const { line } = live;
    // 平台没收到回应会再推一次同一条
    const id = `${line.id}/in/${event.messageId}`;
    if (store.post(id)) return;
    const seen: ChannelPost = { id, line: line.id, node: "", at: this.channels.nowIso(), chat, from: "user", parts: [{ id: event.messageId }] };
    store.savePost(seen);
    const say = (text: string) => this.channels.say(line.id, chat, text);

    const here = this.channels.here(live, chat, event.private);
    const node = line.node && this.target(line, event, !here.chat), text = event.text.trim(), command = parseCommand(text, line.botName);
    if (command) {
      this.asked(live, chat);
      const reply = await runCommand(this.channels, line, node, command.name, command.args);
      if ("text" in reply) return say(reply.text);
      return this.channels.queue(line.id, () => this.channels.outbox.menu(live, node!, chat, reply.menu, menuList(this.channels, line, node!, reply.menu)));
    }
    if (!line.node || !node) return say(t("该线路尚未选择对话对象，请在 Hob 的「设置 → 渠道」中选择。"));
    if (text && await this.answered(live, event, text)) return;

    // 平台上新开的串里来了第一条消息，或者刚发过 /new：开一个新话题，把这条放进去
    const threadId = chat.threadId && !here.chat && live.caps.threads && !store.nodeOfThread(line.id, chat.threadId) ? chat.threadId : undefined;
    const fresh = supportsTopics(line.node, runtime.store) && (threadId || (!event.replyTo && store.current(line.id) === NEXT_TOPIC));
    const into = fresh ? line.node : node;
    if (!fresh && nodeState(runtime, node)?.closed) return say(t("该话题已关闭。可发送 /new 创建新话题，或在 Hob 中重新打开。"));

    const files = await this.download(live, into, event);
    if (!text && !files.length) return;
    const replied = event.replyTo ? store.postByMessage(line.id, event.replyTo) : undefined;
    const body = { text, ...(files.length ? { files } : {}), ...(replied?.itemId && replied.said ? { quote: { itemId: replied.itemId, text: replied.said } } : {}), via: live.platform.id };
    let target = node;
    if (!fresh) store.setDestination(node, here, this.channels.nowIso());
    const item = fresh
      ? await createTopic(runtime, line.node, threadId && this.channels.mirror.takeTitle(line.id, threadId), (topic) => {
          target = topic;
          store.setDestination(topic, here, this.channels.nowIso());
          if (threadId) store.setThread(line.id, topic, { id: threadId, title: nodeState(runtime, topic)!.name });
          else store.setCurrent(line.id, nodeKey(topic));
        }, body)
      : await sendToNode(runtime, node, body);
    store.savePost(Object.assign(seen, { node: nodeKey(target), said: text.slice(0, 200), ...(item ? { itemId: item.id } : {}) }));
  }

  /** 这条消息是说给哪个对话的：话题串 → 对应的话题；回复 → 那条消息所在的对话；都不是就看现在说的是哪个话题。 */
  private target(line: ChannelLine, event: Message, home: boolean): OwnerNode {
    const { store, runtime } = this.channels;
    for (const key of [home && event.chat.threadId && store.nodeOfThread(line.id, event.chat.threadId), event.replyTo && store.postByMessage(line.id, event.replyTo)?.node]) {
      const node = key ? parseNodeKey(key) : undefined;
      if (node && nodeState(runtime, node) && this.channels.lineOf(node)?.id === line.id) return node;
    }
    return this.channels.currentNode(line)!;
  }

  private async download({ conn, line }: ChannelLive, node: OwnerNode, event: Message): Promise<string[]> {
    const saved: string[] = [], failed: string[] = [];
    for (const file of event.files ?? []) {
      try {
        if (!conn.download) throw new Error(t("该平台不支持附件"));
        const { runtime } = this.channels;
        saved.push((await saveUploadStream(uploadsDir(runtime, node), file.name || "file", counted(await conn.download(file.ref), runtime.home))).path);
      } catch (error) {
        failed.push(`${file.name || "file"}（${this.channels.reason(line.id, error)}）`);
      }
    }
    if (failed.length) await this.channels.say(line.id, event.chat, t("附件接收失败：{files}", { files: failed.join("、") }));
    return saved;
  }

  // ---------- 卡片 ----------

  private chatKey = (lineId: string, chat: ChatRef): string => `${lineId}/${chat.chatId}/${chat.threadId ?? ""}`;

  /** 正在问他的那一项，不管答没答都问完了：「取消」按钮也收掉。 */
  private asked({ conn, line, caps }: ChannelLive, chat: ChatRef): Asked | undefined {
    const key = this.chatKey(line.id, chat), asked = this.asks.get(key);
    this.asks.delete(key);
    if (asked?.prompt && caps.edit) void conn.edit?.(asked.prompt.id, { chat, text: asked.prompt.text, blocks: [textLine(asked.prompt.text)] }).catch(() => undefined);
    return asked;
  }

  /** 这句话是不是在答卡片：正在问他要一项；回复编号、选项；对着提问直接写了答案。 */
  private async answered(live: ChannelLive, event: Message, text: string): Promise<boolean> {
    const { store, runtime } = this.channels, { line, caps } = live, asked = this.asked(live, event.chat);
    if (asked) {
      const post = store.post(asked.post);
      if (!post) return false;
      const outcome = await answerAsk(asked.ask, text, cardPort(this.channels, post));
      await this.show(live, event.chat, post, asked.ask.id, outcome);
      return true;
    }
    const post = event.replyTo ? store.postByMessage(line.id, event.replyTo) : this.lastCard(line.id, event);
    const cardId = post?.parts.findLast((part) => part.card && !part.old)?.card;
    if (!post || !cardId) return false;
    if (isMenu(cardId)) await runtime.models.get();
    const card = findCard(this.channels, post, cardId);
    if (card?.record?.status !== "open") return false;
    // 能点按钮的卡，只有对着那条消息回复才算在答它
    if (!event.replyTo && cardPlan(card, cardView(card), caps, Boolean(this.channels.baseUrl())) !== "reply") return false;
    const token = matchReply(card, text);
    if (token) { await this.press(live, event.chat, post, token); return true; }
    const approval = runtime.store.approval(cardId);
    if (!approval || card.login || (approval.questions?.length ?? 1) > 1 || approval.app || approval.appRelease || approval.desktopScreenDelete) return false;
    this.toHere(live, event.chat, post);
    const failed = problem(await answerApproval(runtime, cardId, (approval.questions ? { answers: [{ text }] } : { text }) as AnswerApprovalBody));
    if (failed) await this.channels.say(line.id, event.chat, failed);
    return true;
  }

  /** 他上次说话以后，发给他的最后一张卡。 */
  private lastCard(lineId: string, event: Message): ChannelPost | undefined {
    const post = this.channels.store.findPost((item) =>
      item.line === lineId && sameChat(item.chat, event.chat) && item.parts[0]?.id !== event.messageId && (item.from === "user" || item.parts.some((part) => part.card && !part.old && !isProgress(part.card))));
    return post?.from ? undefined : post;
  }

  private async action(live: ChannelLive, event: Action): Promise<void> {
    const post = this.channels.store.postByMessage(live.line.id, event.messageId), cardId = event.token.replace(/\.[^.]*(\.\d+)?$/, "");
    this.asked(live, event.chat);
    if (!post?.parts.some((part) => part.card === cardId)) return this.notice(live, event.chat, t("未找到该卡片。"), event.callbackId);
    // 有的平台只说在哪个聊天按的，不说在哪个串里
    await this.press(live, post.chat ?? event.chat, post, event.token, event.values, event.callbackId);
  }

  /** 在聊天里操作了卡片，这件事接下来的回复也发到这里。 */
  private toHere(live: ChannelLive, chat: ChatRef, post: ChannelPost): void {
    const { store } = this.channels, node = parseNodeKey(post.node)!, last = store.destination(node);
    store.setDestination(node, this.channels.here(live, chat, last?.chat?.chatId === chat.chatId && last.private), this.channels.nowIso());
  }

  private async press(live: ChannelLive, chat: ChatRef, post: ChannelPost, token: string, values?: Record<string, unknown>, callbackId?: string): Promise<void> {
    const cardId = token.replace(/\.[^.]*(\.\d+)?$/, ""), menu = isMenu(cardId), { caps } = live;
    if (menu) await this.channels.runtime.models.get();
    this.toHere(live, chat, post);
    if (isProgress(cardId)) {
      await this.notice(live, chat, await pressProgress(this.channels, live.line.id, parseNodeKey(post.node)!, token), callbackId);
      return this.channels.outbox.progress(cardId, 0);
    }
    const picked = menu ? (post.values?.list as string[])[Number(/\d+$/.exec(token)?.[0])] : undefined;
    const label = picked && viewActions(cardView(findCard(this.channels, post, cardId)!)).find((action) => action.id === picked)?.label;
    const outcome = await pressCard(token, values, cardPort(this.channels, post), caps);
    // 选单改不了原消息的平台：说一句选了什么，不把整张单子再发一遍
    if (menu && outcome.changed && !(caps.edit && live.conn.edit)) return this.notice(live, chat, t("已选：{option}", { option: label ?? "" }), undefined);
    await this.show(live, chat, post, cardId, outcome, callbackId, token.endsWith(".m"));
  }

  private async show(live: ChannelLive, chat: ChatRef, post: ChannelPost, cardId: string, outcome: CardOutcome, callbackId?: string, back = false): Promise<void> {
    const { outbox, store } = this.channels, { ask, notice, focus, changed } = outcome;
    if (callbackId || notice) {
      if (!ask) await this.notice(live, chat, notice, callbackId);
      else {
        // 问他要这一项；改主意了点「取消」，或者直接按别的按钮
        const asking: Asked = { ask, post: post.id };
        this.asks.set(this.chatKey(live.line.id, chat), asking);
        if (callbackId) await live.conn.notice?.(callbackId).catch(() => undefined);
        const ids = await this.channels.say(live.line.id, chat, notice ?? "", live.caps.buttons ? [[{ label: t("取消"), token: `${cardId}.m` }]] : undefined);
        post.parts.push(...ids.map((id) => ({ id, card: cardId, old: true as const })));
        store.savePost(post);
        if (live.caps.buttons && ids.length) asking.prompt = { id: ids.at(-1)!, text: notice ?? "" };
      }
    }
    outbox.setFocus(post, cardId, focus);
    if (changed || focus || back) this.channels.queue(live.line.id, () => outbox.refresh(live.line.id, post, cardId, true));
  }

  /** 对刚才那次操作说一句话：平台有气泡提示就用它，没有就发一条。 */
  private async notice({ conn, line }: ChannelLive, chat: ChatRef, text: string | undefined, callbackId: string | undefined): Promise<void> {
    // 气泡提示有时限，过了就发不出去；有话要说时改成发一条
    if (callbackId && conn.notice && await conn.notice(callbackId, text).then(() => true, () => !text)) return;
    if (text) await this.channels.say(line.id, chat, text);
  }
}
