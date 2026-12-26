import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_CAST, DUTY_SLOTS } from "../../../shared/avatar-cast.ts";
import { setExtraAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import type { AssistantSummary, AvatarGenRun } from "../../../shared/types.ts";
import type { AvatarRole } from "../../../shared/avatar-roles.ts";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: { redraw: [] as unknown[], generateAll: [] as unknown[], finish: [] as unknown[], generate: [] as unknown[] },
}));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  retryAvatarGen: async () => null,
  saveSettings: async () => true,
  setSection: () => {},
  closeSub: vi.fn(),
  openAvatarSeries: vi.fn(),
  openSub: vi.fn(),
  fileUrl: (path: string) => path,
  designAvatarSeries: {
    start: async () => ({ error: null, view: undefined }),
    saveRoles: async () => ({ error: null }),
    cast: async () => ({ error: null }),
    recast: async () => ({ error: null }),
    drawBase: async () => ({ error: null }),
    confirmBase: async () => ({ error: null }),
    redraw: async (...args: unknown[]) => { state.calls.redraw.push(args); return { error: null }; },
    generate: async (...args: unknown[]) => { state.calls.generate.push(args); return { error: null }; },
    generateAll: async (...args: unknown[]) => { state.calls.generateAll.push(args); return { error: null }; },
    finish: async (...args: unknown[]) => { state.calls.finish.push(args); return { error: null }; },
    remove: async () => ({ error: null }),
    uploadRef: async () => "/api/files/x.png",
  },
}));
vi.mock("../sprites.tsx", () => ({
  Avatar: ({ character, size }: { character?: string; size: number }) => <span className="av" data-char={character} data-size={size}>头像</span>,
}));

import { SeriesDetail } from "./SeriesDetail.tsx";
import { DesignForm, SeriesDesign, designStage } from "./SeriesDesign.tsx";

const custom = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "page",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
  ...over,
});

/** 三个助手，三个不同的头像：主助手的 hob、写作的 page、产品负责人的 calendar。 */
const team: AssistantSummary[] = [
  custom({ id: "hob", name: "Hob", sprite: "hob", primary: true, duty: "主助手" }),
  custom({ id: "page", name: "写作", duty: "周报和文章", createdAt: "2026-01-02T00:00:00.000Z" }),
  custom({ id: "po", name: "产品负责人", sprite: "calendar", duty: "需求和验收", createdAt: "2026-01-03T00:00:00.000Z" }),
];

const castImage = (id: string) => `/avatars/animals-flat/${id}.webp`;
const faceOf = (characterId: string) => DUTY_SLOTS[ANIMALS_CAST.characters.findIndex((entry) => entry.id === characterId)]!.face;
const castCharacter = (id: string) => {
  const c = ANIMALS_CAST.characters.find((entry) => entry.id === id)!;
  return { id: c.id, name: c.name, nameEn: c.nameEn, keywords: c.keywords, face: faceOf(id), src: castImage(id) };
};
/** 用「沿用动物」做的一套：狮子（Hob）、猫（写作）画好，狗（产品负责人）没画好。 */
const INK: AvatarSeries = {
  id: "user-ink034", name: "水墨动物", kind: "image", hob: "lion", supportsProps: false, cast: "animals", origin: { source: "user" },
  design: { status: "draft", description: "水墨淡彩", refs: [], createdAt: "2026-05-01T00:00:00.000Z", roles: undefined },
  characters: ["lion", "cat"].map(castCharacter),
  background: "#ff00ff",
  castDesign: { world: "一群可爱的动物", style: "Light ink outlines, lots of white space.", base: "lion", emblem: true },
};
/** 画完整套以后的详情页用的那套。 */
const FULL: AvatarSeries = { ...INK, id: "user-full01", name: "水彩动物", characters: ANIMALS_CAST.characters.map((c) => castCharacter(c.id)), design: { status: "ready", description: "x", refs: [], createdAt: "" } };

