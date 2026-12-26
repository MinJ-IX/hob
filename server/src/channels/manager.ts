// 聊天渠道的总管：有哪些平台和线路、每条线路连没连上、绑着哪个对话、回复该发去哪。
// 收在 inbox.ts，发在 outbox.ts，话题串在 mirror.ts。这里和它们都不认识任何一个具体平台。
import { randomInt } from "node:crypto";
import { t } from "../../../shared/i18n.ts";
import type { ChannelLineView, ChannelPlatformView, ChannelSummaryBadge, ChannelsView, ChannelTestResult, HobEvent, Item } from "../../../shared/types.ts";
import { redactSecrets } from "../app-env.ts";
import { newId } from "../ids.ts";
import { groupNodeOf, nodeKey, nodeOf, parseNodeKey, resolveChannel, sameNode, type OwnerNode } from "../ownership.ts";
import type { HobRuntime } from "../runtime.ts";
import { runInUserContext } from "../user-context.ts";
import { bindChannelLine, channelBadgeForNode, createChannelOwnershipStore, supportsTopics, unbindArchivedAssistant, unbindArchivedGroup, type BindChannelResult } from "./binding.ts";
import { BUILTIN_PLATFORMS } from "./builtin.ts";
import { commandsFor } from "./commands.ts";
import { replyDrafts } from "./content.ts";
import { ChannelInbox } from "./inbox.ts";
import { ChannelLogins } from "./login.ts";
import { ChannelMirror } from "./mirror.ts";
import { childTopics, delegationNode, groupIdOf, handoverNode, isTopic, nodeOfTarget, nodeState, placeOf, publishNode } from "./nodes.ts";
import { ChannelOutbox } from "./outbox.ts";
import { channelDeclaration, pluginChannel } from "./plugin.ts";
import { qrSvg } from "./qr.ts";
import { ChannelStore, type ChannelLine, type Destination } from "./store.ts";
import type { ChannelButton, ChannelCapabilities, ChannelConnection, ChannelPlatform, ChannelStatus, ChannelWebhookRequest, ChannelWebhookResponse, ChatRef } from "./types.ts";

/** 平台把消息推到这里：前缀加线路 id，后面的路径原样交给平台。不看登录，由平台自己验签。 */
export const CHANNEL_HOOK_PATH = "/api/channels/hook/";
const PAIRING_LIFE_MS = 24 * 3600_000;
/** 一条线路收到了还没处理的，写成 JSON 加起来最多多少字：推来多少由插件和陌生人说了算，内存是大家的 */
const MAX_QUEUED = 2_000_000;

export class ChannelError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface ChannelLive {
  readonly line: ChannelLine;
  platform: ChannelPlatform;
  conn: ChannelConnection;
  caps: ChannelCapabilities;
  status: ChannelStatus;
  /** 上一次连着时没收尾的草稿，连上以后拿掉 */
  stale?: Record<string, { id: string; chat?: ChatRef }>;
}

export interface ChannelManagerOptions {
  /** 内置平台；插件带来的从插件清单里读 */
  platforms?: readonly ChannelPlatform[];
  now?: () => number;
  /** 断了多久还没连上，推送一次告诉用户（测试改短） */
  downNoticeMs?: number;
  /** 显示不了「正在做什么」的地方，等多久说一声还在处理（测试改短） */
  longWaitMs?: number;
}

export class ChannelManager {
  readonly store: ChannelStore;
  readonly outbox = new ChannelOutbox(this);
  readonly inbox = new ChannelInbox(this);
  readonly mirror = new ChannelMirror(this);
  readonly logins = new ChannelLogins(this);
  readonly now: () => number;
  private readonly builtin: readonly ChannelPlatform[];
  private readonly lives = new Map<string, ChannelLive>();
  /** 每条线路收、发各排一个队，按先后一件一件来 */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly readyChats = new Map<string, string>();
  private readonly told = new Set<string>();
  private readonly downTimers = new Map<string, NodeJS.Timeout>();
  private started = false;
  private markOpened!: () => void;
  /** 线路都开过一遍（连没连上另说）。写在 markOpened 后面，不然会被它清掉 */
  private readonly opened = new Promise<void>((done) => { this.markOpened = done; });
  private unsubscribe?: () => void;
  /** 接入卡上的线路建好了（setup-cards.ts 设） */
  onCardLine?: (cardId: string, lineId: string) => void;

  constructor(readonly runtime: HobRuntime, readonly options: ChannelManagerOptions = {}) {
    this.store = new ChannelStore(runtime.home);
    this.builtin = options.platforms ?? BUILTIN_PLATFORMS;
    this.now = options.now ?? Date.now;
  }

  nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  // ---------- 平台 ----------

