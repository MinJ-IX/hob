// 有话题串的平台：Hob 的话题和平台上的串一一对应，两边谁新建、改名、关闭、重开，另一边跟着变。
// 每个串记着平台上现在的名字和状态（store 的 threads），和 Hob 里的一比就知道要改什么；断线时改的，连上以后照样补上。
import { t } from "../../../shared/i18n.ts";
import { parseNodeKey, sameNode, type OwnerNode } from "../ownership.ts";
import { supportsTopics } from "./binding.ts";
import { MAX_TOPIC_TITLE } from "./commands.ts";
import type { ChannelLive, ChannelManager } from "./manager.ts";
import { childTopics, closeTopic, isTopic, lastReply, nodeState, renameTopic, reopenTopic, type TopicNode } from "./nodes.ts";
import type { ChannelLine } from "./store.ts";
import type { ChannelInbound } from "./types.ts";

const clip = (title: string | undefined): string => [...(title ?? "").trim()].slice(0, MAX_TOPIC_TITLE).join("");

export class ChannelMirror {
  /** 平台上新建了串、第一条消息还没来：先记着串名 */
  private readonly titles = new Map<string, string>();

  constructor(private readonly channels: ChannelManager) {}

  /** 刚连上、刚绑定、刚配对：全部对一遍。 */
  syncLine(lineId: string): void {
    this.channels.queue(lineId, async () => {
      const live = this.channels.live(lineId);
      if (live?.status.state !== "online" || !live.line.owner || !live.line.node) return;
      // 要专门建群的平台现在就建好，用户才有地方说话
      await this.channels.rootChat(live);
      if (live.caps.threads) for (const topic of childTopics(this.channels.runtime, live.line.node)) await this.threadOf(live, topic);
      await this.profile(live);
    });
  }

  /** 助手、群或话题在 Hob 里有变化。 */
  changed(node: OwnerNode): void {
    const line = this.channels.lineOf(node);
    if (!line || this.channels.live(line.id)?.status.state !== "online") return;
    this.channels.queue(line.id, async () => {
      const live = this.channels.live(line.id);
      if (live?.status.state !== "online" || !live.line.owner) return;
      if (sameNode(live.line.node, node)) { await this.channels.rootChat(live); await this.profile(live); }
      else if (isTopic(node) && live.caps.threads) await this.threadOf(live, node);
    });
  }

  private async profile({ line, conn }: ChannelLive): Promise<void> {
    const { runtime, store } = this.channels, name = nodeState(runtime, line.node!)?.name;
    if (!name || !conn.setProfile || store.profile(line.id) === name) return;
    await conn.setProfile({ name });
    store.setProfile(line.id, name);
  }

  /** 这个话题在平台上的串，没有就建，名字和状态对不上就改。关着的话题没有串就不建。在线路的队列里跑。 */
  async threadOf(live: ChannelLive, node: TopicNode): Promise<string | undefined> {
    const { runtime, store } = this.channels, { line, conn } = live, state = nodeState(runtime, node);
    if (!state || !supportsTopics(line.node!, runtime.store)) return undefined;
    const thread = store.thread(line.id, node);
    if (!thread && (state.closed || !conn.createThread)) return undefined;
    const chatId = await this.channels.rootChat(live);
    if (!chatId) return undefined;
    if (!thread) {
      const id = await conn.createThread!(chatId, state.name);
      store.setThread(line.id, node, { id, title: state.name });
      // 以前聊过的话题：先放最近的回复，不然是个空串
      const reply = lastReply(runtime, node);
      if (reply) this.channels.outbox.repeat(line, node, reply.item, reply.speaker);
      return id;
    }
    const chat = { chatId, threadId: thread.id };
    if (thread.closed && !state.closed && conn.reopenThread) { await conn.reopenThread(chat); delete thread.closed; store.setThread(line.id, node, thread); }
    if (thread.title !== state.name && conn.renameThread) { await conn.renameThread(chat, state.name); thread.title = state.name; store.setThread(line.id, node, thread); }
    if (!thread.closed && state.closed && conn.closeThread) { await conn.closeThread(chat); thread.closed = true; store.setThread(line.id, node, thread); }
    return thread.id;
  }

  takeTitle(lineId: string, threadId: string): string | undefined {
    const key = `${lineId}/${threadId}`, title = this.titles.get(key);
    this.titles.delete(key);
    return title;
  }

  /** 平台上的串有变化。先记下平台现在的样子，再改 Hob 里的，Hob 的变化推回来时就对得上，不会来回改。 */
  async threadEvent(line: ChannelLine, event: Extract<ChannelInbound, { kind: "thread" }>): Promise<void> {
    const { runtime, store } = this.channels, live = this.channels.live(line.id), { threadId } = event.chat;
    if (!threadId || !live?.caps.threads || this.channels.here(live, event.chat).chat || !line.node || !supportsTopics(line.node, runtime.store) || (event.from && event.from.userId !== line.owner!.userId)) return;
    const title = clip(event.title), node = parseNodeKey(store.nodeOfThread(line.id, threadId) ?? "") as TopicNode | undefined;
    if (!node) {
      if (title && (event.action === "created" || event.action === "renamed")) this.titles.set(`${line.id}/${threadId}`, title);
      return;
    }
    const state = nodeState(runtime, node), thread = store.thread(line.id, node)!;
    if (event.action === "renamed") {
      if (!title || !state || title === state.name) return;
      store.setThread(line.id, node, { ...thread, title });
      await renameTopic(runtime, node, title);
    } else if (event.action === "closed" || event.action === "deleted") {
      store.setThread(line.id, node, event.action === "deleted" ? undefined : { ...thread, closed: true });
      if (state && !state.closed) await closeTopic(runtime, node, t("已在 {platform} 中关闭", { platform: live.platform.name }));
    } else if (event.action === "reopened") {
      delete thread.closed;
      store.setThread(line.id, node, thread);
      if (state?.closed) await reopenTopic(runtime, node);
    }
  }
}
