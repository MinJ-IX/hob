// Jev 浏览器工具的执行逻辑：由 DesktopToolSession.tools() 通过 make() 注册，
// 这样能复用当前会话的屏幕占用、verifyCurrent、接管校验、输出脱敏和活动事件。
import { Type } from "typebox";
import type { DesktopToolSession } from "../desktop-tools.ts";
import type { HobRuntime } from "../runtime.ts";
import type { Assistant } from "../../../shared/types.ts";
import { jevDecisionEndpoint } from "../../../shared/jev.ts";
import { jevKey, jevSettings, jevTextKey } from "./config.ts";
import { formatJevResult, JEV_DEFAULT_MAX_STEPS, JEV_DEFAULT_TIMEOUT_SEC, JEV_MAX_MAX_STEPS, runJevLoop } from "./loop.ts";

export const JEV_BROWSER_TOOL_NAME = "jev_browser";
export const JEV_BROWSER_DESCRIPTION = "把当前云桌面浏览器里一个具体、可验证的目标交给 Jev 第一层小模型执行：它在当前页面反复观察、选择操作并执行，直到完成、受阻或预算用完（默认 60 步，最多 120 步，默认总时长 180 秒）。完成时会返回做过的步骤和页面证据，你要核对页面后再给最终答复；受阻、出错或预算用完时会返回已执行步骤、当前页面和诊断，你接着用 playwright-cli 或其他现有浏览器工具完成，不要从头重来。登录、付款、发消息等需要用户确认或涉及账号密码的事不要交给它。";
export const JEV_TIMEOUT_MIN_SEC = 10;
export const JEV_TIMEOUT_MAX_SEC = 900;

/** 校验并钳制 timeout_sec：缺省用默认值；非数字直接报错；越界钳到 10–900 秒。 */
export function resolveJevTimeoutSec(value: unknown): number {
  if (value === undefined || value === null) return JEV_DEFAULT_TIMEOUT_SEC;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeout_sec 必须是 10–900 之间的数字（秒）。");
  }
  return Math.max(JEV_TIMEOUT_MIN_SEC, Math.min(JEV_TIMEOUT_MAX_SEC, Math.trunc(value)));
}

export const JEV_BROWSER_PARAMETERS = Type.Object({
  goal: Type.String({ description: "要 Jev 在当前页面完成的明确目标，例如「在搜索框输入…并打开第一条结果」" }),
  max_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: JEV_MAX_MAX_STEPS, description: `最多执行多少步，默认 ${JEV_DEFAULT_MAX_STEPS}` })),
  timeout_sec: Type.Optional(Type.Integer({ minimum: JEV_TIMEOUT_MIN_SEC, maximum: JEV_TIMEOUT_MAX_SEC, description: `总时长上限（秒，${JEV_TIMEOUT_MIN_SEC}–${JEV_TIMEOUT_MAX_SEC}），默认 ${JEV_DEFAULT_TIMEOUT_SEC}` })),
});

export async function runJevBrowser(
  runtime: HobRuntime,
  assistantId: string,
  desktop: DesktopToolSession,
  params: any,
  signal?: AbortSignal,
  assistant?: Assistant,
  verifyCurrent?: () => void,
): Promise<string> {
  const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
  if (!goal) throw new Error("goal 不能为空：写清要在当前浏览器页面完成什么目标。");
  const settings = jevSettings(runtime.home);
  if (!settings.enabled) throw new Error("浏览器模型（Jev）已关闭，请按原来的方式用 playwright-cli 操作浏览器。");
  const apiKey = jevKey(runtime.home);
  if (!apiKey) throw new Error("浏览器模型（Jev）还没有配置 API Key：请在「设置 → 模型 → 浏览器模型（Jev）」填写。");
  const maxSteps = typeof params?.max_steps === "number" && Number.isFinite(params.max_steps)
    ? Math.max(1, Math.min(JEV_MAX_MAX_STEPS, Math.trunc(params.max_steps)))
    : JEV_DEFAULT_MAX_STEPS;
  const timeoutSec = resolveJevTimeoutSec(params?.timeout_sec);
  // 文本模型没单独存 Key 时，只允许同源端点复用决策模型的 Key，避免把 Key 发给别的域名。
  const sameOrigin = (a: string, b: string) => {
    try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
  };
  const textConfig = settings.textEndpointUrl && settings.textModel
    ? {
        endpointUrl: settings.textEndpointUrl,
        model: settings.textModel,
        apiKey: jevTextKey(runtime.home) || (sameOrigin(settings.textEndpointUrl, settings.endpointUrl) ? apiKey : ""),
      }
    : undefined;
  verifyCurrent?.();
  const result = await desktop.withCurrentPage(async (page) => runJevLoop({
    runtime,
    assistantId,
    assistant,
    verifyCurrent,
    page,
    decision: {
      endpointUrl: jevDecisionEndpoint(settings.endpointUrl),
      apiKey,
      model: settings.model,
    },
    textConfig,
    goal,
    maxSteps,
    timeoutSec,
    signal,
  }));
  return formatJevResult(result);
}
