import { describe, expect, it } from "vitest";
import { approvalAnswer, approvalCard, answerAsk, cardPlan, cardView, matchReply, pressCard, readField, type CardPort } from "../src/channels/card-chat.ts";
import { blocksText, countBlocks, markdownBlocks, splitBlocks } from "../src/channels/blocks.ts";
import { cardDrafts, readyLength, replyDrafts } from "../src/channels/content.ts";
import type { ChannelBlock, ChannelCapabilities } from "../src/channels/types.ts";
import type { Approval } from "../../shared/types.ts";
import { checkContent, checkContext, livePort } from "./channel-check.ts";

const ALL_BLOCKS: ChannelCapabilities["blocks"] = ["list", "table", "code", "quote", "details", "divider", "thumb"];
const ALL_KINDS: NonNullable<ChannelCapabilities["fields"]>["kinds"] = ["choice", "choices", "toggle", "text", "number", "date", "time", "datetime"];

/** 五类平台：纯文字、能发图、带按钮、自有卡片格式、按钮加弹窗；再加两种卡得紧的。 */
const PLATFORMS: Record<string, ChannelCapabilities> = {
  "纯文字": { maxText: 2000 },
  "纯文字，一条很短": { maxText: 120 },
  "文字和图片": { maxText: 2000, images: true },
  "按钮，能改消息": { maxText: 4096, images: true, caption: 1024, edit: true, format: "markdown", blocks: ["list", "code", "quote"], buttons: { perRow: 3, max: 30 } },
  "按钮很少，改不了消息": { maxText: 1024, images: true, buttons: { perRow: 1, max: 3 } },
  "自有卡片格式": { maxText: 8000, maxBlocks: 8, images: true, mixed: true, edit: true, blocks: ALL_BLOCKS, buttons: { perRow: 4, max: 20, confirm: true }, fields: { kinds: ALL_KINDS, max: 20 } },
  "按钮加弹窗": { maxText: 2000, images: true, mixed: true, edit: true, format: "markdown", blocks: ["list", "code", "quote"], buttons: { perRow: 5, max: 25 }, fields: { kinds: ALL_KINDS, max: 5, dialog: true } },
};

describe("每张卡片在每类平台上都不丢内容，也都能操作", () => {
  for (const [name, caps] of Object.entries(PLATFORMS)) it(name, async () => { expect(await checkContent(caps)).toMatchSnapshot(); }, 60_000);
});

describe("Markdown 拆成块", () => {
  const source = "# 标题\n\n有 **粗** 和 [链接](https://a.example/x)、<badge tone=\"good\">不错</badge>\n\n1. 一\n2. 二\n   - 里面\n\n- [x] 好了\n\n| 甲 | 乙 |\n|--|--:|\n| 1 | 2 |\n\n> 引用\n\n```js\na`b`\n```\n\n[本机文件](/tmp/x.md) 1*2_3";
  const blocks = markdownBlocks(source) as ChannelBlock[];
  it("纯文字版读得通，链接带网址，本机文件只留文字", () => { expect(blocksText(blocks)).toMatchSnapshot(); });
  it("写回 Markdown 时该转义的转义", () => { expect(blocksText(blocks, true)).toMatchSnapshot(); });
  it("平台能写颜色时，标签和不显眼的说明用它的写法", () => {
    const tint = (text: string, tone: string) => `<${tone}>${text}</${tone}>`;
    expect(blocksText([{ type: "text", spans: [{ text: "状态 " }, { text: "不*错", tone: "success" }] }, { type: "text", role: "note", spans: [{ text: "昨天测的" }] }], tint)).toBe("状态 <success>不\\*错</success>\n\n<note>昨天测的</note>");
  });
  it("长内容拆开后每条不超长，拼回来一个字不少，编号接着数，表头每条都有", () => {
    const long = markdownBlocks(`${"一句话。".repeat(90)}\n\n${Array.from({ length: 30 }, (_, index) => `${index + 1}. 第 ${index} 条${"长".repeat(index === 3 ? 400 : 8)}`).join("\n")}\n\n|甲|乙|\n|-|-|\n${"|一二三|四五六|\n".repeat(40)}`) as ChannelBlock[];
    for (const markdown of [false, true]) {
      const parts = splitBlocks(long, 200, markdown);
      for (const part of parts) expect(blocksText(part, markdown).length).toBeLessThanOrEqual(200);
      const squeeze = (text: string) => text.replace(/\s|\||-|甲|乙|：/g, "");
      expect(squeeze(parts.map((part) => blocksText(part, markdown)).join(""))).toBe(squeeze(blocksText(long, markdown)));
    }
    expect(splitBlocks(long, 200).map((part) => blocksText(part)).filter((text) => text.includes("一二三")).every((text) => text.includes("甲：乙"))).toBe(true);
    // 平台限制一条消息几块时，列表的每一项、表格的每一行都算
    const few = splitBlocks(long, 100_000, false, 20);
    for (const part of few) expect(countBlocks(part)).toBeLessThanOrEqual(20);
    expect(few.map((part) => blocksText(part)).join("").match(/一二三/g)).toHaveLength(40);
  });
});

