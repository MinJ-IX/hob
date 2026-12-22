// 交给主模型的 Jev 浏览器工具：只作为运行期现役桌面工具的一道薄封装，复用当前 DesktopToolSession 与当前页面/登录态。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { DesktopToolSession } from "../desktop-tools.ts";
import type { HobRuntime } from "../runtime.ts";
import { jevDecisionEndpoint } from "../../../shared/jev.ts";
import { jevKey, jevSettings, jevTextKey } from "./config.ts";
import { formatJevResult, JEV_DEFAULT_MAX_STEPS, JEV_MAX_MAX_STEPS, runJevLoop } from "./loop.ts";

export const JEV_BROWSER_TOOL_NAME = "jev_browser";

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

export function jevBrowserTool(runtime: HobRuntime, assistantId: string, desktop: DesktopToolSession): ToolDefinition<any, any> {
  return {
    name: JEV_BROWSER_TOOL_NAME,
    label: "Jev 浏览器",
    description: "把当前云桌面浏览器里一个具体、可验证的目标交给 Jev 第一层小模型执行：它在当前页面反复观察、选择操作并执行，直到完成、受阻或步数用完（默认 60 步，最多 120 步）。完成时会返回做过的步骤，你要核对页面后再给最终答复；受阻、出错或步数用完时会返回已执行步骤和当前页面，你接着用 playwright-cli 或其他现有浏览器工具完成，不要从头重来。登录、付款、发消息等需要用户确认或涉及账号密码的事不要交给它。",
    parameters: Type.Object({
      goal: Type.String({ description: "要 Jev 在当前页面完成的明确目标，例如「在搜索框输入…并打开第一条结果」" }),
      max_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: JEV_MAX_MAX_STEPS, description: `最多执行多少步，默认 ${JEV_DEFAULT_MAX_STEPS}` })),
    }),
    execute: async (_id: string, params: any, signal?: AbortSignal) => {
      const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
      if (!goal) return fail("goal 不能为空：写清要在当前浏览器页面完成什么目标。");
      const settings = jevSettings(runtime.home);
      if (!settings.enabled) return fail("浏览器模型（Jev）已关闭，请按原来的方式用 playwright-cli 操作浏览器。");
      const apiKey = jevKey(runtime.home);
      if (!apiKey) return fail("浏览器模型（Jev）还没有配置 API Key：请在「设置 → 模型 → 浏览器模型（Jev）」填写。");
      const maxSteps = typeof params?.max_steps === "number" && Number.isFinite(params.max_steps)
        ? Math.max(1, Math.min(JEV_MAX_MAX_STEPS, Math.trunc(params.max_steps)))
        : JEV_DEFAULT_MAX_STEPS;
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
      try {
        const result = await desktop.withCurrentPage(async (page) => runJevLoop({
          runtime,
          assistantId,
          page,
          decision: {
            endpointUrl: jevDecisionEndpoint(settings.endpointUrl),
            apiKey,
            model: settings.model,
          },
          textConfig,
          goal,
          maxSteps,
          signal,
        }));
        return ok(formatJevResult(result));
      } catch (error) {
        return fail(`Jev 浏览器执行失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