  /** 内置的，加上装好并启用的插件带来的。清单写错的装不上，装好以后被改坏的在插件页说明。 */
  platforms(): ChannelPlatform[] {
    const { plugins } = this.runtime;
    return [...this.builtin, ...plugins.store.list().filter((plugin) => plugin.enabled).flatMap((plugin) => {
      try {
        const declaration = channelDeclaration(plugins.store.files(plugin.id).manifest);
        return declaration ? [pluginChannel(plugins, plugin.id, declaration)] : [];
      } catch {
        return [];
      }
    })];
  }

  platform(id: string): ChannelPlatform | undefined {
    return this.platforms().find((platform) => platform.id === id);
  }

  mustPlatform(id: string): ChannelPlatform {
    const platform = this.platform(id);
    if (!platform) throw new ChannelError(t("聊天平台不存在：{id}", { id }));
    return platform;
  }

  /** 插件装上、停用、更新以后：用着它的线路跟着开、停。 */
  pluginsChanged(): void {
    if (!this.started) return;
    const now = this.platforms();
    for (const line of this.store.lines()) {
      if (line.disabled || this.builtin.some((platform) => platform.id === line.platform)) continue;
      const platform = now.find((item) => item.id === line.platform), live = this.lives.get(line.id);
      if (JSON.stringify([platform?.capabilities, platform?.config]) !== JSON.stringify([live?.platform.capabilities, live?.platform.config])) void this.startLine(line.id);
    }
    this.changed();
  }

