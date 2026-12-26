// hob db export <目录> / hob db import <目录>：把数据库里的数据写成 JSON 文件，或者从 JSON 文件读回来。
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkHobRunning } from "./backup-restore.ts";
import { resolveHome } from "./config.ts";
import { closeDb, existingDb } from "./db.ts";
import { exportJsonFiles, importJsonFiles, JSON_BACKUP_PREFIX } from "./storage-files.ts";
import { forgetHome } from "./relocate.ts";
import { dataFilesOnDisk } from "./storage-map.ts";

const USAGE = [
  "用法：",
  "  hob db export <目录>   把设置、助手、对话、任务记录等写成 JSON 文件（Hob 开着也能导出）",
  "  hob db import <目录>   用目录里的 JSON 文件换掉数据库里对应的内容（先停掉 Hob）",
  "",
  "导出的文件里密钥是明文，用完请删掉。",
].join("\n");

export function runDbCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): number {
  const [action, target] = argv;
  if (!action || action === "--help" || action === "-h") {
    log(USAGE);
    return action ? 0 : 1;
  }
  if ((action !== "export" && action !== "import") || !target || argv.length > 2) throw new Error(USAGE);
  const home = resolveHome(env);
  const dir = resolve(target);
  const db = existingDb(home);
  try {
    if (action === "export") {
      if (!db) throw new Error(`${home} 里还没有数据库：启动过一次 Hob 才会有。`);
      if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} 不是空的。换一个空目录，免得和已有的文件混在一起。`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const copy = db.snapshot();
      const count = exportJsonFiles(copy, dir).length;
      copy.close();
      log(`已导出 ${count} 份数据到 ${dir}。里面的密钥是明文，用完请删掉。`);
      return 0;
    }
    const running = checkHobRunning(home);
    if (running.running) throw new Error(`Hob 正在运行${running.pid ? `（PID ${running.pid}）` : ""}。先停掉它再导入，不然它会用内存里的旧内容盖掉。`);
    const found = dataFilesOnDisk(dir);
    if (!found.length) throw new Error(`${dir} 里没有认得的数据文件。它要和 hob db export 导出的目录结构一样，比如 system/settings.json。`);
    if (db) {
      const before = join(home, `${JSON_BACKUP_PREFIX}before-import-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      mkdirSync(before, { recursive: true, mode: 0o700 });
      exportJsonFiles(db, before);
      log(`导入前的内容备份在 ${before}`);
    }
    const summary = importJsonFiles(home, { from: dir, overwrite: true });
    forgetHome(home);
    log(`已从 ${dir} 导入 ${summary.imported} 份数据。`);
    for (const path of summary.broken) log(`读不出来，跳过：${path}`);
    return 0;
  } finally {
    closeDb(home);
  }
}
