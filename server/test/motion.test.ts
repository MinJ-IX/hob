import { describe, expect, it } from "vitest";
import { FLAME_SERIES, renderAvatar } from "../../shared/avatar-series.ts";
import { PROP_IDS, spriteEyes } from "../../shared/sprites.ts";
import { setCustomFaces } from "../../shared/faces.ts";
import type { CustomProp, Face, HobEvent } from "../../shared/types.ts";
import { activityLabel } from "../src/router-activity.ts";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { call, makeHob, seedPluginSource, text, waitFor } from "./helpers.ts";

const custom: CustomProp = { dx: 2, pal: { p: "#ff00ff" }, art: ["....pppppp......"] };

/** 一个自己做的头像：手上画着那块粉色。 */
const CUSTOM_FACE: Face = { id: "f-motion", name: "粉色", preset: false, flame: custom };

describe("火苗动画", () => {
  it("每个头像都能把眼睛拆出来单独动，拆完拼回去和静态图一样", () => {
    setCustomFaces([CUSTOM_FACE]);
    try {
      for (const id of [...PROP_IDS, CUSTOM_FACE.id, "unknown"]) {
        const rendered = renderAvatar({ series: FLAME_SERIES, sprite: id });
        if (rendered.kind !== "pixel") throw new Error("火苗应该画成像素");
        const { body, eyes } = spriteEyes({ rows: rendered.rows, eyeBg: rendered.eyeBg });
        expect(eyes).toHaveLength(4);
        expect(body.join("")).not.toContain("e");
        const back = body.map((row, y) => [...row].map((ch, x) => (eyes.some(([ex, ey]) => ex === x && ey === y) ? "e" : ch)).join(""));
        expect(back).toEqual(rendered.rows);
      }
    } finally {
      setCustomFaces([]);
    }
  });

  it("工具标签有中文、参数和长度限制", () => {
    const names = ["start_job", "reply_job", "stop_job", "ask_user", "set_rule", "remove_rule", "create_routine", "update_routine", "delete_routine", "send_file", "set_avatar", "create_assistant", "message_assistant", "hand_back", "web_search", "web_fetch", "memory_search", "memory_list", "memory_get", "memory_history", "memory_write", "memory_log", "memory_update", "memory_forget", "memory_store", "lore_get_node", "lore_create_node", "read_skill", "generate_image", "overview", "grep", "find", "ls"];
    for (const name of names) expect(activityLabel(name)).not.toBe("调用工具");
    expect(activityLabel("start_job", { title: "检查磁盘" })).toBe("分派任务：检查磁盘");
    expect(activityLabel("message_assistant", { assistantId: "ops" }, () => "运维")).toBe("交给「运维」");
    expect([...activityLabel("web_search", { query: "火".repeat(60) })]).toHaveLength(24);
  });

  it("查找类和插件/MCP 工具有明确活动文案，无法识别时回退「调用工具」", () => {
    // 查找类：grep / find / ls
    expect(activityLabel("grep", { pattern: "TODO" })).toBe("正在查找：TODO");
    expect(activityLabel("grep", {})).toBe("正在查找");
    expect(activityLabel("find", { pattern: "*.test.ts" })).toBe("正在找文件：*.test.ts");
    expect(activityLabel("find", {})).toBe("正在找文件");
    expect(activityLabel("ls", { path: "/work/src/components" })).toBe("正在翻看：components");
    expect(activityLabel("ls", { path: "docs/design/" })).toBe("正在翻看：design");
    expect(activityLabel("ls", {})).toBe("正在翻看");
    expect(activityLabel("ls", { path: "/" })).toBe("正在翻看");
    expect(activityLabel("ls", { path: "." })).toBe("正在翻看");
    expect(activityLabel("ls", { path: "./" })).toBe("正在翻看");

    // 插件 / MCP 工具：复用 mcpToolDisplay
    const mcpServers = {
      email_search: "email · search",
      "plugin:tracker_": "tracker",
      my_srv: "my-srv",
    };
    expect(activityLabel("email_search", {}, undefined, undefined, mcpServers)).toBe("email · search");
    expect(activityLabel("tracker_list", {}, undefined, undefined, mcpServers)).toBe("tracker · list");
    expect(activityLabel("mcp__my_srv__query", {}, undefined, undefined, mcpServers)).toBe("my-srv · query");
    expect(activityLabel("mcp__calendar__events")).toBe("calendar · events");

    // 对照：拿不到插件名或未知工具时回退「调用工具」
    expect(activityLabel("unknown_tool", {}, undefined, undefined, mcpServers)).toBe("调用工具");
    expect(activityLabel("mcp__invalid")).toBe("调用工具");
  });

  it("常见 bash 命令认出用途，认不出来的照旧显示原文并截断", () => {
    // Git 子命令（含前置参数与前缀外壳）
    expect(activityLabel("bash", { command: "git status" })).toBe("Git · status");
    expect(activityLabel("bash", { command: "git diff --stat" })).toBe("Git · diff");
    expect(activityLabel("bash", { command: "git log -n 5" })).toBe("Git · log");
    expect(activityLabel("bash", { command: 'git commit -m "fix"' })).toBe("Git · commit");
    expect(activityLabel("bash", { command: "git pull" })).toBe("Git · pull");
    expect(activityLabel("bash", { command: "git push origin main" })).toBe("Git · push");
    expect(activityLabel("bash", { command: "git -C /repo status" })).toBe("Git · status");
    expect(activityLabel("bash", { command: "git -c core.pager=cat diff" })).toBe("Git · diff");
    expect(activityLabel("bash", { command: "cd /repo && GIT_PAGER=cat git diff" })).toBe("Git · diff");
    // 对照：无子命令回退原文
    expect(activityLabel("bash", { command: "git --version" })).toBe("正在运行：git --version");

    // 跑测试
    expect(activityLabel("bash", { command: "npm test" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "npm run test:unit" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "pnpm test" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "pytest tests/unit" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "vitest run" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "npx vitest run --maxWorkers=4" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "go test ./..." })).toBe("跑测试");
    expect(activityLabel("bash", { command: "cargo test" })).toBe("跑测试");
    expect(activityLabel("bash", { command: "cd /app && NODE_ENV=test npm run test:e2e" })).toBe("跑测试");
    // 对照：非测试命令回退原文
    expect(activityLabel("bash", { command: "npm run build" })).toBe("正在运行：npm run build");
    expect(activityLabel("bash", { command: "go build ./..." })).toBe("正在运行：go build ./...");

    // 安装依赖
    expect(activityLabel("bash", { command: "npm install" })).toBe("安装依赖");
    expect(activityLabel("bash", { command: "npm ci" })).toBe("安装依赖");
    expect(activityLabel("bash", { command: "pnpm install" })).toBe("安装依赖");
    expect(activityLabel("bash", { command: "pip install requests" })).toBe("安装依赖");
    expect(activityLabel("bash", { command: "cd /app && PIP_NO_CACHE_DIR=1 python3 -m pip install flask" })).toBe("安装依赖");
    // 对照：非安装命令回退原文
    expect(activityLabel("bash", { command: "pip list" })).toBe("正在运行：pip list");

    // 运行脚本
    expect(activityLabel("bash", { command: "python scripts/sync.py --all" })).toBe("运行脚本：sync.py");
    expect(activityLabel("bash", { command: "python3 -u /work/export.py" })).toBe("运行脚本：export.py");
    expect(activityLabel("bash", { command: "node scripts/build.mjs" })).toBe("运行脚本：build.mjs");
    expect(activityLabel("bash", { command: "node index.js" })).toBe("运行脚本：index.js");
    expect(activityLabel("bash", { command: "node --import tsx server/src/boot.ts" })).toBe("运行脚本：boot.ts");
    expect(activityLabel("bash", { command: "bash scripts/deploy.sh" })).toBe("运行脚本：deploy.sh");
    expect(activityLabel("bash", { command: "cd /work && ENV=prod python3 scripts/run.py" })).toBe("运行脚本：run.py");
    // 对照：内联代码而不是脚本文件，回退原文
    expect(activityLabel("bash", { command: 'python3 -c "print(1)"' })).toBe('正在运行：python3 -c "print(…');
    expect(activityLabel("bash", { command: 'node -e "1+1"' })).toBe('正在运行：node -e "1+1"');
    expect(activityLabel("bash", { command: 'bash -lc "echo hi"' })).toBe('正在运行：bash -lc "echo hi"');

    // 请求网址
    expect(activityLabel("bash", { command: "curl -sS https://api.example.com/v1/items" })).toBe("请求网址：api.example.com");
    expect(activityLabel("bash", { command: 'curl -X POST -H "Authorization: Bearer tok" -o out.json https://svc.example.org/hook' })).toBe("请求网址：svc.example.org");
    expect(activityLabel("bash", { command: "wget -q -O /tmp/a.tgz https://dl.example.com/a.tgz" })).toBe("请求网址：dl.example.com");
    expect(activityLabel("bash", { command: "cd /tmp && HTTPS_PROXY=http://p:8080 curl https://status.example.com" })).toBe("请求网址：status.example.com");
    // 对照：无有效域名回退原文
    expect(activityLabel("bash", { command: "curl --version" })).toBe("正在运行：curl --version");
    expect(activityLabel("bash", { command: 'curl "$URL"' })).toBe('正在运行：curl "$URL"');

    // 通用对照：不认识的命令原样显示并截断到 24 字，已有浏览器文案不变
    const unknown = activityLabel("bash", { command: "ffmpeg -i input.mp4 -vf scale=1280:-1 output.mp4" });
    expect(unknown).toBe("正在运行：ffmpeg -i input.mp…");
    expect([...unknown]).toHaveLength(24);
    expect(activityLabel("bash", { command: "playwright-cli open https://example.com" })).toBe("浏览器 · 打开 example.com");
  });

  it("Router 推送插件/MCP 工具活动时带上服务名", async () => {
    const hob = makeHob();
    seedPluginSource(hob.home);
    hob.runtime.plugins.store.install("github");
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      hob.faux.setResponses([call("github_list_issues", {}), call("mcp__calendar__events", {}), text("查好了")]);
      await hob.runtime.router.send("hob", { text: "看看问题和日程" });
      await hob.runtime.router.waitIdle("hob");
      const labels = events.filter((e) => e.type === "router-activity").map((e) => e.activity?.label ?? null);
      expect(labels).toContain("github · list_issues");
      expect(labels).toContain("calendar · events");
    } finally { hob.close(); }
  });

  it("停止回复时清空活动", async () => {
    const hob = makeHob();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([async () => { await gate; return text("已停止"); }]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await waitFor(() => hob.runtime.router.bootstrap().assistants[0].activity?.state === "thinking");
      const stopping = hob.runtime.router.stop("hob");
      expect(hob.runtime.router.bootstrap().assistants[0].activity).toBeNull();
      release();
      await stopping;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.bootstrap().assistants[0].activity).toBeNull();
    } finally { hob.close(); }
  });

  it("Worker 执行期间不发 Router 活动", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([async () => { await gate; return call("report", { outcome: "done", result: "完成" }); }, text("好"), text("完成")]);
      await hob.runtime.jobs.start("hob", { title: "测试", instruction: "报告完成" });
      await waitFor(() => hob.faux.state.callCount > 0);
      expect(events.some((e) => e.type === "router-activity")).toBe(false);
      release();
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
    } finally { hob.close(); }
  });

  it("模型出错时清空活动", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      hob.faux.setResponses([() => { throw new Error("模型不可用"); }]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      const activity = events.filter((e) => e.type === "router-activity").map((e) => e.activity);
      expect(activity[0]?.state).toBe("thinking");
      expect(activity.at(-1)).toBeNull();
      expect(hob.runtime.router.bootstrap().assistants[0].activity).toBeNull();
    } finally { hob.close(); }
  });

  it("Router 推送思考、工具、文字清空，并可从概要恢复", async () => {
    const hob = makeHob();
    const events: HobEvent[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([async () => { await gate; return call("set_rule", { text: "测试" }); }, text("完成")]);
      await hob.runtime.router.send("hob", { text: "记下规矩" });
      await waitFor(() => hob.runtime.router.bootstrap().assistants[0].activity?.state === "thinking");
      release();
      await hob.runtime.router.waitIdle("hob");
      const activity = events.filter((e) => e.type === "router-activity").map((e) => e.activity);
      expect(activity[0]).toMatchObject({ state: "thinking", label: "正在思考…" });
      expect(activity).toContainEqual(expect.objectContaining({ state: "tool", label: "编辑规则" }));
      // 工具跑完回到「正在思考…」，不挂着上一个工具的名字等下一次回复
      const tool = activity.findIndex((item) => item?.label === "编辑规则");
      expect(activity.slice(tool + 1).find((item) => item?.label !== "编辑规则")).toMatchObject({ state: "thinking", label: "正在思考…" });
      expect(activity.at(-1)).toBeNull();
      expect(hob.runtime.router.bootstrap().assistants[0].activity).toBeNull();
    } finally { hob.close(); }
  });

  it("模型流出思考时，状态行只写「正在思考…」；更新照发，开着的执行过程看得到思考原文", async () => {
    const hob = makeHob();
    const events: { label: string | null; steps: string }[] = [];
    hob.runtime.bus.subscribe((event) => {
      if (event.type !== "router-activity") return;
      const turn = hob.runtime.router.turnTranscript("hob", "current");
      events.push({ label: event.activity?.label ?? null, steps: JSON.stringify(turn?.steps ?? []) });
    });
    try {
      hob.faux.setResponses([fauxAssistantMessage([fauxThinking("用户想看天气。\n先确认是哪个城市"), fauxText("你在哪个城市？")])]);
      await hob.runtime.router.send("hob", { text: "今天天气怎么样" });
      await hob.runtime.router.waitIdle("hob");
      expect(new Set(events.map((event) => event.label))).toEqual(new Set(["正在思考…", null]));
      expect(events.at(-1)!.label).toBeNull();
      expect(events.some((event) => event.label && event.steps.includes("先确认是哪个城市"))).toBe(true);
    } finally { hob.close(); }
  });

  it("头像底色：旧设置缺省为带圆底，关掉能存下", () => {
    const hob = makeHob();
    try {
      expect(hob.runtime.settings.settings.general.avatarBackground).toBe(true);
      const next = hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarBackground: false } });
      expect(next?.settings.general.avatarBackground).toBe(false);
    } finally { hob.close(); }
  });
});
