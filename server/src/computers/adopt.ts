// 绑定在 Hob 这边、这边却没有的项目文件夹，改绑到用户的电脑上。
// 把 Hob 从自己的电脑搬到服务器以后就是这样：项目还在原来那台电脑上，接上它，路径一个字不用改。
import { existsSync } from "node:fs";
import { t } from "../../../shared/i18n.ts";
import { computerPlace, slashPath } from "../../../shared/computers.ts";
import type { HobRuntime } from "../runtime.ts";
import { localCwd } from "../workspace.ts";
import { ComputerError } from "./manager.ts";

const gone = ({ cwd }: { cwd?: string }): boolean => Boolean(localCwd(cwd) && !existsSync(cwd!));
const bindings = ({ store }: HobRuntime) => {
  const assistants = store.assistants();
  return { assistants: assistants.filter(gone), topics: assistants.flatMap(({ id }) => store.assistantTopics(id)).filter(gone), groups: store.groups().filter(gone) };
};

/** 绑定着、Hob 这边没有的文件夹有几个 */
export const missingFolders = (runtime: HobRuntime): number => new Set(Object.values(bindings(runtime)).flat().map(({ cwd }) => cwd)).size;

/** 在这台电脑上找得到的改成绑定到它，以前在那里做的任务也跟着改，接着做时回到原来的文件夹。 */
export async function adoptFolders(runtime: HobRuntime, id: string): Promise<{ moved: number; left: number }> {
  const { store, computers } = runtime, link = computers.hub.link(id);
  if (!link) throw new ComputerError(t("电脑 {id} 当前离线，请在恢复连接后重试。", { id }));
  const { assistants, topics, groups } = bindings(runtime), jobs = store.jobs().filter((job) => gone(job) && !job.cwd!.startsWith(`${runtime.home}/`));
  const bound = new Set([...assistants, ...topics, ...groups].map(({ cwd }) => cwd!)), found = new Set<string>();
  for (const path of new Set([...bound, ...jobs.map(({ cwd }) => cwd!)])) if ((await link.stat(slashPath(path))).kind === "dir") found.add(path);
  const here = <T extends { cwd?: string }>(items: T[]): T[] => items.filter(({ cwd }) => found.has(cwd!)).map((item) => ({ ...item, cwd: computerPlace(id, item.cwd!) }));
  for (const assistant of here(assistants)) { computers.allow(assistant.cwd, assistant.id); store.saveAssistant(assistant); }
  for (const topic of here(topics)) { computers.allow(topic.cwd, topic.assistantId); store.saveAssistantTopic(topic); }
  for (const group of here(groups)) store.saveGroup(group);
  for (const job of here(jobs)) store.saveJob(job);
  // 开着的会话还按没有的文件夹开着
  if (found.size) computers.onToolsChanged?.();
  const moved = [...bound].filter((path) => found.has(path)).length;
  return { moved, left: bound.size - moved };
}
