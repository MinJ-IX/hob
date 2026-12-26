// 普通构建前确保 dist/web 不是软链接：npm pack / hob 命令行需要普通目录。
import { execFileSync } from "node:child_process";
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConnect } from "./build-connect.mjs";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const webDir = join(rootDir, "dist", "web");

try {
  if (lstatSync(webDir).isSymbolicLink()) {
    rmSync(webDir, { force: true });
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

const viteBin = join(rootDir, "node_modules", "vite", "bin", "vite.js");
execFileSync(process.execPath, [viteBin, "build"], { cwd: rootDir, stdio: "inherit" });
await buildConnect(webDir);
