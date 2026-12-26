// 卡片真的画成图片：字体、卡片库、出图库一起跑一遍，不用浏览器。
import { expect, it, vi } from "vitest";
import type { Card, CardElement } from "simple-intelligent-ui";
import { replyDrafts } from "../src/channels/content.ts";
import { drawCard, imageFetcher, inTurn, splitCard } from "../src/channels/picture.ts";
import { runInUserContext, type UserContext } from "../src/user-context.ts";
import { UserState } from "../../shared/user-state.ts";
import { sampleCard, SAMPLE_CARDS } from "./channel-check.ts";

const size = (png: Uint8Array) => { const data = Buffer.from(png); return [data.readUInt32BE(16), data.readUInt32BE(20)] as const; };

it("各种卡片都画得出 PNG；网络图取得到就画进去，取不到也照样出图", async () => {
  const problems: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...parts) => { problems.push(parts.map((part) => (part instanceof Error ? part.stack : String(part))).join(" ")); });
  const pictures: Awaited<ReturnType<typeof drawCard>>[] = [];
  for (const [index, card] of SAMPLE_CARDS.entries()) pictures.push(await drawCard(sampleCard(card, index).card, undefined, async () => undefined));
  if (problems.length) throw new Error(problems[0]);
  for (const picture of pictures) {
    expect(picture).toMatchObject({ mime: "image/png" });
    const [width, height] = size(picture!.data);
    expect(Buffer.from(picture!.data).subarray(1, 4).toString()).toBe("PNG");
    expect(width).toBeGreaterThan(300);
    expect(height).toBeGreaterThan(40);
  }
  const card = { body: { elements: [{ tag: "img", src: "https://pictures.example/a.png", alt: "风景" }] } } as Parameters<typeof drawCard>[0];
  const asked: string[] = [];
  const withImage = await drawCard(card, undefined, async (url) => { asked.push(url); return pictures[0]; }), without = await drawCard(card, undefined, async () => undefined);
  expect(asked).toEqual(["https://pictures.example/a.png"]);
  spy.mockRestore();
  expect(withImage!.data.length).toBeGreaterThan(without!.data.length);
  // 输入项不画，挨着它的分隔线也不留
  const lines = (elements: unknown[]) => drawCard({ body: { elements } } as Card).then((file) => size(file!.data)[1]);
  const say = (text: string) => ({ tag: "div", text }), hr = { tag: "hr" }, field = { tag: "input", name: "who", label: "名字" };
  expect(await lines([hr, say("甲"), hr, field, hr])).toBe(await lines([say("甲")]));
  expect(await lines([say("甲"), hr, field, hr, say("乙")])).toBe(await lines([say("甲"), hr, say("乙")]));
  // 轮播的封面画成大图，不是角上一个小图标
  const slides = { body: { elements: [{ tag: "carousel", title: "三款台灯", slides: [{ title: "竹节灯", cover: "https://pictures.example/a.png", value: "¥188", rating: 4.5, badge: "新" }, { title: "纸罩灯", cover: "https://pictures.example/b.png" }] }] } } as Card;
  const [width, height] = size((await drawCard(slides, undefined, async () => pictures[0]))!.data);
  expect(height / width).toBeGreaterThan(0.9);
}, 60_000);

