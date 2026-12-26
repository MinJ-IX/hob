// 自己设计一整套头像：说一句话（可附参考图）→ 模型一次读完所有在用的头像，给每个头像选一个角色和一个和标志物有关的动作 →
// 用户看选角表、改任何一行 → 先画主助手的头像，满意了这张当基准 → 其余每张带着基准画 → 全家福，不满意的单独重画 → 启用。
// 画风、契约、出图提示词都在代码里定死（shared/avatar-styles.ts、server/src/avatar-prompt.ts），不让模型每次现写。
// 世界的来源可以是「按这句话新想」（调一次模型选角），也可以是「沿用当前这套」（照源系列每个头像现在的图，不调选角，只换画风）。
// 状态存在系列的 series.json 里（design 段），设计到一半退出下次接着做；每一步的变化通过登记表刷新推给页面。
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { isDirectoryPath } from "./fs-scan.ts";
import { avatarStyleById, type AvatarStyle } from "../../shared/avatar-styles.ts";
import {
  ANIMALS_PIXEL_SERIES,
  allAvatarSeries,
  avatarName,
  avatarSeriesDirName,
  characterForFace,
  mergeGeneratedCharacters,
  type AvatarSeries,
  type AvatarSeriesDesign,
  type AvatarCastDesign,
} from "../../shared/avatar-series.ts";
import { castOf } from "../../shared/avatar-cast.ts";
import { faceById } from "../../shared/faces.ts";
import { roleOf, isSameCharacter, type AvatarRole } from "../../shared/avatar-roles.ts";
import { t } from "../../shared/i18n.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { castDesignOf, castStyleLabelOf } from "./avatar-cast-plan.ts";
import { castPrompt, parseCastAnswer, type CastPromptRow } from "./avatar-cast-select.ts";
import type { AvatarStore } from "./avatars.ts";
import { lookupFile } from "./files.ts";
import { newId } from "./ids.ts";
import { imageConfigured } from "./image.ts";
import { savedBackgroundModel } from "../../shared/background.ts";
import { NoModelError, backgroundModelPick, conversationPick, noModelNote } from "./models.ts";
import { completeWithUsage } from "./background-usage.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

/** 参考图最多几张（加上基准最多 3 张一起给出图模型）。 */
export const MAX_REFS = 3;
/** 选角一次模型调用最多等多久。 */
const CAST_TIMEOUT_MS = 90_000;
/** 一句话（世界描述）最多几个字。 */
const DESCRIPTION_MAX = 2000;
/** 自己写的画风最多几个字。 */
const STYLE_TEXT_MAX = 400;
/** 中文名和外观、动作的上限（提示词里也是这几个数，写长了截断不算失败）。 */
const ROLE_NAME_MAX = 6;
const ROLE_TEXT_MAX_WORDS = 20;
/** 不填系列名时，用一句话的前几个字。 */
const NAME_FROM_DESCRIPTION = 12;
const REF_EXTS = ["webp", "png", "jpg"];
const CJK = /[\u3400-\u9fff]/;

/** 查默认对话模型、判断主助手用的空助手。 */
const BLANK_ASSISTANT: Assistant = { id: "", name: "", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "" };

/** 这套系列的画风（没选画风库时没有）。 */
export function designStyle(design: Pick<AvatarSeriesDesign, "style">): AvatarStyle | undefined {
  return avatarStyleById(design.style);
}

/** 一套自己设计的系列的初始定义（还没有角色和选角表）：像素画风用像素动物那套的网格和描边色，其余是生图。 */
export function newDesignedSeries(id: string, input: { name: string; style?: AvatarStyle; styleText?: string; description: string; refs: string[]; source?: string; createdAt: string }): AvatarSeries {
  const design: AvatarSeriesDesign = {
    status: "draft",
    description: input.description,
    refs: input.refs,
    createdAt: input.createdAt,
    step: "cast",
    ...(input.style ? { style: input.style.id, styleText: input.style.prompt } : {}),
    ...(!input.style && input.styleText ? { styleText: input.styleText } : {}),
    ...(input.source ? { source: input.source } : {}),
  };
  const common = { id, name: input.name, hob: "", supportsProps: false, origin: { source: "user" as const }, design, characters: [], background: "#ff00ff", ...(input.style ? { style: input.style.id } : {}) };
  if (input.style?.grid) {
    const base = ANIMALS_PIXEL_SERIES;
    return { ...common, kind: "pixel", size: base.size, ink: base.ink, colorSlots: {} } as unknown as AvatarSeries;
  }
  return { ...common, kind: "image" } as unknown as AvatarSeries;
}

