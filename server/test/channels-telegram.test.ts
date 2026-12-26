// Telegram：对着一个假的 Bot API 服务器跑。假服务器按官方文档检查每条消息的 HTML 和字数，不对就照真的那样报错。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { telegramPlatform } from "../src/channels/telegram.ts";
import { checkContent } from "./channel-check.ts";
import { makeHob, text, type MakeHobOptions, type TestHob } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const ME = { id: 77, is_bot: false, first_name: "小满" };

interface Call { method: string; args: any; files: Record<string, File> }

/** HTML 写法里看得见的字。标签要成对，引用不能套引用，代码里不能有别的样式。 */
function visible(html: string): string {
  const open: string[] = [], bad = (why: string) => new Error(`Bad Request: can't parse entities: ${why}`);
  const text = html.replace(/<(\/?)([a-z]+)((?: [a-z]+="[^"<>]*")*)>/g, (_, close: string, tag: string) => {
    if (!["b", "i", "s", "a", "code", "pre", "blockquote"].includes(tag)) throw bad(`Unsupported start tag "${tag}"`);
    if (close) { if (open.pop() !== tag) throw bad(`Unexpected end tag "${tag}"`); return ""; }
    if (tag === "blockquote" ? open.includes(tag) : open.includes("code")) throw bad(`${tag} inside ${open.join(" ")}`);
    open.push(tag);
    return "";
  });
  if (open.length) throw bad(`Can't find end tag "${open.at(-1)}"`);
  if (/[<>]|&(?!#\d+;)/.test(text)) throw bad("character must be escaped");
  return text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function fakeTelegram() {
  const calls: Call[] = [], queue: any[] = [], updates: any[] = [];
  let wake: (() => void) | undefined, update = 100, id = 500, server: Server;
  const fake = {
    calls, url: "", hook: "",
    me: { id: 1000, is_bot: true, first_name: "机器人", username: "paper_bot", has_topics_enabled: false, allows_users_to_create_topics: true },
    /** 接下来几次请求直接断线 */
    drop: 0,
    /** 收消息一直断线 */
    deaf: false,
    /** 某个方法这样回；返回 undefined 就照常 */
    reply: {} as Record<string, (args: any) => any>,
    sent: () => calls.filter((call) => /^(send(Message$|Photo|Doc)|editMessage)/.test(call.method)),
    /** 发出去的消息和图片说明里的字 */
    words: () => fake.sent().map(({ args }) => visible(args.text ?? args.caption ?? args.media.caption)),
    push: (...items: any[]) => { queue.push(...items.map((item) => ({ update_id: update++, ...item }))); wake?.(); },
    say: (words: string, more: any = {}) => fake.push({ message: { message_id: id++, from: ME, chat: { id: 77, type: "private" }, date: 1, text: words, ...more } }),
    press: (label: string) => {
      const call = fake.sent().findLast(({ args }) => args.reply_markup?.inline_keyboard.flat().some((button: any) => button.text.includes(label)));
      const button = call!.args.reply_markup.inline_keyboard.flat().find((item: any) => item.text.includes(label));
      fake.push({ callback_query: { id: `cb-${id++}`, from: ME, chat_instance: "1", data: button.callback_data, message: { message_id: call!.args.message_id ?? (call as any).id, chat: { id: 77, type: "private" }, date: 1 } } });
    },
    start: async () => {
      server = createServer((request, response) => {
        const parts: Buffer[] = [];
        request.on("data", (part) => parts.push(part));
        request.on("end", async () => {
          if (request.url!.startsWith("/file/botgood/")) { response.setHeader("content-type", "image/png"); response.end(PNG); return; }
          const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(request.url!)!, body = Buffer.concat(parts);
          const type = request.headers["content-type"]!, files: Record<string, File> = {};
          let args: any = {};
          if (type.startsWith("multipart")) {
            for (const [key, value] of await new Response(body, { headers: { "content-type": type } }).formData()) {
              if (typeof value === "string") { try { args[key] = JSON.parse(value); } catch { args[key] = value; } } else files[key] = value;
            }
          } else args = JSON.parse(body.toString());
          const send = (status: number, value: unknown) => { response.statusCode = status; response.end(JSON.stringify(value)); };
          if (token !== "good") return send(401, { ok: false, error_code: 401, description: "Unauthorized" });
          if (method !== "getUpdates" && fake.drop > 0) { fake.drop -= 1; request.socket.destroy(); return; }
          if (method === "getUpdates" && fake.deaf) { request.socket.destroy(); return; }
          const refused = method === "getUpdates" && fake.reply.getUpdates?.(args);
          if (refused) return send(refused.error_code, refused);
          if (method === "getUpdates") {
            while (updates[0]?.update_id < args.offset) updates.shift();
            if (args.timeout && !queue.length && !updates.length) await new Promise<void>((done) => { wake = done; response.on("close", done); });
            updates.push(...queue.splice(0));
            return send(200, { ok: true, result: updates.filter((item) => item.update_id >= args.offset) });
          }
          const call: Call = { method: method!, args, files };
          calls.push(call);
          const custom = fake.reply[method!]?.(args);
          if (custom) return send(custom.ok ? 200 : custom.error_code, custom);
          try {
            for (const [, name] of JSON.stringify(args).matchAll(/attach:\/\/(\w+)/g)) if (!files[name!]) throw new Error("Bad Request: file not attached");
            const words = visible(args.text ?? args.caption ?? args.media?.caption ?? "");
            if (/^(sendMessage|editMessageText)$/.test(method!) && !words.trim()) throw new Error("Bad Request: message text is empty");
            if (words.length > ("text" in args ? 4096 : 1024)) throw new Error("Bad Request: message is too long");
          } catch (error) {
            return send(400, { ok: false, error_code: 400, description: (error as Error).message });
          }
          if (method === "getMe") return send(200, { ok: true, result: fake.me });
          if (method === "getWebhookInfo") return send(200, { ok: true, result: { url: fake.hook } });
          if (method === "setMySettings") Object.assign(fake.me, args);
          if (method === "createForumTopic") return send(200, { ok: true, result: { message_thread_id: id++, name: args.name } });
          if (method === "getFile") return send(200, { ok: true, result: { file_id: args.file_id, file_path: "photos/a.png", file_size: PNG.length } });
          if (/^send(Message$|Photo|Doc)/.test(method!)) { (call as any).id = id; return send(200, { ok: true, result: { message_id: id++ } }); }
          send(200, { ok: true, result: true });
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
  return fake;
}

let fake: ReturnType<typeof fakeTelegram>, hob: TestHob;
beforeEach(async () => { fake = fakeTelegram(); await fake.start(); });
afterEach(async () => {
  await hob?.runtime.channels.stop();
  hob?.close();
  await fake.stop();
});

/** 等到条件成立；默认最多 3 秒。 */
async function until(check: () => unknown, seconds = 3): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    if (tries > seconds * 100) throw new Error(`等不到：${check}\n${JSON.stringify(fake.sent().map((call) => call.args)).slice(0, 2000)}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

async function setup(topics = false, more: MakeHobOptions = {}): Promise<string> {
  hob = makeHob({}, { memory: "off", ...more, channels: { platforms: [telegramPlatform(fake.url)] } });
  const { channels, store } = hob.runtime;
  if (topics) store.saveAssistant({ ...store.assistant("hob")!, topics });
  await channels.start();
  const { id } = await channels.createLine("telegram", { token: " good " });
  await until(() => channels.live(id)?.status.state === "online");
  expect(channels.lineView(id)).toMatchObject({ botName: "@paper_bot", pairing: { url: `https://t.me/paper_bot?start=${channels.store.line(id)!.pairing!.code}` } });
  fake.say(`/start ${channels.store.line(id)!.pairing!.code}`);
  await until(() => channels.store.line(id)!.owner);
  channels.bindLine(id, { kind: "assistant", assistantId: "hob" });
  await until(() => fake.calls.some((call) => call.method === "setMyName"));
  await channels.idle();
  fake.calls.length = 0;
  return id;
}

it("每张示例卡都放得下，不丢内容，表单只靠按钮就能填完", async () => {
  expect(await checkContent(telegramPlatform().capabilities)).toMatchSnapshot();
}, 60_000);

it("令牌不对说清楚去哪核对", async () => {
  expect(await telegramPlatform(fake.url).test({ token: "bad" })).toEqual({ ok: false, error: "令牌无效，请在 @BotFather 中核对。" });
  expect(await telegramPlatform(fake.url).test({ token: "good" })).toEqual({ ok: true, botName: "@paper_bot" });
  fake.hook = "https://other.example/bot/secret";
  expect(await telegramPlatform(fake.url).test({ token: "good" })).toEqual({ ok: true, botName: "@paper_bot", notes: ["该机器人当前已连接其他程序（other.example）。连接 Hob 后，该程序将无法接收消息。"] });
});

it("一问一答：正文用基本排版，表格和只看的卡片画成图，图后面的话跟在图下面；链接按钮也在图下面", async () => {
  await setup();
  hob.faux.setResponses([text("## 结论\n\n**周六**去，见[天气](https://a.example/w?a=1&b=2)，*别*用`<b>`，有事[写信](mailto:a@a.example)。\n\n3. 带伞\n   - 长柄的\n4. 带水\n\n> 早点出门\n> > 真的\n\n```sh\nls <a>\n```\n\n|甲|乙|\n|-|-:|\n|一|[二](https://a.example/2)|\n\n<card title=\"气温\"><trend labels=\"一|二|三\" values=\"3|5|4\" unit=\"℃\" /></card>\n\n周二最暖。\n\n<card title=\"展厅\"><text>周二闭馆</text><button url=\"https://a.example/hall\">看平面图</button></card>")]);
  fake.say("周末去哪");
  await until(() => fake.sent().length === 4);
  expect(fake.sent().map(({ method, args: { chat_id: _chat, ...args }, files }) => ({ method, ...args, files: Object.values(files).map((file) => file.type) }))).toMatchSnapshot();
  expect(fake.sent().map(({ args }) => [String(args.chat_id), args.message_thread_id])).toEqual(Array(4).fill(["77", undefined]));
  expect(fake.calls.some((call) => call.method === "sendChatAction")).toBe(true);
});

it("助手给用户的话点表情，点在那句话上", async () => {
  const id = await setup();
  await hob.runtime.channels.live(id)!.conn.react!("77/5", "👍");
  expect(fake.calls.at(-1)).toMatchObject({ method: "setMessageReaction", args: { chat_id: "77", message_id: 5, reaction: [{ type: "emoji", emoji: "👍" }] } });
});

it("插件的卡只看不操作、内容会变：换成新画的图", async () => {
  const id = await setup(), { conn } = hob.runtime.channels.live(id)!, file = { name: "card.png", mime: "image/png", data: PNG };
  await conn.edit!("77/9", { chat: { chatId: "77" }, text: "", blocks: [], file });
  fake.reply.editMessageMedia = (args) => (args.media.type === "photo" ? { ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" } : undefined);
  await conn.edit!("77/9", { chat: { chatId: "77" }, text: "", blocks: [], file });
  expect(fake.sent().map(({ method, args }) => [method, args.message_id, args.media.type])).toEqual([["editMessageMedia", 9, "photo"], ["editMessageMedia", 9, "photo"], ["editMessageMedia", 9, "document"]]);
});

it("卡片：按钮带编号回来，漏填弹提示，原消息换成结果；提示过了时限就发一条", async () => {
  await setup();
  hob.faux.setResponses([text('<card title="订座"><input name="who" label="名字" required /><button submit variant="danger">就订这个</button></card>'), text("订好了")]);
  fake.say("帮我订座");
  await until(() => fake.sent().length);
  expect(fake.sent()[0]!.args.reply_markup.inline_keyboard.flat()).toMatchObject([{ text: expect.stringContaining("名字") }, { text: "就订这个", style: "danger" }]);
  const answers = () => fake.calls.filter((call) => call.method === "answerCallbackQuery").map((call) => call.args.text);
  fake.press("就订这个");
  await until(() => answers().length);
  expect(answers()[0]).toContain("名字");
  fake.press("✎ 名字");
  await until(() => fake.sent().length === 2);
  expect(answers()).toHaveLength(2); // 每次都应一声，按钮才不会一直转
  fake.say("小满");
  // 答完了，问的那句底下不再留着「取消」
  await until(() => fake.sent().filter((call) => call.method === "editMessageText").length === 2);
  expect(fake.sent().find((call) => call.args.text?.startsWith("请发送") && call.method === "editMessageText")!.args.reply_markup).toEqual({ inline_keyboard: [] });
  fake.press("就订这个");
  await until(() => fake.words().includes("订好了"));
  const done = fake.sent().findLast((call) => call.method === "editMessageText")!;
  expect(done.args.reply_markup).toEqual({ inline_keyboard: [] });
  expect(done.args.text).toContain("小满");
  fake.press("就订这个");
  await until(() => fake.calls.at(-1)!.method === "answerCallbackQuery");
  expect(fake.calls.at(-1)!.args.text).toBe("该卡片已提交。");
  fake.reply.answerCallbackQuery = () => ({ ok: false, error_code: 400, description: "Bad Request: query is too old and response timeout expired or query ID is invalid" });
  fake.press("就订这个");
  await until(() => fake.words().includes("该卡片已提交。"));
});

it("Telegram 不肯当照片收的图改成文件再发；被限流时按它说的时间等；连接断了再来", async () => {
  await setup();
  fake.drop = 1;
  let limited = false;
  fake.reply.sendPhoto = () => {
    if (!limited) { limited = true; return { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0.05 } }; }
    return { ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" };
  };
  hob.faux.setResponses([text('<card title="气温"><trend labels="一|二|三" values="3|5|4" /></card>')]);
  fake.say("看气温");
  await until(() => fake.sent().length === 3);
  expect(fake.sent().map((call) => call.method)).toEqual(["sendPhoto", "sendPhoto", "sendDocument"]);
  await hob.runtime.channels.idle();
  expect(hob.runtime.channels.store.waiting(hob.runtime.channels.store.lines()[0]!.id)).toEqual([]);
});

it("收到的：一次发的几张图合成一条，附件存下来；串里自动带的「回复」不算；群里只理点了名的", async () => {
  await setup();
  hob.faux.setResponses([text("看到两张"), text("在群里答")]);
  const photo = [{ file_id: "small", width: 1, height: 1 }, { file_id: "big", width: 9, height: 9 }];
  fake.push(...["看看这两张", undefined].map((caption, index) => ({ message: { message_id: 900 + index, media_group_id: "g", from: ME, chat: { id: 77, type: "private" }, date: 1, photo, caption } })));
  await until(() => fake.words().includes("看到两张"));
  expect(fake.calls.filter((call) => call.method === "getFile").map((call) => call.args.file_id)).toEqual(["big", "big"]);
  const [asked] = hob.runtime.router.items("hob").items;
  expect(asked).toMatchObject({ kind: "user", text: "看看这两张", files: [{}, {}] });
  const group = { chat: { id: -5, type: "supergroup" } };
  fake.say("随便聊聊", group);
  fake.say("@paper_bot 你怎么看", group);
  await until(() => fake.words().includes("在群里答"));
  expect(fake.sent().at(-1)!.args.chat_id).toBe("-5");
  expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "user").map((item) => (item as { text: string }).text)).toEqual(["看看这两张", "你怎么看"]);
});

it("分话题的对话：自己把话题开关打开，不让用户在主界面说一句就开一个串；那边开的串是新话题；串删了，下次发的时候才知道，话题关掉", async () => {
  const id = await setup(true);
  expect(fake.me).toMatchObject({ has_topics_enabled: true, allows_users_to_create_topics: false });
  expect(hob.runtime.channels.live(id)!.caps.threads).toBe(true);
  hob.faux.setResponses([text("晾一晚再装盆"), text("再晾一天")]);
  const thread = { message_thread_id: 40, is_topic_message: true };
  fake.say("", { ...thread, text: undefined, forum_topic_created: { name: "土要晾", icon_color: 1, is_name_implicit: true } });
  fake.say("土要晾吗", { ...thread, reply_to_message: { message_id: 40, forum_topic_created: {} } });
  await until(() => fake.words().includes("晾一晚再装盆"));
  expect(fake.sent()[0]!.args.message_thread_id).toBe(40);
  const [topic] = hob.runtime.store.assistantTopics("hob");
  hob.runtime.assistantTopics.rename("hob", topic!.id, "换盆");
  await until(() => fake.calls.some((call) => call.method === "editForumTopic" && call.args.name === "换盆"));
  fake.reply.sendMessage = (args) => (args.message_thread_id ? { ok: false, error_code: 400, description: "Bad Request: message thread not found" } : undefined);
  fake.say("还要多久", thread);
  await until(() => hob.runtime.store.assistantTopic("hob", topic!.id)!.closedAt);
});

it("不分话题的对话接在开了话题的机器人上：在哪个串里问，就回到哪个串", async () => {
  fake.me.has_topics_enabled = true;
  await setup();
  hob.faux.setResponses([text("好的")]);
  fake.say("记一下", { message_thread_id: 40, is_topic_message: true });
  await until(() => fake.words().includes("好的"));
  expect(fake.sent()[0]!.args.message_thread_id).toBe(40);
});

it("别的程序也在收同一个机器人的消息：线路上一直写着，聊天里说一次，过一阵没再撞上才收起来；收到哪一条重启后还记得", async () => {
  const id = await setup(), { channels } = hob.runtime;
  hob.faux.setResponses([text("一"), text("二")]);
  fake.reply.getUpdates = () => ({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" });
  fake.say("第一句");
  await until(() => channels.lineView(id).status.state === "error");
  const clash = "另一个程序也在使用该机器人接收消息，部分消息不会送达 Hob。请停用该程序，或为 Hob 单独创建机器人。";
  expect(channels.lineView(id).status.detail).toBe(clash);
  delete fake.reply.getUpdates;
  await until(() => fake.words().includes("一"));
  // 两边轮流收到，不是每次都撞上：连着也要写明
  expect(channels.lineView(id).status).toMatchObject({ state: "online", notes: [clash] });
  await until(() => fake.words().includes(clash));
  const now = Date.now, later = vi.spyOn(Date, "now").mockImplementation(() => now() + 11 * 60_000);
  fake.push({ edited_message: {} });
  await until(() => !channels.lineView(id).status.notes);
  later.mockRestore();
  expect(fake.words().filter((said) => said === clash)).toHaveLength(1);
  await channels.startLine(id);
  fake.say("第二句");
  await until(() => fake.words().includes("二"));
  expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "user")).toHaveLength(2);
});

it("连上以后一直收不到：不装作正常，写明原因，好了自己恢复", async () => {
  const id = await setup(), { channels } = hob.runtime;
  fake.deaf = true;
  fake.push({ edited_message: {} });
  await until(() => channels.lineView(id).status.state === "error", 15);
  expect(channels.lineView(id).status.detail).toContain("无法连接到 Telegram");
  fake.deaf = false;
  await until(() => channels.lineView(id).status.state === "online", 15);
}, 40_000);

it("边写边显示：私聊里用草稿，写完发正式的一条；群里没有草稿，写完几段发几段", async () => {
  await setup(false, { tokensPerSecond: 30 });
  const said = ["先坐船", "再走栈桥", "最后看灯塔"].map((name) => `${name}，${"风大就改天。".repeat(18)}`).join("\n\n");
  hob.faux.setResponses([text(said), text(said)]);
  fake.calls.length = 0;
  fake.say("怎么走");
  await until(() => fake.sent().length, 10);
  const drafts = fake.calls.filter((call) => call.method === "sendMessageDraft").map((call) => call.args).filter(({ text: words }) => !words.startsWith("正在思考"));
  expect(drafts.length).toBeGreaterThan(1);
  expect(drafts[0]).toMatchObject({ chat_id: 77, draft_id: drafts.at(-1).draft_id, parse_mode: "HTML" });
  expect(Number.isSafeInteger(drafts[0].draft_id) && drafts[0].draft_id > 0).toBe(true);
  expect(visible(drafts.at(-1).text).startsWith(visible(drafts[0].text).slice(0, 20))).toBe(true);
  expect(fake.words()).toEqual([said]);

  await hob.runtime.router.waitIdle("hob");
  fake.calls.length = 0;
  fake.say("@paper_bot 怎么走", { chat: { id: -9, type: "group", title: "出游" }, entities: [{ type: "mention", offset: 0, length: 10 }] });
  await until(() => fake.words().join("\n\n") === said, 10);
  expect(fake.sent().length).toBeGreaterThan(1);
  expect(fake.calls.some((call) => call.method === "sendMessageDraft")).toBe(false);
}, 30_000);
