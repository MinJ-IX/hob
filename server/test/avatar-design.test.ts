import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_CAST, DUTY_SLOTS } from "../../shared/avatar-cast.ts";
import { getAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { lookOf } from "../../shared/look.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AvatarGenRun, AvatarGenView } from "../../shared/types.ts";
import { IMAGE_CONTRACT } from "../src/avatar-prompt.ts";
import { castPrompt } from "../src/avatar-cast-select.ts";
import { updateAssistant } from "../src/actions.ts";
import { seriesNameFromDescription } from "../src/avatar-design.ts";
import { castDesignOf } from "../src/avatar-cast-plan.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

/** 设计流程要画的助手：主助手永远第一个，其余按左栏顺序（和 server/src/avatar-design.ts 一样）。 */
function designAssistants(hob: TestHob) {
  return [...hob.runtime.store.assistants()].sort((a, b) =>
    Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden) || (a.listOrder ?? 1e9) - (b.listOrder ?? 1e9) || a.createdAt.localeCompare(b.createdAt),
  );
}

const ROLE_NAMES = ["铁皮队长", "纸卷打字机", "机柜看门人", "齿轮调度员", "弹簧信使", "灯罩学者", "发条报时员"];
const faceOf = (assistant: { sprite: string }) => parseSprite(assistant.sprite)?.face!;

/** 假模型给的选角回答：一行一个助手，序号从 1 起。 */
function castReply(count: number, subjectOf: (index: number) => string = (index) => `robot number ${index + 1} with a round head and one antenna`): string {
  return Array.from({ length: count }, (_, index) => `${index + 1}|${ROLE_NAMES[index] ?? `角色${index + 1}`}|${subjectOf(index)}|holding tool number ${index + 1}`).join("\n");
}

function fixture(name: string): string {
  return readFileSync(join(import.meta.dirname, "fixtures", "avatar-gen", name));
}

async function setup(files: string[] | ((prompt: string, index: number) => string | undefined)) {
  const server = await fakeImageServer(files);
  const hob = makeHob();
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
  // 每个助手都有标志物：选角不用再单独调模型写（那次会抢假模型的回答）
  for (const assistant of hob.runtime.store.assistants()) {
    if (!assistant.primary) await updateAssistant(hob.runtime, assistant.id, { look: { emblem: "小工具" } });
  }
  const app = createApp(hob.runtime, { home: hob.home });
  const cookie = await signIn(app);
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  const view = async () => (await (await get("/api/avatar-gen")).json()) as AvatarGenView;
  const seriesOf = async (id: string) => (await view()).series.find((series) => series.id === id);
  return { hob, app, cookie, post, get, server, view, seriesOf };
}

/** 等这套系列里在跑的生成都没了。 */
async function idle(hob: TestHob, seriesId: string): Promise<void> {
  await waitFor(() => hob.runtime.avatarGen.runningCount(seriesId) === 0, 60_000);
}

/** 上传一张参考图，返回服务端路径（放进主助手的上传目录）。 */
function uploadRef(hob: TestHob, name: string): string {
  const dir = join(hob.home, "assistants", "hob", "files", "uploads");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(import.meta.dirname, "fixtures", "avatar-gen", "image-flat-raw.png"), join(dir, name));
  return join(dir, name);
}