const castRun = (characterId: string, over: Partial<AvatarGenRun>): AvatarGenRun => ({
  id: `gen-${characterId}`, seriesId: INK.id, face: faceOf(characterId), assistantId: "", assistantName: characterId,
  role: { face: faceOf(characterId), name: "x", subject: ANIMALS_CAST.characters.find((c) => c.id === characterId)!.subject, action: "", emblem: false },
  status: "running", step: "image", attempts: [], startedAt: "2026-05-01T00:00:00.000Z", ...over,
});
const dogFailed = castRun("dog", { status: "failed", step: undefined, attempts: [1, 2, 3].map((n) => ({ n })), error: "3 次都没通过检查：主体太小", endedAt: "2026-05-01T00:03:00.000Z" });

function setup(over: Partial<Record<string, unknown>> = {}) {
  const series = (over.avatarGen as { series?: AvatarSeries[] } | undefined)?.series ?? [];
  setExtraAvatarSeries(series);
  state.data = {
    assistants: team,
    avatarGen: { generated: [], runs: [], series: [], seriesErrors: [] },
    settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, image: { source: "openai", baseUrl: "http://x/v1", model: "m" } } },
    notice: null,
    ...over,
  };
}

/** 去标签；行内的「 · 」拼回去 */
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replace(/\n · \n/g, " · ").replace(/\n+/g, "\n");

