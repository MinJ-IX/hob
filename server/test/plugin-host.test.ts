import { createServer } from "node:http";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PluginHost, pluginToolsForAssistant } from "../src/plugin-host.ts";
import { call, makeHob as makeBaseHob, seedPluginSource, text, waitFor } from "./helpers.ts";
import { logAt, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";
const makeHob = () => { const hob = makeBaseHob(); seedPluginSource(hob.home); return hob; };

const homes: string[] = [];
const hosts: PluginHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map(host => host.close())); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function host(idleMs?: number, spareIdleMs?: number): PluginHost {
  const home = mkdtempSync(join(tmpdir(), "hob-plugin-host-"));
  homes.push(home);
  seedPluginSource(home);
  const instance = new PluginHost(home, undefined, idleMs, spareIdleMs); hosts.push(instance); return instance;
}
describe("shared plugin connections", () => {
  it("reports missing configuration, connects, shares calls and closes on disable", async () => {
    const instance = host();
    instance.store.install("github");
    await instance.start();
    expect(instance.states("github")[0]).toMatchObject({ status: "pending_config", missing: ["GITHUB_PERSONAL_ACCESS_TOKEN"] });
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    writeFileSync(join(instance.store.home, "plugins/github/mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture] } } }));
    instance.store.saveConfig("github", { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-token" });
    await instance.reload("github");
    expect(instance.states("github")[0]).toMatchObject({ name: "demo", status: "connected" });
    expect(instance.states("github")[0].tools.map(t => t.name)).toEqual(["echo", "fail"]);
    expect((await instance.call("github", "demo", "echo", { message: "hello" })).content).toEqual([{ type: "text", text: "echo: hello" }]);
    expect((await instance.call("github", "demo", "fail", {})).content).toEqual([{ type: "text", text: "工具执行失败" }]);
    const tools: AgentTool<any>[] = pluginToolsForAssistant(instance, "hob");
    expect(tools.map(tool => tool.name)).toEqual(["github_echo", "github_fail"]);
    expect((await tools[0].execute("call", { message: "script" })).content).toEqual([{ type: "text", text: "echo: script" }]);
    instance.store.patch("github", { assistants: ["someone"] });
    expect(pluginToolsForAssistant(instance, "hob")).toEqual([]);
    instance.store.patch("github", { assistants: null });
    expect(pluginToolsForAssistant(instance, "hob").every(tool => tool.exposure === "direct")).toBe(true);
    instance.store.patch("github", { enabled: false });
    await instance.reload("github");
    expect(instance.states("github")).toEqual([]);
  });
  it("stops idle stdio services, keeps their tools, and starts them for the next call", async () => {
    const instance = host(30);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    instance.store.addCustom("sample", { command: process.execPath, args: [fixture], env: { HOB_MCP_SLOW: "1" } });
    instance.store.patch("sample", { runMode: "idle" });
    await instance.start();
    expect(instance.states("sample")[0]).toMatchObject({ status: "connected" });
    const firstPid = String((await instance.call("sample", "sample", "instance", {})).content?.[0]?.text);
    await waitFor(() => instance.states("sample")[0]?.status === "idle");
    expect(instance.states("sample")[0]?.tools.map(tool => tool.name)).toContain("echo");
    expect(pluginToolsForAssistant(instance, "hob").map(tool => tool.name)).toContain("sample_echo");
    expect((await instance.call("sample", "sample", "echo", { message: "woke" })).content).toEqual([{ type: "text", text: "echo: woke" }]);
    const secondPid = String((await instance.call("sample", "sample", "instance", {})).content?.[0]?.text);
    expect(secondPid).not.toBe(firstPid);
    expect(instance.states("sample")[0]?.status).toBe("connected");
  });

  it("wakes idle services without rebuilding sessions and reports why a wake-up failed", async () => {
    const instance = host(30);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    const flag = join(instance.store.home, "fail-next-start");
    instance.store.addCustom("sample", { command: "/bin/sh", args: ["-c", `if [ -e "${flag}" ]; then echo 解锁失败 >&2; exit 1; fi; exec "${process.execPath}" "${fixture}"`] });
    instance.store.patch("sample", { runMode: "idle" });
    await instance.start();
    let changes = 0;
    instance.onToolsChanged = () => { changes++; };
    await waitFor(() => instance.states("sample")[0]?.status === "idle");
    expect((await instance.call("sample", "sample", "echo", { message: "a" })).content).toEqual([{ type: "text", text: "echo: a" }]);
    expect(changes).toBe(0);
    await waitFor(() => instance.states("sample")[0]?.status === "idle");
    writeFileSync(flag, "");
    await expect(instance.call("sample", "sample", "echo", { message: "b" })).rejects.toThrow(/解锁失败/);
    expect(instance.states("sample")[0]?.status).toBe("error");
  });

  it("keeps stdio services with keepAlive running", async () => {
    const instance = host(30);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    instance.store.addCustom("sample", { command: process.execPath, args: [fixture] });
    const manifestPath = join(instance.store.home, "plugins/sample/plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.extensions = { "com.hob.plugins": { keepAlive: true } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await instance.start();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(instance.states("sample")[0]?.status).toBe("connected");
  });

  it("migrates and resolves legacy secret commands only when connecting", async () => {
    const instance = host();
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    const dir = join(instance.store.home, "system/engine"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { sample: { command: process.execPath, args: [fixture], env: { HOB_MCP_DESCRIPTION: "!printf command-result" } } } }));
    instance.store.migrateLegacy();
    expect(JSON.stringify(instance.store.view("sample"))).not.toContain("printf command-result");
    await instance.start();
    expect(instance.states("sample")[0].tools[0].description).toBe("command-result");
  });
  it("calls a plugin tool from a worker and preserves the service failure", async () => {
    const hob = makeHob();
    try {
      const instance = hob.runtime.plugins;
      instance.store.install("github");
      instance.store.saveConfig("github", { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-token" });
      const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
      writeFileSync(join(hob.home, "plugins/github/mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture] } } }));
      await instance.start();
      hob.faux.setResponses([call("github_fail", {}), call("report", { outcome: "done", result: "checked" })]);
      hob.faux.appendResponses([text("已完成。")]);
      const job = await hob.runtime.jobs.start("hob", { title: "检查工具", instruction: "调用服务" });
      await hob.runtime.jobs.waitIdle(30_000);
      const steps = hob.runtime.jobs.transcript(job.id);
      expect(steps.some(step => step.output?.includes("工具执行失败"))).toBe(true);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
    } finally { await hob.runtime.plugins.close(); hob.close(); }
  }, 30_000);
  it("registers deferred tools without declaring them until tool_search loads them", async () => {
    const hob = makeHob();
    try {
      const host = hob.runtime.plugins;
      host.store.install("github");
      host.store.saveConfig("github", { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-token" });
      const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
      writeFileSync(join(hob.home, "plugins/github/mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture], env: { HOB_MCP_MANY: "1" } } } }));
      await host.start();
      const tools = pluginToolsForAssistant(host, "hob");
      const opened = await hob.runtime.pi.open({ log: logAt(join(hob.home, "search.jsonl")), cwd: hob.home, model: "hob-faux/faux-1", thinking: "off", systemPrompt: () => "test", tools: ["read", "tool_search", ...tools.map(tool => tool.name)], customTools: tools, toolSearch: true });
      try {
        expect(opened.session.getActiveToolNames()).toContain("tool_search");
        expect(opened.session.getActiveToolNames()).not.toContain("github_echo");
        hob.faux.setResponses([call("tool_search", { query: "github echo" }), call("github_echo", { message: "sample" }), text("done")]);
        await opened.session.prompt("查找并调用工具");
        expect(opened.session.getActiveToolNames()).toContain("github_echo");
        expect(readFileSync(join(hob.home, "search.jsonl"), "utf8")).toContain("echo: sample");
      } finally { opened.session.dispose(); }
    } finally { await hob.runtime.plugins.close(); hob.close(); }
  }, 30_000);
  it("searches deferred tools and calls them from an assistant session", async () => {
    const hob = makeHob();
    try {
      const instance = hob.runtime.plugins;
      instance.store.install("github");
      instance.store.saveConfig("github", { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-token" });
      const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
      writeFileSync(join(hob.home, "plugins/github/mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture], env: { HOB_MCP_MANY: "1" } } } }));
      await instance.start();
      expect(instance.states("github")[0].tools.length).toBeGreaterThan(10);
      expect(pluginToolsForAssistant(instance, "hob").every(tool => tool.exposure === "deferred")).toBe(true);
      const pluginTools = pluginToolsForAssistant(instance, "hob");
      const opened = await hob.runtime.pi.open({ log: logAt(join(hob.home, "search-test.jsonl")), cwd: hob.home, model: "hob-faux/faux-1", thinking: "off", systemPrompt: () => "test", tools: ["read", "tool_search", ...pluginTools.map(tool => tool.name)], customTools: pluginTools, toolSearch: true });
      try {
        expect(opened.session.getActiveToolNames()).not.toContain("github_fail");
        expect(opened.session.getActiveToolNames()).toContain("tool_search");
        expect(opened.session.getActiveToolNames()).not.toContain("github_echo");
        hob.faux.setResponses([call("tool_search", { query: "github echo" }), call("github_echo", { message: "sample" }), text("已收到结果。")]);
        await opened.session.prompt("请调用 echo");
        expect(opened.session.getActiveToolNames()).toContain("github_echo");
        expect(readFileSync(join(hob.home, "search-test.jsonl"), "utf8")).toContain("echo: sample");
      } finally { opened.session.dispose(); }
      instance.store.patch("github", { tools: {} });
      hob.faux.setResponses([call("tool_search", { query: "github echo" }), call("github_echo", { message: "sample" }), text("已收到结果。")]);
      await hob.runtime.router.send("hob", { text: "请调用 echo" });
      await hob.runtime.router.waitIdle("hob");
      const transcript = readFileSync(join(hob.home, "assistants/hob/router.jsonl"), "utf8");
      expect(transcript).toContain("github_echo");
      expect(transcript).toContain("echo: sample");
    } finally { await hob.runtime.plugins.close(); hob.close(); }
  }, 30_000);

  it("插件状态变化但工具清单未变时不关会话；工具变化时只关受影响助手的会话", async () => {
    let tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }];
    let failNextCall = false;
    const server = createServer((req, res) => {
      if (req.method === "DELETE") { res.statusCode = 200; res.end(); return; }
      if (req.method !== "POST") { res.statusCode = 405; res.end(); return; }
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const msg = JSON.parse(body || "{}");
        if (msg.id === undefined) { res.statusCode = 202; res.end(); return; }
        if (msg.method === "tools/call" && failNextCall) {
          failNextCall = false;
          res.statusCode = 401;
          res.end("unauthorized");
          return;
        }
        const result = msg.method === "initialize"
          ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "scoped", version: "1" } }
          : msg.method === "tools/list" ? { tools } : { content: [{ type: "text", text: "ok" }] };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    const hob = makeHob();
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(31808, "127.0.0.1", resolve); });
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "ops", name: "运维", primary: false });

      const hobState = await hob.runtime.router.ensure("hob");
      const opsState = await hob.runtime.router.ensure("ops");
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeDefined();

      // 1. 仅限 ops 使用的插件首次连上并带出工具：只关闭 ops 会话，hob 保持打开
      hob.runtime.plugins.store.addCustom("scoped", { type: "http", url: "http://127.0.0.1:31808/mcp" });
      hob.runtime.plugins.store.patch("scoped", { assistants: ["ops"] });
      await hob.runtime.plugins.reload("scoped");
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeUndefined();

      await hob.runtime.router.ensure("ops");
      expect(opsState.session).toBeDefined();

      // 2. 调用遇到 401 使状态变为 needs_login，但工具清单未变：不关会话
      failNextCall = true;
      await expect(hob.runtime.plugins.call("scoped", "scoped", "echo", {})).rejects.toThrow();
      expect(hob.runtime.plugins.states("scoped")[0]?.status).toBe("needs_login");
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeDefined();

      // 3. 模拟主连接断开（error）：断开时不关会话；重连上以后只关受影响的 ops（断线期间新开的会话拿不到工具，要重新打开），hob 不动
      const services = (hob.runtime.plugins as unknown as { services: Map<string, { conns: Array<{ client?: unknown; stopped: boolean }>; primary?: { client?: unknown } }> }).services;
      const slot = [...services.values()][0]!;
      (hob.runtime.plugins as unknown as { handleConnectionClosed: (c: unknown, client: unknown) => void }).handleConnectionClosed(slot.primary, slot.primary!.client);
      expect(hob.runtime.plugins.states("scoped")[0]?.status).toBe("error");
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeDefined();

      await waitFor(() => hob.runtime.plugins.states("scoped")[0]?.status === "connected", 8000);
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeUndefined();
      await hob.runtime.router.ensure("ops");
      expect(opsState.session).toBeDefined();

      // 4. 断开后重连拿到了新工具清单：只关闭受影响的 ops 会话，hob 仍保持打开
      tools = [
        { name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } },
        { name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } },
      ];
      (hob.runtime.plugins as unknown as { handleConnectionClosed: (c: unknown, client: unknown) => void }).handleConnectionClosed(slot.primary, slot.primary!.client);
      await waitFor(() => hob.runtime.plugins.states("scoped")[0]?.tools.some((tool) => tool.name === "ping"), 8000);
      expect(hobState.session).toBeDefined();
      expect(opsState.session).toBeUndefined();
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("keeps cold start out of tool call timeout and reports startup timeout with stderr separately", async () => {
    const instance = host(30);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    // 1. Slow initialize (1.2s) succeeds even when request timeout is 1s, including waking from idle or retrying state
    instance.store.addCustom("slowinit", {
      command: process.execPath,
      args: [fixture],
      timeout: 1,
      startTimeout: 5,
      env: { HOB_MCP_INIT_DELAY_MS: "1200" },
    });
    instance.store.patch("slowinit", { runMode: "idle" });
    await instance.start();
    expect(instance.states("slowinit")[0]?.status).toBe("connected");
    expect((await instance.call("slowinit", "slowinit", "echo", { message: "first" })).content).toEqual([{ type: "text", text: "echo: first" }]);

    // Wake from idle: slow initialize does not eat into 1s tool call timeout
    await waitFor(() => instance.states("slowinit")[0]?.status === "idle", 5000);
    expect((await instance.call("slowinit", "slowinit", "echo", { message: "woke" })).content).toEqual([{ type: "text", text: "echo: woke" }]);

    // Call while restarting (error with scheduled retry): waits for connect then runs tool call
    const services = (instance as unknown as { services: Map<string, { primary?: { client?: { close: () => Promise<void> } }; state: { status: string } }> }).services;
    const slot = services.get(JSON.stringify(["slowinit", "slowinit"]))!;
    await slot.primary!.client!.close();
    await waitFor(() => slot.state.status === "error", 2000);
    expect((await instance.call("slowinit", "slowinit", "echo", { message: "restarted" })).content).toEqual([{ type: "text", text: "echo: restarted" }]);

    // 2. Startup timeout reports wait duration + stderr, distinct from call timeout
    instance.store.addCustom("startfail", {
      command: process.execPath,
      args: [fixture],
      timeout: 5,
      startTimeout: 0.2,
      env: { HOB_MCP_INIT_DELAY_MS: "1500", HOB_MCP_INIT_STDERR: "show" },
    });
    await instance.reload("startfail");
    const failState = instance.states("startfail")[0];
    expect(failState?.status).toBe("error");
    expect(failState?.error).toContain("启动超时");
    expect(failState?.error).toContain("200ms");
    expect(failState?.error).toContain("正在初始化本地索引");

    // 3. Tool call timeout still uses request timeout and reports MCP request timed out
    instance.store.addCustom("calltimeout", {
      command: process.execPath,
      args: [fixture],
      timeout: 1,
      startTimeout: 5,
      env: { HOB_MCP_NEVER: "yes" },
    });
    await instance.reload("calltimeout");
    expect(instance.states("calltimeout")[0]?.status).toBe("connected");
    await expect(instance.call("calltimeout", "calltimeout", "hang", {})).rejects.toThrow(/MCP request timed out after 1000ms/);
  }, 20_000);

  it("keeps stdio services resident by default while still closing spare connections on idle", async () => {
    const instance = host(30, 50);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    instance.store.addCustom("sample", { command: process.execPath, args: [fixture], env: { HOB_MCP_SLOW: "yes" } });
    await instance.start();
    expect(instance.states("sample")[0]?.status).toBe("connected");
    await new Promise(resolve => setTimeout(resolve, 90));
    // Primary stays connected past idleMs
    expect(instance.states("sample")[0]?.status).toBe("connected");

    // Concurrent calls open a spare connection that closes after spareIdleMs
    const services = (instance as unknown as { services: Map<string, { conns: unknown[] }> }).services;
    const slot = services.get(JSON.stringify(["sample", "sample"]))!;
    await Promise.all([
      instance.call("sample", "sample", "slow", {}),
      instance.call("sample", "sample", "slow", {}),
    ]);
    expect(slot.conns.length).toBe(2);
    await waitFor(() => slot.conns.length === 1, 2000);
    expect(instance.states("sample")[0]?.status).toBe("connected");
  });

  it("wakes idle plugin immediately when switched back to resident and restarts exited resident process", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-plugin-host-"));
    homes.push(home);
    seedPluginSource(home);
    const instance = new PluginHost(home, undefined, 30, 50, 30);
    hosts.push(instance);
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    instance.store.addCustom("sample", { command: process.execPath, args: [fixture], env: { HOB_MCP_SLOW: "yes" } });
    await instance.start();
    expect(instance.states("sample")[0]?.status).toBe("connected");

    // Switch to idle -> goes idle after 30ms
    instance.store.patch("sample", { runMode: "idle" });
    await instance.syncRunMode("sample");
    await waitFor(() => instance.states("sample")[0]?.status === "idle", 2000);

    // Switch back to resident -> wakes up immediately without any tool call
    instance.store.patch("sample", { runMode: "resident" });
    await instance.syncRunMode("sample");
    expect(instance.states("sample")[0]?.status).toBe("connected");

    // Unexpected process exit -> automatically restarts with backoff and stays connected
    const firstPid = Number((await instance.call("sample", "sample", "instance", {})).content?.[0]?.text);
    process.kill(firstPid, "SIGKILL");
    await waitFor(() => instance.states("sample")[0]?.status === "error", 2000);
    await waitFor(() => instance.states("sample")[0]?.status === "connected", 3000);
    const secondPid = Number((await instance.call("sample", "sample", "instance", {})).content?.[0]?.text);
    expect(secondPid).not.toBe(firstPid);
  });
});