it("再绕的写法也只占一小会儿，字都发得出去；很碎很长的内容拆条不会越来越慢", async () => {
  const caps = PLATFORMS["按钮，能改消息"]!;
  const slow = { "没有收尾的强调": "*a ".repeat(10_000), "删除线": "~~a ".repeat(8000), "一层层引用": ">".repeat(2000), "引用套得深": `${"> ".repeat(500)}${"里".repeat(9000)}`, "一层层列表": "1. ".repeat(10_000), "列表套得深": `${"- ".repeat(500)}${"里".repeat(9000)}`, "碎段落": "一\n\n".repeat(30_000), "碎列表": "- 一\n".repeat(30_000), "一行很长": "字".repeat(300_000), "一片空白": `\`a${" ".repeat(100_000)}b\`` };
  for (const [name, source] of Object.entries(slow)) for (const text of [source, `<card title="甲"><choice name="a" label="选" options="一|二" />\n${source}</card>`]) {
    const from = performance.now();
    const drafts = await replyDrafts(text, (_index, card) => ({ id: "c-1", card, record: { status: "open" } }), checkContext(caps, false));
    expect(performance.now() - from, name).toBeLessThan(2500);
    for (const draft of drafts) expect(draft.text.length, name).toBeLessThanOrEqual(caps.maxText);
    const count = (all: string, one: string) => all.split(one).length - 1, words = drafts.map((draft) => draft.text).join("");
    for (const one of ["里", "一\n", "字"]) if (text === source && count(source, one) > 1000) expect(count(words, one[0]!), name).toBeGreaterThanOrEqual(count(source, one));
  }
}, 60_000);

it("输入项装不下的不硬塞：选项太多就点按钮选，先填好的字太长就去网页改", () => {
  const caps = PLATFORMS["自有卡片格式"]!, tight = { ...caps, fields: { ...caps.fields!, options: 5, prefill: 10 } };
  const plan = (caps: ChannelCapabilities, options: number, text: string, page = true) => {
    const source = { id: "c-1", record: { status: "open" as const }, card: { body: { elements: [
      { tag: "select_static" as const, name: "a", label: "选", options: Array.from({ length: options }, (_, index) => ({ text: `${index}`, value: `${index}` })) },
      { tag: "input" as const, name: "b", label: "正文", default_value: text }, { tag: "button" as const, text: "交", form_action_type: "submit" as const },
    ] } } };
    return cardPlan(source, cardView(source), caps, page);
  };
  const long = "一封长信".repeat(5);
  expect([plan(tight, 5, "短的"), plan(tight, 6, "短的"), plan(tight, 5, long), plan(tight, 5, long, false), plan(caps, 6, long)]).toEqual(["native", "buttons", "page", "buttons", "native"]);
});

