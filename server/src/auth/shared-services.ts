// 共用的图像生成和语义检索：主人在自己的设置里配好，打开以后没有自己配的人就用主人的。和共用搜索（shared-search.ts）一个做法：
// 请求在主人那边发出去，别人看不到是哪一家、地址和 Key。
import { createHash } from "node:crypto";
import { t } from "../../../shared/i18n.ts";
import type { SharedWay } from "../../../shared/accounts.ts";
import { embed, embeddingKey, embeddingModel, shareEmbedding } from "../embedding.ts";
import { imageKey, ImageServiceError, shareImage } from "../image.ts";
import { admin } from "../quota.ts";
import type { HobRuntime } from "../runtime.ts";
import { runInUserContext } from "../user-context.ts";
import { runShared, type Sharing } from "./sharing.ts";

export type SharedService = Exclude<SharedWay, "search">;

export class SharedServices {
  constructor(private readonly options: { owner: () => HobRuntime; sharing: Sharing }) {}

  /** 主人配好的那份；没配好就没有。 */
  config(what: SharedService): { baseUrl: string; model: string; size?: string } | undefined {
    const { home, settings: { settings } } = this.options.owner(), config = what === "image" ? settings.image : settings.knowledge?.embedding;
    if (config?.source !== "openai" || !(what === "image" ? imageKey(home) : embeddingKey(home))) return undefined;
    const { source: _, ...rest } = config;
    return rest;
  }

  /** 开着，主人那边也配好了。 */
  open(what: SharedService, home?: string): boolean { return this.options.sharing.on(what, home) && Boolean(this.config(what)); }

  /** 登记到这个人名下；开没开、主人配没配、他有没有份，用到时才看。 */
  attach(userId: string, home: string): void {
    const { sharing } = this.options;
    shareImage(home, {
      available: () => this.open("image", home),
      use: (draw) => {
        const owner = this.options.owner(), config = this.config("image")!;
        return runShared(sharing, "image", userId, home,
          () => draw({ config: { source: "openai", ...config }, apiKey: imageKey(owner.home), fetchImpl: (input, init) => runInUserContext(owner.context, () => fetch(input, init)) }),
          (error) => {
            if (!(error instanceof ImageServiceError)) return error;
            // 提示词、尺寸不合要求的，原因要说给他听，他才知道怎么改
            if ((error.status === 400 || error.status === 422) && error.detail) return new Error(t("图像服务未接受此次请求：{reason}", { reason: error.detail }));
            return new Error(t("图像生成服务暂无响应，请稍后再试。如仍无法使用，请联系{admin}。", { admin: admin() }));
          });
      },
    });
    shareEmbedding(home, {
      settings: () => {
        const config = this.open("embedding", home) ? this.config("embedding") : undefined;
        // 换了模型，别人的索引要重建；名字和地址不给他看，只给一个对得上的记号
        return config && { source: "given", model: createHash("sha256").update(embeddingModel({ source: "openai", ...config })).digest("hex").slice(0, 16) };
      },
      embed: (input) => {
        const owner = this.options.owner(), config = this.config("embedding")!;
        return runShared(sharing, "embedding", userId, home,
          () => runInUserContext(owner.context, () => embed({ source: "openai", ...config }, embeddingKey(owner.home), input)),
          () => new Error(t("语义检索服务暂无响应，请稍后再试。如仍无法使用，请联系{admin}。", { admin: admin() })));
      },
    });
  }
}
