// 给大家用什么。这里的一份跟着主人的设置走：他配好的模型和服务，挑出来的给别人用；接别的实现时换掉的是 Sharing。
import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import type { SharedDefaults, SharedModel, SharedWay } from "../../../shared/accounts.ts";
import type { MultiUserConfig } from "../config.ts";
import type { HobRuntime } from "../runtime.ts";
import type { ShareableModel } from "./shared-models.ts";

/** ask 用主人的服务问一家，原样回；这家现在没有了就是 undefined。它给出来的再换成用的人看得到的样子（服务商的名字、报错的原话） */
export type Relay = (call: {
  userId: string; home: string; model: SharedModel; context: Context; signal?: AbortSignal;
  ask: (ref: string, signal?: AbortSignal) => { model: Model<Api>; events: AssistantMessageEventStream } | undefined;
}) => AsyncIterable<AssistantMessageEvent>;

export interface Sharing {
  /** 给这个人用哪些模型，排第一的是默认的 */
  models: (home: string) => SharedModel[];
  /** 新来的人先选着哪几个 */
  defaults: () => SharedDefaults;
  /** 这一样给不给用；写了 home 是问这个人 */
  on: (what: SharedWay, home?: string) => boolean;
  /** 共用模型放进他的服务以后叫一次 */
  attached?: (userId: string, runtime: HobRuntime, models: SharedModel[]) => void;
  /** 包在每次请求模型的外面；不写就是直接问 */
  relay?: Relay;
  /** 包在每次联网搜索、图像生成、语义检索的外面；不写就没有这一层。work 抛的是原话 */
  run?: <T>(what: SharedWay, userId: string, home: string, work: () => Promise<T>) => Promise<T>;
  /** 这个人今天用了几次别人提供的联网搜索，一天最多几次；不写就是不数 */
  searchesToday?: (userId: string, home: string) => Promise<{ used: number; perDay?: number }>;
}

/** 主人的这几样给不给大家用，存在 config.json 的哪一项 */
export const WAYS = { search: "sharedSearch", image: "sharedImage", embedding: "sharedEmbedding" } as const;

/** 上游的原话写进服务端日志，给主人查；像 Key 的长串（12 位以上带数字的，或 20 位以上的）先抹掉。 */
export function logUpstream(what: string, error: unknown): void {
  const said = error instanceof Error ? error.message : String(error);
  console.error(`共用的 ${what} 出错：${said.replace(/(?=[\w-]*\d)[\w-]{12,}|[\w-]{20,}/g, "***").slice(0, 200)}`);
}

/** 做一次共用的服务：work 抛的原话记进日志、换成 hide 给的那句；run 自己抛的照原样。 */
export async function runShared<T>(sharing: Sharing, what: SharedWay, userId: string, home: string, work: () => Promise<T>, hide: (error: unknown) => unknown): Promise<T> {
  let failed: { error: unknown } | undefined;
  const tried = async () => {
    try { return await work(); }
    catch (error) { failed = { error }; logUpstream(what, error); throw error; }
  };
  try { return await (sharing.run ? sharing.run(what, userId, home, tried) : tried()); }
  catch (error) { throw failed && failed.error === error ? hide(error) : error; }
}

/** 给别人看的编号，不带主人的服务商。前缀免得和他自己填 Key 的同名模型在用量里混成一行。 */
export const sharedIdOf = (ref: string): string => `shared/${ref.slice(ref.indexOf("/") + 1)}`;

/** 主人挑的这几个写成给大家用的单子：now 里有的编号留着，两家有同名模型的后一个加个数字；主人那边没有、原来也没共用的跳过。 */
function listOf(refs: string[], now: SharedModel[], shareable: ShareableModel[]): SharedModel[] {
  const can = new Set(shareable.map(({ ref }) => ref)), kept = new Map(now.map((item) => [item.ref, item]));
  const taken = new Set(refs.flatMap((ref) => kept.get(ref)?.id ?? []));
  return refs.flatMap((ref) => {
    const old = kept.get(ref);
    if (old) return [old];
    if (!can.has(ref)) return [];
    let id = sharedIdOf(ref);
    for (let n = 2; taken.has(id); n += 1) id = `${sharedIdOf(ref)}-${n}`;
    taken.add(id);
    return [{ id, ref }];
  });
}

export interface OwnerSharing extends Sharing {
  /** 照主人现在的设置重算单子，变了就换给大家 */
  relist: () => Promise<void>;
  /** 主人挑了这几个；有不能给大家用的返回 false，什么都不改 */
  choose: (refs: string[]) => Promise<boolean>;
}

/** 给大家用的模型跟着主人的设置走：没挑过就是他自己对话和任务用的那两个，挑过就是挑的那些。 */
export function ownerSharing(options: { owner: () => HobRuntime; config: () => MultiUserConfig; save: (patch: Partial<MultiUserConfig>) => void; shareable: () => Promise<ShareableModel[]>; changed: () => Promise<void> }): OwnerSharing {
  const { owner, config, save, shareable, changed } = options;
  let opened: SharedModel[] = [], listing = Promise.resolve();
  return {
    models: () => opened,
    // 跟主人现在选的一样，他选的没给大家用就不写，用第一个
    defaults: () => {
      const { conversation, work, background } = owner().settings.settings.models;
      return Object.fromEntries(Object.entries({ ...background, conversation, work }).flatMap(([use, pick]) => { const found = opened.find(({ ref }) => ref === pick?.ref); return found ? [[use, found.id]] : []; }));
    },
    on: (what) => config()[WAYS[what]] ?? true,
    // 一次没做成不要紧，主人下次改设置、每十分钟都会再来
    relist: () => listing = listing.then(async () => {
      const { conversation, work } = owner().settings.settings.models, picked = config().sharedModels;
      const next = listOf(picked?.map(({ ref }) => ref) ?? [...new Set([conversation.ref, work.ref])], picked ?? opened, await shareable());
      if (JSON.stringify(next) === JSON.stringify(opened)) return;
      opened = next;
      await changed();
    }).catch((error: unknown) => console.error("没能更新给其他用户使用的模型：", error)),
    choose: async (refs) => {
      const list = listOf(refs, opened, await shareable());
      if (list.length !== refs.length) return false;
      save({ sharedModels: list });
      opened = list;
      await changed();
      return true;
    },
  };
}