it("能操作的卡单独一条，前后的话不和它混在一起；按过以后按钮没了，写着选了什么", async () => {
  const caps = PLATFORMS["按钮，能改消息"]!, text = "先看这个。\n\n<card title=\"周末\"><select name=\"p\" label=\"去哪\"><option value=\"a\">山里</option><option value=\"b\">海边</option></select></card>\n\n选好告诉我。";
  let port: (CardPort & { card: { id: string } }) | undefined;
  const render = () => replyDrafts(text, (_index, card) => (port ??= livePort({ id: "c-1", card, record: { status: "open" } })).find("c-1")!, checkContext(caps, false));
  const before = await render();
  expect(before.map((draft) => [draft.card, draft.buttons?.flat().map((button) => button.label)])).toEqual([[undefined, undefined], ["c-1", ["山里", "海边"]], [undefined, undefined]]);
  expect(await pressCard(before[1]!.buttons![0]![1]!.token!, undefined, port!, caps)).toEqual({ changed: true });
  const after = await render();
  expect(after[1]!.buttons).toBeUndefined();
  expect(after[1]!.text).toContain("海边");
  expect(await pressCard(before[1]!.buttons![0]![0]!.token!, undefined, port!, caps)).toEqual({ notice: "该卡片已提交。" });
});

it("必填没填会说清缺哪几项；要确认的先问一句；有密码的卡不进聊天", async () => {
  const caps = PLATFORMS["按钮，能改消息"]!;
  const form = livePort({ id: "c-2", record: { status: "open" }, card: { body: { elements: [
    { tag: "input", name: "who", label: "名字", required: true }, { tag: "date_picker", name: "day", label: "哪天", required: true },
    { tag: "button", text: "提交", form_action_type: "submit" }, { tag: "button", text: "作废", confirm: { title: "确定作废？", text: "不能恢复" } },
  ] } } });
  expect(await pressCard("c-2.a0", undefined, form, caps)).toEqual({ notice: "尚未填写：名字、哪天" });
  expect(await pressCard("c-2.a1", undefined, form, caps)).toEqual({ focus: { confirm: 1 }, notice: "确定作废？\n不能恢复" });
  expect(await pressCard("c-2.a1", undefined, form, { ...caps, buttons: { perRow: 1, max: 9, confirm: true } })).toEqual({ changed: true });
  const secret = await cardDrafts({ id: "c-3", record: { status: "open" }, card: { header: { title: "登录" }, body: { elements: [{ tag: "input", name: "pw", label: "密码", input_type: "password" }, { tag: "button", text: "保存", form_action_type: "submit" }] } } }, checkContext(caps, true));
  expect(secret.map((draft) => [draft.text, draft.buttons?.flat().map((button) => button.url)])).toEqual([["### 登录\n\n请打开 Hob 操作该卡片。", ["https://hob.example/#/chat/one"]]]);
});

it("打字填一项：认常见的写法，读不懂就说要什么样的", () => {
  const now = new Date("2026-06-01T00:00:00Z"), read = (kind: "date" | "time" | "datetime" | "number", text: string) => readField({ name: "x", label: "时间", kind, min: 1, max: 9, unit: "人" }, text, now).value;
  expect([read("date", "2026-3-5"), read("date", "3月5日"), read("date", "2月30日"), read("time", "9:05"), read("time", "14点"), read("time", "25:00"), read("datetime", "3/5 8：30"), read("number", "4 人"), read("number", "12"), read("number", "几个")])
    .toEqual(["2026-03-05", "2026-03-05", undefined, "09:05", "14:00", undefined, "2026-03-05 08:30", 4, undefined, undefined]);
  expect(readField({ name: "x", label: "口味", kind: "choices", options: [{ label: "辣", value: "h" }, { label: "甜", value: "s" }] }, "辣、甜").value).toEqual(["h", "s"]);
});