describe("设计一套新头像：选角 → 定基准 → 画其余的", () => {
  it("说一句话、选画风、附参考图 → 一次选角（提示词照原文）→ 看选角可改 → 先画主助手 → 设为基准 → 其余每张带着基准画 → 启用", async () => {
    const ctx = await setup(Array.from({ length: 10 }, () => "image-flat-raw.png"));
    const { hob } = ctx;
    const prompts: string[] = [];
    try {
      const assistants = designAssistants(hob);
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text(castReply(assistants.length)); }]);
      const passed = await ctx.post("/api/avatar-series/design", { description: "一群住在旧收音机里的小机器人", style: "flat", refs: [uploadRef(hob, "u-ref1.png")] });
      expect(passed.status).toBe(200);
      const created = ((await passed.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      const id = created.id;
      expect(created).toMatchObject({ kind: "image", style: "flat", characters: [], design: { status: "draft", step: "cast", casting: true, description: "一群住在旧收音机里的小机器人" } });
      expect(created.name).toBe(seriesNameFromDescription("一群住在旧收音机里的小机器人")); // 不填系列名时用一句话的前几个字
      const ref = await ctx.get(`/api/avatars/${id}/ref-1.png`);
      expect(ref.status).toBe(200);

      // 等选角结果出来
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles), 20_000);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toBe(castPrompt({
        world: "一群住在旧收音机里的小机器人",
        refs: true,
        style: "扁平插画",
        rows: assistants.map((assistant) => ({ name: assistant.name, duty: assistant.duty, emblem: lookOf(assistant).emblem! })),
      }));
      const reviewed = (await ctx.seriesOf(id))!;
      expect(reviewed.design!.step).toBe("cast");
      expect(reviewed.design!.casting).toBe(false);
      expect(reviewed.design!.roles!.map((role) => role.name)).toEqual(ROLE_NAMES.slice(0, assistants.length));
      expect(reviewed.design!.roles![0]).toMatchObject({ face: faceOf(assistants[0]!), emblem: false });
      expect(reviewed.design!.roles![1]).toMatchObject({ emblem: true });
      // 画风用画风库里的固定句
      expect(reviewed.design!.styleText).toBe(avatarStyleById("flat")!.prompt);

      // 看选角：改第 2 行的外观、动作，关掉标志物
      const edited = reviewed.design!.roles!.map((role, index) => index === 1 ? { ...role, subject: "a cream typewriter robot with a paper roll", action: "typing on tiny brass keys", emblem: false } : role);
      expect((await ctx.post(`/api/avatar-series/design/${id}/roles`, { roles: edited })).status).toBe(200);
      expect((await ctx.seriesOf(id))!.design!.roles![1]).toMatchObject({ subject: "a cream typewriter robot with a paper roll", action: "typing on tiny brass keys", emblem: false });

      // 先画主助手：提示词由代码拼，带用户参考图、不带基准
      const base = await ctx.post(`/api/avatar-series/design/${id}/base`);
      expect(base.status).toBe(200);
      await waitFor(() => ctx.server.requests.length >= 1, 20_000);
      const main = assistants[0]!;
      const basePrompt = ctx.server.requests[0]!.prompt;
      expect(basePrompt).toContain(IMAGE_CONTRACT);
      expect(basePrompt).toContain(`Style: ${avatarStyleById("flat")!.prompt}`);
      expect(basePrompt).toContain(`Character: robot number 1 with a round head and one antenna. The character's main accent color is ${lookOf(main).color}:`);
      expect(basePrompt).not.toContain("The reference image is the lead character of this set.");
      expect(ctx.server.requests[0]!.refs).toBe(1);
      await waitFor(() => hob.runtime.avatarGen.latestRoleRun(id, main.id)?.status === "done", 30_000);
      const baseRun = hob.runtime.avatarGen.latestRoleRun(id, main.id)!;
      expect(baseRun.role).toMatchObject({ face: faceOf(main) });
      expect(baseRun.characterId).toBeTruthy();
      // 还没定调之前不能画别的
      const other = assistants[1]!;
      const tooEarly = await ctx.post(`/api/avatar-series/design/${id}/redraw`, { face: faceOf(other) });
      expect(tooEarly.status).toBe(400);

      // 设为基准 → 其余一张张带着基准画
      expect((await ctx.post(`/api/avatar-series/design/${id}/base/confirm`)).status).toBe(200);
      await waitFor(() => ctx.server.requests.length >= assistants.length, 60_000);
      await idle(hob, id);
      const drawing = (await ctx.seriesOf(id))!;
      expect(drawing.design!.base).toBe(baseRun.characterId);
      expect(drawing.hob).toBe(baseRun.characterId);
      expect(drawing.design!.step).toBe("drawing");
      expect(drawing.characters.map((character) => character.face).sort()).toEqual(assistants.map(faceOf).sort());
      const others = ctx.server.requests.slice(1);
      expect(others).toHaveLength(assistants.length - 1);
      for (const request of others) {
        expect(request.refs).toBe(2); // 基准 + 用户参考图
        expect(request.prompt).toContain("The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions, but draw the character described above.");
      }
      // 画其余的排队都跑完：进画廊；启用这一套设为当前头像
      const finished = await ctx.post(`/api/avatar-series/design/${id}/finish`);
      expect(finished.status).toBe(200);
      expect((await ctx.seriesOf(id))!.design!.status).toBe("ready");
      expect(hob.runtime.settings.get().settings.general.avatarSeries).toBe(id);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  }, 120_000);

  it("像素画风用像素模板的契约；同一个角色的变体每行外观相同，非基准那一张换成「同参考图里的角色」；一张三次不过其余照样可用", async () => {
    const ctx = await setup((prompt) => prompt.includes("tool number 2") ? "pixel-not-pixel.png" : "pixel-pass.png");
    const { hob } = ctx;
    try {
      const list = designAssistants(hob);
      // 同一个角色的变体：每个助手的外观写成同一句
      hob.faux.setResponses([text(castReply(list.length, () => "a small round ghost with a wavy tail"))]);
      const started = await ctx.post("/api/avatar-series/design", { description: "同一只小幽灵，每个助手一个分身", style: "pixel", name: "小幽灵" });
      const created = ((await started.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      const id = created.id;
      expect(created).toMatchObject({ kind: "pixel", style: "pixel" });
      expect((created as unknown as { size: number }).size).toBe(36);
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles), 20_000);
      const styled = (await ctx.seriesOf(id))!;
      expect(styled.design!.styleText).toContain("Pixel-art-adjacent digital mascot");
      expect(styled.design!.roles!.every((role) => role.subject === "a small round ghost with a wavy tail")).toBe(true);

      expect((await ctx.post(`/api/avatar-series/design/${id}/base`)).status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.latestRoleRun(id, faceOf(list[0]!))?.status === "done", 30_000);
      expect(ctx.server.requests[0]!.prompt).toContain("32x32 pixel-art head portrait");
      expect(ctx.server.requests[0]!.prompt).toContain("solid flat pure magenta #FF00FF");
      await ctx.post(`/api/avatar-series/design/${id}/base/confirm`);
      // 第 2 个助手的图三次都过不了检查；其余照样画完
      await waitFor(() => ctx.server.requests.length >= list.length + 2, 60_000);
      await idle(hob, id);
      const done = (await ctx.seriesOf(id))!;
      const drawn = done.characters.map((character) => character.face);
      expect(drawn).toContain(faceOf(list[0]!));
      expect(drawn).not.toContain(faceOf(list[1]!));
      expect(done.design!.status).toBe("draft");
      // 失败了也能直接启用
      expect((await ctx.post(`/api/avatar-series/design/${id}/finish`)).status).toBe(200);
      expect((await ctx.seriesOf(id))!.design!.status).toBe("ready");
      // 同一个角色的变体：非基准的外观那一行换成「同参考图里的角色」，参考图那一句去掉后半句
      const variant = ctx.server.requests.find((request) => request.prompt.includes("same character as the reference image"));
      expect(variant).toBeTruthy();
      expect(variant!.prompt).not.toContain("but draw the character described above");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  }, 120_000);

  it("沿用当前这套的角色：不调选角模型，外观取角色表里的 subject，动作留空；每张附源系列的图当参考", async () => {
    const ctx = await setup(Array.from({ length: 8 }, () => "image-flat-raw.png"));
    const { hob } = ctx;
    const prompts: string[] = [];
    try {
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("不该调我"); }]);
      // 沿用的是「图」：先把每个助手换到源系列里有的职责位头像上（主助手是 hob，其余依次）
      const ordered = designAssistants(hob);
      ordered.forEach((assistant, index) => hob.runtime.store.saveAssistant({ ...assistant, sprite: DUTY_SLOTS[index % DUTY_SLOTS.length]!.face }));
      const started = await ctx.post("/api/avatar-series/design", { description: "同一批动物换一种画法", style: "clay", source: "animals-flat" });
      expect(started.status).toBe(200);
      const created = ((await started.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles), 10_000);
      const series = (await ctx.seriesOf(created.id))!;
      expect(prompts).toHaveLength(0);
      expect(series.design!.source).toBe("animals-flat");
      const main = designAssistants(hob)[0]!;
      const mainRole = series.design!.roles!.find((role) => role.face === faceOf(main))!;
      expect(mainRole.subject).toBe(ANIMALS_CAST.characters[0]!.subject);
      expect(mainRole.action).toBe("");
      expect(series.design!.roles!.every((role) => !role.emblem)).toBe(true);

      expect((await ctx.post(`/api/avatar-series/design/${created.id}/base`)).status).toBe(200);
      await waitFor(() => ctx.server.requests.length >= 1, 20_000);
      // 主助手那张带源系列里这个角色的图（扁平动物狮子）当参考
      expect(ctx.server.requests[0]!.refs).toBe(1);
      expect(ctx.server.requests[0]!.prompt).toContain(`Character: ${ANIMALS_CAST.characters[0]!.subject}.`);
      await waitFor(() => hob.runtime.avatarGen.latestRoleRun(created.id, faceOf(main))?.status === "done", 30_000);
      await ctx.post(`/api/avatar-series/design/${created.id}/base/confirm`);
      await waitFor(() => ctx.server.requests.length >= 2 || (series.design!.roles!.length < 2 && ctx.server.requests.length >= 1), 60_000);
      const next = ctx.server.requests[1]!;
      expect(next.refs).toBe(2); // 基准 + 源系列里这个角色的图
      await idle(hob, created.id);
      expect((await ctx.seriesOf(created.id))!.design!.status).toBe("draft");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  }, 120_000);

  it("选角失败说清原因、可以重试；看选角那一步可以丢掉重来", async () => {
    const ctx = await setup(Array.from({ length: 6 }, () => "image-flat-raw.png"));
    const { hob } = ctx;
    try {
      hob.faux.setResponses([text("我不知道。")]);
      const started = await ctx.post("/api/avatar-series/design", { description: "一支乐队", style: "sticker" });
      const created = ((await started.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.error), 20_000);
      const failed = (await ctx.seriesOf(created.id))!;
      expect(failed.design!.roles).toBeUndefined();
      expect(failed.design!.error).toContain("选角失败");
      // 重试（不丢已改的选角表：这时还没有表）
      const list = designAssistants(hob);
      hob.faux.setResponses([text(castReply(list.length))]);
      expect((await ctx.post(`/api/avatar-series/design/${created.id}/cast`)).status).toBe(200);
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles), 20_000);
      expect((await ctx.seriesOf(created.id))!.design!.error).toBeUndefined();
      // 重新想角色：丢掉选角表，再来一次
      hob.faux.setResponses([text(castReply(list.length, (index) => `a different robot ${index}`))]);
      expect((await ctx.post(`/api/avatar-series/design/${created.id}/recast`)).status).toBe(200);
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles?.[0]?.subject.startsWith("a different robot")), 20_000);
      const again = (await ctx.seriesOf(created.id))!;
      expect(again.design!.roles![0]!.subject).toBe("a different robot 0");
      expect(again.design!.error).toBeUndefined();
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("图像生成没配时说清去哪里配；一句话必填", async () => {
    const ctx = await setup(["image-flat-raw.png"]);
    const { hob } = ctx;
    try {
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const off = await ctx.post("/api/avatar-series/design", { description: "一支乐队", style: "flat" });
      expect(off.status).toBe(400);
      expect(((await off.json()) as { error: string }).error).toContain("图像生成");
      const empty = await ctx.post("/api/avatar-series/design", { style: "flat" });
      expect(empty.status).toBe(400);
      expect(((await empty.json()) as { error: string }).error).toContain("一句话");
      const badStyle = await ctx.post("/api/avatar-series/design", { description: "一支乐队", style: "nope" });
      expect(badStyle.status).toBe(400);
      expect(((await badStyle.json()) as { error: string }).error).toContain("画风库里没有");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });
});

