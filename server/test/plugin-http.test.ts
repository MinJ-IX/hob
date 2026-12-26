import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRuntime } from "../src/runtime.ts";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { makeHob, seedPluginSource } from "./helpers.ts";
import { readFileSync, writeFileSync } from "./stored-files.ts";

it.each(["invalid-json", "backup-exists"])("keeps startup available and reports migration error: %s", async mode => {
  const hob = makeHob();
  try {
    const dir = join(hob.home, "system/engine"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mcp.json"), mode === "invalid-json" ? "{ invalid" : JSON.stringify({ mcpServers: {} }));
    if (mode === "backup-exists") writeFileSync(join(dir, "mcp.json.bak"), "prior backup");
    const runtime = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
    const app = createApp(runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const response = await app.request("/api/plugins", { headers: { cookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { migrationErrors: string[] };
    expect(body.migrationErrors.length).toBeGreaterThan(0);
    expect(body.migrationErrors[0]).toMatch(mode === "backup-exists" ? /备份已存在/ : /JSON|property|position/i);
    await runtime.plugins.close();
  } finally { await hob.runtime.plugins.close(); hob.close(); }
});

it("manages custom plugins over the authenticated API without exposing secrets", async () => {
  const hob = makeHob();
  seedPluginSource(hob.home);
  try {
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, "content-type": "application/json" };
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));
    const added = await app.request("/api/plugins/custom", { method: "POST", headers, body: JSON.stringify({ id: "sample", server: { command: process.execPath, args: [fixture], env: { TOKEN: "private-example" } } }) });
    expect(added.status).toBe(200);
    expect(await added.text()).not.toContain("private-example");
    const icon = await app.request("/api/plugins/github/icon", { headers });
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("image/svg+xml");
    expect(icon.headers.get("cache-control")).toContain("max-age=86400");
    const manifestPath = join(hob.home, "plugins/sample/plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mkdirSync(join(hob.home, "plugins/sample/assets"), { recursive: true });
    writeFileSync(join(hob.home, "plugins/sample/assets/icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    manifest.extensions = { "com.hob.plugins": { icon: "assets/icon.svg" } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await app.request("/api/plugins/sample/icon", { headers })).status).toBe(200);
    writeFileSync(join(hob.home, "plugins/outside.svg"), "outside");
    manifest.extensions["com.hob.plugins"].icon = "../outside.svg";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await app.request("/api/plugins/sample/icon", { headers })).status).toBe(404);
    manifest.extensions["com.hob.plugins"].icon = "assets/icon.svg";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    mkdirSync(join(hob.home, "plugins/sample/skills/example"), { recursive: true });
    writeFileSync(join(hob.home, "plugins/sample/skills/example/SKILL.md"), "---\nname: example\ndescription: Example\n---\n");
    const list = await app.request("/api/plugins", { headers });
    const body = await list.text();
    expect(body).toContain('"skills":["example"]'); expect(body).toContain("connected"); expect(body).toContain("echo"); expect(body).toContain('"toolName":"sample_echo"'); expect(body).not.toContain("private-example");
    const patch = await app.request("/api/plugins/sample", { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) });
    expect(patch.status).toBe(200);
    const remove = await app.request("/api/plugins/sample", { method: "DELETE", headers });
    expect(remove.status).toBe(200);
    expect((await app.request("/api/mcp", { headers })).status).toBe(404);
  } finally { await hob.runtime.plugins.close(); hob.close(); }
});

it("manages profile names through the authenticated API", async () => {
  const hob = makeHob();
  try {
    seedPluginSource(hob.home);
    hob.runtime.plugins.store.install("email");
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "content-type": "application/json" };
    const added = await app.request("/api/plugins/email/profiles", { method: "POST", headers, body: JSON.stringify({ name: "工作邮箱" }) });
    expect(added.status).toBe(200);
    const first = (await added.json() as { profiles: { id: string; name: string }[] }).profiles[0]!;
    expect(first.name).toBe("工作邮箱");
    const renamed = await app.request(`/api/plugins/email/profiles/${first.id}`, { method: "PATCH", headers, body: JSON.stringify({ name: "主邮箱" }) });
    expect(renamed.status).toBe(200);
    expect((await renamed.json() as { profiles: { name: string }[] }).profiles[0]!.name).toBe("主邮箱");
    const duplicate = await app.request("/api/plugins/email/profiles", { method: "POST", headers, body: JSON.stringify({ name: "主邮箱" }) });
    expect(duplicate.status).toBe(400);
    const removed = await app.request(`/api/plugins/email/profiles/${first.id}`, { method: "DELETE", headers });
    expect(removed.status).toBe(200);
    expect((await removed.json() as { profiles: unknown[] }).profiles).toHaveLength(0);
  } finally { await hob.runtime.plugins.close(); hob.close(); }
});

it("connects proactively on enable and config save, switches runMode, and rejects keepAlive or remote changes", async () => {
  const hob = makeHob();
  seedPluginSource(hob.home);
  try {
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "content-type": "application/json" };
    const fixture = fileURLToPath(new URL("./fixtures/mcp-fixture.mjs", import.meta.url));

    // Local stdio plugin with required config starts pending_config, then connects proactively when config is saved
    mkdirSync(join(hob.home, "plugins/cfgdemo"), { recursive: true });
    writeFileSync(join(hob.home, "plugins/cfgdemo/plugin.json"), JSON.stringify({
      name: "cfgdemo",
      version: "1.0.0",
      userConfig: { API_KEY: { type: "string", required: true } },
    }));
    writeFileSync(join(hob.home, "plugins/cfgdemo/mcp.json"), JSON.stringify({
      mcpServers: { cfgdemo: { command: process.execPath, args: [fixture], env: { API_KEY: "${user_config.API_KEY}" } } },
    }));
    const pluginsPath = join(hob.home, "system/plugins.json");
    writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ id: "cfgdemo", version: "1.0.0", source: "local", enabled: true, tools: {}, config: {} }] }));
    await hob.runtime.plugins.start();
    expect(hob.runtime.plugins.states("cfgdemo")[0]?.status).toBe("pending_config");

    const configured = await app.request("/api/plugins/cfgdemo/config", { method: "PUT", headers, body: JSON.stringify({ values: { API_KEY: "secret" } }) });
    expect(configured.status).toBe(200);
    expect((await configured.json() as { canSleep: boolean; plugin: { runMode: string }; services: { status: string }[] })).toMatchObject({
      canSleep: true,
      plugin: { runMode: "resident" },
      services: [{ status: "connected" }],
    });

    // Disable then re-enable proactively connects without tool call
    await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) });
    expect(hob.runtime.plugins.states("cfgdemo")).toEqual([]);
    const reenabled = await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ enabled: true }) });
    expect(reenabled.status).toBe(200);
    expect((await reenabled.json() as { services: { status: string }[] }).services[0]?.status).toBe("connected");

    // Switch runMode to idle then back to resident
    const toIdle = await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ runMode: "idle" }) });
    expect(toIdle.status).toBe(200);
    expect((await toIdle.json() as { plugin: { runMode: string } }).plugin.runMode).toBe("idle");
    const toResident = await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ runMode: "resident" }) });
    expect(toResident.status).toBe(200);

    // 399：凭据插件的「代填两步验证码」开关，存在插件自己的记录里；不是布尔的值拒掉
    const toOn = await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ fillTotp: true }) });
    expect(toOn.status).toBe(200);
    expect((await toOn.json() as { plugin: { fillTotp?: boolean } }).plugin.fillTotp).toBe(true);
    expect(hob.runtime.plugins.fillsTotp("cfgdemo")).toBe(true);
    expect((await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ fillTotp: "on" }) })).status).toBe(400);
    const toOff = await app.request("/api/plugins/cfgdemo", { method: "PATCH", headers, body: JSON.stringify({ fillTotp: false }) });
    expect((await toOff.json() as { plugin: { fillTotp?: boolean } }).plugin.fillTotp).toBe(false);
    expect((await toResident.json() as { plugin: { runMode: string } }).plugin.runMode).toBe("resident");

    // keepAlive: true plugin rejects runMode change
    const ka = await app.request("/api/plugins/custom", { method: "POST", headers, body: JSON.stringify({ id: "keepalive", server: { command: process.execPath, args: [fixture] } }) });
    expect(ka.status).toBe(200);
    const kaManifestPath = join(hob.home, "plugins/keepalive/plugin.json");
    const kaManifest = JSON.parse(readFileSync(kaManifestPath, "utf8"));
    kaManifest.extensions = { "com.hob.plugins": { keepAlive: true } };
    writeFileSync(kaManifestPath, JSON.stringify(kaManifest));
    const kaRejected = await app.request("/api/plugins/keepalive", { method: "PATCH", headers, body: JSON.stringify({ runMode: "idle" }) });
    expect(kaRejected.status).toBe(400);

    // Remote HTTP plugin rejects runMode change and reports canSleep: false
    const remote = await app.request("/api/plugins/custom", { method: "POST", headers, body: JSON.stringify({ id: "remote", server: { url: "https://example.invalid/mcp" } }) });
    expect(remote.status).toBe(200);
    expect((await remote.json() as { canSleep: boolean }).canSleep).toBe(false);
    const remoteRejected = await app.request("/api/plugins/remote", { method: "PATCH", headers, body: JSON.stringify({ runMode: "idle" }) });
    expect(remoteRejected.status).toBe(400);
  } finally { await hob.runtime.plugins.close(); hob.close(); }
});
