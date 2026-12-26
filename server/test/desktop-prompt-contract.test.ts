import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appScriptTools } from "../src/apps-tools.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { LOGIN_DESCRIPTION_PLAIN } from "../src/login.ts";
import { buildSystemPrompt, buildWorkerPrompt, desktopPromptLines, loginLine } from "../src/prompt.ts";
import { writeSecret } from "../src/secrets.ts";
import { hobBuiltinSkillFile } from "../src/skills.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";
import { fileOf, readFileSync } from "./stored-files.ts";

const execFileAsync = promisify(execFile);

const EXEC_ONLY_DESKTOP_TOOLS = [
  "desktop_window",
  "desktop_screenshot",
  "desktop_action",
  "browser",
  "desktop_app",
] as const;

const ALL_DESKTOP_TOOLS = [
  ...EXEC_ONLY_DESKTOP_TOOLS,
  "desktop_screen",
] as const;

async function startMinimalDesktopd(token = "mock-desktop-token-9f3a") {
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "2.0.0-test",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities: [...MULTI_SCREEN_CAPABILITIES, "screen-files", "windows", "exec", "desktop-apps"],
        screens: [],
      });
    }
    return sendJson(res, 200, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function enableDesktop(hob: TestHob, url: string, token: string) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { enabled: true, url });
  writeSecret(hob.home, "desktop:token", token);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("云桌面提示词与能力开关契约（正反对照）", () => {
  const baseSettings = {
    timezone: "Asia/Shanghai",
    aboutYou: { name: "", language: "", notes: "" },
    memory: "off" as const,
  };

  it("没开云桌面（对照）：助手与任务都不暗示云桌面能力，助手仅列出未启用", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      store.saveJob({
        id: "t-no-desk",
        assistantId: "hob",
        title: "整理数据",
        instruction: "",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });
      const routerPrompt = buildSystemPrompt(store, "hob", {
        ...baseSettings,
        desktopEnabled: false,
        abilities: { exec: true, write: true, image: false },
      });
      const workerPrompt = buildWorkerPrompt(store, "t-no-desk", {
        ...baseSettings,
        desktopEnabled: false,
        abilities: { exec: true, write: true, image: false },
      });

      expect(routerPrompt).toContain("未启用的能力：");
      expect(routerPrompt).toContain("云桌面");
      for (const prompt of [routerPrompt, workerPrompt]) {
        expect(prompt).not.toContain("browser 工具");
        expect(prompt).not.toContain("在哪里执行");
        expect(prompt).not.toContain("desktop_app");
        expect(prompt).not.toContain("desktop_screen");
        expect(prompt).not.toContain("desktop_window");
        expect(prompt).not.toContain("desktop_screenshot");
        expect(prompt).not.toContain("desktop_action");
      }
    } finally {
      hob.close();
    }
  });

  it("开启云桌面但关闭执行能力（对照）：两端不暗示 browser、桌面命令、装软件、GUI 操作或桌面应用托管", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      store.saveJob({
        id: "t-no-exec",
        assistantId: "hob",
        title: "检查资料",
        instruction: "",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });

      for (const write of [true, false]) {
        const abilities = { exec: false, write, image: false };
        const routerPrompt = buildSystemPrompt(store, "hob", { ...baseSettings, desktopEnabled: true, abilities });
        const workerPrompt = buildWorkerPrompt(store, "t-no-exec", { ...baseSettings, desktopEnabled: true, abilities });

        for (const prompt of [routerPrompt, workerPrompt]) {
          expect(prompt).toContain("当前未开启执行命令能力");
          expect(prompt).toContain("desktop_screen");
          expect(prompt).not.toContain("## 在哪里执行");
          expect(prompt).toContain("不构成进程或磁盘安全隔离");
          expect(prompt).not.toContain("browser 工具");
          expect(prompt).not.toContain("用 bash 并写");
          expect(prompt).not.toContain("desktop_app");
          expect(prompt).not.toContain("desktop_window");
          expect(prompt).not.toContain("desktop_screenshot");
          expect(prompt).not.toContain("desktop_action");
          expect(prompt).not.toContain("装软件");
          expect(prompt).not.toContain("copy_files");
        }
        expect(workerPrompt).toContain("不能新建或删除长期屏");
      }
    } finally {
      hob.close();
    }
  });

  it("开启云桌面且开启执行能力（正例）：两端同步多屏、文件、窗口、命令/装软件、应用分工、克制与诚实边界", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      store.saveJob({
        id: "t-full-desk",
        assistantId: "hob",
        title: "处理素材",
        instruction: "",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });

      const opts = {
        ...baseSettings,
        desktopEnabled: true,
        credentialsEnabled: true,
        totpSetupEnabled: true,
        passkeysEnabled: true,
        abilities: { exec: true, write: true, image: false },
      };
      const routerPrompt = buildSystemPrompt(store, "hob", opts);
      const workerPrompt = buildWorkerPrompt(store, "t-full-desk", opts);

      for (const prompt of [routerPrompt, workerPrompt]) {
        // 已移除过时的「同一个浏览器」与「所有助手共用」说法
        expect(prompt).not.toContain("你和任务用的是同一个云桌面浏览器");
        expect(prompt).not.toContain("登录信息所有助手共用，登一次就行");

        // 核心能力与清晰分工
        expect(prompt).toContain("- desktop：云桌面，一台独立的 Linux，带屏幕，浏览器和图形程序开在这里");
        expect(prompt).toContain("网页上的事用 browser 工具：网页总是在云桌面你当前的屏幕上打开，和你的命令在哪里执行没有关系；它直接接着当前打开的页面，换页面时再 goto 或 open");
        expect(prompt).toContain("desktop_window、desktop_screenshot 和 desktop_action");
        expect(prompt).toContain('用 bash 并写 computer: "desktop"，程序会显示在当前屏幕上');
        // 只有一套说法：旧工具名和说不清指哪台的「本机」都不再出现
        expect(prompt).not.toMatch(/desktop_exec|desktop_files|playwright-cli|跑在 Hob 本机|拉回本机/);
        expect(prompt).toContain("desktop_app");
        expect(prompt).toContain("start_app");
        expect(prompt).toContain("copy_files");
        expect(prompt).toContain("普通工作按需使用，不强求开新屏、装软件或托管");

        // 多屏、登录隔离、临时屏文件取回与诚实边界
        expect(prompt).toContain("临时屏");
        expect(prompt).toContain("长期屏");
        expect(prompt).toContain("独立登录");
        expect(prompt).toContain("每次仅单次允许，同屏同账号两步登录仍保留短时复用");
        expect(prompt).toContain("结束前先用 copy_files 复制到别处");
        expect(prompt).toContain("独立登录只是浏览器登录态隔离，不是进程或磁盘安全隔离");
        expect(prompt).toContain("未托管的桌面程序不会自动重启");
        expect(prompt).toContain("hob-guide");
        expect(prompt).toContain(loginLine(true, true));

        // 界面开关由手册说明，不作为助手可直接调用的工具。
        expect(prompt).not.toContain("常驻应用看板");
        expect(prompt).not.toContain("保持运行");
      }

      expect(routerPrompt).toContain("start_job 的 desktop");
      expect(workerPrompt).toContain("任务不能新建或删除长期屏");
      expect(LOGIN_DESCRIPTION_PLAIN).toContain("共享登录屏幕之间共用登录态，独立登录屏幕各自单独保存");
      expect(desktopPromptLines({ role: "router", abilities: { exec: true, write: false, image: false } })[0]).toContain("云桌面里的文件可以看，不能复制到别处");
    } finally {
      hob.close();
    }
  });
});

