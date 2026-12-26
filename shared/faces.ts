// 头像：助手挑来用的样子，本体是火苗里的样子（概念见 .scratch/v2/design-avatar-roles.md）。
// 角色就是助手自己；头像可以几个助手共用一个。预设头像从 PROPS 生成，id 就是 PROPS 的键（老数据不用改）；
// 自定义头像存在 HOB_HOME/avatars/faces/<id>.json，id 是 f- 加 6 位小写字母数字，名字自己起。
// PROPS 从此只是「火苗里手上那件东西的像素画法」：道具、动作、外观都只是画图参考，不拿它区分、对应、去重头像。
// 前端怎么拿：bootstrap 带一份、有变化发事件，模块级整份换（和选角结果一个做法）。
import { FACE_ID, PROPS, PROP_IDS, validateCustomProp, type ColorId, type PropId, type PropOverlay } from "./sprites.ts";
import type { CustomProp } from "./types.ts";
import { userState } from "./user-state.ts";

export interface Face {
  /** 预设：PROPS 的键；自定义：f- 加 6 位小写字母数字 */
  id: string;
  /** 显示名 */
  name: string;
  preset: boolean;
  /** 标志物，画图参考，可以没有 */
  emblem?: string;
  emblemBy?: "model" | "user";
  /** 火苗里手上画什么：一份内置画法的键，或一份自画的；没有就是空手 */
  flame?: PropId | CustomProp;
  /** 自定义的：哪个助手画的（只给「换回」用） */
  createdBy?: string;
  /** 从插件包装进来的：哪个插件、包里那个头像的 id（更新、重装时认出是同一个，不重复建） */
  importedFrom?: { pluginId: string; faceId: string };
}

/** 预设头像：火苗自带的那三十个，主助手的 hob 是其中第一个。 */
export const PRESET_FACES: readonly Face[] = PROP_IDS.map((id) => {
  const prop = PROPS[id] as { label: string; emblem?: string };
  return { id, name: prop.label, preset: true, ...(prop.emblem ? { emblem: prop.emblem } : {}), flame: id };
});

/** 自己做的头像（服务端从 HOB_HOME/avatars/faces 读出来；前端从 bootstrap 和事件里拿）。改了就换整份。 */
export function setCustomFaces(list: readonly Face[]): void {
  userState().faces = list.filter((face) => !face.preset);
}

export function customFaces(): readonly Face[] {
  return userState().faces;
}

/** 全部头像：预设的在前，自己做的按做出来的先后排在后面。 */
export function allFaces(): Face[] {
  return [...PRESET_FACES, ...customFaces()];
}

export function faceById(id: string | undefined): Face | undefined {
  if (!id) return undefined;
  return PRESET_FACES.find((face) => face.id === id) ?? customFaces().find((face) => face.id === id);
}

/** 工具说明里「预设的有 …」：主助手的 hob 不算可挑的。 */
export function presetFaceList(): string {
  return PRESET_FACES.filter((face) => face.id !== "hob").map((face) => `${face.id} ${face.name}`).join("，");
}

/** 工具说明里「自定义的有 …」：还没有就是「暂无」。 */
export function customFaceList(): string {
  return customFaces().map((face) => `${face.id} ${face.name}`).join("，") || "暂无";
}

/** 头像 id 的形状对不对（预设的键、f-…，或旧数据里还留着的 custom）。内容坏没坏由 faceById 判断。 */
export function isFaceIdShape(id: string): boolean {
  return Object.hasOwn(PROPS, id) || FACE_ID.test(id) || id === "custom";
}

/** 新做一个头像时用的 id：f- 加 6 位小写字母数字，避开已经有的。 */
export function newFaceId(taken: readonly string[] = allFaces().map((face) => face.id)): string {
  const used = new Set(taken);
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    let id = "f-";
    for (let i = 0; i < 6; i++) id += chars[Math.floor(Math.random() * chars.length)];
    if (!used.has(id)) return id;
  }
}

const EMPTY_HAND: PropOverlay = { dx: PROPS.hob.dx, art: PROPS.hob.art, pal: PROPS.hob.pal };

/**
 * 一个头像在火苗里手上叠的那一层。没有头像、认不出的头像、没有 flame、自画的那份坏了，都是空手。
 * 和以前 propOverlayOf 的行为一致：dx 是整幅画往右挪几格，art 逐行盖上去，pal 是画自己的颜色。
 */
export function faceOverlay(face: Face | undefined): PropOverlay {
  const flame = face?.flame;
  if (!flame) return { ...EMPTY_HAND };
  if (typeof flame === "string") {
    if (!Object.hasOwn(PROPS, flame)) return { ...EMPTY_HAND };
    const prop = PROPS[flame];
    return { dx: prop.dx, art: prop.art, pal: prop.pal };
  }
  const checked = validateCustomProp(flame);
  return checked.ok ? { dx: checked.prop.dx, art: checked.prop.art, pal: checked.prop.pal } : { ...EMPTY_HAND };
}

/** 指向某个头像的 sprite：预设头像和自己默认色一样时只写 id，自定义头像一律带上颜色。 */
export function faceSprite(faceId: string, color: ColorId): string {
  const face = faceById(faceId);
  const preset = face?.preset && Object.hasOwn(PROPS, faceId) ? PROPS[faceId as PropId].color : undefined;
  return preset === color ? faceId : `${faceId}:${color}`;
}