describe("助手的提问", () => {
  const base = { id: "q-1", assistantId: "one", status: "pending", source: "router", createdAt: "" } as const;
  const single: Approval = { ...base, title: "发到公告栏吗？", detail: "发出去撤不回。", options: [{ key: "A", label: "发" }, { key: "B", label: "先不发" }], recommended: "B" };
  const many: Approval = { ...base, title: "定几件事", options: [], questions: [{ title: "用哪张图", why: "封面只能放一张", options: [{ key: "A", label: "日落" }, { key: "B", label: "江面" }] }, { title: "几点发", options: [], input: "time" }] };
  it("一个问题：按编号回复、按按钮、自己写，都变成同样的答案", async () => {
    const card = approvalCard(single);
    expect((await cardDrafts(card, checkContext({ maxText: 500 }, false)))[0]!.text).toMatchSnapshot();
    expect(matchReply(card, "2")).toBe("q-1.a1");
    expect(matchReply(card, "再想想")).toBeUndefined();
    const answers: unknown[] = [];
    const port: CardPort = { find: () => card, save: async () => undefined, answer: async (_id, action, values) => { answers.push(approvalAnswer(single, action, values)); return undefined; } };
    const caps = PLATFORMS["按钮，能改消息"]!;
    await pressCard("q-1.a0", undefined, port, caps);
    const { ask } = await pressCard("q-1.a2", undefined, port, caps);
    await answerAsk(ask!, "发一半", port);
    expect(answers).toEqual([{ key: "A" }, { text: "发一半" }]);
  });
  it("几个问题：逐项填完再交；答完、失效以后显示结果", async () => {
    let draft: Record<string, unknown> = {}, sent: unknown;
    const port: CardPort = { find: () => approvalCard(many, draft), save: async (_id, values) => { draft = { ...draft, ...values }; return undefined; }, answer: async (_id, action, values) => { sent = approvalAnswer(many, action, { ...draft, ...values }); return undefined; } };
    const caps = PLATFORMS["按钮，能改消息"]!;
    expect((await pressCard("q-1.a0", undefined, port, caps)).notice).toBe("尚未填写：用哪张图、几点发");
    await pressCard("q-1.o0.1", undefined, port, caps);
    await answerAsk((await pressCard("q-1.t1", undefined, port, caps)).ask!, "8点半".replace("半", "30"), port);
    expect(await pressCard("q-1.a0", undefined, port, caps)).toEqual({ changed: true });
    expect(sent).toEqual({ answers: [{ key: "B" }, { text: "08:30" }] });
    const text = async (approval: Approval) => (await cardDrafts(approvalCard(approval), checkContext({ maxText: 500 }, false))).map((item) => item.text).join("\n");
    expect(await text({ ...many, status: "answered", answers: [{ text: "都不要" }, { text: "08:30" }] })).toMatchSnapshot();
    expect(await text({ ...single, status: "expired" })).toMatchSnapshot();
  });
});

it("输入项和「自己写」分开的平台：只写了自己的答案，也当选了「自己写」", async () => {
  const caps = PLATFORMS["自有卡片格式"]!;
  const port = livePort({ id: "c-9", record: { status: "open" }, card: { body: { elements: [
    { tag: "form", name: "f", elements: [{ tag: "select_static", name: "place", label: "去哪", required: true, allow_custom: true, options: [{ text: "山里", value: "hill" }] }, { tag: "button", text: "定了", form_action_type: "submit", behaviors: [{ type: "callback", value: { action: "go" } }] }] },
  ] } } });
  const button = (await cardDrafts(port.card, checkContext(caps, false))).at(-1)!.buttons!.flat()[0]!;
  expect(await pressCard(button.token!, { place: "", place__custom: " 江边 " }, port, caps)).toEqual({ changed: true });
  expect(port.card.record!.result!.values).toMatchObject({ place: "__custom__", place__custom: "江边" });
});

