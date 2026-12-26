// 「在做什么、做了多久」写成给人看的字，网页和聊天软件共用。
import { commandSummary } from "./command.ts";
import { t, type Locale } from "./i18n.ts";
import type { ActivityLine, Item, Job } from "./types.ts";

/** 已经用掉的时间："12 秒" / "1 分 20 秒" / "2 小时 5 分钟"。 */
export function fmtDuration(ms: number, locale?: Locale): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t("{n} 秒", { n: seconds }, locale);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? t("{minutes} 分 {seconds} 秒", { minutes, seconds: rest }, locale) : t("{n} 分钟", { n: minutes }, locale);
  }
  return t("{hours} 小时 {minutes} 分钟", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }, locale);
}

function verbLabel(verb: string): string {
  const labels: Record<string, string> = { 读: t("读取"), 跑: t("运行"), 改: t("修改"), 写: t("写入"), 搜: t("搜索") };
  return labels[verb] ?? verb;
}

/** 活动行的动词和正文；命令去掉 cd/timeout/ssh 外壳。 */
export function activityParts(line: ActivityLine): [string, string] {
  return [verbLabel(line.verb), line.verb === "跑" ? commandSummary(line.text) : line.text];
}

/** 排着队的任务在等前面的谁：写等谁，多个写等几个。不在等就没有。 */
export function waitingText({ status, after }: Pick<Job, "status" | "after">, titleOf: (jobId: string) => string | undefined): string | undefined {
  if (status !== "queued" || !after?.length) return undefined;
  if (after.length > 1) return t("等 {n} 个任务", { n: after.length });
  const title = titleOf(after[0]!);
  return title ? t("等「{title}」", { title }) : t("等前面的任务");
}

/** 灰色提示行要不要给用户看：记忆写入、技能沉淀和改版这类记录只给模型和设置页。 */
export const noteShown = (item: Extract<Item, { kind: "note" }>): boolean => item.icon !== "memory" && !(item.icon === "skill" && item.path);