export function newUserSeriesId(): string {
  return newId("user-");
}

export interface DesignInput {
  name?: unknown;
  /** 用户说的那一句话（世界描述） */
  description?: unknown;
  refs?: unknown;
  /** 画风库的画风 id；没选时没有 */
  style?: unknown;
  /** 用户自己写的英文画风；和 style 二选一 */
  styleText?: unknown;
  /** 沿用哪个系列每个助手现在的角色（源系列 id）；没写就是按那句话新想 */
  source?: unknown;
}

export interface CheckedDesignInput {
  name: string;
  description: string;
  refs: string[];
  style?: AvatarStyle;
  styleText?: string;
  source?: string;
}

/** 系列名没填时，用一句话的前几个字（去掉空白和标点尾巴）。 */
export function seriesNameFromDescription(description: string): string {
  const chars = [...description.replace(/\s+/g, " ").trim()];
  const cut = chars.slice(0, NAME_FROM_DESCRIPTION).join("").replace(/[，,。.、：:；;！!？?\s]+$/g, "");
  return cut || t("新的头像");
}

/** 校验设计表单：一句话必填；参考图最多 3 张；画风要么是画风库的 id，要么是自己写的一句话；沿用的源系列要存在、得有角色。 */
export function checkDesignInput(input: DesignInput, lookupSeries?: (id: string) => AvatarSeries | undefined): { ok: true } & CheckedDesignInput | { ok: false; error: string } {
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description) return { ok: false, error: t("先用一句话说说这套头像是哪个世界。") };
  if (description.length > DESCRIPTION_MAX) return { ok: false, error: t("一句话最多 {n} 个字。", { n: DESCRIPTION_MAX }) };
  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  if (rawName.length > 30) return { ok: false, error: t("系列名最多 30 个字。") };
  const name = rawName || seriesNameFromDescription(description);
  const refs = Array.isArray(input.refs) ? input.refs.filter((ref): ref is string => typeof ref === "string") : [];
  if (refs.length > MAX_REFS) return { ok: false, error: t("参考图最多 {n} 张。", { n: MAX_REFS }) };
  const styleId = typeof input.style === "string" && input.style.trim() ? input.style.trim() : undefined;
  const style = styleId ? avatarStyleById(styleId) : undefined;
  if (styleId && !style) return { ok: false, error: t("画风库里没有这种画风。") };
  const styleText = typeof input.styleText === "string" ? input.styleText.trim() : "";
  if (style && styleText) return { ok: false, error: t("画风只能选一个：画风库里的，或者自己写一句。") };
  if (!style && styleText && styleText.length > STYLE_TEXT_MAX) return { ok: false, error: t("自己写的画风最多 {n} 个字。", { n: STYLE_TEXT_MAX }) };
  const sourceId = typeof input.source === "string" && input.source.trim() ? input.source.trim() : undefined;
  if (sourceId) {
    const source = lookupSeries?.(sourceId);
    if (!source) return { ok: false, error: t("要沿用的那套头像不在了。") };
    if (!source.characters.length) return { ok: false, error: t("要沿用的那套头像还没有图片。") };
  }
  return { ok: true, name, description, refs, ...(style ? { style } : {}), ...(!style && styleText ? { styleText } : {}), ...(sourceId ? { source: sourceId } : {}) };
}

export class AvatarSeriesDesigner {
  constructor(private readonly runtime: HobRuntime, private readonly avatars: AvatarStore) {}

  /** 系列的定义（series.json）并上旁边生成的角色（gen-*.json）；自带的、插件装的系列从登记表拿。设计流程里看到的始终是完整的。 */
  private read(id: string): AvatarSeries | undefined {
    const raw = this.avatars.readSeries(id);
    if (raw) return mergeGeneratedCharacters(raw, this.avatars.list());
    return allAvatarSeries(this.avatars.list()).find((series) => series.id === id);
  }

  /** 只写定义：生成的角色各有自己的文件，不并进 series.json。 */
  private write(series: AvatarSeries): void {
    const { characters, ...rest } = series;
    this.avatars.writeSeries({ ...rest, characters: characters.filter((c) => !("owner" in c)) } as AvatarSeries);
    this.runtime.avatarSeries.refresh();
  }

  /** 设计到一半的那套（画廊里点「设计一套新系列」时先看看有没有接着做的）。 */
  draft(): AvatarSeries | undefined {
    return this.runtime.avatarSeries.list().find((series) => series.design?.status === "draft");
  }

