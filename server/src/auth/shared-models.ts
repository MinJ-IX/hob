// 共用模型：主人在自己的设置里配好服务商，从里面挑几个给大家用。
//
// 别人那边只看得到模型的名字，看不到服务商、地址和 Key；每次调用都在主人的服务里发出去。自己填 Key 的不经过这里。
import { randomUUID } from "node:crypto";
import { createProvider, isContextOverflow, isRetryableAssistantError, lazyStream, type Api, type AssistantMessage, type AssistantMessageEvent, type Context, type Model, type Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { t } from "../../../shared/i18n.ts";
import { BACKGROUND_MODEL_CATEGORIES } from "../../../shared/background.ts";
import type { SharedDefaults, SharedModel } from "../../../shared/accounts.ts";
import type { BackgroundModelSettings, ModelPick } from "../../../shared/types.ts";
import { CONTEXT_OVERFLOW_ERROR } from "../context-overflow.ts";
import { isShared, noModelNote, SHARED_PROVIDER } from "../models.ts";
import { admin, ownKeysOf } from "../quota.ts";
import type { HobRuntime } from "../runtime.ts";
import { isPlainError, plainError } from "../text.ts";
import { runInUserContext } from "../user-context.ts";
import { logUpstream, type Sharing } from "./sharing.ts";

/** 主人的一个模型，挑给大家用的时候看。context 是上下文多少 token，images 是能不能看图 */
export interface ShareableModel { ref: string; name: string; provider: string; context: number; images: boolean }

/** 现在给这个人用的一个 */
interface Offer { shared: SharedModel; model: Model<Api> }

/** 引擎发之前要有一个 Key；这个不会发出去，随机是免得报错里碰巧有同样的字，被当成泄了密抹掉。 */
const PLACEHOLDER_KEY = randomUUID();

/** 能给大家用的才返回：用 Key 接的。订阅登录的只许本人用；Bedrock 的发送检查认服务商，换了名字过不去。 */
function usable(engine: ModelRuntime, ref: string): Model<Api> | undefined {
  const slash = ref.indexOf("/"), provider = ref.slice(0, slash);
  const model = engine.getModel(provider, ref.slice(slash + 1));
  return !model || provider === "claude-bridge" || model.api === "bedrock-converse-stream" || engine.isUsingOAuth(provider) ? undefined : model;
}

export class SharedModels {
  constructor(private readonly options: { owner: () => HobRuntime; sharing: Sharing }) {}

  /** 主人的哪些模型能给大家用。 */
  async shareable(): Promise<ShareableModel[]> {
    const { owner } = this.options;
    const engine = await owner().pi.runtime();
    return (await owner().models.get()).flatMap(({ ref, name, provider }) => {
      const model = usable(engine, ref);
      return model ? [{ ref, name, provider, context: model.contextWindow, images: model.input.includes("image") }] : [];
    });
  }

  /** 现在给这个人用的，按给别人看的编号；主人那边已经删掉的不算。 */
  private async offers(home: string): Promise<Map<string, Offer>> {
    const engine = await this.options.owner().pi.runtime();
    return new Map(this.options.sharing.models(home).flatMap((shared) => { const model = usable(engine, shared.ref); return model ? [[shared.id, { shared, model }] as const] : []; }));
  }

  /**
   * 把共用模型放进这个人的服务里；挑的模型变了再叫一次。
   * 新来的人什么都没配时直接选上；以后新加的自动进他的可用模型，他自己移除过的不再放回去。
   * 他选着的都撤掉了，也换成现在这些，不然派任务时没有可挑的；撤掉的那几个留在名单里标着不可用，放回来时接着能用。
   */
  async attach(userId: string, runtime: HobRuntime): Promise<void> {
    const engine = await runtime.pi.runtime();
    const offers = await this.offers(runtime.home);
    if (offers.size) engine.registerNativeProvider(this.provider(userId, runtime.home, offers));
    else if (engine.getRegisteredNativeProvider(SHARED_PROVIDER)) engine.unregisterProvider(SHARED_PROVIDER);
    runtime.models.sharedUses = Object.fromEntries([...offers].map(([id, { shared: { note, scores } }]) => [`${SHARED_PROVIDER}/${id}`, { ...(note ? { note } : {}), ...(scores ? { scores } : {}) }]));
    runtime.models.reset();
    // 开着的会话里写着能派哪些模型，和换自己的服务商一样重新打开
    runtime.router.releaseSessions();
    this.options.sharing.attached?.(userId, runtime, [...offers.values()].map(({ shared }) => shared));
    const { revision, settings } = runtime.settings.get();
    const { roster, conversation, work, background, sharedSeen = [] } = settings.models;
    const mine = roster.filter(({ ref }) => isShared(ref)).map(({ ref }) => ref), refs = [...offers.keys()].map((id) => `${SHARED_PROVIDER}/${id}`);
    // 有自己的服务商和模型的不替他加；不让用自己的 Key 的，那些都不算，照样加
    if (!refs.length || (!mine.length && ownKeysOf(runtime.home) && (roster.length || settings.providers.length))) return;
    const ready = refs.some((ref) => mine.includes(ref)), added = refs.filter((ref) => !mine.includes(ref) && !(ready && sharedSeen.includes(ref)));
    const more = { roster: [...roster, ...added.map((ref) => ({ ref, note: "" }))], sharedSeen: [...new Set([...sharedSeen, ...refs])] };
    if (ready) {
      if (more.sharedSeen.length > sharedSeen.length) runtime.settings.patch(revision, { models: more });
      return;
    }
    const wanted = this.options.sharing.defaults(), given = (use: keyof SharedDefaults) => { const id = wanted[use]; return id && offers.has(id) ? `${SHARED_PROVIDER}/${id}` : undefined; };
    const follow = (pick: ModelPick, use: "conversation" | "work"): ModelPick => (!pick.ref || isShared(pick.ref) ? { ...pick, ref: given(use) ?? refs[0]! } : pick);
    // 辅助、动态、整理没单独选过的，指定了就用指定的，没定就跟着对话或任务走
    const quiet = Object.fromEntries(BACKGROUND_MODEL_CATEGORIES.flatMap((use) => { const ref = given(use), now = background?.[use]; return ref && (!now?.ref || isShared(now.ref)) ? [[use, { ...now, ref }]] : []; })) as BackgroundModelSettings;
    runtime.settings.patch(revision, { models: { ...more, conversation: follow(conversation, "conversation"), work: follow(work, "work"), background: quiet } });
  }

  private provider(userId: string, home: string, offers: Map<string, Offer>): Provider {
    const send = (kind: "stream" | "streamSimple") => (model: Model<Api>, context: Context, options?: object) => this.send(kind, userId, home, model, context, options);
    return createProvider({
      id: SHARED_PROVIDER,
      name: t("共用模型"),
      auth: { apiKey: { name: "Hob", resolve: async () => ({ auth: { apiKey: PLACEHOLDER_KEY }, source: "Hob" }) } },
      models: [...offers].map(([id, { model }]) => ({ ...model, id, provider: SHARED_PROVIDER, baseUrl: "", headers: undefined })),
      api: { stream: send("stream"), streamSimple: send("streamSimple") } as Parameters<typeof createProvider>[0]["api"],
    });
  }

  private send(kind: "stream" | "streamSimple", userId: string, home: string, model: Model<Api>, context: Context, options: { signal?: AbortSignal } = {}) {
    const { owner, sharing } = this.options;
    return lazyStream(model, async () => {
      // 回答到一半时被撤掉的：后面几次用现在的第一个接着做完
      const offers = await this.offers(home), offer = offers.get(model.id) ?? [...offers.values()][0];
      if (!offer) throw plainError(noModelNote(home));
      const engine = await owner().pi.runtime();
      // 用的人那边的 Key、地址和请求头都不带过去，由主人那边自己填
      const { apiKey: _key, fetch: _fetch, headers: _headers, env: _env, ...rest } = options as Record<string, unknown>;
      const ask = (ref: string, extra?: AbortSignal) => {
        const upstream = usable(engine, ref);
        if (!upstream) return undefined;
        const signal = extra && options.signal ? AbortSignal.any([extra, options.signal]) : extra ?? options.signal;
        return { model: upstream, events: runInUserContext(owner().context, () => (engine[kind] as ModelRuntime["streamSimple"])(upstream, inward(context), { ...rest, signal })) };
      };
      const events = sharing.relay ? sharing.relay({ userId, home, model: offer.shared, context, signal: options.signal, ask }) : ask(offer.shared.ref)!.events;
      return this.shown(offer.shared.id, model.contextWindow, events);
    }, undefined, options.signal);
  }

  /** 换成用的人看得到的样子：服务商换成共用模型的名字，真正是谁回的记在 responseModel 里，上游的报错换成一句给他看的。 */
  private async *shown(id: string, contextWindow: number, events: AsyncIterable<AssistantMessageEvent>): AsyncIterable<AssistantMessageEvent> {
    const outward = (message: AssistantMessage): AssistantMessage => (message.provider === SHARED_PROVIDER ? message : { ...message, provider: SHARED_PROVIDER, model: id, responseModel: `${message.provider}/${message.model}` });
    for await (const event of events) {
      if (event.type === "done") yield { ...event, message: outward(event.message) };
      else if (event.type !== "error") yield { ...event, partial: outward(event.partial) };
      // Hob 自己写给用户看的那句照原样
      else if (event.reason !== "error" || isPlainError(event.error.errorMessage)) yield { ...event, error: outward(event.error) };
      else {
        // 接了 relay 的，原话由它自己处理
        if (!this.options.sharing.relay) logUpstream(`模型 ${event.error.provider}/${event.error.model}`, event.error.errorMessage ?? "");
        yield { ...event, error: { ...outward(event.error), errorMessage: outwardError(event.error, contextWindow) } };
      }
    }
  }
}

/** 上游的原话里有服务商、地址、组织这些，不给用的人。给用的人的是写好的一句，不带模型名和状态码；引擎还认得出该不该重试、要不要压缩。 */
function outwardError(message: AssistantMessage, contextWindow: number): string {
  if (isContextOverflow(message, contextWindow)) return CONTEXT_OVERFLOW_ERROR;
  if (isRetryableAssistantError(message)) return plainError(t("模型服务暂时没有响应，请稍后重试。"), "503").message;
  return plainError(t("共用模型出错，请更换其他模型后重试。如仍无法使用，请联系{admin}。", { admin: admin() })).message;
}

/** 以前用共用模型回的那些话，换回当时真正的服务商和模型：对不上的话，思考内容和缓存都接不上；中间换过上游的，引擎也才知道那段思考内容不能带过去。 */
function inward(context: Context): Context {
  return {
    ...context,
    messages: context.messages.map((message) => {
      if (message.role !== "assistant" || message.provider !== SHARED_PROVIDER || !message.responseModel) return message;
      const { responseModel: ref, ...rest } = message, slash = ref.indexOf("/");
      return { ...rest, provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
    }),
  };
}
