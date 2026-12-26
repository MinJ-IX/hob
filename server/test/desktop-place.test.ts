// 云桌面当成一个地方：真的 connect.mjs --serve，经真的 WebSocket，用会话里的命令和文件工具。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import { LINK_IDLE } from "../src/computers/desktop.ts";
import { copyFilesTool, computerTools, bringHere } from "../src/computers/session-tools.ts";
import { DesktopToolSession, desktopScreenUsers, rememberFilledSecret } from "../src/desktop-tools.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolArgs, toolTitle } from "../src/transcript.ts";
import { redactedLines } from "../src/sandbox/session-tools.ts";
import { sandboxFor } from "../src/sandbox/index.ts";
import { buildProgram, fakeDesktop } from "./fake-desktop.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const built = vi.hoisted(() => ({ path: "" }));
vi.mock("../src/computers/program.ts", async (original) => {
  const real = await original<typeof import("../src/computers/program.ts")>();
  return { ...real, builtProgram: () => built.path ? real.builtProgram(built.path) : undefined };
});

let dir = "";
beforeAll(async () => { const program = await buildProgram(); dir = program.dir; built.path = program.path; }, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function setup(options: Parameters<typeof fakeDesktop>[0] = {}) {
  const desktop = await fakeDesktop(options);
  const hob = makeHob({}, { memory: "off" });
  desktop.enable(hob);
  let exec = true;
  const session = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { allowExec: () => exec });
  const computers = hob.runtime.computers.session("hob", () => [hob.home], undefined, session)!;
  const tools = computerTools([], ["bash", "read", "write", "ls"], hob.home, computers);
  const copy = copyFilesTool(computers, sandboxFor(hob.home), hob.home);
  const run = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const tool = [...tools, copy].find((item) => item.name === name)!;
    const result = await tool.execute("call", args, signal, undefined, undefined as never);
    return result.content.map((block) => block.type === "text" ? block.text : "").join("");
  };
  const bash = (command: string, signal?: AbortSignal) => run("bash", { command, computer: "desktop" }, signal);
  return { desktop, hob, session, computers, tools, run, bash, setExec: (value: boolean) => { exec = value; }, close: async () => { await session.dispose(); hob.close(); await desktop.close(); } };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("云桌面作为一个地方", () => {
  it("第一次用时推程序、接一次，命令和文件工具共用；相对路径从家目录算", async () => {
    const t = await setup();
    try {
      expect(t.tools.find((tool) => tool.name === "bash")!.parameters.properties.computer).toMatchObject({ enum: ["desktop", "hob"], description: expect.stringContaining("desktop（云桌面，你当前的屏幕）") });
      expect((await t.bash("pwd")).trim()).toBe(t.desktop.home);
      await t.run("write", { path: "notes/a.txt", computer: "desktop", content: "你好\n" });
      expect(readFileSync(join(t.desktop.home, "notes/a.txt"), "utf8")).toBe("你好\n");
      expect(await t.run("read", { path: "notes/a.txt", computer: "desktop" })).toContain("你好");
      expect(await t.run("ls", { path: `desktop:${t.desktop.home}` })).toContain("notes/");
      expect(t.desktop.requests.filter((item) => item === "PUT /api/link-program")).toHaveLength(1);
      expect(t.desktop.links).toBe(1);
      expect(await t.bash("echo out; echo err >&2; exit 3")).toMatch(/out[\s\S]*code 3/);
    } finally { await t.close(); }
  }, 60_000);

  it("copy_files 在 Hob 和云桌面之间复制文件夹；desktop:/ 的文件能取到 Hob 这边；关了执行命令就都不能用", async () => {
    const t = await setup();
    try {
      mkdirSync(join(t.hob.home, "work/pack/sub"), { recursive: true });
      writeFileSync(join(t.hob.home, "work/pack/sub/b.txt"), "内容");
      await t.run("copy_files", { from: `hob:${join(t.hob.home, "work/pack")}`, to: `desktop:${t.desktop.home}/inbox` });
      expect(readFileSync(join(t.desktop.home, "inbox/pack/sub/b.txt"), "utf8")).toBe("内容");
      await t.run("copy_files", { from: `desktop:${t.desktop.home}/inbox/pack/sub`, to: `hob:${join(t.hob.home, "back")}` });
      expect(readFileSync(join(t.hob.home, "back/sub/b.txt"), "utf8")).toBe("内容");
      const at = { cwd: t.hob.home, desktop: t.session };
      expect(readFileSync(await bringHere(t.hob.runtime, "hob", `desktop:${t.desktop.home}/inbox/pack/sub/b.txt`, at), "utf8")).toBe("内容");
      writeFileSync(join(t.desktop.home, ".env"), "KEY=1");
      await expect(bringHere(t.hob.runtime, "hob", `desktop:${t.desktop.home}/.env`, at)).rejects.toThrow(".env");
      t.setExec(false);
      await expect(t.bash("true")).resolves.toContain("未开启执行能力");
      await expect(t.run("read", { path: "inbox/pack/sub/b.txt", computer: "desktop" })).resolves.toContain("未开启执行能力");
      await expect(bringHere(t.hob.runtime, "hob", `desktop:${t.desktop.home}/inbox/pack/sub/b.txt`, at)).rejects.toThrow("未开启执行能力");
      expect(t.hob.runtime.computers.session("hob", () => [t.hob.home], undefined, t.session)).toBeUndefined();
    } finally { await t.close(); }
  }, 60_000);

  it("取消正在跑的命令、从桌面那头断开，进程都结束，原因说清楚", async () => {
    const t = await setup();
    try {
      const pidFile = join(t.desktop.home, "pid");
      const start = async (signal?: AbortSignal) => {
        rmSync(pidFile, { force: true });
        const running = t.bash("echo $$ > pid; sleep 60; true", signal);
        running.catch(() => {});
        await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
        return { running, pid: Number(readFileSync(pidFile, "utf8")) };
      };
      const stop = new AbortController();
      const cancelled = await start(stop.signal);
      expect(desktopScreenUsers(t.hob.runtime).hob).toHaveLength(1);
      stop.abort();
      await expect(cancelled.running).resolves.toContain("aborted");
      await waitFor(() => !alive(cancelled.pid));
      await waitFor(() => desktopScreenUsers(t.hob.runtime).hob === undefined);
      const dropped = await start();
      await t.desktop.cut();
      expect(await dropped.running).toContain("云桌面的连接断了，没有跑完的命令已经结束");
      await waitFor(() => !alive(dropped.pid));
      // 下一条命令重新接上
      expect(await t.bash("echo again")).toContain("again");
    } finally { await t.close(); }
  }, 60_000);

  it("接管、别的任务占用、切屏、别人的屏幕和旧镜像都拦住", async () => {
    const t = await setup();
    try {
      const control = vi.spyOn(t.hob.runtime.desktopControl, "state").mockReturnValue({ taken: true } as never);
      await expect(t.bash("true")).resolves.toContain("用户正在操作云桌面");
      await expect(t.run("read", { path: "x", computer: "desktop" })).resolves.toContain("用户正在操作云桌面");
      control.mockRestore();

      const other = new DesktopToolSession(t.hob.runtime, "hob", false, "整理资料");
      const running = (await other.computer()).spawn("sleep", ["30"], { cwd: t.desktop.home, env: {} });
      running.stdout!.resume(); running.stderr!.resume();
      await expect(t.bash("true")).resolves.toContain("任务「整理资料」正在用浏览器");
      await other.dispose();

      // 拿到以后被接管、切屏，手上这份也不能再用
      const link = await t.session.computer();
      const temp = await t.hob.runtime.desktopScreens.createScreen({ assistantId: "hob", name: "另一块", kind: "named" });
      const sleeping = t.bash("sleep 30");
      sleeping.catch(() => {});
      await new Promise((done) => setTimeout(done, 500));
      await t.session.switchScreen(temp.id);
      expect(await sleeping).toContain("已切换云桌面屏幕");
      expect(() => link.spawn("true", [], { cwd: t.desktop.home, env: {} })).toThrow("已切换云桌面屏幕");
      await t.bash("true");
      expect(t.desktop.requests).toContain(`WS /link/${temp.id}`);

      const stranger = new DesktopToolSession(t.hob.runtime, "hob", false, undefined, false, undefined, undefined, { screenId: "someone-else" });
      await expect(stranger.computer()).rejects.toThrow("不存在或不属于当前助手");
      await stranger.dispose();
    } finally { await t.close(); }
  }, 60_000);

  it("旧镜像没有 link、Hob 没构建出程序，说清楚怎么办", async () => {
    const t = await setup({ capabilities: ["exec"] });
    try {
      await expect(t.bash("true")).resolves.toContain("请更新 hob-desktop 镜像。浏览器不受影响");
      expect(t.desktop.requests.filter((item) => item.startsWith("WS"))).toHaveLength(0);
    } finally { await t.close(); }
    const fresh = await setup();
    const path = built.path;
    try {
      built.path = "";
      await expect(fresh.bash("true")).resolves.toContain("还没有构建出 connect.mjs");
    } finally { built.path = path; await fresh.close(); }
  }, 60_000);

  it("命令输出和读到的文字抹掉代填的密码；装回软件时补一句；闲置一会儿关掉连接", async () => {
    const t = await setup({ capabilities: ["link", "system-packages"], packages: () => ({ manifest: { apt: ["ffmpeg"] }, restoreState: { status: "running" } }) });
    const idle = LINK_IDLE.ms;
    LINK_IDLE.ms = 300;
    try {
      rememberFilledSecret(t.hob.runtime, "hob", "hunter2-password");
      writeFileSync(join(t.desktop.home, "secret.txt"), "pw=hunter2-password\n");
      const out = await t.bash("printf 'a hunter2-'; sleep 0.3; printf 'password b\\n'; cat secret.txt");
      expect(out).toContain("a •••• b");
      expect(out).not.toContain("hunter2");
      expect(out).toContain("正在装回以前装过的软件：ffmpeg");
      expect(await t.bash("nope-command")).toContain("正在装回以前装过的软件");
      expect(await t.run("read", { path: "secret.txt", computer: "desktop" })).toContain("pw=••••");
      // 桌面令牌和纯数字验证码；别的长数字不挖
      rememberFilledSecret(t.hob.runtime, "hob", "482913");
      const codes = await t.bash(`echo code=482913 long=9948291300 tok=${t.desktop.token}`);
      expect(codes).toContain("code=•••• long=9948291300");
      expect(codes).not.toContain(t.desktop.token);
      // 引擎另存的完整输出里也没有
      const big = await t.bash("yes pw=hunter2-password | head -n 20000");
      const saved = /Full output: ([^\]\n]+)/.exec(big)![1]!;
      expect(readFileSync(saved, "utf8")).not.toContain("hunter2");
      rmSync(saved);
      await waitFor(() => t.desktop.links === 0);
      expect(await t.bash("echo back")).toContain("back");
    } finally { LINK_IDLE.ms = idle; await t.close(); }
  }, 60_000);
});

