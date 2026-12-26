// browser 工具：拆命令、顺序执行、文件参数落到哪里。启动脚本是假的（把参数记下来、按第一个词装样子），不起浏览器。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { browserTools } from "../src/browser-tool.ts";
import { computerTools } from "../src/computers/session-tools.ts";
import { engineDir } from "../src/config.ts";
import { browserCommands, browserToolLabel, toolStep } from "../src/transcript.ts";

vi.mock("../src/skills.ts", async (original) => ({ ...await original<typeof import("../src/skills.ts")>(), visibleSkills: () => [] }));

const root = mkdtempSync(join(tmpdir(), "hob-browser-"));
const home = join(root, "home");
const cwd = join(home, "work");
const log = join(root, "argv.log");
mkdirSync(join(engineDir(home), "bin"), { recursive: true });
mkdirSync(cwd, { recursive: true });
writeFileSync(join(engineDir(home), "bin", "playwright-cli"), `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
console.log("ran " + args[0] + " " + process.env.PLAYWRIGHT_CLI_SESSION);
const out = args.find((arg) => arg.startsWith("--filename="));
if (out) { fs.writeFileSync(path.resolve(out.slice(11)), "shot"); console.log("- [Screenshot](" + path.relative(process.cwd(), path.resolve(out.slice(11))) + ")"); }
if (args[0] === "snapshot") console.log("- [Snapshot](.playwright-cli/page.yml)");
if (args[0] === "run-code") console.log("### Result\\n1\\n### Ran Playwright code\\n\`\`\`js\\nawait x;\\n\`\`\`");
if (args[0] === "big") console.log("x\\n".repeat(5000) + "end");
if (args[0] === "fail") process.exit(1);
if (args[0] === "sleep") setTimeout(() => {}, 60000);
`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const written: [string, string][] = [];
const fetched: string[] = [];
const runtime = {
  home,
  memory: undefined,
  settings: { settings: { general: {} } },
  computers: {
    fetch: async (_assistant: string, { computer, path }: { computer: string; path: string }) => {
      fetched.push(`${computer}:${path}`);
      return join(root, "fetched", path.split("/").pop()!);
    },
    use: () => ({ writeFile: async (path: string, data: Buffer) => { written.push([path, data.toString()]); } }),
  },
} as never;
let session = "s1";
const desktop = { computer: async () => ({ writeFile: async (path: string, data: Buffer) => { written.push([`desktop:${path}`, data.toString()]); } }), execAllowed: () => true, cliEnvironment: () => ({ PLAYWRIGHT_CLI_SESSION: session }) } as never;
const tool = (bound?: { computer: string; path: string }) => browserTools(runtime, desktop, { assistantId: "a", cwd, ...(bound ? { bound } : {}) })[0]!;
const run = async (args: Record<string, unknown>, bound?: { computer: string; path: string }, signal?: AbortSignal) => {
  const result = await tool(bound).execute("1", args, signal, undefined, undefined as never);
  return { text: (result.content[0] as { text: string }).text, isError: (result as { isError?: boolean }).isError };
};
const ran = (): string[][] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
beforeEach(() => { rmSync(log, { force: true }); written.length = 0; fetched.length = 0; session = "s1"; });

describe("browser 工具", () => {
  it("按 bash 的引号规则拆命令，去掉前缀，拒绝管道和重定向", () => {
    expect(browserCommands(`playwright-cli open https://example.com/?a=1&b=2 && npx playwright-cli fill e5 "a; b | c" --submit; type ''\nrun-code "async page => {\n  return 1 > 0;\n}"`)).toEqual({
      commands: [["open", "https://example.com/?a=1&b=2"], ["fill", "e5", "a; b | c", "--submit"], ["type", ""], ["run-code", "async page => {\n  return 1 > 0;\n}"]],
    });
    expect(browserCommands(`eval "/a\\.b \\"q\\"/"`).commands).toEqual([["eval", `/a\\.b "q"/`]]);
    for (const command of ["snapshot | head", "snapshot > a.txt", "fill e1 < a", "fill e1 $(cat a)", "fill e1 `cat a`", `fill e1 "open`]) expect(browserCommands(command).shell, command).toBeTruthy();
  });

  it("只在有云桌面且能执行时出现", () => {
    expect(browserTools(runtime, undefined, { assistantId: "a", cwd })).toEqual([]);
    expect(browserTools(runtime, { execAllowed: () => false } as never, { assistantId: "a", cwd })).toEqual([]);
    expect(tool().name).toBe("browser");
  });

  it("按顺序执行，失败就停；环境每次现取", async () => {
    const result = await run({ command: "click e1\nfail now\nclick e2" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("ran click s1");
    expect(result.text).toContain("第 2 条（fail now）失败，后面的没有执行：退出码 1");
    expect(ran()).toEqual([["click", "e1"], ["fail", "now"]]);
    session = "s2";
    expect((await run({ command: "click e3" })).text).toContain("ran click s2");
    await expect(run({ command: "click e1 | cat" })).rejects.toThrow("这里不是 shell");
    await expect(run({ command: "a", code: "b" })).rejects.toThrow("只填一个");
  });

  it("code 原样交给 run-code；取消会结束进程", async () => {
    const code = "async page => { return `$(x) | \"y\"`; }";
    const { text } = await run({ code });
    expect(text).toContain("### Result\n1");
    expect(text).not.toContain("await x");
    expect(ran()).toEqual([["run-code", code]]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 500);
    const result = await run({ command: "sleep\nclick e1" }, undefined, abort.signal);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("取消了") });
    expect(ran().at(-1)).toEqual(["sleep"]);
  });

  it("超长时只给末尾，全文存成文件", async () => {
    const { text } = await run({ command: "big" });
    expect(text).toContain("end");
    const path = /完整输出在 (.+)\]/.exec(text)![1]!;
    expect(readFileSync(path, "utf8")).toContain("ran big");
  });

  it("会话在电脑上：快照路径换成 Hob 的绝对路径，输入从电脑取，输出写回电脑", async () => {
    expect((await run({ command: "snapshot" })).text).toContain("(.playwright-cli/page.yml)");
    const bound = { computer: "pc", path: "/srv/site" };
    expect((await run({ command: "snapshot" }, bound)).text).toContain(`(${join(cwd, ".playwright-cli")}/page.yml)`);
    const result = await run({ command: "screenshot --filename=shots/a.png\nstate-load auth.json\nrun-code --filename /opt/s.js\nstate-load hob:/x.json" }, bound);
    expect(written).toEqual([["/srv/site/shots/a.png", "shot"]]);
    expect(result.text).toContain("[Screenshot](pc:/srv/site/shots/a.png)");
    expect(result.text).toContain("已写到 pc:/srv/site/shots/a.png");
    expect(fetched).toEqual(["pc:/srv/site/auth.json", "pc:/opt/s.js"]);
    expect(ran().slice(-3)).toEqual([["state-load", join(root, "fetched", "auth.json")], ["run-code", "--filename", join(root, "fetched", "s.js")], ["state-load", "/x.json"]]);
  });

  it("upload：文件备到 Hob 这边（Playwright 在这边读），云桌面和电脑上的先取过来", async () => {
    await run({ command: "upload desktop:/data/files/screen-1/b.csv c.pdf" }, { computer: "pc", path: "/srv/site" });
    expect(fetched).toEqual(["desktop:/data/files/screen-1/b.csv", "pc:/srv/site/c.pdf"]);
    expect(ran()[0]).toEqual(["upload", join(root, "fetched", "b.csv"), join(root, "fetched", "c.pdf")]);
    await run({ command: "upload d.txt /data/files/screen-1/downloads/a.csv" });
    expect(fetched.at(-1)).toBe("desktop:/data/files/screen-1/downloads/a.csv");
    expect(ran()[1]).toEqual(["upload", join(cwd, "d.txt"), join(root, "fetched", "a.csv")]);
  });

  it("输出写到云桌面里", async () => {
    const result = await run({ command: "screenshot --filename=desktop:/data/home/a.png" });
    expect(written).toEqual([["desktop:/data/home/a.png", "shot"]]);
    expect(result.text).toContain("已写到 desktop:/data/home/a.png");
  });

  it("步骤名和 bash 里的 playwright-cli 一样", () => {
    expect(browserToolLabel({ command: "click e1\nopen https://example.com/a" })).toBe("浏览器 · 打开 example.com");
    expect(browserToolLabel({ command: "snapshot" })).toBe("浏览器 · 读取页面");
    expect(browserToolLabel({ code: "async page => 1" })).toBe("浏览器 · 运行脚本");
    expect(toolStep({ id: "1", name: "browser", args: { command: "goto https://example.com" } }).title).toBe("浏览器 · 打开 example.com");
  });

  it("电脑上的 bash 里运行 playwright-cli：补一句那是哪个浏览器", async () => {
    const link = { info: { home: "/home/u" } };
    const bash = async (command: string, desktop = true) => {
      const tools = computerTools([], ["bash"], cwd, { list: [], desktop, hobRoots: () => [], use: () => link as never, bound: { computer: "pc", path: "/srv" } });
      const found = tools.find((item) => item.name === "bash")!;
      return found.execute("1", { command }, undefined, undefined, undefined as never).then((result) => JSON.stringify(result.content), (error: Error) => error.message);
    };
    // 那台「电脑」没有 spawn，命令会失败：失败也要补
    expect(await bash("cd x && playwright-cli open a")).toContain("不是云桌面");
    expect(await bash("echo playwright-cli")).not.toContain("不是云桌面");
    expect(await bash("playwright-cli open a", false)).not.toContain("不是云桌面");
  });
});
