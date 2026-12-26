// `hob connect` 的命令行：真的起一个进程，照用户那样配对、停下、再连。
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { Hono } from "hono";
import { buildConnect } from "../../scripts/build-connect.mjs";
import { checkAddress, nameOf, service, Store } from "../src/computers/cli-connect.ts";
import { ComputerHub, MAX_MESSAGE } from "../src/computers/hub.ts";
import { sha256 } from "../src/computers/program.ts";
import { serveWeb } from "../src/http.ts";

const BIN = fileURLToPath(new URL("../../bin/hob.mjs", import.meta.url));
/** serving 是这台 Hob 提供下载的连接程序，downloads 是被下载过几次；restart 是 Hob 重启 */
let root: string, hob: { url: string; hub: ComputerHub; tokens: Map<string, string>; asked: unknown[]; serving?: { version: string; file: string; sha256?: string }; downloads: number; restart(): void };
const children: ChildProcess[] = [], closers: (() => void)[] = [];

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hob-connect-")));
  const tokens = new Map<string, string>(), asked: unknown[] = [], open = () => new ComputerHub(() => {}, undefined, () => { const { serving } = hob; return serving ? { version: serving.version, sha256: serving.sha256 ?? sha256(readFileSync(serving.file)) } : { version: "0.0.1" }; });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  const server: Server = createServer(async (request, response) => {
    if (request.url === "/connect.mjs") { hob.downloads += 1; response.end(readFileSync(hob.serving!.file)); return; }
    const body = JSON.parse(Buffer.concat(await request.toArray()).toString()) as { code: string };
    asked.push(body);
    const ok = request.url === "/u/7/api/computers/pair" && body.code === "ABCD-1234";
    if (ok) tokens.set(`secret-token-${asked.length}`, "desk");
    response.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(ok ? { id: "desk", token: `secret-token-${asked.length}` } : { error: "配对码无效或已过期。" }));
  });
  server.on("upgrade", (request, socket, head) => {
    const id = tokens.get(String(request.headers.authorization).replace("Bearer ", ""));
    if (!id) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    wss.handleUpgrade(request, socket, head, (ws) => hob.hub.attach(id, ws, request.headers["x-hob-resume"] as string));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  hob = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/u/7`, hub: open(), tokens, asked, downloads: 0, restart: () => { hob.hub.close(); hob.hub = open(); } };
  closers.push(() => { hob.hub.close(); for (const ws of wss.clients) ws.terminate(); server.closeAllConnections(); server.close(); });
});
afterEach(() => { for (const child of children.splice(0)) child.kill("SIGKILL"); for (const close of closers.splice(0)) close(); rmSync(root, { recursive: true, force: true }); });

const connect = (...args: string[]) => start([BIN, "connect", ...args]);
function start(args: string[]) {
  const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, LANG: "C.UTF-8", HOB_PASSWORD: "不能带进命令" }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const seen = { text: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { seen.text += chunk.toString(); });
  return { child, seen, ended: new Promise<number | null>((done) => child.on("close", done)) };
}
const until = <T>(check: () => T | undefined) => vi.waitFor(() => { const value = check(); if (!value) throw new Error("还没有"); return value; }, { timeout: 15_000 });

it("配对、执行、退出；以后不带参数就能连，文件夹限制还在；移除后说明原因并退出", async () => {
  const work = join(root, "作品");
  mkdirSync(work);
  const first = connect(hob.url, "ABCD-1234", "--folder", work);
  const link = await until(() => hob.hub.link("desk", "小林"));
  expect(link.info.folders).toEqual([work]);
  expect(hob.asked[0]).toMatchObject({ code: "ABCD-1234", platform: process.platform });
  const child = link.spawn("bash", ["-c", "env; ps -o args= -p $PPID; curl -H 'Authorization: Bearer abcdef123456' https://example.com/x; printf '\\e[31m'"], { cwd: work, env: {} });
  let out = "";
  child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  await new Promise((done) => child.on("close", done));
  expect(out).toContain(`HOME=${root}`);
  expect(out).not.toMatch(/secret-token|HOB_PASSWORD|不能带/);

  const dir = join(root, ".hob-connect");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  const [file] = readdirSync(dir).filter((name) => name.endsWith(".json"));
  for (const name of [file!, "log"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  const log = readFileSync(join(dir, "log"), "utf8");
  expect(log).toContain(`\t小林\t${work}\tenv; ps`);
  expect(log).not.toMatch(/abcdef123456|secret-token|\u001b/);

  first.child.kill("SIGINT");
  expect(await first.ended).toBe(0);
  await until(() => !hob.hub.link("desk"));
  // 同一个地址重新配对：换成新的令牌，不多出一份
  const old = readFileSync(join(dir, file!), "utf8"), next = connect(hob.url, "ABCD-1234", "--folder", work);
  await until(() => hob.hub.link("desk"));
  expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual([file]);
  expect(readFileSync(join(dir, file!), "utf8")).not.toBe(old);
  next.child.kill("SIGTERM");
  expect(await next.ended).toBe(0);
  await until(() => !hob.hub.link("desk"));

  const again = connect();
  expect((await until(() => hob.hub.link("desk"))).info.folders).toEqual([work]);
  hob.tokens.clear();
  hob.hub.drop("desk", "这台电脑已移除");
  expect(await again.ended).toBe(0);
  expect(again.seen.text).toContain("已在 Hob 中移除");
  expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual([]);
}, 60_000);

it("只下载一个文件就能用；Hob 升级后等命令跑完再换成新的，新的起不来就换回旧的", async () => {
  const [one, two] = await Promise.all(["9.9.1", "9.9.2"].map((version) => buildConnect(join(root, version), version))) as [string, string];
  hob.serving = { version: "9.9.1", file: one };
  const downloaded = join(root, ".hob-connect", "connect.mjs"), place = join(root, ".hob-connect", nameOf(hob.url)), program = join(place, "connect.mjs");
  mkdirSync(join(root, ".hob-connect"));
  copyFileSync(one, downloaded);
  const running = start([downloaded, hob.url, "ABCD-1234"]);
  const link = await until(() => hob.hub.link("desk", "小林"));
  expect(link.info.version).toBe("9.9.1");
  expect(readdirSync(place)).toEqual(["connect.mjs"]);
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  writeFileSync(join(root, "图.png"), picture);
  expect(await link.tool("read", root, { path: "图.png" })).toMatchObject({ content: [{ type: "text" }, { type: "image", mimeType: "image/png" }] });
  expect(hob.downloads).toBe(0);

  hob.serving = { version: "9.9.2", file: two };
  hob.restart();
  const during = (await until(() => hob.hub.link("desk"))).spawn("bash", ["-c", "sleep 3; echo 跑完了"], { cwd: root, env: {} });
  let out = "";
  during.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  expect(await new Promise((done) => during.on("close", done))).toBe(0);
  expect(out).toBe("跑完了\n");
  await until(() => hob.hub.link("desk")?.info.version === "9.9.2");
  expect(readFileSync(program).equals(readFileSync(two))).toBe(true);
  await until(() => readdirSync(place).length === 1);

  // 说得出版本，真的运行就退出
  const broken = join(root, "broken.mjs");
  writeFileSync(broken, 'if (process.argv.includes("--version")) console.log("9.9.3"); else process.exit(1);');
  hob.serving = { version: "9.9.3", file: broken };
  hob.restart();
  // 换上又换回只要几十毫秒，等它说过的话，不去碰那份一闪而过的旧文件
  await until(() => running.seen.text.includes("连接程序已更新到 9.9.3"));
  await until(() => hob.downloads === 2 && readdirSync(place).length === 1 && hob.hub.link("desk")?.info.version === "9.9.2");
  // 内容和说的不一样：不换
  hob.serving = { version: "9.9.4", file: one, sha256: "0".repeat(64) };
  hob.restart();
  await until(() => readFileSync(join(root, ".hob-connect", "log"), "utf8").includes("没有更新到 9.9.4，继续使用 9.9.2：下载的内容和 Hob 提供的不一致"));
  await until(() => hob.hub.link("desk"));
  expect([hob.downloads, readFileSync(program).equals(readFileSync(two)), readdirSync(place)]).toEqual([3, true, ["connect.mjs"]]);
  running.child.kill("SIGINT");
  expect(await running.ended).toBe(0);
  expect(running.seen.text).toContain("连接程序已更新到 9.9.2");

  // 下载的那份还是旧的，不会盖掉更新过的；移除以后连程序一起删
  const again = start([downloaded, hob.url]);
  expect((await until(() => hob.hub.link("desk"))).info.version).toBe("9.9.2");
  hob.tokens.clear();
  hob.hub.drop("desk", "这台电脑已移除");
  expect(await again.ended).toBe(0);
  expect(existsSync(place)).toBe(false);
}, 90_000);

it("Hob 提供下载：不用登录，内容没变就不重发，没构建过说清楚", async () => {
  const app = new Hono(), web = join(root, "web");
  serveWeb(app, web);
  const missing = await app.request("/connect.mjs");
  expect([missing.status, await missing.text()]).toEqual([404, expect.stringContaining("npm run build")]);
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "首页");
  writeFileSync(join(web, "connect.mjs"), "一");
  const first = await app.request("/connect.mjs"), etag = first.headers.get("etag")!;
  expect([first.headers.get("cache-control"), etag, await first.text()]).toEqual(["no-cache", `"${sha256("一")}"`, "一"]);
  expect((await app.request("/connect.mjs", { headers: { "if-none-match": `W/${etag}` } })).status).toBe(304);
  writeFileSync(join(web, "connect.mjs"), "二二");
  expect(await (await app.request("/connect.mjs", { headers: { "if-none-match": etag } })).text()).toBe("二二");
});

it("配对码不对、没配过、参数写错：说清楚，不留文件", async () => {
  const all = [connect(hob.url, "错的"), connect(), connect("http://example.com", "x"), connect(hob.url, "ABCD-1234", "--folder", join(root, "没有")), connect("--no-such"), connect("--status")];
  expect(await Promise.all(all.map((item) => item.ended))).toEqual([1, 1, 1, 1, 1, 0]);
  const said = ["配对码无效或已过期", "尚未配对", "只能连接 https", "文件夹不存在", "参数无效", "尚未配对"];
  all.forEach((item, index) => expect(item.seen.text).toContain(said[index]));
  expect(readdirSync(join(root, ".hob-connect"))).toEqual([]);
  expect(hob.asked).toHaveLength(1);
}, 60_000);

it("只连加密的地址；不加密的只许本机、内网和 Tailscale", () => {
  for (const good of ["https://hob.example.com/", "https://hob.example.com/u/3", "http://localhost:3000", "http://192.168.1.4:30148", "http://[::1]:80", "http://100.64.1.2", "http://nas.tail1234.ts.net"]) expect(checkAddress(good)).toBe(good.replace(/(:80)?\/?$/, ""));
  for (const bad of ["http://hob.example.com", "http://8.8.8.8", "http://ts.net.example.com", "http://192.168.1.4.example.com", "http://nas", "ftp://192.168.1.4", "https://a:b@hob.example.com", "https://hob.example.com/?x=1", "hob.example.com"]) expect(() => checkAddress(bad), bad).toThrow();
});

it("日志满了换一份，只留一份旧的；很长的命令也很快写完", () => {
  const store = new Store(join(root, "d")), log = join(root, "d", "log");
  for (let round = 0; round < 3; round++) { writeFileSync(log, "x".repeat(5 * 1024 * 1024 + 1)); store.log("小林", "/a", `第 ${round} 次`); }
  expect(readdirSync(join(root, "d")).sort()).toEqual(["log", "log.1"]);
  expect(readFileSync(log, "utf8")).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\t小林\t\/a\t第 2 次\n$/);
  const started = Date.now();
  store.log("小林", "/a", `${"a-".repeat(500_000)}\n下一行\t`);
  expect(Date.now() - started).toBeLessThan(500);
  expect(readFileSync(log, "utf8").trimEnd().split("\n")).toHaveLength(2);
});

it("开机启动的文件：路径里的特殊字符不会变成别的意思", () => {
  const { where, text } = service("https://hob.example.com/u/3", undefined, root);
  expect(where.startsWith(root)).toBe(true);
  expect(text).toContain("https://hob.example.com/u/3");
  expect(text).not.toContain("secret");
  if (process.platform === "linux") expect(text).toMatch(/ExecStart="[^"]+" "[^"]+hob\.mjs" "connect" "https:\/\/hob\.example\.com\/u\/3" "--background"/);
  if (process.platform === "linux") expect(service("https://hob.example.com/u/3", "/a b/$x.mjs", root).text).toContain('"/a b/$$x.mjs" "https://hob.example.com/u/3" "--background"');
});
