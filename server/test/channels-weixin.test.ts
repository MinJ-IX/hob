// 微信：对着一个假的 iLink 服务器跑。它照真的那样：没说过话、说了太久、发得太多都拒收，文件要按它的办法加密。
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { weixinPlatform } from "../src/channels/weixin.ts";
import { checkContent } from "./channel-check.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const KEY = "00112233445566778899aabbccddeeff";
const USER = "lin@im.wechat";

function fakeWeixin() {
  const queue: any[] = [], items: any[] = [], uploads = new Map<string, any>();
  let wake: (() => void) | undefined, server: Server, count = 0n, token = "", context = "", left = 0;
  const fake = {
    url: "", items,
    calls: [] as { path: string; body: any }[],
    /** 说一句话以后能发几条 */
    quota: 10,
    /** 收下了却没送到：不给编号 */
    lost: false,
    /** 登录失效 */
    expired: false,
    /** 扫码走到哪一步 */
    steps: [] as Record<string, unknown>[],
    texts: () => items.map((item) => item.text_item?.text),
    push: (...messages: any[][]) => {
      context = `ctx-${++count}`;
      left = fake.quota;
      queue.push(...messages.map((item_list) => ({ message_id: `7${String(++count).padStart(18, "0")}`, from_user_id: USER, message_type: 1, context_token: context, item_list })));
      wake?.();
    },
    say: (words: string, more: any = {}) => fake.push([{ type: 1, text_item: { text: words }, ...more }]),
    start: async () => {
      server = createServer((request, response) => {
        const parts: Buffer[] = [];
        request.on("data", (part) => parts.push(part));
        request.on("end", async () => {
          const raw = Buffer.concat(parts), url = new URL(request.url!, "http://x");
          const send = (value: unknown, headers = {}) => { response.writeHead(200, headers); response.end(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value).replace(/"message_id":"(\d+)"/g, '"message_id":$1')); };
          if (url.pathname === "/cdn/upload") {
            uploads.set(url.searchParams.get("filekey")!, { ...uploads.get(url.searchParams.get("filekey")!), raw });
            return send("", { "x-encrypted-param": url.searchParams.get("filekey") });
          }
          if (url.pathname === "/cdn/download") {
            const cipher = createCipheriv("aes-128-ecb", Buffer.from(KEY, "hex"), null);
            return send(Buffer.concat([cipher.update(PNG), cipher.final()]));
          }
          const path = url.pathname.replace("/ilink/bot/", ""), body = raw.length ? JSON.parse(raw.toString()) : undefined;
          expect(request.headers).toMatchObject({ "ilink-app-id": "bot", "ilink-app-clientversion": "132106" });
          if (path === "get_bot_qrcode") { fake.calls.push({ path, body }); return send({ qrcode: "qr 1", qrcode_img_content: "https://weixin.example/x" }); }
          if (path === "get_qrcode_status") {
            fake.calls.push({ path, body: Object.fromEntries(url.searchParams) });
            const step = fake.steps.shift() ?? { status: "wait" };
            if (step.bot_token) token = step.bot_token as string;
            return send({ ...step, ...(step.bot_token ? { baseurl: fake.url } : {}) });
          }
          if (request.headers.authorization !== `Bearer ${token}` || fake.expired) return send({ errcode: -14, errmsg: "session timeout" });
          expect(body.base_info).toEqual({ channel_version: "2.4.10", bot_agent: "Hob/1.0" });
          if (path === "getupdates") {
            if (!queue.length) await new Promise<void>((done) => { wake = done; response.on("close", done); setTimeout(done, 200); });
            return send({ ret: 0, msgs: queue.splice(0), get_updates_buf: `cursor-${count}` });
          }
          fake.calls.push({ path, body });
          if (path === "getuploadurl") { uploads.set(body.filekey, body); return send({ upload_full_url: `${fake.url}/cdn/upload?filekey=${body.filekey}` }); }
          if (path === "getconfig") return send({ ret: 0, typing_ticket: "tick" });
          if (path === "sendmessage") {
            const { msg } = body, [item] = msg.item_list;
            if (msg.context_token !== context || msg.to_user_id !== USER || left <= 0) return send({ ret: -2, errmsg: "prepare failed" });
            left -= 1;
            if (fake.lost) return send({ ret: 0 });
            if ((item.text_item?.text.length ?? 0) > 4000) return send({ ret: -1, errmsg: "too long" });
            items.push(item);
            return send({ message_id: `9${String(++count).padStart(18, "0")}` });
          }
          send({ ret: 0 });
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    /** 按消息里给的钥匙解开传上去的文件，顺便核对报的大小和指纹 */
    file: (media: any): Buffer => {
      const { raw, rawsize, filesize, rawfilemd5 } = uploads.get(media.encrypt_query_param)!;
      const decipher = createDecipheriv("aes-128-ecb", Buffer.from(Buffer.from(media.aes_key, "base64").toString(), "hex"), null);
      const data = Buffer.concat([decipher.update(raw), decipher.final()]);
      expect([data.length, raw.length, createHash("md5").update(data).digest("hex")]).toEqual([rawsize, filesize, rawfilemd5]);
      return data;
    },
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
  return fake;
}

let fake: ReturnType<typeof fakeWeixin>, hob: TestHob, now = 0;
beforeEach(async () => { fake = fakeWeixin(); await fake.start(); now = 0; });
afterEach(async () => {
  await hob?.runtime.channels.stop();
  hob?.close();
  await fake.stop();
});

/** 等到条件成立；最多 3 秒。 */
async function until(check: () => unknown): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    if (tries > 300) throw new Error(`等不到：${check}\n${JSON.stringify(fake.items).slice(0, 2000)}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

async function setup(): Promise<string> {
  hob = makeHob({}, { memory: "off", channels: { platforms: [weixinPlatform(fake.url, `${fake.url}/cdn`)], now: () => Date.now() + now } });
  const { channels } = hob.runtime;
  await channels.start();
  const { sessionId } = await channels.logins.start("weixin", {});
  fake.steps.push({ status: "confirmed", bot_token: "tok-1", ilink_bot_id: "b1@im.bot", ilink_user_id: USER });
  const { id } = (await channels.logins.poll(sessionId)).line!;
  channels.bindLine(id, { kind: "assistant", assistantId: "hob" });
  await until(() => channels.live(id)?.status.state === "online");
  return id;
}

it("每张示例卡都放得下，不丢内容，表单不用按钮也填得完", async () => {
  expect(await checkContent(weixinPlatform().capabilities)).toMatchSnapshot();
}, 60_000);

it("扫码登录：先提醒会顶掉原来连着的，要填数字就填，填错再来；登好就有主人，凭据不进状态；重新登录带上旧凭据，微信说就是这个就接着用", async () => {
  hob = makeHob({}, { memory: "off", channels: { platforms: [weixinPlatform(fake.url, `${fake.url}/cdn`)] } });
  const { channels } = hob.runtime, { logins } = channels;
  await channels.start();
  const { sessionId: id, step } = await logins.start("weixin", {});
  expect(step).toMatchObject({ kind: "qr", qrSvg: expect.stringContaining("<svg"), message: expect.stringContaining("将断开") });
  fake.steps.push({ status: "wait" }, { status: "need_verifycode" }, { status: "need_verifycode" }, { status: "scaned" }, { status: "wait" }, { status: "confirmed", bot_token: "tok-1", ilink_user_id: USER });
  expect((await logins.poll(id)).step).toEqual(step);
  expect((await logins.poll(id)).step).toMatchObject({ kind: "code", message: "请输入手机上显示的数字。" });
  expect((await logins.submit(id, { code: "12" })).step).toMatchObject({ kind: "code", message: "数字不正确，请核对手机上的显示。" });
  expect((await logins.submit(id, { code: "34" })).step).toMatchObject({ kind: "qr", message: "已扫码，请在手机上确认。" });
  expect((await logins.poll(id)).step.message).toBe("已扫码，请在手机上确认。");
  const { line } = await logins.poll(id);
  expect(fake.calls.filter((call) => call.path === "get_qrcode_status").map((call) => call.body.verify_code)).toEqual([undefined, undefined, "12", "34", undefined, undefined]);
  expect(line).toMatchObject({ botName: "ClawBot", owner: { userId: USER, chatId: USER, name: "扫码的微信账号" } });
  expect(JSON.stringify(channels.store.state(line!.id))).not.toContain("tok-1");
  await until(() => channels.live(line!.id)?.status.state === "online");
  expect(channels.lineView(line!.id).status.notes).toEqual(["微信限制机器人主动发送消息。请先在微信中向其发送一条消息，待发送的内容随后会继续发送。"]);

  const again = await logins.start(undefined, {}, line!.id);
  fake.steps.push({ status: "binded_redirect" });
  await logins.poll(again.sessionId);
  await until(() => channels.live(line!.id)?.status.state === "online");
  // 登录失效以后就要一份新的
  fake.expired = true;
  await until(() => channels.live(line!.id)?.status.state === "error");
  const relogin = "微信登录已失效，请在「设置 → 渠道」中重新登录。";
  expect(channels.lineView(line!.id).status.detail).toBe(relogin);
  // 旧记录里没有凭据：不去问微信，也说要重新登录
  const { secrets } = channels.store.line(line!.id)!, asked = fake.calls.length;
  channels.store.patchState(line!.id, { loggedOut: false });
  channels.store.saveLine({ ...channels.store.line(line!.id)!, secrets: {} });
  await channels.startLine(line!.id);
  expect(channels.lineView(line!.id).status).toEqual({ state: "error", detail: relogin });
  expect(fake.calls.slice(asked).map((call) => call.path)).not.toContain("getupdates");
  channels.store.saveLine({ ...channels.store.line(line!.id)!, secrets });
  channels.store.patchState(line!.id, { loggedOut: true });
  await logins.start(undefined, {}, line!.id);
  expect(fake.calls.filter((call) => call.path === "get_bot_qrcode").map((call) => call.body)).toEqual([{ local_token_list: [] }, { local_token_list: ["tok-1"] }, { local_token_list: [] }]);
});

it("一问一答：Markdown 发过去，小于号换成全角的；图、文件加密传上去，对得上；答的时候显示正在输入；引用哪条就是哪条", async () => {
  const id = await setup();
  hob.faux.setResponses([text('水位 <80% 都**正常**，*别慌* `a<b`。\n\n| 站 | 水位 |\n| --- | --- |\n| 东桥 | 1.2 |\n\n<card title="水位"><trend labels="一|二|三" values="3|5|4" /></card>'), text("好")]);
  fake.say("水位怎么样");
  await until(() => fake.items.length === 2);
  await hob.runtime.channels.idle();
  expect(fake.texts()[0]).toBe("水位 ＜80% 都**正常**，别慌 `a＜b`。\n\n| 站 | 水位 |\n| --- | --- |\n| 东桥 | 1.2 |");
  expect(fake.file(fake.items[1].image_item.media).subarray(1, 4).toString()).toBe("PNG");
  expect(fake.calls.find((call) => call.path === "sendtyping")!.body).toMatchObject({ ilink_user_id: USER, typing_ticket: "tick", status: 1 });
  expect(hob.runtime.channels.lineView(id).status.notes).toBeUndefined();

  const { store } = hob.runtime.channels, first = store.findPost((post) => post.line === id && !post.from)!;
  expect(first.parts[0]!.id).toMatch(/^9\d{18}$/);
  fake.push([{ type: 1, text_item: { text: "这个再说说" }, ref_msg: { svr_id: first.parts[0]!.id } }]);
  await until(() => fake.items.length === 3);
  expect(hob.runtime.router.items("hob").items.findLast((item) => item.kind === "user")).toMatchObject({ text: "这个再说说", quote: { itemId: first.itemId } });
});

it("收到的：一次发的几张图合成一条，解开存下来；语音用微信转好的字", async () => {
  await setup();
  hob.faux.setResponses([text("看到了"), text("好的")]);
  const image = { type: 2, image_item: { aeskey: KEY, media: { encrypt_query_param: "p" } } };
  const file = { type: 4, file_item: { file_name: "记录.png", media: { encrypt_query_param: "p", aes_key: Buffer.from(KEY).toString("base64") } } };
  fake.push([image], [file]);
  await until(() => fake.items.length === 1);
  const users = () => hob.runtime.router.items("hob").items.filter((item) => item.kind === "user");
  expect(users()).toHaveLength(1);
  const { files } = users()[0]! as { files: string[] };
  expect(files.map((path) => path.split("/").at(-1))).toEqual([expect.stringContaining("photo"), expect.stringContaining("记录")]);
  const { readFileSync } = await import("node:fs");
  for (const path of files) expect(readFileSync(path).equals(PNG)).toBe(true);
  fake.push([{ type: 3, voice_item: { text: "明天提醒我带伞", media: { encrypt_query_param: "p" } } }]);
  await until(() => users().length === 2);
  expect(users()[1]).toMatchObject({ text: "明天提醒我带伞" });
});

it("发得太多被拒：剩下的留着、说清原因，用户再说一句先回他，再接着发，不重不漏；收下了却没编号的算没发出去", async () => {
  const id = await setup(), { channels } = hob.runtime;
  fake.quota = 2;
  const card = (name: string) => `<card title="${name}"><trend labels="一|二|三" values="3|5|4" /></card>`;
  hob.faux.setResponses([text(`第一段\n\n${card("甲")}\n\n第二段\n\n${card("乙")}`), text("在"), text("又一句")]);
  fake.say("都发来");
  await until(() => channels.lineView(id).waitingFor);
  expect(channels.lineView(id)).toMatchObject({ waiting: 1, waitingFor: "微信限制机器人主动发送消息。请先在微信中向其发送一条消息，待发送的内容随后会继续发送。", status: { state: "online" } });
  expect(fake.items).toHaveLength(2);
  fake.quota = 10;
  fake.say("在吗");
  await until(() => fake.items.length === 5);
  expect(fake.texts()).toEqual(["第一段", undefined, "在", "第二段", undefined]);
  await channels.idle();
  expect(channels.lineView(id).waiting).toBeUndefined();

  fake.lost = true;
  fake.say("还在吗");
  await until(() => channels.lineView(id).waitingFor);
  expect(channels.lineView(id).waitingFor).toBe("微信已接收消息，但未送达聊天。");
  fake.lost = false;
  now = 10_000;
  channels.queue(id, () => channels.outbox.deliver(id));
  await until(() => fake.items.length === 6);
  expect(fake.texts().at(-1)).toBe("又一句");
});
