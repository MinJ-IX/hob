// 共用搜索：主人在自己的「设置 → 联网搜索」里配好，打开以后别人就能用主人的：自己一家都没启用、或者启用的都失败时用它。
//
// 每次搜索都在主人的服务里发出去，别人那边只拿到结果，看不到是哪一家、地址和 Key。
import { t } from "../../../shared/i18n.ts";
import { provided } from "../../../shared/service.ts";
import { admin } from "../quota.ts";
import type { HobRuntime } from "../runtime.ts";
import { shareSearch, WebSearch, type SearchResult } from "../search.ts";
import { runInUserContext } from "../user-context.ts";
import { logUpstream, runShared, type Sharing } from "./sharing.ts";

export class SharedSearch {
  constructor(private readonly options: { owner: () => HobRuntime; sharing: Sharing }) {}

  /** 主人启用了哪几家，按他排的顺序。 */
  providers(): string[] {
    return this.options.owner().settings.settings.search.filter((provider) => provider.enabled).map(({ name }) => name);
  }

  /** 开着，主人那边也有能用的。 */
  open(home?: string): boolean { return this.options.sharing.on("search", home) && this.providers().length > 0; }

  /** 登记到这个人的服务里；开没开、主人配没配、他有没有份，用到时才看。 */
  attach(userId: string, home: string): void {
    const { sharing } = this.options;
    shareSearch(home, {
      available: () => this.open(home),
      ...(sharing.searchesToday ? { today: () => sharing.searchesToday!(userId, home) } : {}),
      search: (query, depth, max) => this.search(userId, home, query, depth, max),
    });
  }

  private async search(userId: string, home: string, query: string, depth: "fast" | "deep", max: number): Promise<SearchResult> {
    const owner = this.options.owner(), { settings } = owner;
    const found = await runShared(this.options.sharing, "search", userId, home,
      () => runInUserContext(owner.context, () => new WebSearch(owner.home, () => settings.settings.search, undefined, {}, () => settings.settings.providers, () => settings.settings.general).search(query, depth, max)),
      () => new Error(t("联网搜索服务暂无响应，请稍后再试。如仍无法使用，请联系{admin}。", { admin: admin() })));
    if (found.errors.length) logUpstream("search", found.errors.map((item) => `${item.provider}: ${item.error}`).join("；"));
    return { providers: [provided()], errors: [], results: found.results.map(({ title, url, snippet }) => ({ title, url, snippet })) };
  }
}