describe("详情页：按头像取图", () => {
  it("产品负责人的头像（狗）没画好：占位格、红点，格下写它", () => {
    setup({ avatarGen: { generated: [], runs: [dogFailed], series: [INK], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDetail id={INK.id} />);
    const plain = text(html);
    expect(plain).toContain("水墨动物");
    expect(plain).not.toContain("形象：");
    expect(plain).toContain("产品负责人");
    expect(html).toContain("series-flame-placeholder");
    expect(html).toContain("series-dot");
  });

  it("16 个都画好的：每个在用的头像都有图，没有占位、没有红点", () => {
    setup({ avatarGen: { generated: [], runs: [], series: [FULL], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDetail id={FULL.id} />);
    const plain = text(html);
    expect(plain).toContain("水彩动物");
    expect(plain).not.toContain("没画好");
    expect(plain).not.toContain("沿用角色表");
    for (const assistant of team) expect(plain).toContain(assistant.name);
    // 16 个都在用？不：只有三个助手，但所有头像都摆出来，缺图的那些没人用，不算缺图
    expect(html).not.toContain("series-dot");
  });
});

describe("设计页：说一句话 → 构思 → 定基准 → 画其余的", () => {
  const role = (face: string, name: string, subject: string, action: string, emblem: boolean): AvatarRole => ({ face, name, subject, action, emblem });
  const roles = [
    role("hob", "铁皮队长", "a rounded tin robot captain with one antenna", "standing straight with both hands behind its back", false),
    role("page", "纸卷打字机", "a cream typewriter robot with a paper roll on its back", "typing on tiny brass keys with a paper roll", true),
    role("calendar", "齿轮调度员", "a small brass dispatcher robot with a headset", "holding a tiny clipboard above its head", true),
  ];
  const base = { id: "user-cast01", name: "旧收音机", kind: "image" as const, style: "flat", hob: "", supportsProps: false, origin: { source: "user" as const }, background: "#ff00ff", characters: [] };
  const REVIEW: AvatarSeries = { ...base, design: { status: "draft", description: "一群住在旧收音机里的小机器人", refs: [], style: "flat", styleText: "Flat vector-style illustration.", roles, step: "cast", createdAt: "2026-05-01T00:00:00.000Z" } } as unknown as AvatarSeries;
  const BASE: AvatarSeries = { ...REVIEW, design: { ...REVIEW.design!, step: "base" } } as AvatarSeries;
  const imageCharacter = (face: string, name: string, animal: string) => ({ id: `gen-${animal}`, name, keywords: [], face, src: `/avatars/animals-flat/${animal}.webp` });
  const LINEUP: AvatarSeries = { ...REVIEW, hob: "gen-lion", characters: [imageCharacter("hob", "铁皮队长", "lion"), imageCharacter("page", "纸卷打字机", "dog"), imageCharacter("calendar", "齿轮调度员", "bear")] as AvatarSeries["characters"], design: { ...REVIEW.design!, base: "gen-lion", step: "drawing" } } as AvatarSeries;
  const castRun302 = (face: string, animal: string, over: Partial<AvatarGenRun> = {}): AvatarGenRun => ({
    id: `gen-${animal}`, seriesId: REVIEW.id, face, assistantId: "", assistantName: face, status: "done", role: roles.find((entry) => entry.face === face)!, characterId: `gen-${animal}`, attempts: [{ n: 1 }], auto: true, startedAt: "2026-05-01T00:00:00.000Z", endedAt: "2026-05-01T00:01:00.000Z", ...over,
  });

  it("表单里有一句话、参考图、画风（画风库 / 自己写 / 让模型定）、制作方式、世界的来源、系列名；没说一句话不能提交", () => {
    const onSubmit = vi.fn(async () => null);
    const html = renderToStaticMarkup(<DesignForm submitLabel="开始设计" onSubmit={onSubmit} />);
    const plain = text(html);
    expect(plain).toContain("一句话：这套头像是哪个世界");
    expect(plain).toContain("参考图");
    expect(plain).toContain("画风");
    for (const name of ["像素", "扁平插画", "黏土玩偶", "手绘动画", "毛绒玩偶", "贴纸", "二次元 Q 版", "3D 玩具", "自己写", "让模型按描述定"]) expect(plain).toContain(name);
    expect(plain).toContain("制作方式");
    expect(plain).toContain("生图");
    expect(plain).toContain("世界的来源");
    expect(plain).toContain("按这句话新想");
    expect(plain).toContain("只换画风");
    expect(plain).toContain("系列名");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>开始设计<\/button>/);
  });

  it("看构思：一行一个在用的头像，行上写用它的助手名（几个用顿号连起来）；两次助手用同一个头像只有一行", () => {
    // 产品负责人和写作改用同一个头像 page：构思表应该只有两行（hob、page）
    const shared = [team[0]!, { ...team[1]!, sprite: "page" }, { ...team[2]!, sprite: "page", name: "产品负责人" }];
    const sharedRoles = [roles[0]!, { ...roles[1]!, face: "page" }];
    const REVIEW_SHARED: AvatarSeries = { ...REVIEW, design: { ...REVIEW.design!, roles: sharedRoles } } as AvatarSeries;
    setup({ assistants: shared, avatarGen: { generated: [], runs: [], series: [REVIEW_SHARED], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={REVIEW_SHARED.id} />);
    const plain = text(html);
    expect(designStage(REVIEW_SHARED)).toBe("构思");
    expect(plain).toContain("看构思");
    expect(plain).toContain("写作、产品负责人");
    expect(plain).toContain("铁皮队长");
    // 构思表只有两行，两个开关（只有主助手那个没有标志物）
    expect((html.match(/class="cast-row"/g) ?? []).length).toBe(2);
    expect(plain).toContain("重新构思");
    expect(plain).toContain("开始绘制");
  });

  it("定基准：只画主助手的头像，画好了有「设为基准」和「重画」", () => {
    setup({ avatarGen: { generated: [], runs: [castRun302("hob", "lion")], series: [BASE], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={BASE.id} />);
    const plain = text(html);
    expect(designStage(BASE)).toBe("定基准");
    expect(plain).toContain("先绘制主助手的头像");
    expect(plain).toContain("主助手的外观和动作");
    expect(plain).toContain("设为基准");
    expect(plain).toContain("重画");
  });

  it("画其余的：进度、全家福并排、单张可以改外观和动作重画、启用这一套", () => {
    setup({ avatarGen: { generated: [], runs: [castRun302("hob", "lion"), castRun302("page", "dog"), castRun302("calendar", "bear", { status: "failed", error: "3 次都没通过检查：主体太小", characterId: undefined })], series: [LINEUP], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={LINEUP.id} />);
    const plain = text(html);
    expect(designStage(LINEUP)).toBe("画其余的");
    expect(plain).toContain("全家福");
    expect(plain).toContain("铁皮队长");
    expect(plain).toContain("齿轮调度员");
    expect(plain).toContain("3 次都没通过检查：主体太小");
    expect(plain).toContain("修改");
    expect(plain).toContain("启用这一套");
  });
});
