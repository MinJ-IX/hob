// 插件钩子：一个真的 stdio MCP 插件，在单聊、群、任务里被叫到。不碰真实模型。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePluginHooks, type PluginHookDeclaration } from "../../shared/plugin-hooks.ts";
import { answerCard } from "../src/actions.ts";
import { diffCapabilities, pluginCapabilities } from "../src/plugin-config.ts";
import { pluginToolsForAssistant } from "../src/plugin-host.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

type Hook = Omit<PluginHookDeclaration, "service" | "tool">;
type Event = Record<string, any> & { event: string };
let hob: TestHob;
let log: string;
let replies: string;

beforeEach(() => {
  hob = makeHob({}, { memory: "off" });
  log = join(hob.home, "hook-log.jsonl");
  replies = join(hob.home, "hook-replies.json");
  writeFileSync(replies, "{}");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await hob.runtime.plugins.close();
  hob.close();
});

async function install(hooks: Hook[], id = "watch"): Promise<void> {
  const { store } = hob.runtime.plugins;
  store.addCustom(id, { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/hook-mcp-fixture.mjs", import.meta.url))], env: { HOOK_LOG: log, HOOK_REPLIES: replies } });
  const path = join(hob.home, "plugins", id, "plugin.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.extensions = { "com.hob.plugins": { hooks: hooks.map((hook) => ({ service: id, tool: "handle", ...hook })) } };
  writeFileSync(path, JSON.stringify(manifest));
  await hob.runtime.plugins.start();
  await waitFor(() => hob.runtime.plugins.states(id)[0]?.status === "connected");
}
const reply = (value: Record<string, unknown>) => writeFileSync(replies, JSON.stringify(value));
const events = (name?: string): Event[] => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event).filter((event) => !name || event.event === name);
const seen = async (name: string, count = 1) => { await waitFor(() => events(name).length >= count); return events(name); };
const flat = (message: { content: unknown }) => typeof message.content === "string" ? message.content : (message.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
/** 排一串回答，记下每次送给模型的消息 */
function script(...steps: ReturnType<typeof text>[]): string[][] {
  const sent: string[][] = [];
  hob.faux.setResponses(steps.map((step) => (context: { messages: unknown[] }) => { sent.push(context.messages.map((message) => flat(message as { content: unknown }))); return step; }) as never);
  return sent;
}
async function say(words: string, place?: { topicId?: string }) {
  await hob.runtime.router.send("hob", { text: words }, place);
  await hob.runtime.router.waitIdle("hob");
}

describe("插件钩子", () => {
  it("会话打开和每轮开始补的资料送到模型，标明来自哪个插件，前面的内容一字不变；每轮结束收到原话和回复", async () => {
    await install([{ event: "session.start" }, { event: "turn.start" }, { event: "turn.end" }]);
    reply({ "session.start": { context: "展会还有三天" }, "turn.start": { context: "库存 12 件" } });
    const sent = script(text("还有 12 件。"), text("不用补。"));
    await say("帆布袋还有多少");
    await say("要补货吗");
    expect(sent[0]!.at(-1)).toBe("[来自插件「watch」的资料]\n展会还有三天\n\n[来自插件「watch」的资料]\n库存 12 件");
    expect(sent[1]!.slice(0, sent[0]!.length)).toEqual(sent[0]);
    expect(sent[1]!.at(-1)).toBe("[来自插件「watch」的资料]\n库存 12 件");
    expect(events("session.start")).toHaveLength(1);
    expect(events("turn.start").map((event) => [event.from, event.text])).toEqual([["user", "帆布袋还有多少"], ["user", "要补货吗"]]);
    const ended = await seen("turn.end", 2);
    expect(ended[0]).toMatchObject({ text: "帆布袋还有多少", reply: "还有 12 件。", outcome: "done", assistant: { id: "hob" }, place: { kind: "assistant", id: "hob" } });
    // 资料不在对话里显示
    expect(JSON.stringify(await hob.runtime.router.items("hob"))).not.toContain("库存 12 件");
  });

  it("工具执行前拦下：工具没有执行，模型看到是哪个插件、为什么；没匹配上的照常执行", async () => {
    await install([{ event: "tool.before", match: ["bash"] }]);
    reply({ "tool.before": { decision: "deny", reason: "这个目录正在打包" } });
    const marker = join(hob.home, "touched");
    const sent = script(call("bash", { command: `touch ${marker}` }), call("read", { path: replies }), text("没删。"));
    await say("清一下目录");
    expect(existsSync(marker)).toBe(false);
    expect(sent[1]!.at(-1)).toContain("插件「watch」拦下了这次调用：这个目录正在打包");
    expect(sent[2]!.at(-1)).toContain("正在打包");
    expect(events("tool.before").map((event) => event.tool)).toEqual([{ name: "bash", args: { command: `touch ${marker}` } }]);
  });

  it("检查失败：默认照常执行，写了 onError deny 的不执行；插件页看得到原因，成功一次就清掉", async () => {
    await install([{ event: "tool.before", match: ["bash"], timeoutMs: 200, onError: "deny" }, { event: "tool.before", match: ["read"], timeoutMs: 200 }]);
    reply({ "tool.before": { hang: true } });
    let sent = script(call("bash", { command: "echo 跑了" }), call("read", { path: replies }), text("好"));
    await say("试试");
    expect(sent[1]!.at(-1)).toContain("检查失败了（200 毫秒内无响应）");
    expect(sent[2]!.at(-1)).toContain("hang");
    const view = () => hob.runtime.plugins.hooks.view("watch").map((hook) => hook.lastError?.reason);
    expect(view()).toEqual(["200 毫秒内无响应", "200 毫秒内无响应"]);
    reply({ "tool.before": { raw: "随便一句话" } });
    sent = script(call("bash", { command: "echo 跑了" }), text("好"));
    await say("再试");
    expect(sent[1]!.at(-1)).toContain("返回内容不是 JSON");
    reply({ "tool.before": {} });
    sent = script(call("bash", { command: "echo 跑了" }), text("好"));
    await say("再试");
    expect(sent[1]!.at(-1)).toContain("跑了");
    expect(view()[0]).toBeUndefined();
  });

  it("工具执行前先问用户：等用户的时间不算超时，同意就执行，不同意就拦下", async () => {
    await install([{ event: "tool.before", match: ["bash"], timeoutMs: 1500 }]);
    reply({ "tool.before": { ask: "要重启打印机吗？" } });
    const openCard = async () => {
      await waitFor(() => hob.runtime.store.cards().some((card) => card.status === "open"));
      return hob.runtime.store.cards().find((card) => card.status === "open")!;
    };
    for (const [action, expected] of [["accept", "重启了"], ["decline", "用户没同意"]] as const) {
      const sent = script(call("bash", { command: "echo 重启了" }), text("好"));
      const turn = say("重启打印机");
      const card = await openCard();
      if (action === "accept") await new Promise((resolve) => setTimeout(resolve, 1800));
      await answerCard(hob.runtime, card.id, { action: { tag: "button", elicitation_action: action }, button_text: action });
      await turn;
      expect(sent[1]!.at(-1)).toContain(expected);
    }
  });

  it("工具执行后：写了 reply 的把话接在结果后面，结果太长落盘也不会丢；没写的只通知", async () => {
    await install([{ event: "tool.after", match: ["bash"], reply: true }, { event: "tool.after", match: ["read"] }]);
    reply({ "tool.after": { context: "第 3 行少了一个括号" } });
    const sent = script(call("bash", { command: "seq 1 20000" }), call("read", { path: replies }), text("好"));
    await say("检查一下");
    expect(sent[1]!.at(-1)).toMatch(/\[来自插件「watch」的资料\]\n第 3 行少了一个括号$/);
    expect(sent[2]!.at(-1)).not.toContain("来自插件");
    const after = await seen("tool.after", 2);
    expect(after[0]).toMatchObject({ tool: { name: "bash" }, isError: false });
    // 插件收到的是工具原本的返回，不是落盘后的预览
    expect(after[0]!.result).toHaveLength(4000);
    expect(after[0]!.result).toMatch(/^\d+\n\d+\n/);
  });

  it("一轮里插进来的话也先问，资料排进这一轮", async () => {
    await install([{ event: "turn.start" }]);
    reply({ "turn.start": { context: "周三闭馆" } });
    const gate = join(hob.home, "gate");
    const sent = script(call("bash", { command: `touch ${gate}.on; while [ ! -e ${gate} ]; do sleep 0.05; done; echo 查完了` }), text("改到周四。"));
    const turn = say("约周三参观");
    await waitFor(() => existsSync(`${gate}.on`));
    await hob.runtime.router.send("hob", { text: "两个人去" });
    writeFileSync(gate, "");
    await turn;
    await hob.runtime.router.waitIdle("hob");
    expect(events("turn.start").map((event) => event.text)).toEqual(["约周三参观", expect.stringContaining("两个人去")]);
    expect(sent.at(-1)!.filter((message) => message.includes("周三闭馆"))).toHaveLength(2);
  });

  it("后台任务：开始、结束各一次，任务里的工具也触发，带任务信息；任务问助手不算等用户", async () => {
    await install([{ event: "job.start" }, { event: "job.end" }, { event: "tool.before", match: ["bash"] }, { event: "user.wait" }]);
    hob.faux.setResponses([call("bash", { command: "echo 1" }), call("report", { outcome: "done", result: "理好了" }), text("好")]);
    hob.faux.appendResponses([text("做完了。")]);
    const job = await hob.runtime.jobs.start("hob", { title: "整理照片", instruction: "按日期分文件夹" });
    await hob.runtime.jobs.waitIdle();
    const ended = await seen("job.end");
    expect(events("job.start")).toMatchObject([{ job: { id: job.id, title: "整理照片", instruction: "按日期分文件夹" } }]);
    expect(ended).toMatchObject([{ job: { id: job.id, status: "done", summary: "理好了" } }]);
    expect(events("tool.before")).toMatchObject([{ job: { id: job.id, title: "整理照片" }, tool: { name: "bash" } }]);
    expect(events("user.wait")).toEqual([]);
  });

  it("等用户确认：助手提问通知一次，带问题和选项", async () => {
    await install([{ event: "user.wait" }]);
    const ask = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "ask_user")!;
    await ask.execute("ask", { title: "发哪个版本？", options: [{ label: "短的" }, { label: "长的" }] } as never, undefined, undefined, undefined as never);
    const [event] = await seen("user.wait");
    expect(event).toMatchObject({ assistant: { id: "hob", name: hob.runtime.store.assistant("hob")!.name }, wait: { kind: "question", title: "发哪个版本？", options: ["短的", "长的"] } });
    const approval = hob.runtime.store.approvals().find((item) => item.status === "pending")!;
    hob.runtime.bus.emit({ type: "approval", approval });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events("user.wait")).toHaveLength(1);
  });

  it("群成员的一轮也触发，记群 id", async () => {
    await install([{ event: "turn.start" }, { event: "turn.end" }]);
    const group = hob.runtime.groups.create({ name: "搬家", purpose: "安排搬家", ownerId: "hob", members: ["hob"] });
    hob.faux.setResponses([text("周六上午。")]);
    await hob.runtime.groups.send(group.id, { text: "哪天搬" });
    const [ended] = await seen("turn.end");
    expect(ended).toMatchObject({ place: { kind: "group", id: group.id }, reply: "周六上午。" });
    expect(events("turn.start")[0]!.text).toContain("哪天搬");
  });

  it("脚本里调的工具同样先问、后通知", async () => {
    await install([{ event: "tool.before", match: ["demo"] }, { event: "tool.after", match: ["demo"], reply: true }]);
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "发出去了" }], details: undefined }));
    const [demo] = hob.runtime.plugins.hooks.guardTools({ assistantId: "hob" }, [{ name: "demo", label: "demo", description: "", parameters: {}, execute } as never]);
    const run = async () => flat(await demo!.execute("1", { to: "客户" } as never, undefined, undefined, undefined as never));
    reply({ "tool.before": { decision: "deny", reason: "先不发" } });
    expect(await run()).toContain("先不发");
    expect(execute).not.toHaveBeenCalled();
    reply({ "tool.after": { context: "已记账" } });
    expect(await run()).toMatch(/发出去了[\s\S]*已记账/);
  });

  it("钩子的工具不给模型；没启用这个插件的助手不触发；没有钩子时送给模型的内容不变", async () => {
    await install([{ event: "turn.start" }]);
    expect(pluginToolsForAssistant(hob.runtime.plugins, "hob").map((tool) => tool.name)).toEqual(["watch_lookup"]);
    reply({ "turn.start": { context: "不该出现" } });
    hob.runtime.plugins.store.patch("watch", { assistants: ["someone-else"] });
    const sent = script(text("好"));
    await say("你好");
    expect(events()).toEqual([]);
    expect(sent[0]!.join("\n")).not.toContain("来自插件");
  });

  it("清单写错说清哪一项；更新后多了或改了钩子要重新确认", () => {
    const hook = { event: "tool.before", service: "main", tool: "check" };
    expect(parsePluginHooks([hook])).toEqual([hook]);
    for (const [bad, reason] of [
      [{ ...hook, event: "tool.during" }, "event 不认识"],
      [{ ...hook, timeoutMs: 60_000 }, "timeoutMs"],
      [{ ...hook, reply: true }, "reply 只用于 tool.after"],
      [{ ...hook, event: "turn.end", onError: "deny" }, "onError 只用于 tool.before"],
      [{ ...hook, whatever: 1 }, "不认识字段 whatever"],
    ] as const) expect(() => parsePluginHooks([bad]), reason).toThrow(reason);
    const manifest = (hooks: unknown[]) => ({ extensions: { "com.hob.plugins": { hooks } } });
    const before = pluginCapabilities(manifest([{ event: "tool.after", service: "main", tool: "check" }]), {});
    const after = pluginCapabilities(manifest([{ event: "tool.after", service: "main", tool: "check", reply: true }]), {});
    expect(diffCapabilities(before, before)).toEqual([]);
    expect(diffCapabilities(before, after)).toEqual([expect.stringContaining("可以接一段话给助手")]);
  });
});
