#!/usr/bin/env node
// npm 包的 `hob` 命令：用 tsx 直接跑 TypeScript 源码，和 `npm start` 是同一个入口。
import { register } from "tsx/esm/api";

register();
const arg = process.argv[2];
// `hob layout --dry-run | --restore`：数据目录布局的试跑和恢复，和 `npm run layout` 一样
if (arg === "layout") {
  process.argv.splice(2, 1);
  await import("../server/src/layout-cli.ts");
} else if (arg === "restore") {
  process.argv.splice(2, 1);
  const { runRestoreCliMain } = await import("../server/src/backup-cli.ts");
  runRestoreCliMain();
} else if (arg === "db") {
  const { runDbCli } = await import("../server/src/storage-cli.ts");
  try {
    process.exitCode = runDbCli(process.argv.slice(3));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (arg === "connect") {
  // 装在用户自己电脑上的连接程序
  await (await import("../server/src/computers/cli-connect.ts")).connectMain(process.argv.slice(3));
} else if (arg !== undefined) {
  // 只读 CLI 子命令与帮助/版本选项独立延迟加载，不触发服务端和引擎初始化。
  const { runCli } = await import("../server/src/cli.ts");
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
} else {
  const { boot } = await import("../server/src/boot.ts");
  boot();
}
