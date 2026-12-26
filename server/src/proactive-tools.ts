import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";

const CONTACT = new Set(["ask_user", "send_file", "request_secret", "request_app_secrets", "install_market_app", "connect_computer", "connect_channel", "login", "fill_new_password", "save_2fa_secret", "add_passkey"]);
const TASK_WORK = new Set(["bash", "browser", "run-code", "report"]);

export function proactiveContactReason(runtime: HobRuntime, assistantId: string, place?: Place, jobId?: string): string | undefined {
  const active = jobId ? runtime.store.job(jobId)?.origin === "proactive" : runtime.router.turnOrigin(assistantId, place).proactive;
  if (active && !runtime.proactive.canSpeak()) return "今天主动联系额度已用完；本轮不再出卡或发送文件，保留准备结果，等用户发起或后续有额度时再联系。";
}

/** One shared boundary for direct calls and the script tool bridge: quota, job lifecycle and relay scope. */
export function proactiveToolGate(runtime: HobRuntime, assistantId: string, place: Place | undefined, jobId: string | undefined, name: string): string | undefined {
  const active = jobId ? runtime.store.job(jobId)?.origin === "proactive" : runtime.router.turnOrigin(assistantId, place).proactive;
  if (!active) return;
  const contactReason = proactiveContactReason(runtime, assistantId, place, jobId);
  if (contactReason && CONTACT.has(name)) return contactReason;
  // 脚本含义无法可靠静态分类；任务约束其生命周期，提示词按实际后果判断。
  if (TASK_WORK.has(name)) return jobId ? undefined : "这轮主动做的工作请用 start_job 开始；任务会负责计数、限时，并把结果交到动态。";
  // Relay would lose the source or escape the single-job budget, so keep work in this job.
  if (["message_assistant", "message_group", "open_topic", "reply_job", "review_job"].includes(name)) return "主动做的工作用 start_job 开始并留在本次任务内；把需要的资料交给新任务，新的转交、续做和定时请等用户发起。";
}

export function guardProactiveTools(runtime: HobRuntime, assistantId: string, place: Place | undefined, jobId: string | undefined, tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => ({ ...tool, execute: async (id, args, signal, ...rest) => {
    const reason = proactiveToolGate(runtime, assistantId, place, jobId, tool.name);
    if (reason) return { content: [{ type: "text", text: reason }], details: undefined, isError: true };
    return tool.execute(id, args, signal, ...rest);
  } }));
}
