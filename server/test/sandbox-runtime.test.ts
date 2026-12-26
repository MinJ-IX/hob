// 整个 Hob 跑在「每人一个容器」的模式里：对话里的命令和文件工具、插件服务、应用、技能都从沙箱走。不碰真实模型。
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appTools } from "../src/apps-tools.ts";
import { assistantWorkDir } from "../src/config.ts";
import { PluginHost } from "../src/plugin-host.ts";
import { endUserSandbox, sandboxFor, stopSandbox } from "../src/sandbox/index.ts";
import { ensureWorkDir } from "../src/sandbox/workspace.ts";
import { WebSearch } from "../src/search.ts";
import { saveSkillTool } from "../src/save-skill.ts";
import { startLocalSandbox, type LocalSandbox } from "./fixtures/local-sandbox.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

let local: LocalSandbox;
let hob: TestHob;
let work: string;
const flat = (message: { content: unknown }) => typeof message.content === "string" ? message.content : (message.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
/** 排一串回答，返回每次送给模型的最后一条消息 */
async function turn(...steps: ReturnType<typeof text>[]): Promise<string[]> {
  const last: string[] = [];
  hob.faux.setResponses(steps.map((step) => (context: { messages: { content: unknown }[] }) => { last.push(flat(context.messages.at(-1)!)); return step; }) as never);
  await hob.runtime.router.send("hob", { text: "开始" });
  await hob.runtime.router.waitIdle("hob");
  return last;
}

beforeAll(async () => { local = await startLocalSandbox(5); });
beforeEach(() => {
  const tmp = process.env.TMPDIR;
  mkdirSync(join(local.data, "users"), { recursive: true });
  process.env.TMPDIR = join(local.data, "users");
  process.env.HOB_SANDBOX_SOCKET = local.service.socketPath;
  try { hob = makeHob({}, { memory: "off" }); } finally { if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp; }
  work = assistantWorkDir(hob.home, "hob");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await hob.runtime.apps.close();
  await hob.runtime.plugins.close();
  await stopSandbox(hob.home);
  hob.close();
  delete process.env.HOB_SANDBOX_SOCKET;
});
afterAll(async () => { await local.close(); });

describe("服务器模式下的 Hob", () => {
  it("知识库的文件在他自己的沙箱里拆：结果和单机一样，拆不了的说得出原因", async () => {
    const { knowledge } = hob.runtime, shelf = await knowledge.createCollection("手册");
    const add = async (name: string, content: string) => {
      const path = join(hob.home, "knowledge", "incoming", name);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
      const { id } = (await knowledge.upload({ path, name }, shelf.id))!;
      const state = () => knowledge.list().then(({ entries }) => entries.find((entry) => entry.id === id)?.index);
      await vi.waitFor(async () => expect((await state())?.state).toMatch(/ready|unsupported|failed/), { timeout: 10_000 });
      return state();
    };
    const before = local.started;
    expect(await add("潮汐.md", "# 潮汐\n\n大潮在朔望。")).toEqual({ state: "ready", chunks: 1 });
    expect(local.started).toBe(before + 1);
    expect((await knowledge.search("朔望", [shelf.id]))[0]?.chunk.heading).toBe("潮汐.md › 潮汐");
    expect(await add("空.md", "\n")).toMatchObject({ state: "unsupported", error: "文件没有可索引的文字" });
    expect(await add("坏的.pdf", "%PDF-1.4 不是真的")).toMatchObject({ state: "failed", error: expect.any(String) });
  });

  it("免 Key 搜索的第三方包在沙箱里跑；读 GitHub 网页不把仓库下到 Hob 这边", async () => {
    // 沙箱里的 PATH 跟着起它时的 PATH 走，所以两样都放在同一个目录，靠 INSIDE 认是在哪边跑的
    const bin = join(local.root, "bin"), cloned = join(local.root, "cloned"), path = process.env.PATH;
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "uvx"), `#!/bin/sh\necho "{\\"results\\":[{\\"title\\":\\"在里面=$INSIDE\\",\\"url\\":\\"https://example.com/\\"}]}"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho 1 > "${cloned}"\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { asked.push(String(input instanceof Request ? input.url : input)); return new Response("第一行", { headers: { "content-type": "text/plain" } }); });
    try {
      const search = new WebSearch(hob.home, () => [{ name: "webrouter", enabled: true }]);
      expect((await search.search("潮汐表")).results[0]?.title).toBe("在里面=yes");
      expect((await search.fetch("https://github.com/someone/tides/blob/main/docs/table.md")).text).toContain("第一行");
      expect(asked).toEqual(["https://raw.githubusercontent.com/someone/tides/main/docs/table.md"]);
      expect(existsSync(cloned)).toBe(false);
    } finally { process.env.PATH = path; }
  });

  it("命令、写、读都在沙箱里；写到别处说清该写哪；命令里看不到 Hob 的变量，用得到脚本工具", async () => {
    process.env.SANDBOX_TEST_SECRET = "不该看见";
    try {
      const sent = await turn(
        call("bash", { command: "echo INSIDE=$INSIDE SECRET=$SANDBOX_TEST_SECRET; pwd; exit 3" }),
        call("write", { path: "菜单.md", content: "春笋\n" }),
        call("read", { path: "菜单.md" }),
        call("write", { path: join(hob.home, "assistants/hob/rules.json"), content: "[]" }),
        call("bash", { command: `echo "$HOB_TOOLS_URL" | grep -c 127.0.0.1` }),
        text("好了。"),
      );
      expect(sent[1]).toContain("INSIDE=yes SECRET=\n");
      expect(sent[1]).toContain("code 3");
      expect(sent[3]).toContain("春笋");
      expect(sent[4]).toContain("你能写的目录");
      expect(sent[5]).toContain("1");
    } finally { delete process.env.SANDBOX_TEST_SECRET; }
    expect(lstatSync(work).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(hob.home, "workspace", "assistants~hob~work", "菜单.md"), "utf8")).toBe("春笋\n");
  });

  it("沙箱里的时间跟着用户设的时区走，改了马上生效", async () => {
    const setZone = (timezone: string) => hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { timezone } });
    const command = call("bash", { command: `node -p "new Date(Date.UTC(2026, 11, 22, 20)).getDate()"` });
    setZone("Asia/Shanghai");
    expect((await turn(command, text("好了。")))[1]).toMatch(/^23\b/);
    setZone("America/New_York");
    expect((await turn(command, text("好了。")))[1]).toMatch(/^22\b/);
  });

  it("超时的命令整组结束，说明超时", async () => {
    const sent = await turn(call("bash", { command: "sleep 30", timeout: 1 }), text("超时了。"));
    expect(sent[1]).toMatch(/timed out after 1 second/);
  });

  it("插件服务在沙箱里跑，调得通；停用后进程结束", async () => {
    const log = join(hob.home, "plugin-data", "log.jsonl"), replies = join(hob.home, "plugin-data", "replies.json");
    mkdirSync(join(hob.home, "plugin-data"), { recursive: true });
    writeFileSync(replies, "{}");
    hob.runtime.plugins.store.addCustom("watch", { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/hook-mcp-fixture.mjs", import.meta.url))], env: { HOOK_LOG: log, HOOK_REPLIES: replies } });
    await hob.runtime.plugins.start();
    await waitFor(() => hob.runtime.plugins.states("watch")[0]?.status === "connected");
    const result = await hob.runtime.plugins.call("watch", "watch", "lookup", {});
    expect(result.structuredContent).toEqual({ found: true });
    expect(local.started).toBeGreaterThan(0);
  });

  it("插件服务没起来：说得出原因，不管是程序自己退出还是根本没起成", async () => {
    const { plugins } = hob.runtime;
    plugins.store.addCustom("quits", { command: process.execPath, args: ["-e", "console.error('没有找到要用的程序'); process.exit(1)"] });
    plugins.store.addCustom("absent", { command: "没有这个命令" });
    await plugins.start();
    await waitFor(() => ["quits", "absent"].every((id) => plugins.states(id)[0]?.status === "error"));
    expect(plugins.states("quits")[0]!.error).toBe("插件没有启动起来：没有找到要用的程序");
    expect(plugins.states("absent")[0]!.error).toContain("没有这个命令");
  });

  it("起不来的插件越等越久再试，不让沙箱一直闲不下来；沙箱没开成的照旧常去问", async () => {
    hob.runtime.plugins.store.addCustom("quits", { command: process.execPath, args: ["-e", "process.exit(1)"] });
    const timers = vi.spyOn(globalThis, "setTimeout"), waits = () => timers.mock.calls.map(([, ms]) => ms);
    const failing = async () => {
      timers.mockClear();
      const host = new PluginHost(hob.home, undefined, undefined, undefined, 90_000);
      await host.start();
      expect(host.states("quits")).toMatchObject([{ status: "error" }]);
      await host.close();
      return waits();
    };
    expect(await failing()).toContain(90_000);
    await stopSandbox(hob.home);
    process.env.HOB_SANDBOX_SOCKET = join(hob.home, "没有.sock");
    const closed = await failing();
    expect(closed).not.toContain(90_000);
    expect(closed).toContain(30_000);
  });

  it("上次连过的插件：Hob 再启动时工具还在，不为它开沙箱；要用时才启动；配置改了就重新连", async () => {
    const log = join(hob.home, "plugin-data", "log.jsonl"), replies = join(hob.home, "plugin-data", "replies.json");
    mkdirSync(join(hob.home, "plugin-data"), { recursive: true });
    writeFileSync(replies, "{}");
    const server = (extra: Record<string, string> = {}) => ({ command: process.execPath, args: [fileURLToPath(new URL("./fixtures/hook-mcp-fixture.mjs", import.meta.url))], env: { HOOK_LOG: log, HOOK_REPLIES: replies, ...extra } });
    hob.runtime.plugins.store.addCustom("watch", server());
    const again = async () => {
      await stopSandbox(hob.home);
      const before = local.started, host = new PluginHost(hob.home, undefined, undefined, undefined, 10);
      await host.start();
      return { host, opened: () => local.started - before };
    };
    const first = await again();
    const tools = first.host.states("watch")[0]!.tools.map((tool) => tool.name);
    expect(tools).toContain("lookup");
    await first.host.close();

    const second = await again();
    expect(second.host.states("watch")).toMatchObject([{ status: "idle" }]);
    expect(second.host.states("watch")[0]!.tools.map((tool) => tool.name)).toEqual(tools);
    expect(second.opened()).toBe(0);
    expect((await second.host.call("watch", "watch", "lookup", {})).structuredContent).toEqual({ found: true });
    expect(second.opened()).toBe(1);
    // 有人在插件页点了重新连接：真的去连
    await second.host.reload("watch");
    expect(second.host.states("watch")).toMatchObject([{ status: "connected" }]);

    // 沙箱在外面被停掉（沙箱服务重启、内存不够、后台停的）：没人在用就不去重连，用到时才再开
    const opened = second.opened();
    await endUserSandbox(hob.home);
    await waitFor(() => second.host.states("watch")[0]?.status !== "connected");
    await sleep(500);
    expect(second.host.states("watch")).toMatchObject([{ status: "idle" }]);
    expect(second.opened()).toBe(opened);
    expect((await second.host.call("watch", "watch", "lookup", {})).structuredContent).toEqual({ found: true });
    await second.host.close();

    hob.runtime.plugins.store.remove("watch");
    hob.runtime.plugins.store.addCustom("watch", server({ CHANGED: "1" }));
    const third = await again();
    expect(third.host.states("watch")).toMatchObject([{ status: "connected" }]);
    await third.host.close();
  });

  it("要登录的插件：登录状态也记着，退出以后再启动不会还当成登录了", async () => {
    const source = join(hob.home, "cache/plugin-sources/official");
    cpSync(fileURLToPath(new URL("./fixtures/cap-plugin", import.meta.url)), join(source, "cap-plugin"), { recursive: true });
    writeFileSync(join(source, "index.json"), JSON.stringify({ plugins: [{ id: "cap-plugin", path: "cap-plugin" }] }));
    hob.runtime.plugins.store.install("cap-plugin");
    const signedIn = async (change?: (host: PluginHost) => Promise<unknown>) => {
      const host = new PluginHost(hob.home);
      await host.start();
      await change?.(host);
      const [{ status, login }] = host.states("cap-plugin") as [{ status: string; login?: { status?: { signedIn: boolean } } }];
      await host.close();
      return [status, login?.status?.signedIn];
    };
    expect(await signedIn()).toEqual(["connected", false]);
    expect(await signedIn()).toEqual(["idle", false]);
    expect(await signedIn(async (host) => { await host.loginStart("cap-plugin"); for (let n = 0; n < 5 && (await host.loginPoll("cap-plugin")).state !== "done"; n += 1); })).toEqual(["connected", true]);
    expect((await signedIn())[1]).toBe(true);
    expect((await signedIn((host) => host.loginLogout("cap-plugin")))[1]).toBe(false);
    expect((await signedIn())[1]).toBe(false);
  });

  it("应用：代码目录在能写的地方，起来以后 Hob 连得到，日志收得到", async () => {
    ensureWorkDir(hob.home, work);
    await sandboxFor(hob.home);
    mkdirSync(join(work, "shop"));
    writeFileSync(join(work, "shop", "server.js"), `require("http").createServer((q, s) => s.end("小店 " + process.env.INSIDE)).listen(process.env.PORT, "127.0.0.2", () => console.log("开门"));`);
    const start = appTools(hob.runtime, "hob", undefined, work).find((tool) => tool.name === "start_app")!;
    const result = await start.execute("t", { name: "小店", summary: "卖菜", dir: "shop", command: `${process.execPath} server.js`, web: true } as never, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] };
    expect(result.content[0]!.text).toContain("已启动");
    const [rec] = hob.runtime.apps.list();
    expect(await (await fetch(`http://127.0.0.1:${hob.runtime.apps.port(rec!.id)}/`)).text()).toBe("小店 yes");
    expect(hob.runtime.apps.logs(rec!.id).map((line) => line.text)).toContain("开门");
    hob.runtime.apps.stop(rec!);
  });

  it("存技能：从工作目录整份拿出来再存；别处的文件夹不行", async () => {
    ensureWorkDir(hob.home, work);
    mkdirSync(join(work, "daily"));
    writeFileSync(join(work, "daily", "SKILL.md"), "---\nname: daily\ndescription: 每天开店前看一遍库存时用\nmetadata:\n  title: 开店检查\n---\n\n先看库存表，再看昨天的退货，把缺的列出来。\n");
    const save = saveSkillTool(hob.runtime, "hob", undefined, work, undefined, [work]);
    const run = async (from: string) => (await save.execute("t", { name: "daily", from }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] }).content[0]!.text;
    expect(await run("daily")).toContain("第 1 版");
    expect(existsSync(join(hob.home, "assistants", "hob", "skills", "daily", "SKILL.md"))).toBe(true);
    expect(await run("没有这个")).toContain("没有拿出来");
  });
});
