// 哪些文件的内容住在数据库里。迁移、导出、备份、恢复都照这一张表。
//
// 没列在这里的继续是文件：上传和生成的文件、工作目录、技能、插件和应用的代码、知识库正文和索引、
// 头像图片、缓存、引擎目录，以及打开数据库之前就要读的 system/config.json 和 layout.json。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isOsMetadataFile, listFiles, listSubdirs } from "./fs-scan.ts";

const ASSISTANT = [
  "profile.json", "rules.json", "state.json", "todos.json", "apps.json", "approvals.json", "cards.json", "routines.json",
  "drafts.json", "delegations.json", "worklog.jsonl", "router.jsonl",
];
const ASSISTANT_TOPIC = ["topic.json", "state.json", "rule-overrides.json", "todos.json", "router.jsonl"];
const GROUP = ["group.json", "rules.json", "rule-overrides.json", "state.json", "todos.json", "cards.json", "routines.json", "timeline.jsonl"];

/** 目录里的 * 代表任意一层目录，文件名里的 *.json、*.jsonl 代表这个目录下所有这种文件。 */
const DATA_FILES: { dir: string; names: string[] }[] = [
  { dir: "", names: ["rules.json"] },
  {
    dir: "system",
    names: [
      "settings.json", "secrets.json", "passwords.json", "push.json", "stars.json", "seeded.json", "plugins.json", "provider-plugins.json", "plugin-sources.json",
      "desktop-screens.json", "login-auto.json", "webhooks.json", "proactive.json", "suggestions.json", "home-suggestions.json",
      "interrupted-turns.json", "backup-state.json", "computers.json", "channels.json", "channel-map.json", "channel-posts.json", "background-usage.jsonl",
    ],
  },
  { dir: "knowledge", names: ["entries.json", "collections.json"] },
  { dir: "feed", names: ["posts.jsonl", "candidates.jsonl", "state.json", "watch.json"] },
  ...["assistants/*", "archive/assistants/*"].flatMap((dir) => [
    { dir, names: ASSISTANT },
    { dir: `${dir}/topics/*`, names: ASSISTANT_TOPIC },
    { dir: `${dir}/jobs/*`, names: ["job.json", "worker.jsonl"] },
    { dir: `${dir}/jobs/*/sediment`, names: ["*.jsonl"] },
    { dir: `${dir}/feed`, names: ["*.jsonl"] },
    { dir: `${dir}/app-stats`, names: ["*.json"] },
  ]),
  ...["groups/*", "archive/groups/*", "archive/groups/*/topics/*"].flatMap((dir) => [{ dir, names: GROUP }, { dir: `${dir}/members`, names: ["*.jsonl"] }]),
];

/** 会越攒越多、每次只改一条的数组：一条一行，不整份重写。 */
const ITEM_FILES = new Set(["approvals.json", "cards.json", "routines.json", "drafts.json", "delegations.json", "entries.json", "file-index.json", "channel-posts.json"]);
/** 装着密钥的：在数据库里是密文。 */
const SEALED_FILES = new Set(["system/secrets.json", "system/passwords.json", "system/push.json", "system/channels.json"]);

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const isItemFile = (path: string): boolean => ITEM_FILES.has(nameOf(path));
export const isSealedFile = (path: string): boolean => SEALED_FILES.has(path);
export const isLogFile = (path: string): boolean => path.endsWith(".jsonl");

/** 这个路径（相对数据目录，用 / 分隔）的内容是不是住在数据库里。 */
export function isDataFile(path: string): boolean {
  const name = nameOf(path);
  const dir = path.slice(0, Math.max(0, path.length - name.length - 1)).split("/");
  return DATA_FILES.some((entry) => {
    const parts = entry.dir.split("/");
    return parts.length === dir.length
      && parts.every((part, index) => part === "*" || part === dir[index])
      && entry.names.some((known) => known === name || (known.startsWith("*") && name.endsWith(known.slice(1)) && !isOsMetadataFile(name)));
  });
}

/** 数据目录里现在还有哪些该住在数据库里的文件（相对路径）。 */
export function dataFilesOnDisk(home: string): string[] {
  const out: string[] = [];
  for (const { dir, names } of DATA_FILES) {
    let dirs = [""];
    for (const part of dir ? dir.split("/") : []) {
      dirs = dirs.flatMap((base) => (part === "*" ? listSubdirs(join(home, base)) : [part]).map((name) => (base ? `${base}/${name}` : name)));
    }
    for (const found of dirs) {
      const prefix = found ? `${found}/` : "";
      for (const name of names) {
        if (name.startsWith("*")) out.push(...listFiles(join(home, found)).filter((file) => file.endsWith(name.slice(1))).map((file) => prefix + file));
        else if (existsSync(join(home, found, name))) out.push(prefix + name);
      }
    }
  }
  return out;
}
