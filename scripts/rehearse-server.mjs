// 演练服务器版部署用的（scripts/rehearse-server.sh）：假模型，和一个照浏览器那样走反向代理的客户端。
//   node rehearse-server.mjs model            假模型。收到「跑「命令」」就让助手去跑这条命令，收到「用 工具名 {参数}」就用那个工具，把结果说回来；
//                                    收到「说 400 段」就像真的模型那样每 20 毫秒说一小段
//   node rehearse-server.mjs <步骤> [参数…]   每一步检查不对就退出码 1；登录状态记在 STATE 目录里
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as plain } from "node:http";
import { request } from "node:https";

const [step, ...args] = process.argv.slice(2);
const HOB = "hob.rehearsal.test", APPS = "apps.rehearsal.example";

function model() {
  createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages = [], tools = [] } = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const last = messages.at(-1) ?? {};
    const text = typeof last.content === "string" ? last.content : (last.content ?? []).map((part) => part.text ?? "").join("");
    const command = /跑「(.+?)」/s.exec(text)?.[1], [, tool, input] = /用 (\w+) (\{.+\})/s.exec(text) ?? [];
    const use = last.role !== "user" ? undefined : tool ? { name: tool, arguments: input } : command && { name: "bash", arguments: JSON.stringify({ command }) };
    const calling = use && tools.some((item) => item.function?.name === use.name);
    const delta = calling
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: "function", function: use }] }
      : { role: "assistant", content: last.role === "tool" ? `结果是 ${text}` : `收到 ${/口令\S+/.exec(text)?.[0] ?? ""}` };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const say = (part) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "echo", choices: [{ index: 0, ...part }] })}\n\n`);
    for (let left = last.role === "user" ? Number(/说 (\d+) 段/.exec(text)?.[1] ?? 0) : 0; left > 0; left -= 1) {
      say({ delta: { role: "assistant", content: "一路顺风，" }, finish_reason: null });
      await new Promise((done) => setTimeout(done, 20));
    }
    for (const part of [{ delta, finish_reason: null }, { delta: {}, finish_reason: calling ? "tool_calls" : "stop" }]) {
      say(part);
    }
    res.end("data: [DONE]\n\n");
  }).listen(8080);
}

const STATE = `${process.env.STATE ?? "/state"}/state.json`;
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { users: {} };
const save = () => writeFileSync(STATE, JSON.stringify(state));

/** 连反向代理，主机名写在 TLS 和 Host 里。证书是 Caddy 自己签的，不核对。SINGLE 是单机版的主机名，直接连它。 */
const SINGLE = process.env.SINGLE;
const send = async (method, path, { host = HOB, cookie, body, headers } = {}) => {
  const form = body instanceof FormData ? new Response(body) : undefined;
  const data = form ? Buffer.from(await form.arrayBuffer()) : body && JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (SINGLE ? plain : request)({
      ...(SINGLE ? { host: SINGLE, port: 30148 } : { host: "caddy", servername: host, rejectUnauthorized: false }), agent: false, method, path, timeout: 30_000,
      headers: { host: SINGLE ? `${SINGLE}:30148` : host, "accept-language": "zh-CN", ...headers, ...(cookie ? { cookie } : {}), ...(data ? { "content-type": form?.headers.get("content-type") ?? "application/json", "content-length": Buffer.byteLength(data), origin: SINGLE ? `http://${SINGLE}:30148` : `https://${HOB}` } : {}) },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode, text, json, headers: res.headers, cookie: (res.headers["set-cookie"] ?? []).map((item) => item.split(";")[0]).join("; ") });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${path} 30 秒没有回应`)));
    req.on("error", reject);
    req.end(data);
  });
};
const ok = async (...given) => {
  const reply = await send(...given);
  assert(reply.status < 300, `${given[0]} ${given[1]} 回了 ${reply.status}：${reply.text.slice(0, 300)}`);
  return reply;
};
const as = (who) => ({ cookie: state.users[who].cookie });
/** 主人在「设置 → 多用户」里做的事 */
const manage = async (method, path, body) => (await ok(method, `/api/multi-user${path}`, { ...as("owner"), body: method === "GET" ? undefined : body ?? {} })).json;
const items = async (who) => (await ok("GET", "/api/assistants/hob/items?limit=200", as(who))).text;

/** 像浏览器那样打开：跟着跳转走，每个主机名各记各的 Cookie。私有的应用要先跳到 Hob 认一下人 */
const visit = async (address, who) => {
  const jar = { [HOB]: state.users[who].cookie };
  for (let url = new URL(address), hops = 0; ; hops += 1) {
    const reply = await send("GET", url.pathname + url.search, { host: url.host, cookie: jar[url.host] });
    if (reply.cookie) jar[url.host] = [jar[url.host], reply.cookie].filter(Boolean).join("; ");
    if (!reply.headers.location || hops > 5) return reply;
    url = new URL(reply.headers.location, url);
  }
};