describe("云桌面在会话里", () => {
  it("开了云桌面：对话、群、任务的命令和文件工具能写 desktop，应用的 computer 参数不能；没开执行就没有 bash", async () => {
    const desktop = await fakeDesktop();
    const hob = makeHob({}, { memory: "off" });
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      const group = hob.runtime.groups.create({ name: "协作", purpose: "测试", ownerId: "hob", members: ["hob"] });
      desktop.enable(hob);
      let opened: Record<string, { name: string; parameters: any }[]> = {};
      const open = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await open(options);
        const key = options.log.path.endsWith("worker.jsonl") ? "worker" : options.log.path.includes(group.id) ? "group" : "router";
        opened[key] = result.session.agent.state.tools as never;
        return result;
      });
      const assistant = hob.runtime.store.assistant("hob")!;
      for (const exec of [false, true]) {
        hob.runtime.store.saveAssistant({ ...assistant, abilities: { exec, write: true, image: true } });
        opened = {};
        await hob.runtime.router.ensure("hob");
        await hob.runtime.router.ensure("hob", { groupId: group.id });
        hob.faux.setResponses([call("report", { outcome: "done", result: "ok" }), text("ok")]);
        await hob.runtime.jobs.start("hob", { title: "任务", instruction: "测试" });
        await hob.runtime.jobs.waitIdle();
        for (const key of ["router", "group", "worker"]) {
          const tools = opened[key]!, names = tools.map((tool) => tool.name);
          expect(names).not.toContain("desktop_exec");
          expect(names).not.toContain("desktop_files");
          expect(names.includes("bash"), key).toBe(exec);
          expect(tools.find((tool) => tool.name === "read")!.parameters.properties.computer?.enum ?? [], key).toEqual(exec ? ["desktop", "hob"] : []);
          if (exec) expect(names).toContain("copy_files");
          for (const tool of tools.filter((item) => item.name === "start_app")) expect(tool.parameters.properties.computer?.enum ?? []).not.toContain("desktop");
        }
        await hob.runtime.router.releaseSessions();
      }
      await expect(hob.runtime.computers.checkCwd("desktop:/data/home", "hob")).rejects.toThrow("desktop_app");
    } finally { hob.close(); await desktop.close(); }
  }, 60_000);

  it("任务里的命令记进活动和统计，对话里的大输出落盘；写了 timeout 的不被对话时限切掉，停止对话立即结束进程", async () => {
    const desktop = await fakeDesktop();
    const hob = makeHob({}, { memory: "off" });
    try {
      desktop.enable(hob);
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      const bash = (command: string, more = {}) => call("bash", { command, computer: "desktop", ...more });
      hob.faux.setResponses([bash("echo worker-run"), call("report", { outcome: "done", result: "已执行" }), text("完成")]);
      const job = await hob.runtime.jobs.start("hob", { title: "桌面执行测试", instruction: "在云桌面跑命令" });
      await hob.runtime.jobs.waitIdle();
      const finished = hob.runtime.store.job(job.id)!;
      expect(finished.status).toBe("done");
      expect(finished.stats.commands).toBe(1);
      expect(finished.activity.some((line) => line.verb === "跑" && line.text.includes("echo worker-run"))).toBe(true);

      hob.runtime.router.stallOverrideMs = 1500;
      const send = async (command: string, more = {}) => {
        hob.faux.setResponses([bash(command, more), text("好")]);
        await hob.runtime.router.send("hob", { text: command });
      };
      const results = async () => (await hob.runtime.router.ensure("hob")).session!.messages.flatMap((message) => message.role === "toolResult" && message.toolName === "bash" ? [message.content.map((block) => block.type === "text" ? block.text : "").join("")] : []);
      await send("printf 'X%.0s' $(seq 5500)");
      await hob.runtime.router.waitIdle("hob");
      expect((await results()).at(-1)).toContain("共 5500 字，这里是前 4,000 字；全文：");
      // 云桌面里打开的是外面的网页，Hob 工具的凭据不带进去
      await send("echo tok=[$HOB_TOOLS_TOKEN]");
      await hob.runtime.router.waitIdle("hob");
      expect((await results()).at(-1)).toContain("tok=[]");
      await send("sleep 2; echo explicit-ok", { timeout: 30 });
      await hob.runtime.router.waitIdle("hob");
      expect((await results()).at(-1)).toContain("explicit-ok");
      await send("sleep 30");
      await hob.runtime.router.waitIdle("hob");
      expect((await results()).at(-1)).toContain("没有结束，Hob 停掉了这次调用");
      await waitFor(() => desktopScreenUsers(hob.runtime).hob === undefined);

      await send("echo $$ > pid; sleep 60; true", { timeout: 600 });
      const pidFile = join(desktop.home, "pid");
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
      const pid = Number(readFileSync(pidFile, "utf8"));
      await hob.runtime.router.stop("hob");
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => !alive(pid) && desktopScreenUsers(hob.runtime).hob === undefined);
    } finally { hob.close(); await desktop.close(); }
  }, 60_000);

  it("旧记录里的 desktop_exec、desktop_files 仍有中英文文案", () => {
    expect(activityLabel("desktop_exec", { command: "cd /tmp && ls -la\necho next" })).toBe("云桌面运行：ls -la");
    expect(activityLabel("desktop_exec", {})).toBe("云桌面运行");
    expect(toolTitle("desktop_exec", { command: "cd /data/home && python3 app.py" })).toBe("桌面 · 运行 `python3 app.py`");
    expect(toolArgs("desktop_exec", { command: "echo hi", cwd: "/data/home", timeout: 30 })).toMatchObject({ command: "echo hi" });
    expect(toolTitle("desktop_files", { action: "list" })).toBe("桌面 · 列出文件");
    setLocale("en");
    try {
      expect(toolTitle("desktop_exec", { command: "echo hi" })).toBe("Desktop · Run `echo hi`");
      expect(activityLabel("desktop_files", { action: "list" })).toBe("Desktop · List files");
    } finally { setLocale("zh-CN"); }
  });
});

describe("redactedLines", () => {
  it("密码和汉字断在两段之间也不漏、不乱码；很长的一行不会一直攒着", () => {
    const got: string[] = [];
    const lines = redactedLines((text) => text.replaceAll("sekret", "••••"), (data) => got.push(data.toString()));
    const bytes = Buffer.from("口令 sekret 完\n尾巴sek");
    for (const byte of bytes) lines.push(Buffer.from([byte]));
    lines.push(Buffer.from("ret"));
    lines.end();
    expect(got.join("")).toBe("口令 •••• 完\n尾巴••••");
    got.length = 0;
    lines.push(Buffer.from("x".repeat(10_000)));
    expect(got.join("").length).toBeGreaterThan(5000);
  });
});
