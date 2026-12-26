/** 服务商没给、用户也没填时，一个模型按多大算。 */
export const DEFAULT_CONTEXT = 128_000;
export const DEFAULT_MAX_TOKENS = 8_192;

/**
 * 新加的模型「单次最多输出」从多少开始；known 是 models.dev 上写的上限。会推理的模型，想的内容也算在里面，8K 常常想到一半就断。
 * 封顶 64000：有的服务商收不了标称的上限。返回 undefined 就是不填，按默认值算。
 */
export function startMaxTokens(reasoning: boolean | undefined, known: number | undefined): number | undefined {
  return known ? Math.min(known, 64_000) : reasoning ? 32_000 : undefined;
}
