// 把电脑上的连接程序打成一个文件 connect.mjs，放进网页目录，Hob 提供下载（server/src/computers/program.ts）。
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

/** version 只在测试里填，用来造一个「新版」 */
export async function buildConnect(outDir, version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version) {
  const outfile = join(outDir, "connect.mjs");
  await build({
    entryPoints: [join(root, "server/src/computers/connect-file.ts")], outfile, bundle: true, minify: true, platform: "node", format: "esm", target: "node22", logLevel: "warning",
    define: { HOB_CONNECT_VERSION: JSON.stringify(version) },
    // 依赖里有 CommonJS 的，要用 require
    banner: { js: 'import{createRequire as hobRequire}from"node:module";const require=hobRequire(import.meta.url);' },
    // ws 装了才用的加速模块
    external: ["bufferutil", "utf-8-validate"],
    loader: { ".wasm": "binary" },
    plugins: [{
      name: "hob-connect",
      setup(on) {
        // 只要引擎的文件工具和找 shell 的办法，不带模型接口那些
        const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
        on.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, () => ({ path: "engine", namespace: "hob" }));
        on.onLoad({ filter: /.*/, namespace: "hob" }, () => ({ resolveDir: dist, contents: 'export * from "./core/tools/index.js"; export * from "./utils/shell.js";' }));
        // 缩图用的 wasm 原来从旁边的文件里读，编进来
        on.onLoad({ filter: /photon_rs\.js$/ }, async ({ path }) => {
          const text = await readFile(path, "utf8"), inside = text.replace(/const path = require\('path'\).*\nconst bytes = .*/, "const bytes = require('./photon_rs_bg.wasm');");
          if (inside === text) throw new Error("photon_rs.js 读 wasm 的写法变了，照着改 scripts/build-connect.mjs");
          return { contents: inside };
        });
      },
    }],
  });
  return outfile;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await buildConnect(process.argv[2] ?? join(root, "dist/web")));