const signIn = async (who, email, password) => {
  const { cookie } = await ok("POST", SINGLE ? "/api/login" : "/api/auth/sign-in", { body: { email, password } });
  state.users[who] = { ...state.users[who], email, password, cookie };
};
const useModel = async (who) => {
  await ok("PUT", "/api/providers/rehearsal", { ...as(who), body: { kind: "custom", name: "演练", api: "openai-completions", baseUrl: "http://model:8080/v1", key: "x", models: [{ id: "echo", contextWindow: 100_000 }] } });
  const { revision, models } = (await ok("GET", "/api/settings", as(who))).json;
  const pick = { ref: "rehearsal/echo", thinking: "off" };
  await ok("PUT", "/api/settings", { ...as(who), body: { revision, patch: { models: { ...models, roster: [{ ref: pick.ref }], conversation: pick, work: pick } } } });
};

const join = async (who) => {
  const email = `${who}@rehearsal.example`, password = `${who}-password`;
  state.users[who] = { email, password, cookie: (await ok("POST", "/api/auth/sign-up", { body: { email, password } })).cookie };
  state.users[who].id = (await ok("GET", "/api/me", as(who))).json.id;
  await useModel(who);
};
/** 一页英文的 PDF */
const pdf = (text) => {
  const content = `BT /F1 12 Tf 40 200 Td (${text}) Tj ET`;
  let out = "%PDF-1.4\n";
  const starts = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ].map((object, n) => { const at = out.length; out += `${n + 1} 0 obj\n${object}\nendobj\n`; return at; });
  return `${out}xref\n0 6\n0000000000 65535 f \n${starts.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
};
/** 像开着网页那样连着实时通道，到的消息交给 heard */
const online = async (who, heard) => {
  const { WebSocket } = await import("/app/node_modules/ws/wrapper.mjs");
  const ws = new WebSocket(`wss://caddy/api/events/ws?clientId=load-${who}`, { servername: HOB, rejectUnauthorized: false, headers: { host: HOB, origin: `https://${HOB}`, cookie: state.users[who].cookie } });
  ws.on("message", (data) => heard(data.toString()));
  await new Promise((done, fail) => ws.on("open", done).on("error", fail));
  return ws;
};

