// 应用和定时任务的检查脚本放在用户的电脑上跑：Hob 和连接程序两头都是真的，「电脑」是本机的一个临时目录。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Routine } from "../../shared/types.ts";
import { appTools } from "../src/apps-tools.ts";
import { keepConnected } from "../src/computers/agent.ts";
import { createApp } from "../src/http.ts";
import { attachWebSockets } from "../src/main.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { makeHob, type TestHob } from "./helpers.ts";

let hob: TestHob, box: string, id: string, close: () => Promise<void>, connect: () => Promise<void>, disconnect: () => Promise<void>;

beforeEach(async () => {
  hob = makeHob();
  hob.runtime.apps.timing.restartDelaysMs = [50, 50, 50];
  vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
  box = realpathSync(mkdtempSync(join(tmpdir(), "hob-computer-")));
  const server = serve({ fetch: createApp(hob.runtime, { home: hob.home }).fetch, port: 0, hostname: "127.0.0.1" });
  const detach = attachWebSockets(server, hob.runtime);
  await vi.waitFor(() => { if (!server.address()) throw new Error("还没开始听"); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, { computers } = hob.runtime;
  const paired = computers.pair({ code: computers.startPairing(url).code, hostname: "studio", platform: "linux" })!;
  id = paired.id;
  let stop = new AbortController(), ended: Promise<unknown> = Promise.resolve();
  const online = (wanted: boolean) => vi.waitFor(() => { if (Boolean(computers.hub.link(id)) !== wanted) throw new Error(wanted ? "还没连上" : "还连着"); }, { timeout: 8000 });
  connect = async () => {
    stop = new AbortController();
    ended = keepConnected({ url, token: paired.token, version: "1.0.0", env: { PATH: process.env.PATH, HOME: box, GREETING: "电脑自己的", PORT: "1" }, engineDir: join(box, "engine"), dataDir: join(box, "data"), log: () => undefined, say: () => undefined }, stop.signal);
    await online(true);
  };
  disconnect = async () => { stop.abort(); await ended; await online(false); };
  close = async () => { stop.abort(); await ended; detach(); server.close(); };
  await connect();
}, 20_000);

afterEach(async () => {
  await hob.runtime.apps.close();
  await close();
  hob.runtime.computers.close();
  hob.close();
  rmSync(box, { recursive: true, force: true });
});

/** 电脑上的一个应用：每次启动往数据目录里记一行，网页回它看到的环境，/say 调一次工具，/crash 自己退出 */
function site(name = "site"): string {
  const dir = join(box, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "server.mjs"), `import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const log = process.env.HOB_APP_DATA + "/starts";
appendFileSync(log, "x");
createServer(async (request, response) => {
  if (request.url === "/crash") process.exit(3);
  const said = request.url === "/say" ? await tools.$notify({ text: "从电脑上说一句" }).catch((error) => error.message) : undefined;
  response.end(JSON.stringify({ cwd: process.cwd(), data: process.env.HOB_APP_DATA, greeting: process.env.GREETING, starts: readFileSync(log, "utf8").length, said }));
}).listen(process.env.PORT, "127.0.0.1", () => console.log("开始了"));
`);
  return `${id}:${dir}`;
}
type Seen = { cwd: string; data: string; greeting: string; starts: number; said?: string };
const open = async (app: string, path = "/"): Promise<Seen> => await (await fetch(`http://127.0.0.1:${hob.runtime.apps.port(app)}${path}`)).json() as Seen;
const opened = (app: string, starts: number) => vi.waitFor(async () => { const seen = await open(app); expect(seen.starts).toBe(starts); return seen; }, { timeout: 8000, interval: 100 });

async function run(name: string, args: Record<string, unknown>, assistant = "hob"): Promise<{ text: string; failed: boolean }> {
  const tool = [...appTools(hob.runtime, assistant, undefined, hob.home), ...buildRouterTools(hob.runtime, assistant)].find((item) => item.name === name)!;
  const result = await tool.execute("1", args as never, undefined as never, undefined as never, undefined as never) as { isError?: boolean; content: { text: string }[] };
  return { text: result.content.map((part) => part.text).join("\n"), failed: Boolean(result.isError) };
}
const start = (dir: string, more: Record<string, unknown> = {}) => run("start_app", { name: "site", summary: "看环境", dir, command: "node server.mjs", web: true, ...more });

describe("应用在用户的电脑上跑", () => {
  it("从 Hob 这边打得开、调得到工具；配置照 app.json 来，盖过电脑自己的同名变量；数据和图标各有去处", async () => {
    const dir = site();
    writeFileSync(join(box, "site", "app.json"), JSON.stringify({ config: { GREETING: { type: "string", title: "招呼", required: true } } }));
    writeFileSync(join(box, "site", "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    const first = await start(dir, { icon: "icon.svg" });
    expect(first).toMatchObject({ failed: true });
    expect(first.text).toContain("GREETING");
    const { apps } = hob.runtime, rec = apps.get("site")!;
    expect(rec).toMatchObject({ dir, running: false, icon: { kind: "image", upload: true } });
    expect(existsSync(apps.iconFile(rec)!)).toBe(true);
    expect(apps.configView(rec).fields).toHaveLength(1);

    await apps.saveConfig(rec, { config: { GREETING: "你好" } });
    const again = await start(dir, { app: "site" });
    expect(again.failed).toBe(false);
    expect(again.text).toContain(`程序在 ${id} 上运行`);
    expect(again.text).toContain(`在 ${id} 上试用：curl http://127.0.0.1:${apps.listens("site")}/`);
    const data = join(box, "data", "site");
    expect(await open("site")).toEqual({ cwd: join(box, "site"), data, greeting: "你好", starts: 1 });
    expect(apps.listens("site")).not.toBe(apps.port("site"));
    expect((await open("site", "/say")).said).toBe("已收到");
    expect(JSON.stringify(hob.runtime.router.items("hob").items)).toContain("从电脑上说一句");
    expect(apps.logs("site").map((line) => line.text)).toContain("开始了");
    const running = apps.get("site")!;
    expect(apps.summary(running)).toMatchObject({ status: "running", computer: { name: "studio", online: true } });
    const shown = await run("show_app", { app: "site" });
    expect(shown.text).toContain(`目录：${dir}`);
    expect(shown.text).toContain(`${id} 上的 ${data}`);
    // Hob 这边不替它建数据目录
    expect(existsSync(join(hob.home, "assistants", "hob", "app-data", "site"))).toBe(false);

    apps.remove(running);
    expect(existsSync(join(hob.home, "assistants", "hob", "app-manifests", "site"))).toBe(false);
    expect(existsSync(join(data, "starts"))).toBe(true);
  }, 30_000);

  it("电脑离线不算出错：等着，连回来自己接着跑；离线时停掉的不再起；自己退出的照旧重启", async () => {
    expect((await start(site())).failed).toBe(false);
    const { apps } = hob.runtime, rec = apps.get("site")!, event = vi.mocked(hob.runtime.router.event);
    await opened("site", 1);
    await disconnect();
    await vi.waitFor(() => expect(apps.alive("site")).toBe(false));
    expect(rec).toMatchObject({ running: true, status: "running" });
    expect(apps.summary(rec)).toMatchObject({ computer: { online: false }, unavailable: "电脑「studio」离线，恢复连接后会自动启动。" });
    expect((await run("show_app", {})).text).toContain(`电脑 ${id} 离线`);
    expect(apps.restarts("site")).toBe(0);
    await connect();
    await opened("site", 2);
    expect(apps.summary(rec).unavailable).toBeUndefined();

    await open("site", "/crash").catch(() => undefined);
    await opened("site", 3);
    expect(apps.restarts("site")).toBe(1);

    await disconnect();
    apps.stop(rec);
    await connect();
    await apps.run(rec);
    await opened("site", 4);
    expect(event).not.toHaveBeenCalled();
  }, 40_000);

  it("离线时点启动也先记下，连上再起；不随 Hob 启动的断开就停；移除电脑、不让这个助手用了就停下", async () => {
    const dir = site(), { apps, computers } = hob.runtime;
    expect((await start(dir, { autostart: false })).failed).toBe(false);
    const rec = apps.get("site")!;
    await disconnect();
    await vi.waitFor(() => expect(rec).toMatchObject({ running: false, status: "stopped" }));
    expect(await apps.run(rec)).toBeUndefined();
    expect(rec.running).toBe(true);
    expect((await start(dir)).text).toMatch(/应用目录不对：.*离线/);
    await connect();
    await opened("site", 2);

    computers.update(id, { assistants: ["别人"] });
    await vi.waitFor(() => expect(rec.running).toBe(false));
    expect(apps.logs("site").at(-1)!.text + apps.logs("site").at(-2)!.text).toContain("不再允许这个助手使用");
    await expect(apps.run(rec)).rejects.toThrow("没有允许你使用");
    computers.update(id, { assistants: null });
    await apps.run(rec);
    await opened("site", 3);
    computers.remove(id);
    await vi.waitFor(() => expect(rec.running).toBe(false));
  }, 40_000);

  it("起的过程里又被停掉：不留下没人管的进程", async () => {
    await start(site());
    const { apps } = hob.runtime, rec = apps.get("site")!;
    apps.stop(rec);
    const starting = apps.run(rec);
    await new Promise((done) => setTimeout(done, 1));
    apps.stop(rec);
    expect(await starting).toBeUndefined();
    await new Promise((done) => setTimeout(done, 300));
    expect(apps.alive("site")).toBe(false);
    expect(readFileSync(join(box, "data", "site", "starts"), "utf8")).toBe("x");
  }, 30_000);

  it("没有的文件夹、没有命令的静态网页、没有接入的电脑：说清楚怎么办，不登记", async () => {
    mkdirSync(join(box, "page"));
    writeFileSync(join(box, "page", "index.html"), "你好");
    expect((await start(`${id}:${box}/没有`)).text).toContain("没有这个目录");
    expect((await start(`${id}:${box}/page`, { command: "" })).text).toContain("copy_files");
    expect((await start("nowhere:/srv/site")).text).toContain("没有接入叫 nowhere 的电脑");
    expect(hob.runtime.apps.list()).toHaveLength(0);
  });
});

describe("检查脚本在用户的电脑上跑", () => {
  const seen = 'echo "$PWD|$(cat last 2>/dev/null)"; echo 看过 > last';
  const notes = () => hob.runtime.router.items("hob").items.filter((item) => item.kind === "note").map((item) => (item as { text: string }).text);
  const routine = (): Routine => hob.runtime.store.routines("hob")[0]!;

  it("在那台电脑上它自己的目录里跑，留着上次的状态，调得到工具；改脚本不换地方，写 hob 才搬回来", async () => {
    const made = await run("create_routine", { name: "看仓库", instruction: "有新的就说", schedules: ["*/10 * * * *"], check: { script: seen, then: "notify", computer: id } });
    const dir = join(box, "data", routine().id);
    expect(made.failed).toBe(false);
    expect(made.text).toContain(`电脑 ${id} 上的 ${dir}`);
    expect(made.text).toContain(`${dir}|`);
    expect(await hob.runtime.routines.runNow(routine().id)).toEqual({ outcome: "notify" });
    expect(JSON.stringify(hob.runtime.router.items("hob").items)).toContain(`${dir}|看过`);

    await run("update_routine", { routineId: routine().id, check: { script: `node --input-type=module -e 'console.log((await tools.$list()).length > 0)'`, then: "notify" } });
    expect(routine().check).toMatchObject({ computer: id });
    await hob.runtime.routines.runNow(routine().id);
    expect(hob.runtime.router.items("hob").items.at(-1)).toMatchObject({ kind: "assistant", text: "true" });
    await run("update_routine", { routineId: routine().id, check: { script: "pwd", then: "notify", computer: "hob" } });
    expect(routine().check).toEqual({ script: "pwd", then: "notify" });
  }, 30_000);

  it("电脑离线：写明没有检查，不当成脚本坏了去提醒；连上以后照常", async () => {
    hob.runtime.routines.create({ assistantId: "hob", name: "看仓库", instruction: "有新的就说", schedules: ["*/10 * * * *"], check: { script: "true", then: "notify", computer: id } });
    await hob.runtime.routines.runNow(routine().id);
    await disconnect();
    const before = notes().length;
    expect(await hob.runtime.routines.runNow(routine().id)).toEqual({ outcome: "failed", reason: "电脑「studio」离线，这次没有检查。" });
    expect(routine().checks).toMatchObject({ total: 1, away: "电脑「studio」离线，这次没有检查。" });
    expect(routine().checks!.failing).toBeUndefined();
    await connect();
    expect(await hob.runtime.routines.runNow(routine().id)).toEqual({ outcome: "quiet" });
    expect(routine().checks!.away).toBeUndefined();
    expect(notes()).toHaveLength(before);
    hob.runtime.computers.remove(id);
    expect((await hob.runtime.routines.runNow(routine().id)).reason).toContain("已移除");
    expect(notes().at(-1)).toContain("检查失败");
  }, 30_000);
});