  /** 出图和选角的前提：图像生成配了、辅助模型或默认对话模型也有。没有就返回原因。 */
  private cannotGenerateReason(): string | undefined {
    if (!imageConfigured(this.runtime.settings.settings.image)) return t("设计系列要用图像生成，还没配置：请在「设置 → 图像生成」中配置。");
    const models = this.runtime.settings.settings.models;
    if (savedBackgroundModel(models, "assist")) return undefined;
    try {
      conversationPick(models, BLANK_ASSISTANT);
      return undefined;
    } catch (error) {
      if (error instanceof NoModelError) return noModelNote(this.runtime.home);
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** 要画的头像按哪些助手排：主助手永远最前，其余按左栏顺序（收起的在后）。 */
  private designAssistants(): Assistant[] {
    return [...this.runtime.store.assistants()].sort((a, b) =>
      Number(b.primary) - Number(a.primary)
      || Number(a.hidden) - Number(b.hidden)
      || (a.listOrder ?? 1e9) - (b.listOrder ?? 1e9)
      || a.createdAt.localeCompare(b.createdAt),
    );
  }

  /** 在用的头像：有助手指向的；几个助手指向同一个就并成一行，助手的先后跟左栏一样。 */
  private facesInUse(): { face: string; assistants: Assistant[] }[] {
    const byFace = new Map<string, Assistant[]>();
    for (const assistant of this.designAssistants()) {
      const face = parseSprite(assistant.sprite)?.face;
      if (!face) continue;
      const list = byFace.get(face) ?? [];
      list.push(this.runtime.store.assistant(assistant.id) ?? assistant);
      byFace.set(face, list);
    }
    return [...byFace.entries()].map(([face, assistants]) => ({ face, assistants }));
  }

  /** 主助手的头像：基准画的就是它。 */
  private mainFaceId(): string | undefined {
    const main = this.runtime.store.assistant(this.runtime.store.assistants().find((assistant) => assistant.primary)?.id ?? "hob");
    return main ? parseSprite(main.sprite)?.face : undefined;
  }

  /** 一个头像的显示名（没人用时头像自己的名字）。 */
  private faceName(face: string): string {
    return faceById(face)?.name ?? face;
  }

  /** 选角提示词里的一行：名字和职责用这个头像的助手的（几个用顿号连起来），没人用时用头像的 name。 */
  private castRows(entries: { face: string; assistants: Assistant[] }[], emblem: boolean): CastPromptRow[] {
    return entries.map(({ face, assistants }) => {
      const name = assistants.map((assistant) => assistant.name).join("、") || this.faceName(face);
      const duty = assistants.map((assistant) => assistant.duty).filter(Boolean).join("、");
      const target = faceById(face)?.emblem;
      return { name, duty, ...(emblem && target ? { emblem: target } : {}) };
    });
  }

  /**
   * 开始设计：建系列目录和 series.json，参考图拷进来，然后选角（异步，结果推事件）。
   * 沿用当前这套时不调模型：每个在用头像的外观照源系列里它现在那张图。
   */
  start(input: DesignInput): { series?: AvatarSeries; error?: string; status?: number } {
    const lookup = (seriesId: string) => allAvatarSeries().find((series) => series.id === seriesId) ?? this.read(seriesId);
    const checked = checkDesignInput(input, lookup);
    if (!checked.ok) return { error: checked.error, status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    const id = newUserSeriesId();
    const series = newDesignedSeries(id, { ...checked, createdAt: new Date().toISOString() });
    const faces = this.facesInUse();
    if (!faces.length) return { error: t("暂无助手，请先创建助手再设计头像。"), status: 400 };
    const refs = this.copyRefs(id, checked.refs);
    if (refs.error) return { error: refs.error, status: 400 };
    series.design = { ...(series.design as AvatarSeriesDesign), refs: refs.paths };
    if (checked.source) {
      const roles = this.sourceRoles(checked.source, faces);
      if (!roles.length) return { error: t("要沿用的那套头像还没有图片。"), status: 400 };
      series.design = { ...series.design, roles };
    } else {
      series.design = { ...series.design, casting: true };
    }
    this.avatars.writeSeries(series);
    this.runtime.avatarSeries.refresh();
    if (!checked.source) void this.cast(id);
    return { series: this.read(id) };
  }

  /** 把源系列里每个在用头像的外观抄过来：外观取选角表 / 生成记录里的 subject，动作留空，不调选角模型。 */
  private sourceRoles(sourceId: string, faces: { face: string; assistants: Assistant[] }[]): AvatarRole[] {
    const source = allAvatarSeries().find((series) => series.id === sourceId) ?? this.read(sourceId);
    if (!source) return [];
    const cast = castOf(source);
    const roles: AvatarRole[] = [];
    for (const { face } of faces) {
      const character = characterForFace(source, face);
      if (!character) continue;
      const generated = this.avatars.list().find((entry) => entry.seriesId === source.id && entry.face === face);
      const castCharacter = cast?.characters.find((entry) => entry.id === character.id);
      const subject = generated?.subject ?? castCharacter?.subject ?? "the character from the reference image";
      roles.push({ face, name: avatarName(character), subject, action: "", emblem: false });
    }
    return roles;
  }

  /** 选角表里这个头像的那一行（没改过就用现在存的）。 */
  private roleOf(series: AvatarSeries, face: string): AvatarRole | undefined {
    return roleOf(series.design?.roles, face);
  }

  /** 选角：缺标志物的头像先用 300 的写一次，然后一次模型调用读完所有在用的头像。整个世界重新选。 */
  recast(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || series.design.step !== "cast") return { error: t("这套系列不在构思这一步。"), status: 400 };
    if (series.design.casting) return { error: t("正在构思。"), status: 409 };
    if (series.design.source) return { error: t("这套沿用了另一套的图，不能重新构思。"), status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    this.write({ ...series, design: { ...series.design, casting: true, error: undefined } });
    void this.cast(id);
    return {};
  }

  /**
   * 调模型选角：「重新想角色」和「缺图补画」都走这里。
   * 缺标志物的头像先让用它的助手调 300 写一个（写不出来就按「无」选）；解析失败把原因记在 design.error，页面可重试。
   */
  private async cast(id: string, options: { face?: string } = {}): Promise<void> {
    const started = this.read(id);
    if (!started || !started.design) return;
    const entries = options.face ? this.facesInUse().filter((entry) => entry.face === options.face) : this.facesInUse();
    let failure: string | undefined;
    try {
      const answer = await this.askRoles(id, entries, options);
      if (!answer.ok) {
        failure = answer.error;
      } else {
        const latest = this.read(id);
        if (!latest || !latest.design) return;
        const replaced = new Set(answer.roles.map((role) => role.face));
        const roles = [...(latest.design.roles ?? []).filter((role) => !replaced.has(role.face)), ...answer.roles];
        const style = designStyle(latest.design);
        const styleText = style ? style.prompt : latest.design.styleText || answer.styleEn || "";
        this.write({ ...latest, design: { ...latest.design, roles, ...(styleText ? { styleText } : {}), casting: false, error: undefined } });
        return;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const latest = this.read(id);
    if (!latest?.design) return;
    this.write({ ...latest, design: { ...latest.design, casting: false, error: failure } });
  }

  /** 选角的一次模型调用（不落盘）：给出这次要选的在用头像，返回选角表。 */
  private async askRoles(id: string, entries: { face: string; assistants: Assistant[] }[], options: { face?: string; design?: AvatarCastDesign } = {}): Promise<{ ok: true; roles: AvatarRole[]; styleEn?: string } | { ok: false; error: string }> {
    const current = this.read(id);
    if (!current) return { ok: false, error: t("这套系列不在了。") };
    const design = options.design ?? castDesignOf(current);
    if (!design) return { ok: false, error: t("这套系列没有构思要用的设计。") };
    // 缺标志物的头像（自画道具、没有道具推得出来的）先让用它的一个助手写一个：选角时要照着它写动作。关着标志物就不必
    if (design.emblem) {
      for (const { face, assistants } of entries) {
        if (faceById(face)?.emblem) continue;
        const writer = assistants.find((assistant) => !assistant.primary);
        if (writer) await this.runtime.assistantLook.write(writer.id);
      }
    }
    // 写标志物之后头像和助手的定义可能换了，重新拼一遍
    const fresh = this.facesInUse().filter((entry) => entries.some((asked) => asked.face === entry.face));
    const rows = this.castRows(fresh, design.emblem);
    // 给单个头像选角（缺图补画、重新生成）时，把已有的角色名告诉模型，让它选一个不一样的；同一个角色的世界不用避
    const known = current.design?.roles;
    const existing = known?.length ? known.map((role) => role.name) : current.characters.map((character) => avatarName(character));
    const world = existing.length && options.face && !design.character
      ? `${design.world}\n${t("这套里已有这些角色：{names}，给新头像选一个不一样的。", { names: existing.join("、") })}`
      : design.world;
    const styleLabel = castStyleLabelOf(current);
    const needStyle = !styleLabel;
    const prompt = castPrompt({
      world,
      refs: (design.refs ?? []).length > 0,
      ...(styleLabel ? { style: styleLabel } : {}),
      rows,
    });
    const reply = await this.askCast(prompt, fresh.length + (needStyle ? 1 : 0), (options.face ? entries[0]?.assistants[0]?.id : undefined) ?? this.primaryAssistantId());
    if (!reply.ok) return reply;
    const answer = parseCastAnswer(reply.text, {
      faces: fresh.map(({ face }, index) => ({ id: face, name: rows[index]?.name ?? this.faceName(face), hasEmblem: Boolean(rows[index]?.emblem) })),
      needStyle,
    });
    if (!answer.ok) return { ok: false, error: answer.error };
    // 同一个角色的世界：外观就是那句共同的外观（不用模型写的那句），模型只负责名字和动作
    const roles = answer.roles.map((role) => ({ ...role, ...(design.character ? { subject: design.character } : {}) }));
    return { ok: true, roles, ...(answer.styleEn ? { styleEn: answer.styleEn } : {}) };
  }

  private primaryAssistantId(): string {
    return this.runtime.store.assistants().find((assistant) => assistant.primary)?.id ?? "hob";
  }

  /** 调一次选角模型：reasoning off，90 秒超时。没配模型、模型报错、超时都算失败，原因照实给。 */
  private async askCast(prompt: string, lines: number, assistantId: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    try {
      await this.runtime.models.get();
      const picked = backgroundModelPick("assist", this.runtime.settings.settings.models, this.runtime.models, { thinking: "off" });
      if (!picked) return { ok: false, error: t("构思失败：{reason}", { reason: noModelNote(this.runtime.home) }) };
      const model = await this.runtime.pi.model(picked.ref);
      const piRuntime = await this.runtime.pi.runtime();
      const response = await completeWithUsage(
        piRuntime,
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        { reasoning: "off", maxTokens: Math.min(4000, 200 + lines * 120), signal: AbortSignal.timeout(CAST_TIMEOUT_MS), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
        { home: this.runtime.home, source: "avatar-cast", assistantId },
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        return { ok: false, error: t("构思失败：{reason}", { reason: response.errorMessage || (response.stopReason === "aborted" ? t("90 秒内没有回答") : t("模型没有给出回答")) }) };
      }
      return { ok: true, text: textOfContent(response.content) };
    } catch (error) {
      return { ok: false, error: t("构思失败：{reason}", { reason: error instanceof Error ? error.message : String(error) }) };
    }
  }

  /**
   * 保存用户改过的选角表：每行必须是这套里已经选过的头像，中文名、外观、动作按上限截断，空的算没填（页面上的校验）。
   * 也可以只改一行（为单个头像重新选角之后保存用）。
   */
  saveRoles(id: string, input: unknown): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (!Array.isArray(input)) return { error: t("构思表不对。"), status: 400 };
    const known = new Set((series.design.roles ?? []).map((role) => role.face));
    const roles: AvatarRole[] = [];
    for (const raw of input) {
      if (!raw || typeof raw !== "object") return { error: t("构思表不对。"), status: 400 };
      const row = raw as Record<string, unknown>;
      const face = typeof row.face === "string" ? row.face : "";
      if (!known.has(face)) return { error: t("构思表里有这套系列没有的头像。"), status: 400 };
      const name = clampChars(typeof row.name === "string" ? row.name : "", ROLE_NAME_MAX);
      const subject = clampWords(typeof row.subject === "string" ? row.subject : "", ROLE_TEXT_MAX_WORDS);
      const action = clampWords(typeof row.action === "string" ? row.action : "", ROLE_TEXT_MAX_WORDS);
      if (!name) return { error: t("每个头像都要有中文名。"), status: 400 };
      if (!subject) return { error: t("每个头像都要有英文外观描述。"), status: 400 };
      roles.push({ face, name, subject, action, emblem: row.emblem !== false });
    }
    if (roles.length !== known.size) return { error: t("构思表少了头像。"), status: 400 };
    this.write({ ...series, design: { ...series.design!, roles, error: undefined } });
    return {};
  }

  /** 开始画主助手的头像（定基准）：走现在的出图 → 规整 → 检查 → 重画。 */
  drawBase(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || series.design.step !== "cast") return { error: t("这套系列不在定基准这一步。"), status: 400 };
    if (!series.design.roles?.length) return { error: t("请先查看构思表，再开始绘制。"), status: 400 };
    if (!series.design.styleText) return { error: t("还缺一句画风描述。"), status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    const mainFace = this.mainFaceId();
    if (!mainFace || !this.roleOf(series, mainFace)) return { error: t("构思表里没有主助手的头像。"), status: 400 };
    this.write({ ...series, design: { ...series.design, base: undefined, step: "base", error: undefined } });
    const started = this.runtime.avatarGen.startRoles(id, [mainFace], { auto: true });
    return started.error ? { error: started.error, status: started.status } : {};
  }

  /** 「重新想角色」：丢掉基准和画好的图，回到选角（已改的选角表先由页面确认）。 */
  recastReset(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (series.design.step !== "cast") return { error: t("仅可在查看构思阶段重新构思。"), status: 400 };
    this.dropSamples(series);
    const cleared = this.read(id);
    if (!cleared?.design) return { error: t("这套系列不在了。"), status: 404 };
    this.write({ ...cleared, hob: "", design: { ...cleared.design, roles: undefined, base: undefined, casting: true, error: undefined } });
    if (cleared.design.source) {
      const roles = this.sourceRoles(cleared.design.source, this.facesInUse());
      this.write({ ...cleared, design: { ...cleared.design, roles, casting: false } });
      return {};
    }
    void this.cast(id);
    return {};
  }

  /** 用这张定调：主助手头像那张记为基准，进入画其余的（剩下没画的都排队）。 */
  confirmBase(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || series.design.step !== "base") return { error: t("这套系列不在定基准这一步。"), status: 400 };
    const mainFace = this.mainFaceId();
    const latest = mainFace ? this.runtime.avatarGen.latestRoleRun(id, mainFace) : undefined;
    const drawn = latest?.status === "done" && latest.characterId
      ? series.characters.find((character) => character.id === latest.characterId)
      : undefined;
    if (!drawn) return { error: t("主助手的头像尚未绘制完成。"), status: 400 };
    const design = series.design;
    this.write({ ...series, hob: drawn.id, design: { ...design, base: drawn.id, step: "drawing", error: undefined } });
    void this.queueRest(id);
    return {};
  }

  /** 画其余的：还没画好的头像都排队（主助手那张已经在基准里了）。都跑完（有失败的也算）进画廊。 */
  generateAll(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft" || series.design.step !== "drawing") return { error: t("这套系列不在画其余的这一步。"), status: 400 };
    if (!series.design.base) return { error: t("先定下基准再画其余的。"), status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    void this.queueRest(id);
    return {};
  }

  /** 排剩下没画好的头像（已有图的跳过）。 */
  private async queueRest(id: string): Promise<void> {
    const series = this.read(id);
    if (!series || !series.design) return;
    const pending = (series.design.roles ?? []).map((role) => role.face).filter((face) => !characterForFace(series, face));
    if (!pending.length) return;
    const started = this.runtime.avatarGen.startRoles(id, pending, { auto: true });
    if (started.error) {
      const latest = this.read(id);
      if (latest?.design) this.write({ ...latest, design: { ...latest.design, error: started.error } });
    }
  }

  /**
   * 单独重画一个头像：可以顺带改它那一行的外观和动作。定基准这一步重画的是主助手的头像；画其余的这一步可以重画任何一张。
   * 缺图补画也走这里。
   */
  redraw(id: string, target: { face?: unknown; role?: unknown }): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    const face = typeof target.face === "string" ? target.face : "";
    if (!faceById(face)) return { error: t("没有这个头像。"), status: 404 };
    let updated = series;
    if (target.role) {
      const saved = this.saveRoles(id, [{ ...(roleOf(series.design.roles, face) ?? {}), ...(target.role as object), face }]);
      if (saved.error) return saved;
      updated = this.read(id) ?? series;
    }
    if (!this.roleOf(updated, face)) return { error: t("构思表里没有这个头像。"), status: 400 };
    if (!updated.design?.styleText) return { error: t("还缺一句画风描述。"), status: 400 };
    const step = updated.design.step;
    if (step === "cast") return { error: t("请先绘制主助手的头像。"), status: 400 };
    if (step === "base" && face !== this.mainFaceId()) return { error: t("先定下基准再画其余的。"), status: 400 };
    if (step === "drawing" && !updated.design.base) return { error: t("先定下基准再画其余的。"), status: 400 };
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    const started = this.runtime.avatarGen.startRoles(id, [face], { auto: true });
    return started.error ? { error: started.error, status: started.status } : {};
  }

  /** 启用这一套：设为当前头像，设计收工进画廊。旧流程做的系列（没有选角表）只要主助手的样图出来了就能收工。 */
  finish(id: string): { error?: string; status?: number } {
    const series = this.read(id);
    if (!series || series.design?.status !== "draft") return { error: t("这套系列不在设计中。"), status: 400 };
    if (series.design.roles?.length ? !series.design.base : !series.hob) return { error: t("先定下基准再启用。"), status: 400 };
    this.markReady(id);
    const settings = this.runtime.settings;
    settings.patch(settings.get().revision, { general: { avatarSeries: id } });
    return {};
  }

  /**
   * 缺图补画（新建助手、换到一个缺图的头像、详情页点「生成」）：先给这个头像选角（后台），再带着基准画一张。
   * regenerate（详情页的「重画」「失败后的重试」）：标志物是模型写的就先按现在的提示词重写一次（相当于设置页的「重新写」），
   * 再重新选角、出图（动作里写着标志物，换了标志物就要重新选角）；用户写的、从道具推的、老数据不管。
   * 第一次「生成」、「生成 n 个」不带 regenerate，不重写。
   */
  generateForFace(seriesId: string, faceId: string, options: { regenerate?: boolean } = {}): { error?: string; status?: number } {
    const series = this.read(seriesId);
    const design = series ? castDesignOf(series) : undefined;
    if (!series || !design) return { error: t("这套系列没有给头像画图的设计（世界描述、画风、基准），不能生成。"), status: 400 };
    if (!design.base) return { error: t("这套系列还没定下基准。"), status: 400 };
    const face = faceById(faceId);
    if (!face) return { error: t("没有这个头像。"), status: 404 };
    const writer = this.facesInUse().find((entry) => entry.face === faceId)?.assistants.find((assistant) => !assistant.primary);
    const rewrite = options.regenerate === true && face.emblemBy === "model" && Boolean(writer);
    // 自己设计的系列存着选角表：这个头像已经有角色就直接用它画；老路画过的（有生成的图）也认，重新生成走新路。
    // 标志物要重写时不沿用存着的角色：动作得照新的标志物重新写。
    const roles = series.design?.roles;
    const known = rewrite ? undefined : (roles ? (this.roleOf(series, faceId) ?? this.roleFromCharacter(seriesId, faceId)) : undefined);
    if (known) {
      const started = this.runtime.avatarGen.startRoles(seriesId, [faceId], { auto: true, roles: [known] });
      return started.error ? { error: started.error, status: started.status } : {};
    }
    const reason = this.cannotGenerateReason();
    if (reason) return { error: reason, status: 400 };
    if (this.casting.has(faceId)) return { error: t("正在给这个头像构思。"), status: 409 };
    const writable = series.origin?.source === "user";
    // 失败了要说实话：自己设计的系列记在 design.error；自带 / 插件装的系列写不回去，就记成这个头像的一次失败生成（详情页能看到原因、点重试）
    const fail = (message: string) => {
      if (writable) this.failSeries(seriesId, message);
      else this.runtime.avatarGen.recordFailure(seriesId, faceId, face.name, message);
    };
    this.casting.add(faceId);
    void (async () => {
      try {
        // 模型写的标志物写偏了：先重写一次，再选角；写失败只记原因，照旧用旧标志物画，不让整次生成断在这里
        if (rewrite && writer) await this.runtime.assistantLook.write(writer.id, { rewrite: true });
        let role: AvatarRole | undefined;
        if (writable) {
          await this.cast(seriesId, { face: faceId });
          const latest = this.read(seriesId);
          role = latest ? this.roleOf(latest, faceId) : undefined;
        } else {
          // 自带 / 插件装的系列：只给这个头像选一次角，不写回系列定义（重启以后再生成会重新选）
          const entry = this.facesInUse().find((item) => item.face === faceId) ?? { face: faceId, assistants: [] };
          const answer = await this.askRoles(seriesId, [entry], { face: faceId, design });
          if (answer.ok) role = answer.roles[0];
          else fail(answer.error);
        }
        if (!role) return;
        const started = this.runtime.avatarGen.startRoles(seriesId, [faceId], { auto: true, roles: [role] });
        if (started.error) fail(started.error);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      } finally {
        this.casting.delete(faceId);
      }
    })();
    return {};
  }

  /** 这个头像在这套系列里已经画好的那张图（插件装的系列、重启以后）：拿图的名字和主体当这次的选角。 */
  private roleFromCharacter(seriesId: string, faceId: string): AvatarRole | undefined {
    const generated = this.runtime.avatars.list().find((entry) => entry.seriesId === seriesId && entry.face === faceId);
    return generated ? { face: faceId, name: generated.character.name, subject: generated.subject, action: "", emblem: false } : undefined;
  }

  /** 正在单独选角的头像（页面显示「正在选角」）。 */
  private casting = new Set<string>();

  private failSeries(id: string, error: string): void {
    const series = this.read(id);
    if (series?.design && series.origin?.source === "user") this.write({ ...series, design: { ...series.design, error } });
  }

  /** 重启后：还在跑的生成已经标成失败了，选角断了的标出来。 */
  recover(): void {
    for (const series of this.runtime.avatarSeries.list()) {
      if (series.design?.status !== "draft") continue;
      if (series.design.casting) this.write({ ...series, design: { ...series.design, casting: false, error: t("Hob 重启，构思中断了") } });
    }
  }

  private markReady(id: string): void {
    const series = this.read(id);
    if (!series || !series.design) return;
    const design = series.design;
    const castDesign = castDesignFromDesign(series, design);
    this.write({ ...series, ...(castDesign ? { castDesign } : {}), design: { ...design, status: "ready", step: undefined, casting: undefined, error: undefined } });
  }

  /** 丢掉画好的图和基准：图（json 和图）、生成过程；series.json 和参考图留着。 */
  private dropSamples(series: AvatarSeries): void {
    const dir = this.avatars.seriesDir(series.id);
    if (isDirectoryPath(dir)) {
      for (const file of readdirSync(dir)) {
        const path = join(dir, file);
        if (file === "series.json" || /^ref-\d+\./.test(file)) continue;
        rmSync(path, { recursive: true, force: true });
      }
    }
    for (const entry of [...this.avatars.list()]) {
      if (entry.seriesId === series.id) this.avatars.remove(series.id, entry.id);
    }
  }

  /** 参考图从上传目录拷进系列目录（ref-<n>.<ext>）；只收 Hob 数据目录里能读到的图片路径。返回页面能读的路径。 */
  private copyRefs(seriesId: string, refs: string[]): { paths: string[]; error?: string } {
    const out: string[] = [];
    for (const ref of refs.slice(0, MAX_REFS)) {
      const lookup = lookupFile(this.runtime.home, ref, []);
      if (!lookup.ok) return { paths: [], error: t("参考图读不到：要先用上传接口传上来。") };
      const ext = extname(ref).toLowerCase().replace(/^\./, "").replace(/^jpeg$/, "jpg");
      if (!REF_EXTS.includes(ext)) return { paths: [], error: t("参考图只认 webp / png / jpg。") };
      const name = `ref-${out.length + 1}.${ext}`;
      const target = this.avatars.refFile(seriesId, out.length + 1, ext);
      mkdirSync(join(target, ".."), { recursive: true });
      copyFileSync(lookup.info.path, target);
      out.push(`/api/avatars/${avatarSeriesDirName(seriesId)}/${name}`);
    }
    return { paths: out };
  }
}

/** 按码点截断中文。 */
function clampChars(text: string, max: number): string {
  return [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("").trim();
}

/** 按词截断英文（去掉句尾标点）。 */
function clampWords(text: string, max: number): string {
  const words = text.replace(/[.。!！]+$/, "").trim().split(/\s+/).filter(Boolean);
  return words.length > max ? words.slice(0, max).join(" ") : words.join(" ");
}

/**
 * 设计做完了：把画图要用的输入从草稿（design）搬进 castDesign，此后只有这一处。
 * 缺世界描述或画风那一句的（297 那种没有画风的老系列）搬不了，返回 undefined：那套系列就不能再生成。
 */
export function castDesignFromDesign(series: AvatarSeries, design: AvatarSeriesDesign): AvatarCastDesign | undefined {
  const style = design.styleText || avatarStyleById(design.style)?.prompt || "";
  const world = design.description.trim();
  if (!style || !world) return undefined;
  const base = design.base || series.hob;
  if (!base) return undefined;
  return {
    world,
    style,
    ...(design.roles && isSameCharacter(design.roles) ? { character: design.roles[0]!.subject } : {}),
    base,
    emblem: true,
    refs: design.refs ?? [],
  };
}