const steps = {
  /** 主人登录、接上假模型、打开注册，再注册一个人 */
  async setup() {
    await signIn("owner", process.env.HOB_OWNER_EMAIL, process.env.HOB_PASSWORD);
    await useModel("owner");
    await manage("PATCH", "", { signUp: "open" });
    await join("guest");
  },
  /** 单机版：只有主人，用密码登录 */
  async single() {
    await signIn("owner", process.env.HOB_OWNER_EMAIL, process.env.HOB_PASSWORD);
    await useModel("owner");
  },
  /** 登录状态换过以后重新登录 */
  async login() { for (const [who, { email, password }] of Object.entries(state.users)) await signIn(who, email, password); },
  /** 说一句话，等助手的回答里出现 expected */
  async say(who, text, expected) {
    const before = (await items(who)).split(expected).length;
    await ok("POST", "/api/assistants/hob/messages", { ...as(who), body: { text } });
    for (let wait = 0; wait < 120; wait += 1) {
      // 自己说的那句里也可能有，所以要多出现至少两次
      if ((await items(who)).split(expected).length >= before + (text.includes(expected) ? 2 : 1)) return;
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.fail(`${who} 说「${text}」，一分钟没等到「${expected}」。最后的记录：${(await items(who)).slice(-1500)}`);
  },
  async id(who) { console.log(state.users[who].id); },
  /** 打开自己的云桌面。第一次要等镜像下好 */
  async open_desktop(who) {
    for (let wait = 0; ; wait += 1) {
      const reply = await send("POST", "/api/desktop/screens/hob/start", { ...as(who), body: {} });
      if (reply.status === 200) return;
      assert(reply.text.includes("正在下载") && wait < 120, `云桌面没有打开：${reply.text}`);
      await new Promise((done) => setTimeout(done, 5000));
    }
  },
  /** 让助手在他的云桌面里跑一条命令 */
  async desktop(who, command, expected) { await steps.say(who, `用 bash ${JSON.stringify({ command, computer: "desktop" })}`, expected); },
  /** 自己装的命令行工具要在自己的目录里找，不是主人的 */
  async tools(who) { const own = `/data/users/${state.users[who].id}/local`; await steps.say(who, "跑「echo $PATH」", `:${own}/bin:${own}/cargo/bin:/usr/local/sbin:`); },
  /** 压测：再请进来几个人 */
  async crowd(count) { for (let n = 1; n <= Number(count); n += 1) await join(`load${n}`); },
  /**
   * 压测：这些人都开着网页，同时说 text，等每个人都听到 ending。不写 text 就只是开着 20 秒。
   * 期间另有一个人每 100 毫秒看一次自己的资料，他等得最久的那次就是别人在忙时大家会卡多久。
   */
  async together(count, text, ending) {
    const people = Array.from({ length: Number(count) }, (_, n) => `load${n + 1}`), waits = [];
    let over = false;
    const watching = (async () => { while (!over) { const at = performance.now(); await ok("GET", "/api/me", as("guest")); waits.push(performance.now() - at); await new Promise((done) => setTimeout(done, 100)); } })();
    const took = await Promise.all(people.map(async (who) => {
      let heard = "", finished = () => {};
      const ws = await online(who, (data) => { heard = (heard + data).slice(-200_000); if (ending && heard.includes(ending)) finished(); });
      const at = performance.now();
      if (text) {
        const done = new Promise((resolve, reject) => { finished = resolve; setTimeout(() => reject(new Error(`${who} 两分钟没等到「${ending}」：${heard.slice(-500)}`)), 120_000).unref(); });
        await ok("POST", "/api/assistants/hob/messages", { ...as(who), body: { text } });
        await done;
      } else await new Promise((done) => setTimeout(done, 20_000));
      const ms = performance.now() - at;
      ws.close();
      return ms;
    }));
    over = true;
    await watching;
    const at = (list, share) => Math.round(list.sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]);
    console.log(`   等结果：一半人 ${at(took, 0.5)} 毫秒内，最慢 ${at(took, 1)} 毫秒；旁边的人看资料：一半 ${at(waits, 0.5)}，最慢 ${at(waits, 1)} 毫秒`);
  },
  async has(who, text) { assert((await items(who)).includes(text), `${who} 的对话里应该有「${text}」`); },
  async lacks(who, text) { assert(!(await items(who)).includes(text), `${who} 的对话里不该有「${text}」`); },
  async version(expected) { assert.equal((await ok("GET", "/api/auth/info")).json.serverVersion, expected); },
  /** 反向代理：网页压缩了再发；http 转到 https；实时连接能升级；证书只给 Hob 自己和确实有的应用签 */
  async proxy() {
    assert.equal((await send("GET", "/")).status, 200);
    assert.equal((await send("GET", "/", { headers: { "accept-encoding": "gzip" } })).headers["content-encoding"], "gzip");
    const moved = await fetch("http://caddy/", { redirect: "manual", headers: { host: HOB } });
    assert.equal(moved.status, 308);
    const upgraded = await new Promise((done, fail) => {
      const req = request({ host: "caddy", servername: HOB, rejectUnauthorized: false, path: "/api/events/ws?clientId=rehearsal", headers: { host: HOB, origin: `https://${HOB}`, cookie: state.users.guest.cookie, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": Buffer.from("rehearsal-ws-key").toString("base64") } });
      req.on("upgrade", (res, socket) => { socket.destroy(); done(res.statusCode); }).on("response", (res) => done(res.statusCode)).on("error", fail).end();
    });
    assert.equal(upgraded, 101);
    for (const host of ["someone.else.test", `nothing--${state.users.guest.id}.${APPS}`]) await assert.rejects(send("GET", "/", { host }), `${host} 不该签到证书`);
  },
  /** 传文件到知识库：在自己的容器里拆开、建好索引 */
  async knowledge(who) {
    const { collection } = (await ok("POST", "/api/knowledge/collections", { ...as(who), body: { name: "养花" } })).json;
    const body = new FormData();
    body.append("file", new File(["# 浇水\n\n薄荷隔一天浇一次。\n"], "浇水.md"));
    body.append("file", new File([pdf("Repot the mint in spring")], "mint.pdf"));
    const { entries } = (await ok("POST", `/api/knowledge/upload?collection=${collection.id}`, { ...as(who), body })).json;
    assert.equal(entries.length, 2);
    state.users[who].entries = entries.map(({ id }) => id);
    await steps.reads(who);
  },
  /** 知识库里那两个文件：索引建好了，原文件也打得开 */
  async reads(who) {
    for (const [n, [text, raw]] of [["薄荷隔一天浇一次", "薄荷隔一天浇一次"], ["Repot the mint in spring", "%PDF-1.4"]].entries()) {
      const read = async () => (await ok("GET", `/api/knowledge/entries/${state.users[who].entries[n]}?chunk=0`, as(who)));
      let reply = await read();
      for (let wait = 0; wait < 120 && !reply.text.includes('"state":"ready"') && !reply.text.includes('"state":"failed"'); wait += 1) { await new Promise((done) => setTimeout(done, 500)); reply = await read(); }
      const { name, path } = reply.json.entry;
      assert(reply.text.includes('"state":"ready"') && reply.text.includes(text), `${name} 没有建好索引：${reply.text.slice(0, 800)}`);
      assert((await ok("GET", `/api/files?path=${encodeURIComponent(path)}`, as(who))).text.includes(raw), `${name} 打不开：${path}`);
    }
  },
  /** 派一个任务，让它在自己的目录里写一个文件。假模型不会交结果，跑完了就行 */
  async job(who) {
    await ok("POST", "/api/assistants/hob/messages", { ...as(who), body: { text: `用 start_job ${JSON.stringify({ title: "抄菜谱", note: "跑「echo 先焯水 > recipe.txt; cat recipe.txt」" })}` } });
    for (let wait = 0; wait < 120; wait += 1) {
      const { jobs } = (await ok("GET", "/api/jobs?assistantId=hob", as(who))).json, job = jobs.find((item) => item.title === "抄菜谱");
      if (job?.endedAt) { state.users[who].job = job.id; return; }
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.fail(`任务一分钟没有做完：${(await ok("GET", "/api/jobs?assistantId=hob", as(who))).text.slice(0, 800)}；${(await items(who)).slice(-1200)}`);
  },
  /** 接着做那个任务：要在 home 下面它原来的目录里，看得到上次写的文件 */
  async resume(who, home) {
    const id = state.users[who].job, transcript = async () => (await ok("GET", `/api/jobs/${id}/transcript`, as(who))).text;
    const times = async () => (await transcript()).split(`先焯水\\n${home}/`).length, before = await times();
    await ok("POST", `/api/jobs/${id}/reply`, { ...as(who), body: { text: "跑「cat recipe.txt; pwd」" } });
    for (let wait = 0; wait < 120; wait += 1) {
      if (await times() > before) return;
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.fail(`任务没能在 ${home} 里接着做：${(await transcript()).slice(-1500)}`);
  },
  /** 打印出来的就是下面几步的 reply */
  async manage(method, path, body) { console.log(JSON.stringify(await manage(method, path, body && JSON.parse(body)))); },
  /** 自己注册进来 */
  async enter(who) { await join(who); },
  /** 从名单里找到他的编号 */
  async listed(who, reply) {
    const user = JSON.parse(reply).users.find((item) => item.email === state.users[who].email);
    assert.equal(user?.id, state.users[who].id);
    console.log(user.id);
  },
  /** 原来登录着的还能不能用，能不能再登录 */
  async locked(who) {
    assert.equal((await send("GET", "/api/me", as(who))).status, 401);
    const { email, password } = state.users[who];
    assert((await send("POST", "/api/auth/sign-in", { body: { email, password } })).status >= 400, `${who} 不该还能登录`);
  },
  /** 打开重设链接换一个密码，用新的登录 */
  async reset(who, reply) {
    const { email } = state.users[who], password = `${who}-new-password`;
    await ok("POST", "/api/auth/reset", { body: { token: new URL(JSON.parse(reply).url).searchParams.get("reset"), password } });
    await signIn(who, email, password);
  },
  /** 他不在了，以后不用再替他登录 */
  async gone(who) { await steps.locked(who); delete state.users[who]; },
  /** 做一个带程序的应用，用它自己的主机名打开 */
  async app(who) {
    await steps.say(who, "跑「mkdir -p tide; echo 今天的潮汐 > tide/index.html; ls tide」", "结果是 index.html");
    await ok("POST", "/api/assistants/hob/messages", { ...as(who), body: { text: `用 start_app ${JSON.stringify({ name: "潮汐表", summary: "看潮汐", dir: "tide", command: 'python3 -m http.server "$PORT" --bind 127.0.0.1', web: true })}` } });
    let reply;
    for (let wait = 0; wait < 60; wait += 1) {
      const app = (await ok("GET", "/api/apps", as(who))).json.apps?.find((item) => item.name === "潮汐表");
      if (app) reply = await visit(`https://${app.id}--${state.users[who].id}.${APPS}/`, who).catch((error) => ({ text: error.message }));
      if (reply?.text.includes("今天的潮汐")) return;
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.fail(`应用没有打开：${reply?.status} ${reply?.text.slice(0, 500)}；${(await items(who)).slice(-1200)}`);
  },
};

if (step === "model") model();
else {
  if (!steps[step]) throw new Error(`没有「${step}」这一步`);
  await steps[step](...args);
  save();
}
