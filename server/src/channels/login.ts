// 要扫码、要验证码才能登录的平台：一次登录从开始到拿到凭据。加新线路和给老线路重新登录走同一套。
import { t } from "../../../shared/i18n.ts";
import type { ChannelLoginResult, ChannelLoginStepView } from "../../../shared/types.ts";
import { newId } from "../ids.ts";
import type { OwnerNode } from "../ownership.ts";
import { ChannelError, type ChannelManager } from "./manager.ts";
import { qrSvg } from "./qr.ts";
import type { ChannelLoginStep, ChannelPlatform } from "./types.ts";

const LIFE_MS = 10 * 60_000;

/** 从接入卡发起的登录 */
export interface CardLogin {
  id: string;
  node: OwnerNode;
  createdAt: string;
  /** 用户要重新开始 */
  again?: boolean;
}

interface Session {
  id: string;
  /** 放着不管就取消，平台那边也不用再等 */
  timer?: NodeJS.Timeout;
  /** 平台自己的登录编号 */
  inner: string;
  platform: ChannelPlatform;
  lineId: string;
  again: boolean;
  config: Record<string, string>;
  secrets: Record<string, string>;
  card?: CardLogin;
  /** 现在走到哪一步：另一台设备打开同一张卡时看到的 */
  view?: ChannelLoginResult;
  polling?: Promise<ChannelLoginResult>;
}

const stepView = ({ kind, qrUrl, message, needsInput, botName }: ChannelLoginStep): ChannelLoginStepView => {
  const svg = qrUrl && qrSvg(qrUrl);
  return { kind, ...(svg ? { qrSvg: svg } : {}), ...(message ? { message } : {}), ...(needsInput ? { needsInput } : {}), ...(botName ? { botName } : {}) };
};

export class ChannelLogins {
  private readonly sessions = new Map<string, Session>();

  /** 卡片 id → 正在开的那一次，同时来的请求等同一个 */
  private readonly opening = new Map<string, Promise<ChannelLoginResult>>();

  constructor(private readonly channels: ChannelManager) {}

  /** 带 card 时一张卡只有一次登录：没说重新开始、也没填新的值，就接着原来的。 */
  async start(platformId: string | undefined, values: Record<string, string>, lineId?: string, card?: CardLogin): Promise<ChannelLoginResult> {
    if (!card) return this.open(platformId, values, lineId);
    const previous = this.opening.get(card.id);
    if (!card.again && !Object.values(values).some((value) => value.trim())) {
      if (previous) return previous;
      const running = [...this.sessions.values()].find((session) => session.card?.id === card.id);
      if (running) { this.keep(running); return running.view!; }
      // 翻到旧消息不自动去要新二维码
      if (this.channels.now() - Date.parse(card.createdAt) >= LIFE_MS) throw new ChannelError(t("二维码已过期，请点击「重新开始」。"), 410);
    }
    const opening: Promise<ChannelLoginResult> = (async () => {
      await previous?.catch(() => undefined);
      await this.cancelCard(card.id);
      return this.open(platformId, values, undefined, card);
    })().finally(() => { if (this.opening.get(card.id) === opening) this.opening.delete(card.id); });
    this.opening.set(card.id, opening);
    return opening;
  }

  async cancelCard(cardId: string): Promise<void> {
    await Promise.all([...this.sessions.values()].filter((session) => session.card?.id === cardId).map((session) => this.cancel(session.id)));
  }