describe("真实会话与脚本工具注册核实（假模型、无真实模型调用）", () => {
  it("Router 与 Worker 按能力开关挂载一致的提示词和工具，bash 脚本里能用 browser", async () => {
    const desktopd = await startMinimalDesktopd();
    const hob = makeHob({}, { memory: "off" });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({
        ...base,
        id: "reviewer",
        name: "只读审核",
        duty: "审核材料",
        primary: false,
        pinned: false,
        abilities: { exec: false, write: false, image: false },
      });

      const opened: Array<{
        file: string;
        tools: string[];
        prompt: string;
        bashSpawnHook?: (arg: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { env: NodeJS.ProcessEnv };
      }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await origOpen(options);
        opened.push({
          file: fileOf(options.log),
          tools: result.session.getActiveToolNames(),
          prompt: result.session.systemPrompt,
          bashSpawnHook: options.bashSpawnHook as never,
        });
        return result;
      });

      // 1. 正常开启 exec 的 Router 与 Worker
      hob.faux.setResponses([text("已收到")]);
      await hob.runtime.router.send("hob", { text: "看一下安排" });
      await hob.runtime.router.waitIdle("hob");

      hob.faux.setResponses([call("report", { outcome: "done", result: "已完成核对" }), text("收到结果")]);
      await hob.runtime.jobs.start("hob", { title: "核对清单", instruction: "核对交付清单" });
      await hob.runtime.jobs.waitIdle();

      // 2. 关闭 exec + write 的 Router 与 Worker（对照）
      hob.faux.setResponses([text("只读确认")]);
      await hob.runtime.router.send("reviewer", { text: "查看说明" });
      await hob.runtime.router.waitIdle("reviewer");

      hob.faux.setResponses([call("report", { outcome: "done", result: "审核完毕" }), text("已通知")]);
      await hob.runtime.jobs.start("reviewer", { title: "只读审核任务", instruction: "只读核查" });
      await hob.runtime.jobs.waitIdle();

      const routerExec = opened.find((item) => item.file.endsWith("/assistants/hob/router.jsonl"))!;
      const workerExec = opened.find((item) => item.file.includes("/assistants/hob/jobs/") && item.file.endsWith("worker.jsonl"))!;
      const routerNoExec = opened.find((item) => item.file.endsWith("/assistants/reviewer/router.jsonl"))!;
      const workerNoExec = opened.find((item) => item.file.includes("/assistants/reviewer/jobs/") && item.file.endsWith("worker.jsonl"))!;

      // 正例：exec=true 拥有全部桌面工具且提示词同步
      for (const item of [routerExec, workerExec]) {
        for (const toolName of ALL_DESKTOP_TOOLS) {
          expect(item.tools, `${item.file} missing ${toolName}`).toContain(toolName);
        }
        expect(item.tools).toContain("bash");
        expect(item.tools).toContain("start_app");
        expect(item.tools).toContain("copy_files");
        expect(item.prompt).toContain("browser 工具");
        expect(item.prompt).toContain("desktop_app");
      }

      // 对照：exec=false 不注册 bash / browser / desktop_app / GUI 工具，提示词也不暗示拥有权限
      for (const item of [routerNoExec, workerNoExec]) {
        for (const toolName of [...EXEC_ONLY_DESKTOP_TOOLS, "bash", "start_app"]) {
          expect(item.tools, `${item.file} should not expose ${toolName}`).not.toContain(toolName);
        }
        expect(item.tools).toContain("read");
        expect(item.tools).not.toContain("copy_files");
        expect(item.tools).toContain("desktop_screen");
        expect(item.tools).toContain("login");
        expect(item.prompt).toContain("当前未开启执行命令能力");
        expect(item.prompt).not.toContain("browser 工具");
        expect(item.prompt).not.toContain("desktop_app");
      }

      // 核实 Router 与 Worker 的 bash Node 脚本中 tools.$list() 只有 browser，不放行其他桌面控制工具
      for (const item of [routerExec, workerExec]) {
        const spawned = item.bashSpawnHook!({ command: "node", cwd: hob.home, env: { ...process.env } });
        const { stdout } = await execFileAsync(
          process.execPath,
          ["--input-type=module", "-e", "console.log(JSON.stringify((await tools.$list()).map(t => t.name)))"],
          { env: spawned.env },
        );
        const scriptNames = JSON.parse(stdout) as string[];
        expect(scriptNames).toContain("browser");
        for (const forbidden of [...EXEC_ONLY_DESKTOP_TOOLS.filter((name) => name !== "browser"), "desktop_screen", "login"]) {
          expect(scriptNames).not.toContain(forbidden);
        }
      }
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("定时检查脚本（routines.ts）与 Hob 应用脚本（appScriptTools）均不注册任何云桌面工具或浏览器环境", async () => {
    const desktopd = await startMinimalDesktopd();
    const hob = makeHob({}, { memory: "off" });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      // 1. 定时检查脚本：真实跑一次 runNow，核实 tools.$list() 无云桌面工具且 routines.ts 不注入任何新的云桌面/浏览器变量
      const envSpy = vi.spyOn(hob.runtime.scriptTools, "environment");
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "巡检脚本权限核对",
        instruction: "检查变化",
        schedules: ["0 9 * * *"],
        check: {
          script: `node --input-type=module -e 'const names = (await tools.$list()).map(t => t.name); console.log(JSON.stringify({ names, hasHobDesktopUrl: Boolean(process.env.HOB_DESKTOP_URL), hasHobDesktopToken: Boolean(process.env.HOB_DESKTOP_TOKEN), endpoint: process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT ?? null }));'`,
          then: "notify",
        },
      });
      const checkResult = await hob.runtime.routines.runNow(routine.id);
      expect(checkResult.outcome).toBe("notify");
      const notifyItem = [...hob.runtime.router.items("hob").items]
        .reverse()
        .find((item) => item.kind === "assistant" && item.text.includes("hasHobDesktopUrl"));
      expect(notifyItem && notifyItem.kind === "assistant").toBe(true);
      const jsonLine = (notifyItem as { text: string }).text.trim().split("\n").pop()!;
      const parsed = JSON.parse(jsonLine) as {
        names: string[];
        hasHobDesktopUrl: boolean;
        hasHobDesktopToken: boolean;
        endpoint: string | null;
      };
      expect(parsed.names).toContain("find_knowledge");
      for (const desktopTool of [...ALL_DESKTOP_TOOLS, "login"]) {
        expect(parsed.names).not.toContain(desktopTool);
      }
      expect(parsed.hasHobDesktopUrl).toBe(false);
      expect(parsed.hasHobDesktopToken).toBe(false);
      // routines.ts 不为定时检查创建 DesktopToolSession，也不注入属于本测试 desktopd 的 CDP endpoint
      expect(parsed.endpoint ?? "").not.toContain(desktopd.url);
      expect(envSpy).toHaveBeenCalled();
      const passedEnv = envSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(passedEnv.HOB_DESKTOP_URL).toBeUndefined();
      expect(passedEnv.HOB_DESKTOP_TOKEN).toBeUndefined();
      expect(passedEnv.HOB_DESKTOP_TOKEN_FILE).toBeUndefined();

      // 2. Hob 应用脚本（appScriptTools）：不含任何云桌面工具，含 $notify / $handoff
      const appTools = await appScriptTools(hob.runtime, {
        id: "sample-board",
        name: "示例看板",
        summary: "记录指标",
        assistantId: "hob",
        dir: join(hob.home, "sample-board"),
        web: true,
        access: "private",
        running: false,
        status: "stopped",
        since: new Date().toISOString(),
        autostart: true,
        createdAt: new Date().toISOString(),
      });
      const appToolNames = appTools.map((tool) => tool.name);
      expect(appToolNames).toContain("$notify");
      expect(appToolNames).toContain("$handoff");
      for (const desktopTool of [...ALL_DESKTOP_TOOLS, "login"]) {
        expect(appToolNames).not.toContain(desktopTool);
      }
    } finally {
      hob.runtime.scriptTools.close();
      hob.close();
      await desktopd.close();
    }
  });

  it("提示词和手册不泄露密钥，手册说明按屏保持运行、区域设置和删屏影响", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const desktopToken = "desktop-secret-token-xyz987";
      const proxyPass = "proxy-secret-pass-654abc";
      const appSecret = "app-secret-key-321def";

      enableDesktop(hob, "http://127.0.0.1:16080", desktopToken);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        general: { proxy: `http://demo:${proxyPass}@127.0.0.1:8888` },
      });
      hob.runtime.apps.save({
        id: "demo-svc",
        name: "示例服务",
        summary: "测试服务",
        assistantId: "hob",
        dir: join(hob.home, "demo-svc"),
        web: true,
        access: "key",
        accessKey: appSecret,
        running: true,
        status: "running",
        since: new Date().toISOString(),
        autostart: true,
        createdAt: new Date().toISOString(),
      });
      hob.runtime.store.saveJob({
        id: "t-hygiene",
        assistantId: "hob",
        title: "核对",
        instruction: "",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      });

      const base = {
        timezone: "Asia/Shanghai",
        aboutYou: { name: "", language: "", notes: "" },
        memory: "off" as const,
        desktopEnabled: true,
        credentialsEnabled: true,
        abilities: { exec: true, write: true, image: false },
        apps: hob.runtime.apps.manageable("hob"),
      };
      const texts = [
        buildSystemPrompt(hob.runtime.store, "hob", base),
        buildWorkerPrompt(hob.runtime.store, "t-hygiene", base),
        readFileSync(hobBuiltinSkillFile("hob-guide"), "utf8"),
        readFileSync(hobBuiltinSkillFile("hob-guide").replace("SKILL.md", "references/desktop-and-login.md"), "utf8"),
        readFileSync(hobBuiltinSkillFile("hob-guide").replace("SKILL.md", "references/apps.md"), "utf8"),
        readFileSync(hobBuiltinSkillFile("hob-apps"), "utf8"),
        readFileSync(hobBuiltinSkillFile("hob-routine-check"), "utf8"),
      ];

      for (const content of texts) {
        expect(content).not.toContain(desktopToken);
        expect(content).not.toContain(proxyPass);
        expect(content).not.toContain(appSecret);
      }

      // 手册覆盖已确认的文件抽屉、临时屏清理、独立登录单次允许+两步复用、旧镜像升级与部署权限持久化边界
      const guide = texts[3]!;
      expect(guide).toContain("文件抽屉");
      expect(guide).toContain("copy_files");
      expect(guide).not.toMatch(/desktop_exec|desktop_files/);
      expect(guide).toContain("收件");
      expect(guide).toContain("下载");
      expect(guide).toContain("临时屏幕的文件会在任务结束后一并清理");
      expect(guide).toContain("独立登录");
      expect(guide).toContain("提交后连续同源");
      expect(guide).toContain("10 分钟内沿用同屏同条目的批准");
      expect(guide).toContain("DESKTOP_ALLOW_SUDO");
      expect(guide).toContain("hob-pkg");
      expect(guide).toContain("旧版 `hob-desktop` 镜像升级提示");
      expect(guide).toContain("不是容器内进程或磁盘安全隔离");
      expect(guide).toContain("没有托管的程序退出后不会自动重启");
      expect(guide).not.toContain("常驻应用看板");
      expect(guide).toContain("「更多」→「保持运行」");
      expect(guide).toContain("临时屏不支持这个开关");
      expect(guide).toContain("占用一个屏幕名额");
      expect(guide).toContain("「出口代理预设」和「屏幕区域与网络」默认收起");
      expect(guide).toContain("收件箱、下载目录中的文件都会永久删除");
    } finally {
      hob.close();
    }
  });
});