describe("新流程的系列", () => {
  it("画风那一句跟着设计数据走：选画风库用库里的固定句，自己写的原话直接用", async () => {
    const ctx = await setup(["image-flat-raw.png"]);
    const { hob } = ctx;
    try {
      hob.faux.setResponses([text(castReply(designAssistants(hob).length))]);
      const ctx2 = await ctx.post("/api/avatar-series/design", { description: "一支乐队", styleText: "Soft pastel gouache, thick outlines." });
      expect(ctx2.status).toBe(200);
      const created = ((await ctx2.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.roles), 20_000);
      const series = (await ctx.seriesOf(created.id))!;
      expect(castDesignOf(series)?.style).toBe("Soft pastel gouache, thick outlines.");
      expect(series.design!.style).toBeUndefined();
      // 没选画风也没自己写：选角那一次顺带写一句英文画风，存进设计数据，出图就用它
      hob.faux.setResponses([text(`soft gouache with thick outlines\n${castReply(designAssistants(hob).length)}`)]);
      const auto = await ctx.post("/api/avatar-series/design", { description: "另一支乐队" });
      const autoCreated = ((await auto.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user" && item.id !== created.id)!;
      await waitFor(() => Boolean(hob.runtime.avatarSeries.list().find((series) => series.id === autoCreated.id)?.design?.roles), 20_000);
      const autoSeries = (await ctx.seriesOf(autoCreated.id))!;
      expect(autoSeries.design!.style).toBeUndefined();
      expect(castDesignOf(autoSeries)?.style).toBe("soft gouache with thick outlines");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("老系列（没有选角表）还能直接收工进画廊", () => {
    const hob = makeHob();
    try {
      const dir = join(hob.home, "avatars", "user-old001");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "gen-old001.json"), JSON.stringify({ id: "gen-old001", seriesId: "user-old001", face: "hob", createdAt: "", subject: "an old mascot", character: { id: "gen-old001", name: "旧角色", keywords: [], face: "hob", src: "/api/avatars/user-old001/gen-old001.webp" } }));
      const series: AvatarSeries = { id: "user-old001", name: "旧系列", kind: "image", hob: "gen-old001", supportsProps: false, origin: { source: "user" }, characters: [], design: { status: "draft", description: "旧的", refs: [], createdAt: "" }, generation: { style: "扁平", prompt: "A flat illustration of {subject}.", refs: [], background: "#ff00ff" } } as unknown as AvatarSeries;
      writeFileSync(join(dir, "series.json"), JSON.stringify(series));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      expect(hob.runtime.avatarSeries.errorsList()).toEqual([]);
      expect(hob.runtime.avatarSeries.list().map((entry) => entry.id)).toContain("user-old001");
      expect(hob.runtime.avatarDesign.finish("user-old001")).toEqual({});
      expect(hob.runtime.avatarSeries.list().find((entry) => entry.id === "user-old001")!.design!.status).toBe("ready");
      void getAvatarSeries;
    } finally {
      hob.close();
    }
  });
});