  private async open(platformId: string | undefined, values: Record<string, string>, lineId?: string, card?: CardLogin): Promise<ChannelLoginResult> {
    const { store } = this.channels, line = lineId ? store.line(lineId) : undefined;
    if (lineId && !line) throw new ChannelError(t("线路不存在。"), 404);
    const platform = this.channels.mustPlatform(line?.platform ?? platformId ?? "");
    if (!platform.login) throw new ChannelError(t("「{name}」无需登录，填写以上各项即可。", { name: platform.name }));
    // 同一条线路上一次没登完的作废
    for (const old of this.sessions.values()) if (lineId && old.lineId === lineId) await this.cancel(old.id);
    const { config, secrets } = this.channels.readValues(platform, values, line);
    const id = line?.id ?? newId("ln-");
    const { sessionId: inner, step } = await platform.login.start({ id, config, secrets, state: line ? store.state(line.id) : {} });
    // 要二维码的时候卡片可能已经取消或换掉了
    try {
      if (card) this.channels.mustOpenCard(card.id);
    } catch (error) {
      await platform.login.cancel?.(inner).catch(() => undefined);
      throw error;
    }
    const session: Session = { id: newId("cl-"), inner, platform, lineId: id, again: Boolean(line), config, secrets, ...(card ? { card } : {}) };
    this.sessions.set(session.id, session);
    this.keep(session);
    return this.next(session, step);
  }

  /** 几台设备开着同一张卡时一起等一次：平台只把凭据给一次，后问的那次会得到失败，把刚登上的作废 */
  async poll(id: string): Promise<ChannelLoginResult> {
    const session = this.sessions.get(id), ask = () => this.step(id, (one) => one.platform.login!.poll(one.inner));
    return session ? (session.polling ??= ask().finally(() => { session.polling = undefined; })) : ask();
  }

  submit(id: string, values: Record<string, string>): Promise<ChannelLoginResult> {
    return this.step(id, (session) => session.platform.login!.submit!(session.inner, values));
  }

  async cancel(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.forget(id);
    await session?.platform.login?.cancel?.(session.inner).catch(() => undefined);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.cancel(id)));
  }

  private keep(session: Session): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => void this.cancel(session.id), LIFE_MS);
    session.timer.unref();
  }

  private forget(id: string): void {
    clearTimeout(this.sessions.get(id)?.timer);
    this.sessions.delete(id);
  }

  private async step(id: string, run: (session: Session) => Promise<ChannelLoginStep>): Promise<ChannelLoginResult> {
    const session = this.sessions.get(id);
    if (!session) throw new ChannelError(t("登录已过期，请重新开始。"), 404);
    this.keep(session);
    const step = await run(session);
    // 等的时候用户已经点了取消：登上了也不算
    if (this.sessions.get(id) !== session) throw new ChannelError(t("登录已取消。"), 404);
    return this.next(session, step);
  }

  private async next(session: Session, step: ChannelLoginStep): Promise<ChannelLoginResult> {
    const { store } = this.channels, view = { sessionId: session.id, step: stepView(step) };
    if (step.kind === "error") { this.forget(session.id); return view; }
    if (step.kind !== "done") { session.view = view; return view; }
    this.forget(session.id);
    const old = store.line(session.lineId);
    if (session.again && !old) throw new ChannelError(t("线路不存在。"), 404);
    if (session.card) this.channels.mustOpenCard(session.card.id);
    const { pairing: _none, ...rest } = old ?? { id: session.lineId, platform: session.platform.id, createdAt: this.channels.nowIso() };
    // 换了个人登录：以前的聊天不是他的
    const { chats, ...line } = rest as Partial<NonNullable<typeof old>> & typeof rest;
    const owner = step.owner ?? old?.owner;
    store.saveLine({
      ...line, config: session.config, secrets: { ...session.secrets, ...step.secrets },
      ...(step.botName ?? old?.botName ? { botName: step.botName ?? old?.botName } : {}),
      ...(owner ? { owner } : { pairing: this.channels.newPairing() }),
      ...(chats && owner?.userId === old?.owner?.userId ? { chats } : {}),
    });
    if (step.state) store.patchState(session.lineId, step.state);
    if (!old) this.channels.attach(session.lineId, session.card);
    await this.channels.startLine(session.lineId);
    return { ...view, line: this.channels.lineView(session.lineId) };
  }
}