it("写坏的卡片不发半张：写明显示不了，前后的话照常发", async () => {
  const drafts = await replyDrafts('先看这张：<card title="浇水计划"><slider name="n" label="盆数"/><calc name="and" value="{n*2}"/><button primary submit>好了</button></card>有问题再说。', (_index, card) => ({ id: "c-1", card }), checkContext({ maxText: 4000, format: "plain", images: true }, false));
  expect(drafts.map((draft) => draft.text).join("\n")).toMatch(/先看这张：\s+卡片「浇水计划」内容有误，无法显示。可要求助手重新生成。\s+有问题再说。/);
});

describe("还在写的回复，前面哪些可以先发", () => {
  const caps = { maxText: 300, images: true }, para = (name: string) => `${name}${"字".repeat(99)}`, card = '<card title="潮位"><stat label="最高" value="3.2"/></card>';
  const cut = (text: string, how = {}, more = {}) => text.slice(0, readyLength(text, { ...caps, ...more }, how));

  it("平台显示不了写到一半的：写完的段落凑够两百字才发；正在写的那段、标题、代码中间不断开", () => {
    expect(cut(`${para("一")}\n\n${para("二")}`)).toBe("");
    expect(cut(`${para("一")}\n\n${para("二")}\n\n三`).trim()).toBe(`${para("一")}\n\n${para("二")}`);
    expect(cut(`${para("一")}\n\n${para("二")}\n\n## 第三节\n\n还在写`).trim()).toBe(`${para("一")}\n\n${para("二")}`);
    expect(cut(`${para("一")}\n\n\`\`\`js\nlet a;\n\n${"b;\n\n".repeat(80)}`)).toBe("");
  });

  it("能边写边显示的：一条放得下就不断开，放不下了断在前面的段落", () => {
    const text = [para("一"), para("二"), para("三"), "四"].join("\n\n");
    expect(cut(`${para("一")}\n\n${para("二")}\n\n三`, { drafts: true })).toBe("");
    expect(cut(text, { drafts: true }).trim()).toBe(`${para("一")}\n\n${para("二")}`);
  });

  it("画成图单独发的卡片写完就能发；没写完的、写坏的、要用户填的不发，也不越过它们", () => {
    const form = '<card title="报名"><input name="who" label="名字"/><button submit>交</button></card>';
    for (const drafts of [true, false]) {
      expect(cut(`看这张：\n\n${card}\n\n然后`, { drafts })).toBe(`看这张：\n\n${card}`);
      expect(cut(`看这张：\n\n${card.slice(0, 40)}`, { drafts })).toBe("");
      expect(cut(`填一下：\n\n${form}\n\n${card}\n\n然后`, { drafts })).toBe("");
    }
    // 图和文字能放在一条里：不单独发
    expect(cut(`看这张：\n\n${card}\n\n然后`, { drafts: true }, { mixed: true })).toBe("");
    // 全写完了，只等后面的卡片重写：前面的都能发
    expect(cut(`看这张：\n\n${form}`, { ended: true }).trim()).toBe("看这张：");
  });

  it("写到一半的样子：卡片只写一句，不露出标签；写完能画的画出来", async () => {
    const context = { caps: { ...caps, mixed: true }, writing: true, image: async () => { throw new Error("每秒来一次，别去取图"); }, picture: async () => ({ name: "card.png", mime: "image/png", data: new Uint8Array([1]) }) };
    const [half] = await replyDrafts(`先看：\n\n${card}\n\n![海图](https://a.example/map.png)\n\n再填：\n\n<card title="报名"><inp`, (_index, source) => ({ id: "x", card: source }), context);
    expect(half!.text).toBe("先看：\n\n[图片：潮位]\n\n[图片：海图] https://a.example/map.png\n\n再填：\n\n正在生成卡片「报名」…");
    expect(half!.blocks.map((block) => block.type)).toEqual(["text", "image", "text", "text", "text"]);
  });
});
