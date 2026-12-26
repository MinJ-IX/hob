import { constants, lstatSync, readlinkSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { inContainers } from "./sandbox/workspace.ts";

/** 写进数据目录被挡下时的报错：说清能写到哪儿。别的助手的工作目录也在数据目录里，读得到、写不了，模型常被交代去那儿放东西。 */
const blocked = (roots: string[]) => `这是 Hob 自己的数据，不能直接改。你能写的目录：${[...new Set(roots.map((root) => resolve(root)))].join("、")}。别的助手的工作目录可以读，不能写：要放脚本或改文件，放到你能写的目录里。用户发来的文件复制到你的工作目录再改；技能在你的工作目录写好，用 save_skill 存；助手和群的资料用对应的工具。`;
const inside = (root: string, path: string) => { const rel = relative(root, path); return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };

/** 目标尚不存在时，先解开存在的祖先目录，再拼回剩下的路径。 */
function canonical(path: string, depth = 0): string {
  if (depth > 40) throw new Error("符号链接层数过多");
  const absolute = resolve(path);
  const parts = absolute.split(sep).filter(Boolean);
  let current: string = sep;
  for (let i = 0; i < parts.length; i++) {
    const next = resolve(current, parts[i]);
    try {
      if (lstatSync(next).isSymbolicLink()) return canonical(resolve(current, readlinkSync(next), ...parts.slice(i + 1)), depth + 1);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return resolve(next, ...parts.slice(i + 1));
    }
    current = next;
  }
  return current;
}

export function writablePath(home: string, roots: string[], requested: string): string {
  if (inContainers()) {
    // 真正挡住的是容器的只读挂载，写也由容器里的程序写；这里只看路径，是为了说清楚能写到哪儿
    const path = resolve(requested);
    if (inside(resolve(home), path) && ![...roots, join(home, "workspace")].some((root) => inside(resolve(root), path))) throw new Error(blocked(roots));
    return path;
  }
  const path = resolve(requested), actual = canonical(path), homePath = resolve(home), actualHome = canonical(homePath);
  if (inside(homePath, path) || inside(actualHome, actual)) {
    const allowed = roots.some((root) => {
      const absolute = resolve(root), actualRoot = canonical(absolute);
      if (!inside(homePath, absolute)) return false;
      const expected = resolve(actualHome, relative(homePath, absolute));
      if (!inside(expected, actualRoot)) return false;
      return inside(actualRoot, actual);
    });
    if (!allowed) throw new Error(blocked(roots));
  }
  return path;
}

export function protectedFileTools(cwd: string, home: string, roots: () => string[]) {
  const check = (path: string) => writablePath(home, roots(), path);
  const edit = createEditToolDefinition(cwd, { operations: {
    access: async (path) => { await access(check(path), constants.R_OK | constants.W_OK); },
    readFile: async (path) => readFile(check(path)),
    writeFile: async (path, content) => { await writeFile(check(path), content); },
  } });
  const write = createWriteToolDefinition(cwd, { operations: {
    mkdir: async (path) => { await mkdir(check(path), { recursive: true }); },
    writeFile: async (path, content) => { await writeFile(check(path), content); },
  } });
  return [edit, write];
}
