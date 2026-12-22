// 浏览器模型（Jev）：TypeSafe SystemOne 兼容的决策接口 + 模型开关 + TYPE_TEXT 文本小模型配置。
// 关闭（默认）时完全沿用原来的主模型流程；开启后云桌面网页操作先走 Jev 第一层小循环，受阻再交回主模型。
export interface JevSettings {
  enabled: boolean;
  /** SystemOne 兼容端点。填网关根地址时自动补 /v1/systemone；也可直接填 /v1beta/decisions 或 /v1/decisions。 */
  endpointUrl: string;
  model: string;
  /** TYPE_TEXT 用的 OpenAI 兼容文本模型端点；和 textModel 都留空时复用「后台功能 → 辅助」或对话模型。 */
  textEndpointUrl: string;
  textModel: string;
}

export interface JevSettingsView {
  revision: number;
  settings: JevSettings;
  keyConfigured: boolean;
  textKeyConfigured: boolean;
}

export interface JevSettingsSaved {
  revision: number;
  settings: JevSettings;
  keyConfigured: boolean;
  textKeyConfigured: boolean;
}

export const JEV_DEFAULT_ENDPOINT_URL = "https://tool.startway.cc.cd/v1/systemone";
export const JEV_DEFAULT_MODEL = "gemini-decision-1";

export function defaultJevSettings(): JevSettings {
  return {
    enabled: false,
    endpointUrl: JEV_DEFAULT_ENDPOINT_URL,
    model: JEV_DEFAULT_MODEL,
    textEndpointUrl: "",
    textModel: "",
  };
}

function cleanEndpoint(value: unknown, fallback: string, label: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new Error(`${label} 格式无效。`);
  const text = value.trim();
  if (!text) return fallback;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} 无效：请填写 http:// 或 https:// 开头的地址。`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} 无效：只支持 http:// 或 https:// 地址。`);
  }
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/$/, "");
}

export function normalizeJevSettings(raw: unknown, base: JevSettings = defaultJevSettings()): JevSettings {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Partial<JevSettings> : {};
  const endpointUrl = cleanEndpoint(input.endpointUrl, base.endpointUrl || JEV_DEFAULT_ENDPOINT_URL, "端点 URL");
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 120) : base.model || JEV_DEFAULT_MODEL;
  const rawTextEndpoint = input.textEndpointUrl === undefined ? base.textEndpointUrl : input.textEndpointUrl;
  const textEndpointUrl = cleanEndpoint(rawTextEndpoint, "", "文本模型端点 URL");
  const rawTextModel = input.textModel === undefined ? base.textModel : input.textModel;
  const textModel = typeof rawTextModel === "string" ? rawTextModel.trim().slice(0, 120) : "";
  // 文本模型端点与模型名要成对配置；只填一个或都留空都视为复用现有模型槽。
  const useCustomText = Boolean(textEndpointUrl && textModel);
  return {
    enabled: input.enabled === undefined ? base.enabled === true : input.enabled === true,
    endpointUrl,
    model,
    textEndpointUrl: useCustomText ? textEndpointUrl : "",
    textModel: useCustomText ? textModel : "",
  };
}

/** 真正的 SystemOne 端点：网关根地址补 /v1/systemone，已带路径的原样使用。 */
export function jevDecisionEndpoint(endpointUrl: string): string {
  const text = endpointUrl.trim().replace(/\/+$/, "");
  try {
    const url = new URL(text);
    if (!url.pathname || url.pathname === "/") return `${url.origin}/v1/systemone`;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return text;
  }
}

/** OpenAI 兼容文本端点：根地址补 /v1/chat/completions，已带路径的补 /chat/completions，已带 /chat/completions 的原样使用。 */
export function jevTextEndpoint(endpointUrl: string): string {
  const text = endpointUrl.trim().replace(/\/+$/, "");
  try {
    const url = new URL(text);
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/chat/completions")) return url.toString().replace(/\/+$/, "");
    if (!path) return `${url.origin}/v1/chat/completions`;
    return `${url.origin}${path}/chat/completions`;
  } catch {
    return text;
  }
}