  // ---------- 启停 ----------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.runtime.bus.subscribe((event) => this.heard(event));
    await Promise.all(this.store.lines().map((line) => this.startLine(line.id)));
    this.markOpened();
  }

  /**
   * 现在停掉会漏事：有线路要一直连着才收得到消息，或者有消息正要发、等着重发。
   * 平台把消息推到网址的线路不用一直连着，来了消息会重新加载（见 user-pool.ts）。
   */
  working(): boolean {
    return [...this.lives.values()].some(({ line, conn, status }) => conn && (!conn.webhook || (status.state === "online" && this.store.waiting(line.id).length > 0)));
  }

  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribe?.();
    this.outbox.stop();
    for (const timer of this.downTimers.values()) clearTimeout(timer);
    this.downTimers.clear();
    await this.logins.stop();
    await Promise.all([...this.lives.keys()].map((id) => this.stopLine(id)));
    this.markOpened();
    // 正发到一半的让它记完账，停完以后不能再写数据；平台一直不回应的不等
    await Promise.race([this.idle(), new Promise<void>((done) => setTimeout(done, 3000).unref())]);
  }

  /** （重新）连上一条线路：改了凭据、换了平台版本、停用以后又启用，都走这里。 */
  async startLine(lineId: string): Promise<void> {
    await this.stopLine(lineId);
    const line = this.store.line(lineId);
    if (!line || line.disabled || !this.started) return this.changed();
    const platform = this.platform(line.platform), manager = this;
    if (!platform) return this.changed();
    const live = { get line() { return manager.store.line(lineId) ?? line; }, platform, caps: platform.capabilities, status: { state: "connecting" }, stale: this.store.drafts(lineId) } as ChannelLive;
    const current = () => this.lives.get(lineId) === live;
    let queued = 0;
    // 平台的代码从外面叫进来，先切回这个用户的上下文；老连接迟来的消息不要
    const inside = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { if (current()) runInUserContext(this.runtime.context, () => run(...args)); };
    this.lives.set(lineId, live);
    try {
      const missing = platform.config.find(({ key, required, sensitive }) => required && sensitive && !line.secrets[key]);
      if (missing) throw new Error(t("缺少「{title}」，请重新填写。", { title: t(missing.title) }));
      live.conn = platform.connect({
        id: lineId,
        config: line.config,
        secrets: line.secrets,
        state: this.store.state(lineId),
        get webhookUrl() { return manager.webhookUrl(lineId); },
        saveState(patch) { Object.assign(this.state, patch); inside(() => manager.store.patchState(lineId, patch))(); },
        inbound: inside((event) => {
          const size = JSON.stringify(event).length + 500;
          if (queued + size > MAX_QUEUED) return this.tooMany(live);
          queued += size;
          this.queue(lineId, () => this.inbox.receive(lineId, event).finally(() => { queued -= size; }), "in");
        }),
        status: inside((status) => this.statusChanged(live, status)),
      });
      this.changed();
      await live.conn.start();
    } catch (error) {
      if (current()) this.statusChanged(live, { state: "error", detail: error instanceof Error ? error.message : String(error) });
    }
  }

  private async stopLine(lineId: string): Promise<void> {
    const live = this.lives.get(lineId);
    this.lives.delete(lineId);
    this.readyChats.delete(lineId);
    await live?.conn?.stop().catch((error) => console.error(`渠道 ${lineId} 停止失败：${this.reason(lineId, error)}`));
  }

  /** 排着没处理的太多，后来的没收：在线路上写明 */
  private tooMany(live: ChannelLive): void {
    const note = t("短时间内消息过多，部分消息未接收。");
    if (live.status.notes?.includes(note)) return;
    live.status = { ...live.status, notes: [...live.status.notes ?? [], note] };
    console.error(`渠道 ${live.line.id} 一下子来了太多消息，有些没有收下`);
    this.changed();
  }

  private statusChanged(live: ChannelLive, { capabilities, ...status }: ChannelStatus): void {
    const { line } = live, wasOnline = live.status.state === "online";
    live.status = { ...status, ...(status.detail ? { detail: this.reason(line.id, status.detail) } : {}) };
    if (capabilities) live.caps = { ...live.caps, ...capabilities };
    if (status.botName && status.botName !== line.botName) this.store.saveLine({ ...line, botName: status.botName });
    if (status.state === "error") this.watchDown(line.id);
    if (status.state === "online") {
      clearTimeout(this.downTimers.get(line.id));
      this.downTimers.delete(line.id);
      if (!wasOnline || capabilities) this.settle(line.id);
    }
    this.changed();
  }

  /** 刚连上、刚配对、刚绑定以后：话题串和命令菜单对一遍，断线时攒下的接着发。 */
  settle(lineId: string): void {
    this.mirror.syncLine(lineId);
    this.queue(lineId, () => this.remind(lineId));
    this.queue(lineId, async () => { const live = this.live(lineId); if (live) await this.outbox.sweep(live); });
    this.queue(lineId, () => this.outbox.deliver(lineId, true));
    this.queue(lineId, async () => this.outbox.catchUp(lineId));
    this.queue(lineId, async () => {
      const live = this.live(lineId);
      if (!live?.caps.commandsMenu || !live.conn.setCommands || !live.line.owner) return;
      const chat = live.line.node && live.line.chats?.[nodeKey(live.line.node)];
      await live.conn.setCommands(chat ?? live.line.owner.chatId, commandsFor(this, live.line).map(({ name, description }) => ({ name, description: t(description) })));
    });
  }

  /** 平台要提醒的（机器人被别的程序占着、话题没分开）也在聊天里说一次：他这时多半在那边，看不到设置页。 */
  private async remind(lineId: string): Promise<void> {
    const live = this.live(lineId), owner = live?.line.owner, notes = live?.status.notes?.filter((note) => !this.told.has(`${lineId}/${note}`)) ?? [];
    if (!owner || !notes.length) return;
    for (const note of notes) this.told.add(`${lineId}/${note}`);
    await this.say(lineId, { chatId: owner.chatId }, notes.join("\n\n")).catch(() => undefined);
  }

  /** 断了一阵还没好（登录失效、令牌换了）：用户在聊天软件里看不到，推送告诉他一次。 */
  private watchDown(lineId: string): void {
    if (this.downTimers.has(lineId)) return;
    const timer = setTimeout(() => {
      const live = this.lives.get(lineId);
      if (live?.status.state !== "error" || !live.line.node) return;
      void this.runtime.push.send({ title: t("{platform} 连接已断开", { platform: live.platform.name }), body: live.status.detail ?? "", url: "/#/settings/channels" }).catch(() => undefined);
    }, this.options.downNoticeMs ?? 5 * 60_000);
    timer.unref();
    this.downTimers.set(lineId, timer);
  }

  /** 正开着的线路；没开、停用了、平台没了都没有。 */
  live(lineId: string): ChannelLive | undefined {
    const live = this.lives.get(lineId);
    return live?.conn && live;
  }

  /** 排进这条线路的队：一件一件来，前一件出错不耽误后面的。 */
  queue(lineId: string, run: () => Promise<void>, kind: "in" | "out" = "out"): void {
    const key = `${lineId}/${kind}`;
    this.queues.set(key, (this.queues.get(key) ?? Promise.resolve()).then(run).catch((error) => console.error(`渠道 ${lineId}：${this.reason(lineId, error)}`)));
  }

  /** 等手上的收发都办完（测试用）。 */
  async idle(): Promise<void> {
    for (let before: Promise<void>[] = []; ;) {
      const now = [...this.queues.values()];
      if (now.every((task, index) => task === before[index])) return;
      before = now;
      await Promise.all(now);
    }
  }

  /** 报错里不能带出凭据。 */
  reason(lineId: string, error: unknown): string {
    return redactSecrets(error instanceof Error ? error.message : String(error), Object.values(this.store.line(lineId)?.secrets ?? {}));
  }

  changed(): void {
    this.runtime.bus.emit({ type: "channels" });
  }

  // ---------- 网址 ----------

  /** 从手机上能打开 Hob 的网址：用户填的，没填就用 funnel 地址或上次打开 Hob 的地址；只有本机能打开的不算。多用户的服务器上由管理员定。 */
  baseUrl(): string | undefined {
    if (this.runtime.config.multiUser) return this.runtime.config.multiUser.url;
    const { hobOrigin } = this.runtime.apps, seen = hobOrigin ? this.runtime.apps.hobBase() : undefined;
    if (seen && !/^https?:\/\/(localhost|127\.|\[::1\])/.test(seen)) this.store.setUrl("seenUrl", seen);
    const { publicUrl, seenUrl } = this.store.urls();
    return publicUrl ?? this.runtime.tailscale.funnelUrl ?? seenUrl;
  }

  /** 不看登录的接口从哪进。多用户时是 <网址>/u/<用户 id>，这样才知道是谁的（见 gateway.ts 的 publicRoute）。 */
  private openUrl(): string | undefined {
    const { config, context } = this.runtime, fixed = (context.env ?? process.env).HOB_WEBHOOK_BASE_URL?.trim().replace(/\/+$/, "");
    return (config.multiUser ? undefined : this.store.urls().publicUrl) ?? (fixed || this.baseUrl());
  }

  webhookUrl(lineId: string): string | undefined {
    const base = this.openUrl();
    return base && `${base}${CHANNEL_HOOK_PATH}${lineId}`;
  }

  /** 聊天里点开单张卡的网址。 */
  cardUrl(ticket: string): string | undefined {
    const base = this.baseUrl(), user = this.runtime.config.multiUser && this.openUrl()?.split("/u/")[1];
    return base && `${base}/card.html?t=${ticket}${user ? `&u=${user}` : ""}`;
  }

  setPublicUrl(url: string): void {
    if (this.runtime.config.multiUser) throw new ChannelError(t("Hob 的网址由服务方统一设置，此处无法修改。"));
    const trimmed = url.trim().replace(/\/+$/, "");
    if (trimmed && !/^https?:$/.test(URL.parse(trimmed)?.protocol ?? "")) throw new ChannelError(t("网址须以 http:// 或 https:// 开头。"));
    this.store.setUrl("publicUrl", trimmed || undefined);
    // 平台那边登记的网址要跟着换
    for (const [id, { conn }] of this.lives) if (conn?.webhook) void this.startLine(id);
    this.changed();
  }

  async webhook(lineId: string, request: ChannelWebhookRequest): Promise<ChannelWebhookResponse> {
    // 服务刚加载起来（多半就是这条消息叫起来的）：等线路开好
    await this.opened;
    const hook = this.live(lineId)?.conn.webhook;
    if (!hook) return { status: 404 };
    try {
      return await hook(request);
    } catch (error) {
      console.error(`渠道 ${lineId} 处理平台推来的消息失败：${this.reason(lineId, error)}`);
      return { status: 500 };
    }
  }

  // ---------- 线路 ----------

  view(): ChannelsView {
    const { publicUrl } = this.store.urls(), detected = this.baseUrl();
    return {
      ...(this.runtime.config.multiUser ? { fixedUrl: true } : publicUrl ? { publicUrl } : {}),
      ...(detected ? { baseUrl: detected } : {}),
      platforms: this.platforms().map((platform): ChannelPlatformView => ({ id: platform.id, name: platform.name, config: platform.config, ...(platform.setup ? { setup: platform.setup } : {}), ...(platform.login ? { hasLogin: true } : {}), ...(platform.capabilities.threads ? { threads: true } : {}), ...(platform.icon ? { icon: true } : {}) })),
      lines: this.store.lines().map((line) => this.lineView(line.id)),
    };
  }

  lineView(lineId: string): ChannelLineView {
    const line = this.store.line(lineId);
    if (!line) throw new ChannelError(t("线路不存在。"), 404);
    const platform = this.platform(line.platform), live = this.lives.get(line.id), waiting = this.store.waiting(line.id), why = waiting.findLast((post) => post.todo!.error)?.todo!.error;
    const { id, platform: platformId, name, config, botName, owner, pairing, node, createdAt, disabled } = line;
    const url = pairing && botName && platform?.pairingUrl?.(botName, pairing.code), webhookUrl = live?.conn?.webhook && this.webhookUrl(id);
    return {
      id, platform: platformId, config, createdAt,
      secrets: Object.fromEntries((platform?.config ?? []).filter((field) => field.sensitive).map((field) => [field.key, Boolean(line.secrets[field.key])])),
      ...(name ? { name } : {}), ...(botName ? { botName } : {}), ...(owner ? { owner } : {}), ...(node ? { node } : {}), ...(disabled ? { disabled } : {}),
      ...(pairing ? { pairing: { ...pairing, ...(url ? { url, qrSvg: qrSvg(url) } : {}) } } : {}),
      ...(live?.caps.threads ? { threads: true } : {}),
      ...(live?.conn?.webhook ? { webhook: webhookUrl ?? "" } : {}),
      ...(waiting.length ? { waiting: waiting.length, ...(why && live?.status.state === "online" ? { waitingFor: why } : {}) } : {}),
      status: disabled ? { state: "disabled" } : live ? { state: live.status.state, ...(live.status.detail ? { detail: live.status.detail } : {}), ...(live.status.notes?.length ? { notes: live.status.notes } : {}) } : platform ? { state: "connecting" } : { state: "error", detail: t("该平台的插件未安装或已停用。") },
    };
  }

  async test(platformId: string, values: Record<string, string>): Promise<ChannelTestResult> {
    const platform = this.mustPlatform(platformId);
    const secrets = platform.config.flatMap((field) => (field.sensitive && values[field.key]?.trim()) || []);
    const result = await platform.test(values).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    return result.ok ? result : { ok: false, error: redactSecrets(result.error, secrets) };
  }

  /** 表单里填的 → 配置和凭据。凭据留空就是不改；必填的没填就说清是哪一项。 */
  readValues(platform: ChannelPlatform, values: Record<string, string>, old?: ChannelLine): { config: Record<string, string>; secrets: Record<string, string> } {
    const config: Record<string, string> = {}, secrets: Record<string, string> = { ...old?.secrets };
    for (const field of platform.config) {
      const value = values[field.key]?.trim(), into = field.sensitive ? secrets : config;
      const next = field.sensitive ? value || secrets[field.key] : value ?? old?.config[field.key];
      if (next) into[field.key] = next;
      else if (field.required) throw new ChannelError(t("请填写「{title}」。", { title: t(field.title) }));
    }
    return { config, secrets };
  }

  newPairing(): NonNullable<ChannelLine["pairing"]> {
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    return { code: Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join(""), expiresAt: new Date(this.now() + PAIRING_LIFE_MS).toISOString() };
  }

  async createLine(platformId: string, values: Record<string, string>, botName?: string, card?: { id: string; node: OwnerNode }): Promise<ChannelLineView> {
    const platform = this.mustPlatform(platformId);
    if (platform.login) throw new ChannelError(t("「{name}」需要先登录。", { name: platform.name }));
    const given = this.readValues(platform, values);
    if (!botName) botName = await this.checked(platform, given);
    // 试凭据的时候卡片可能已经取消，或者另一台设备先提交了
    if (card) this.mustOpenCard(card.id);
    const id = newId("ln-");
    this.store.saveLine({ id, platform: platform.id, ...given, ...(botName?.trim() ? { botName: botName.trim() } : {}), pairing: this.newPairing(), createdAt: this.nowIso() });
    this.attach(id, card);
    await this.startLine(id);
    return this.lineView(id);
  }

  /** 存之前先试一下，不对就不存。返回机器人名。 */
  private async checked(platform: ChannelPlatform, { config, secrets }: { config: Record<string, string>; secrets: Record<string, string> }): Promise<string> {
    const result = await this.test(platform.id, { ...config, ...secrets });
    if (!result.ok) throw new ChannelError(result.error);
    return result.botName;
  }

  /** 还能往下做的渠道接入卡；不能就抛 409。 */
  mustOpenCard(cardId: string): { id: string; platform: string; node: OwnerNode; createdAt: string } {
    const record = this.runtime.store.card(cardId), setup = record?.setup;
    if (record?.status !== "open" || setup?.kind !== "channel" || setup.line) throw new ChannelError(t("这张卡片已操作"), 409);
    return { id: cardId, platform: setup.platform, node: setup.node, createdAt: record.createdAt };
  }

  /** 新线路接到哪：从接入卡来的接卡上写的对话（被占着就先空着，不接管），其余的接主助手。 */
  attach(lineId: string, card?: { id: string; node: OwnerNode }): void {
    if (!card) return this.startWith(lineId);
    this.onCardLine?.(card.id, lineId);
    this.bindLine(lineId, card.node);
  }

  /** 新线路先接上主助手，多数人就是要和它说话；它已经有线路了，就等用户选。 */
  startWith(lineId: string): void {
    const node: OwnerNode = { kind: "assistant", assistantId: this.runtime.store.assistants().find(({ primary }) => primary)!.id };
    if (!this.lineOf(node)) this.bindLine(lineId, node);
  }

  /** 名称去掉两头空白；太长就抛错 */
  lineName(given: string): string {
    const name = given.trim();
    if ([...name].length > 40) throw new ChannelError(t("名称不能超过 40 个字。"));
    return name;
  }

  async updateLine(lineId: string, patch: { values?: Record<string, string>; disabled?: boolean; name?: string }): Promise<ChannelLineView> {
    const { disabled: was, name: old, ...line } = this.mustLine(lineId), name = patch.name === undefined ? old : this.lineName(patch.name), disabled = patch.disabled ?? was, platform = patch.values && this.mustPlatform(line.platform);
    const given = platform && this.readValues(platform, patch.values!, line);
    if (given && !platform.login) await this.checked(platform, given);
    // 试凭据要等一会儿：按现在的线路改，期间配对、换接的不能被盖掉
    const { disabled: _was, name: _old, ...now } = this.mustLine(lineId);
    this.store.saveLine({ ...now, ...given, ...(name ? { name } : {}), ...(disabled ? { disabled } : {}) });
    // 只改名不用重连
    if (patch.values === undefined && patch.disabled === undefined) this.changed();
    else await this.startLine(lineId);
    return this.lineView(lineId);
  }

  async deleteLine(lineId: string): Promise<void> {
    const { node } = this.mustLine(lineId);
    await this.stopLine(lineId);
    this.store.deleteLine(lineId);
    if (node) for (const item of [node, ...childTopics(this.runtime, node)]) publishNode(this.runtime, item);
    this.changed();
  }

  /** 换一个配对码；reset：连现在的主人也去掉，重新认。 */
  pairAgain(lineId: string, reset = false): ChannelLineView {
    const { owner, chats, ...line } = this.mustLine(lineId);
    this.store.saveLine({ ...line, ...(reset ? {} : { ...(owner ? { owner } : {}), ...(chats ? { chats } : {}) }), pairing: this.newPairing() });
    this.readyChats.delete(lineId);
    if (reset) this.outbox.freezeAll(lineId);
    this.changed();
    return this.lineView(lineId);
  }

  private mustLine(lineId: string): ChannelLine {
    const line = this.store.line(lineId);
    if (!line) throw new ChannelError(t("线路不存在。"), 404);
    return line;
  }

  // ---------- 绑定 ----------

  bindLine(lineId: string, node: OwnerNode | null, takeover = false): BindChannelResult {
    const result = bindChannelLine({ lineId, node, takeover, store: this.runtime.store, channelStore: this.store });
    if (!result.ok || (node && sameNode(result.previousNode, node))) return result;
    this.readyChats.delete(lineId);
    this.store.forgetNode(lineId);
    // 刚绑上：这个对话和它的话题接下来的回复就发到这里
    if (node) for (const item of [node, ...childTopics(this.runtime, node)]) this.store.setDestination(item, { to: lineId }, this.nowIso());
    for (const item of result.affectedNodes) publishNode(this.runtime, item);
    for (const id of [lineId, ...result.takenOver.map((item) => item.lineId)]) this.settle(id);
    this.changed();
    return result;
  }

  unbindAssistant(assistantId: string): void {
    if (unbindArchivedAssistant(assistantId, this.store).length) this.changed();
  }

  unbindGroup(groupId: string, topicIds: readonly string[]): void {
    if (unbindArchivedGroup(groupId, topicIds, this.store).length) this.changed();
  }

  badgeFor(node: OwnerNode): ChannelSummaryBadge | undefined {
    return this.store.hasLines() ? channelBadgeForNode(node, this.runtime.store, this.store) : undefined;
  }

  /** 这个对话走哪条线路（自己绑的，或者跟着上级）。 */
  lineOf(node: OwnerNode): ChannelLine | undefined {
    if (!this.store.hasLines()) return undefined;
    const { value } = resolveChannel(node, createChannelOwnershipStore(this.runtime.store, this.store));
    return value ? this.store.line(value) : undefined;
  }

  // ---------- 回复发去哪 ----------

  /** 用户在网页上说话了：接下来的回复留在网页上。 */
  onWeb(node: OwnerNode): void {
    if (!this.lineOf(node)) return;
    this.store.setDestination(node, { to: "web" }, this.nowIso());
    this.outbox.setTyping(node, false);
  }

  /** 模型读到的这条用户消息从哪来，这一轮就回哪去：排在后面的下一条不影响它。 */
  destinationOf(node: OwnerNode, via?: string): Destination | undefined {
    const line = this.lineOf(node);
    return line && (via === line.platform ? this.lastSpoke(node, line.id) : { to: "web" });
  }

  /** 用户上一次在哪跟这个对话说话（或者答了卡片）。 */
  lastSpoke(node: OwnerNode, to = this.store.destination(node)?.to): Destination | undefined {
    const last = this.store.destination(node);
    return last?.to === to ? last : to === undefined ? undefined : { to };
  }

  /** 用户上一次是在哪个平台说的；在网页上就没有。 */
  lastVia(node: OwnerNode): string | undefined {
    const to = this.store.hasLines() ? this.store.destination(node)?.to : undefined;
    return to && this.store.line(to)?.platform;
  }

  /** 正在说的这一轮要是在回用户，就回到他说话的地方；助手自己主动说的（定时、任务做完了）没有，发到主人的私聊：群里别人看得到。 */
  replyTo(node: OwnerNode, speaker?: string): Destination | undefined {
    const { router, groups } = this.runtime;
    return "assistantId" in node ? router.replyTo(node.assistantId, placeOf(node)) : speaker ? groups.replyTo(groupIdOf(node)!, speaker) : undefined;
  }

  /** 这个对话现在的回复该发到哪条线路；该留在网页上就没有。 */
  outboundLine(node: OwnerNode, destination = this.store.destination(node)?.to): ChannelLine | undefined {
    const line = this.lineOf(node);
    return line && !line.disabled && line.owner && (destination ?? line.id) === line.id ? line : undefined;
  }

  /** 网页推送要不要让路：回复会发到聊天软件，而且那边连着、没有发不出去的。 */
  takesPush(target: string): boolean {
    const node = this.store.hasLines() ? nodeOfTarget(this.runtime, target) : undefined, line = node && this.outboundLine(node);
    return Boolean(line && this.live(line.id)?.status.state === "online" && !this.outbox.closed.has(line.id) && !this.store.waiting(line.id).some((post) => post.node === nodeKey(node) && post.todo!.error));
  }

  /** 给模型看的一句事实：用户在哪跟它说话。在网页上就没有这句。 */
  contextLine(node: OwnerNode, via?: string): string | undefined {
    const line = this.store.hasLines() ? this.outboundLine(node) : undefined;
    if (!line) return undefined;
    const name = this.platform(line.platform)?.name ?? line.platform, home = line.node && line.chats?.[nodeKey(line.node)];
    const away = via === line.platform ? this.lastSpoke(node, line.id) : undefined;
    const where = `${name} 的${away?.chat ? (away.private ? "私聊" : "群") : this.store.thread(line.id, node) ? "话题" : home && home !== line.owner!.chatId ? "群" : "私聊"}`;
    return `${via === line.platform ? `用户在 ${where}里发来这条，你的回复会发到那里` : `你的回复会发到用户的 ${where}里`}。回复里的卡片在那里照样能用：走势图、饼图、表格这些只看的，Hob 会画成图片发过去，不用另外做图片文件；要点、要填的，用户在那里作答。`;
  }

  // ---------- 发到哪个聊天 ----------

  /** 绑定的那个对话对应的聊天：要专门建群、建频道的平台在这里建好；没有的就用主人的私聊。 */
  async rootChat({ line, conn }: ChannelLive): Promise<string | undefined> {
    const { node, owner } = line, key = node && nodeKey(node);
    if (!key || !owner) return undefined;
    if (!conn.ensureChat) return owner.chatId;
    const known = line.chats?.[key], topics = supportsTopics(node!, this.runtime.store);
    if (known && this.readyChats.get(line.id) === `${known}/${topics}`) return known;
    const chatId = await conn.ensureChat({ title: nodeState(this.runtime, node!)?.name ?? "Hob", topics, owner, ...(known ? { existing: known } : {}) });
    this.readyChats.set(line.id, `${chatId}/${topics}`);
    if (chatId !== known) this.store.saveLine({ ...this.mustLine(line.id), chats: { ...line.chats, [key]: chatId } });
    return chatId;
  }

  /** 用户在这个聊天里说话：是平时那个就只记线路，别的把聊天也记下，回他的话发到那里。话题串只在平时那个聊天里和 Hob 的话题对应。 */
  here({ line, conn }: ChannelLive, chat: ChatRef, isPrivate = false): Destination {
    const home = conn.ensureChat ? line.node && line.chats?.[nodeKey(line.node)] : line.owner?.chatId;
    // 接的对话不分话题：在平时那个聊天的哪个串里说的，就回到哪个串
    const apart = chat.chatId !== home || (chat.threadId && line.node && !supportsTopics(line.node, this.runtime.store));
    return { to: line.id, ...(!apart ? {} : { chat: { chatId: chat.chatId, ...(chat.threadId ? { threadId: chat.threadId } : {}) }, ...(isPrivate ? { private: true as const } : {}) }) };
  }

  async chatOf(line: ChannelLine, node: OwnerNode): Promise<ChatRef | undefined> {
    const live = this.live(line.id), chatId = live && await this.rootChat(live);
    if (!live || !chatId) return undefined;
    const threadId = live.caps.threads && isTopic(node) && !sameNode(line.node, node) ? await this.mirror.threadOf(live, node) : undefined;
    return { chatId, ...(threadId ? { threadId } : {}) };
  }

  /** 没有话题串的平台：现在说的是哪个对话，默认是绑定的那个。 */
  currentNode(line: ChannelLine): OwnerNode | undefined {
    const current = line.node && !this.live(line.id)?.caps.threads ? parseNodeKey(this.store.current(line.id) ?? "") : undefined;
    return current && nodeState(this.runtime, current) && this.lineOf(current)?.id === line.id ? current : line.node;
  }

  /** 几个话题挤在一个聊天里时，不是正在说的那个就标出是谁。 */
  sourceLabel(line: ChannelLine, node: OwnerNode): string | undefined {
    if (!line.node || this.live(line.id)?.caps.threads || !supportsTopics(line.node, this.runtime.store) || sameNode(this.currentNode(line), node)) return undefined;
    return node.kind === "assistant" ? t("主对话") : node.kind === "group" ? t("综合") : nodeState(this.runtime, node)?.name;
  }

  /** Hob 直接说一句（命令的回答、出错原因），不进对话。返回平台上的消息编号。 */
  async say(lineId: string, chat: ChatRef, text: string, buttons?: ChannelButton[][]): Promise<string[]> {
    const live = this.live(lineId), ids: string[] = [];
    if (!live) return ids;
    const drafts = await replyDrafts(text, (index, card) => ({ id: String(index), card }), { caps: live.caps });
    for (const [index, { card: _none, ...draft }] of drafts.entries()) {
      ids.push((await live.conn.send({ chat, ...draft, ...(buttons && index === drafts.length - 1 ? { buttons } : {}) })).id);
    }
    return ids;
  }

  // ---------- 对话里的动静 ----------

  /**
   * 对话里多了一条。要用户答的，除了它所在的对话，也问到这件事交出来的那边：
   * 接手的助手和群多半没接聊天软件，用户在等的是交出来的这个对话。
   */
  private landed(node: OwnerNode, item: Item, speaker?: string): void {
    this.outbox.item(node, item, speaker);
    if (item.kind !== "question" && item.kind !== "card") return;
    const { store, delegations, router } = this.runtime, approval = item.kind === "question" ? store.approval(item.approvalId) : undefined, here = this.lineOf(node)?.id;
    let up: OwnerNode | undefined = node, delegationId = approval?.jobId && store.job(approval.jobId)?.delegationId;
    for (let depth = 0; up && depth < 5; depth += 1) {
      if ("assistantId" in up) {
        const delegation = store.delegation(delegationId || router.currentDelegation(up.assistantId, placeOf(up)) || "");
        delegationId = undefined;
        up = delegation && delegationNode(this.runtime, delegation);
      } else {
        const id = groupIdOf(up)!, group = store.group(id);
        delegationId = delegations.pendingDelegationForTopic(id);
        up = group && handoverNode(group);
      }
      const line = up && this.lineOf(up);
      if (line && line.id !== here) return this.outbox.item(up!, item, approval?.assistantId ?? speaker ?? ("assistantId" in node ? node.assistantId : undefined));
    }
  }

  private heard(event: HobEvent): void {
    if (!this.store.hasLines()) return;
    const { store } = this.runtime, groupNode = (id: string): OwnerNode => { const group = store.group(id); return group ? groupNodeOf(group) : { kind: "group", groupId: id }; };
    switch (event.type) {
      case "item":
        return this.landed(nodeOf(event.assistantId, event), event.item);
      case "group-item":
        return this.landed(groupNode(event.groupId), event.item, event.item.speaker);
      case "delta":
        return this.outbox.delta(nodeOf(event.assistantId, event), event.itemId, event.text);
      case "group-delta":
        return this.outbox.delta(groupNode(event.groupId), event.itemId, event.text);
      case "router-activity": {
        const node = nodeOf(event.assistantId, event), delegationId = this.runtime.router.currentDelegation(event.assistantId, event);
        if (delegationId) this.outbox.progress(`delegation:${delegationId}`);
        return this.outbox.activity(node, event.activity);
      }
      case "group-activity":
        this.outbox.progress(`topic:${event.groupId}`);
        return this.outbox.activity(groupNode(event.groupId), event.activity, event.speaker);
      case "job":
        if (event.job.delegationId) this.outbox.progress(`delegation:${event.job.delegationId}`, 0);
        if (event.job.groupId) this.outbox.progress(`topic:${event.job.groupId}`, 0);
        return this.outbox.progress(`job:${event.job.id}`, 0);
      case "activity":
      case "job_step": {
        const { delegationId } = store.job(event.jobId) ?? {};
        if (delegationId) this.outbox.progress(`delegation:${delegationId}`);
        return event.type === "activity" ? this.outbox.progress(`job:${event.jobId}`) : this.outbox.step(event.jobId, event.step);
      }
      case "delegation":
        return this.outbox.progress(`delegation:${event.delegation.id}`, 0);
      case "app":
        return this.outbox.progress(`app:${event.app.id}`, 0);
      case "app_removed":
        return this.outbox.progress(`app:${event.id}`, 0);
      case "draft":
        return this.outbox.cardChanged(`draft:${event.draft.id}`);
      case "assistant":
        return this.mirror.changed({ kind: "assistant", assistantId: event.assistant.id });
      case "assistant_topic":
        this.outbox.progress(`topic:${event.topic.id}`);
        return this.mirror.changed({ kind: "assistantTopic", assistantId: event.topic.assistantId, topicId: event.topic.id });
      case "group":
        this.outbox.progress(`topic:${event.group.id}`);
        return this.mirror.changed(groupNodeOf(event.group));
      case "approval":
        return event.approval.status === "pending" ? undefined : this.outbox.cardChanged(event.approval.id);
      case "card":
        // 网页上边填边存的不跟着改，交了或作废了再换
        return event.card.status === "done" || event.card.feedback ? this.outbox.cardChanged(event.card.id) : undefined;
    }
  }
}