it("太长的卡片从内容之间拆成几张：顺序不变、不丢东西，小标题不和下面的内容分开；有一张画不出就都写成文字", async () => {
  const items = (from: number) => Array.from({ length: 6 }, (_, index) => ({ tag: "item", title: `第 ${from + index} 样`, description: "放在架子上" }));
  const elements = [{ tag: "stat", label: "总数", value: "12" }, { tag: "stat", label: "已到", value: "5" }, { tag: "markdown", content: "**先买的**" }, ...items(1), { tag: "hr" }, { tag: "markdown", content: "**后买的**" }, ...items(7), { tag: "markdown", content: "见[清单](https://example.com/list)" }] as CardElement[];
  const card: Card = { header: { title: "采购" }, body: { elements } }, none = async () => undefined;
  const parts = await splitCard(card, 1.5, none);
  expect(parts.length).toBe(2);
  expect(parts.map((part) => part.header?.title)).toEqual(["采购", undefined]);
  const kept = parts.flatMap((part) => part.body.elements);
  expect(kept.filter(({ tag }) => tag !== "hr")).toEqual(elements.filter(({ tag }) => tag !== "hr"));
  for (const part of parts) {
    const [width, height] = size((await drawCard(part, undefined, none))!.data);
    expect(height / width).toBeLessThanOrEqual(1.55);
    expect(part.body.elements.at(-1)).not.toEqual({ tag: "markdown", content: "**后买的**" });
  }
  expect(await splitCard({ body: { elements: items(1).slice(0, 2) as CardElement[] } }, 1.5, none)).toHaveLength(1);

  const file = { name: "card.png", mime: "image/png", data: new Uint8Array([1]) };
  let room = 9;
  const send = () => replyDrafts(`<card title="采购"><text>见[清单](https://example.com/list)</text></card>`, (_, given) => ({ id: "c-1", card: given }), {
    caps: { maxText: 4096, images: true, imageRatio: 1.5, caption: 1024 }, picture: async () => ((room -= 1) >= 0 ? file : undefined), split: async () => parts,
  });
  const drafts = await send();
  expect(drafts.map((draft) => [Boolean(draft.file), draft.text.includes("https://example.com/list")])).toEqual([[true, false], [true, true]]);
  room = 1;
  expect((await send()).some((draft) => draft.file)).toBe(false);
}, 30_000);

it("一条回复里的图片：同一张只取一次，张数、总大小有上限，几张几张地取", async () => {
  let now = 0, most = 0, asked = 0, size = 1024;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    asked += 1;
    most = Math.max(most, now += 1);
    await new Promise((done) => setTimeout(done, 2));
    now -= 1;
    return new Response(new Uint8Array(size), { headers: { "content-type": "image/png" } });
  });
  const all = async (count: number) => {
    const fetchImage = imageFetcher();
    return (await Promise.all(Array.from({ length: count }, (_, index) => fetchImage(`https://pictures.example/${index}.png`)))).filter(Boolean).length;
  };
  try {
    const same = imageFetcher();
    await Promise.all([same("https://pictures.example/a.png"), same("https://pictures.example/a.png")]);
    expect(asked).toBe(1);
    expect(await all(200)).toBe(12);
    expect(most).toBeLessThanOrEqual(3);
    // 每张 9 MB：总共 30 MB 以内只放得下三张
    size = 9 * 1024 * 1024;
    expect(await all(8)).toBe(3);
  } finally { spy.mockRestore(); }
});

it("卡片库不认的卡片很快就退成文字，不去取图、不画一个「…」；几个人同时要画，轮着来，一个人排得太多的改发文字", async () => {
  const many = { body: { elements: Array.from({ length: 5000 }, (_, index) => ({ tag: "img", src: `https://pictures.example/${index}.png`, alt: "图" })) } } as Parameters<typeof drawCard>[0];
  let asked = 0;
  const from = performance.now();
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await drawCard(many, undefined, async () => { asked += 1; return undefined; })).toBeUndefined();
  quiet.mockRestore();
  expect(performance.now() - from).toBeLessThan(1500);
  expect(asked).toBe(0);
  const small = { header: { title: "今天" }, body: { elements: [{ tag: "div", text: "晴" }] } } as Parameters<typeof drawCard>[0], done: string[] = [];
  const draw = (who: UserContext, name: string) => runInUserContext(who, () => drawCard(small)).then((file) => { if (file) done.push(name); return file; });
  const one: UserContext = { state: new UserState() }, two: UserContext = { state: new UserState() };
  const mine = Array.from({ length: 60 }, () => draw(one, "甲"));
  await draw(two, "乙");
  expect(done.indexOf("乙")).toBeLessThanOrEqual(2);
  const drawn = (await Promise.all(mine)).filter(Boolean).length;
  expect([drawn > 10, drawn < 30]).toEqual([true, true]);
}, 60_000);

it("画到一半出错、一直画不完的，不耽误后面的人", async () => {
  const stuck = inTurn(() => new Promise<string>(() => {}), 50), broken = inTurn((() => { throw new Error("坏了"); }) as () => Promise<string>), fine = inTurn(async () => "画好了");
  await expect(stuck).rejects.toThrow("没有画完");
  await expect(broken).rejects.toThrow("坏了");
  expect(await fine).toBe("画好了");
  expect(await inTurn(async () => "再画一张")).toBe("再画一张");
});
