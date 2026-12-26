// 自己做的头像：存在 HOB_HOME/avatars/faces/<头像 id>.json（格式见 shared/faces.ts 的 Face）。
// 读出来登记进 shared/faces 的表：前后端共用的 faceById / allFaces 会用到。
// 迁移也在这里：启动时跑一次（有标记文件就跳过），把留在助手身上的自画道具和标志物搬到头像上；迁之前备份 avatars/ 和助手档案。
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listFiles } from "./fs-scan.ts";
import {
  allFaces,
  customFaces,
  faceById,
  faceSprite,
  newFaceId,
  setCustomFaces,
  type Face,
} from "../../shared/faces.ts";
import { clampLookText, EMBLEM_MAX } from "../../shared/look.ts";
import { FACE_ID, parseSprite, PROPS, validateCustomProp, type ColorId, type PropId } from "../../shared/sprites.ts";
import type { AvatarSeriesFace } from "../../shared/avatar-series.ts";
import type { Assistant, CustomProp, Draft } from "../../shared/types.ts";
import { avatarsDir, facesDir, systemDir } from "./config.ts";
import type { Store } from "./store.ts";

const MIGRATION_MARKER = "faces-migrated.json";
const FACE_FILE = /^f-[a-z0-9]{6}\.json$/;

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * 读一个头像文件；坏掉的返回 undefined（调用方改名 .bak 留着）。
 * flame 是预设的键或一份自画的画法；自画的那份坏了就当空手，不丢掉这个头像（名字和标志物还在）。
 */
function readFace(path: string): Face | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !FACE_FILE.test(`${value.id}.json`)) return undefined;
  if (typeof value.name !== "string" || !value.name.trim()) return undefined;
  const face: Face = { id: value.id, name: value.name.trim(), preset: false };
  const emblem = clampLookText(typeof value.emblem === "string" ? value.emblem : undefined, EMBLEM_MAX);
  if (emblem) face.emblem = emblem;
  if (value.emblemBy === "model" || value.emblemBy === "user") face.emblemBy = value.emblemBy;
  if (typeof value.flame === "string" && Object.hasOwn(PROPS, value.flame)) face.flame = value.flame as PropId;
  else if (value.flame && typeof value.flame === "object") {
    const checked = validateCustomProp(value.flame);
    if (checked.ok) face.flame = checked.prop;
  }
  if (typeof value.createdBy === "string" && value.createdBy) face.createdBy = value.createdBy;
  const imported = value.importedFrom as { pluginId?: unknown; faceId?: unknown } | undefined;
  if (imported && typeof imported === "object" && typeof imported.pluginId === "string" && imported.pluginId && typeof imported.faceId === "string" && imported.faceId) {
    face.importedFrom = { pluginId: imported.pluginId, faceId: imported.faceId };
  }
  return face;
}

function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** 新做一个自定义头像时带的内容（id 自己生成，preset 固定 false）。 */
export interface FaceInput {
  name: string;
  emblem?: string;
  emblemBy?: "model" | "user";
  flame?: PropId | CustomProp;
  createdBy?: string;
  /** 从插件包装进来的：包里的头像 id；本机空着就用它 */
  id?: string;
  importedFrom?: { pluginId: string; faceId: string };
}

export class FaceStore {
  private faces: Face[] = [];

  constructor(private readonly home: string) {}

  /** 启动时读一遍全部自定义头像并登记进共享的表。坏掉的文件改名为 .bak 留在原处。 */
  load(): Face[] {
    const root = facesDir(this.home);
    const out: Face[] = [];
    for (const name of listFiles(root)) {
      if (!name.endsWith(".json")) continue;
      const path = join(root, name);
      const face = readFace(path);
      if (face) out.push(face);
      else if (existsSync(path)) renameSync(path, `${path}.bak`);
    }
    // 没有创建时间字段：按文件写入时间排（老的在前），同一个数据目录每次顺序都一样；拿不到时间的排最后
    const born = new Map(out.map((face) => [face.id, mtimeOf(join(root, `${face.id}.json`)) ?? Number.MAX_SAFE_INTEGER]));
    out.sort((a, b) => (born.get(a.id)! - born.get(b.id)!) || a.id.localeCompare(b.id));
    this.faces = out;
    setCustomFaces(out);
    return out;
  }

  list(): readonly Face[] {
    return this.faces;
  }

  face(id: string): Face | undefined {
    return this.faces.find((face) => face.id === id);
  }

  file(id: string): string {
    return join(facesDir(this.home), `${id}.json`);
  }

  save(face: Face): void {
    writeJsonAtomic(this.file(face.id), { ...face, preset: false });
    const saved: Face = { ...face, preset: false };
    const at = this.faces.findIndex((item) => item.id === face.id);
    this.faces = at >= 0 ? this.faces.map((item, index) => (index === at ? saved : item)) : [...this.faces, saved];
    setCustomFaces(this.faces);
  }

  /** 新做一个头像：名字、标志物、手上那件东西；给了 id 且本机没有就用它，否则现生成一个。 */
  create(input: FaceInput): Face {
    const wanted = input.id && FACE_ID.test(input.id) && !allFaces().some((item) => item.id === input.id) ? input.id : undefined;
    const face: Face = {
      id: wanted ?? newFaceId(allFaces().map((item) => item.id)),
      name: clampLookText(input.name, 20) ?? (input.name.trim() || "头像"),
      preset: false,
      ...(input.emblem ? { emblem: input.emblem } : {}),
      ...(input.emblemBy ? { emblemBy: input.emblemBy } : {}),
      ...(input.flame ? { flame: input.flame } : {}),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.importedFrom ? { importedFrom: input.importedFrom } : {}),
    };
    this.save(face);
    return face;
  }

  remove(id: string): void {
    const path = this.file(id);
    if (existsSync(path)) rmSync(path);
    this.faces = this.faces.filter((face) => face.id !== id);
    setCustomFaces(this.faces);
  }
}

/** 哪些助手在用这个头像。删除、改标志物前先看它。 */
export function assistantsUsingFace(assistants: readonly Pick<Assistant, "id" | "sprite">[], faceId: string): string[] {
  return assistants.filter((assistant) => parseSprite(assistant.sprite)?.face === faceId).map((assistant) => assistant.id);
}

/** 指向某个头像的 sprite（规则在 shared/faces.ts：预设头像用默认色时只写 id）。 */
export function spriteForFace(faceId: string, color: ColorId): string {
  return faceSprite(faceId, color);
}

/** 迁完助手身上不再留的旧字段（profile.json 里可能还有）。 */
type LegacyAssistant = Assistant & { prop?: CustomProp; look?: { emblem?: string; emblemBy?: "model" | "user"; error?: string } };

export interface FacesMigrationResult {
  status: "migrated" | "skipped";
  created: number;
  changed: number;
  backupDir?: string;
}

function backup(stamp: string, home: string, store: Store): string {
  const target = join(home, `backup-v1-faces-${stamp}`);
  mkdirSync(target, { recursive: true });
  const avatars = avatarsDir(home);
  if (existsSync(avatars)) cpSync(avatars, join(target, "avatars"), { recursive: true, preserveTimestamps: true });
  for (const assistant of store.assistants()) {
    const to = join(target, "assistants", assistant.id, "profile.json");
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, `${JSON.stringify(assistant, null, 2)}\n`);
  }
  return target;
}

function hasLegacyFaces(store: Store): boolean {
  for (const raw of store.assistants() as LegacyAssistant[]) {
    if ("prop" in raw || "look" in raw) return true;
  }
  for (const raw of store.drafts() as (Draft & { prop?: CustomProp })[]) {
    if (raw.prop && raw.status === "pending" && parseSprite(raw.sprite)?.face === "custom") return true;
  }
  return false;
}

/**
 * 把留在助手身上的头像数据搬到头像表上（只跑一次，有旧数据时迁之前备份）：
 * 1. sprite 是 custom / custom:颜色、带 prop：建一个自定义头像（手上那件东西、标志物、名字），助手指过去。
 * 2. sprite 是预设头像、prop 还留着一份更早自画的：也建成一个自定义头像，助手不指过去，留着可以挑。
 * 3. sprite 是预设头像、look.emblem 写的和预设自带的不一样：建一个自定义头像（手上那件同这个预设），助手改指它。
 * 迁完删掉 prop 和 look；旧字段本来就没有的助手不动。草稿只处理「手上那件东西」还在的，换成头像后照旧能建。
 */
export function migrateFaces(home: string, store: Store, faces: FaceStore): FacesMigrationResult {
  const marker = join(systemDir(home), MIGRATION_MARKER);
  if (existsSync(marker)) return { status: "skipped", created: 0, changed: 0 };
  if (!hasLegacyFaces(store)) {
    writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), created: 0, changed: 0 });
    return { status: "migrated", created: 0, changed: 0 };
  }
  const backupDir = backup(new Date().toISOString().replace(/[:.]/g, "-"), home, store);
  let created = 0;
  let changed = 0;
  const make = (input: FaceInput): Face => {
    created++;
    return faces.create(input);
  };
  for (const raw of store.assistants() as LegacyAssistant[]) {
    const prop = raw.prop;
    const emblem = clampLookText(raw.look?.emblem, EMBLEM_MAX);
    const emblemBy = raw.look?.emblemBy;
    const parsed = parseSprite(raw.sprite);
    const preset = parsed ? faceById(parsed.face) : undefined;
    const legacyCustom = parsed?.face === "custom" ? parsed : undefined;
    let next: Assistant = { ...raw };
    let touched = false;
    if (legacyCustom) {
      // 画法丢了就没东西可搬：原样留着，渲染时是空手火苗
      if (prop) {
        const face = make({ flame: prop, ...(emblem ? { emblem } : {}), ...(emblemBy ? { emblemBy } : {}), name: emblem ?? `${raw.name}的头像`, createdBy: raw.id });
        next.sprite = spriteForFace(face.id, legacyCustom.color);
        touched = true;
      }
    } else if (parsed) {
      // 以前自画的留着可以挑：建成头像，但不挪助手的指向
      if (prop) make({ flame: prop, ...(emblem ? { emblem } : {}), ...(emblemBy ? { emblemBy } : {}), name: emblem ?? `${raw.name}的头像`, createdBy: raw.id });
      if (preset?.preset && emblem && emblem !== preset.emblem) {
        const face = make({ ...(preset.flame ? { flame: preset.flame } : {}), emblem, ...(emblemBy ? { emblemBy } : {}), name: emblem, createdBy: raw.id });
        next.sprite = spriteForFace(face.id, parsed.color);
        touched = true;
      }
    }
    const dirty = "prop" in next || "look" in next;
    if (!touched && !dirty) continue;
    delete (next as LegacyAssistant).prop;
    delete (next as LegacyAssistant).look;
    store.saveAssistant(next);
    changed++;
  }
  for (const raw of store.drafts() as (Draft & { prop?: CustomProp })[]) {
    if (!raw.prop || raw.status !== "pending") continue;
    const parsed = parseSprite(raw.sprite);
    if (parsed?.face !== "custom") continue;
    const face = make({ flame: raw.prop, name: `${raw.name}的头像`, createdBy: raw.assistantId });
    const next: Draft = { ...raw, sprite: spriteForFace(face.id, parsed.color) };
    delete (next as Draft & { prop?: CustomProp }).prop;
    store.saveDraft(next);
    changed++;
  }
  writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), backupDir, created, changed });
  return { status: "migrated", created, changed, backupDir };
}

/** 给新助手用：助手动过的最近一个自定义头像（「换回以前画的那件」）。 */
export function lastFaceOf(createdBy: string, faces: readonly Face[] = customFaces()): Face | undefined {
  return [...faces].reverse().find((face) => face.createdBy === createdBy);
}

/** 两件「火苗里手上那件东西」是不是同一件（内置画法的键，或者一份自画的画法）。 */
function sameFlame(a: Face["flame"], b: Face["flame"]): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a.dx !== b.dx || a.art.length !== b.art.length) return false;
  if (a.art.some((row, index) => row !== b.art[index])) return false;
  const keys = Object.keys(a.pal);
  return keys.length === Object.keys(b.pal).length && keys.every((key) => a.pal[key] === b.pal[key]);
}

function sameFace(face: Face, input: { name: string; emblem?: string; flame?: Face["flame"] }): boolean {
  return face.name === input.name && face.emblem === input.emblem && sameFlame(face.flame, input.flame);
}

export interface ImportedFaces {
  /** 包里那个头像 id → 本机的自定义头像 id */
  ids: Map<string, string>;
  /** 包里有、但不成一条头像定义的项（记在登记表的错误里） */
  errors: string[];
}

/**
 * 插件包里的头像定义在本机建成自定义头像，返回包里 id → 本机 id 的对应。
 * 装过这个包的（记着 importedFrom）就用原来那个，即便用户改过名字、标志物；本机已经有一模一样的（名字、标志物、火苗里那件都相同）也直接用它，不重复建。
 * id 本机空着就用包里的，撞了就现生成一个。不删旧的：插件卸了、更新了，头像可能还有助手在用。
 */
export function importPluginFaces(faces: FaceStore, pluginId: string, declared: readonly AvatarSeriesFace[]): ImportedFaces {
  const ids = new Map<string, string>();
  const errors: string[] = [];
  for (const raw of declared) {
    const id = typeof raw?.id === "string" ? raw.id : "";
    const name = clampLookText(raw?.name, 20);
    if (!id || !name) {
      errors.push(`包里的头像定义少了 id 或名字（${id || "?"}），已跳过`);
      continue;
    }
    const emblem = clampLookText(raw.emblem, EMBLEM_MAX);
    let flame: PropId | CustomProp | undefined;
    if (typeof raw.flame === "string" && Object.hasOwn(PROPS, raw.flame)) flame = raw.flame as PropId;
    else if (raw.flame && typeof raw.flame === "object") {
      const checked = validateCustomProp(raw.flame);
      if (checked.ok) flame = checked.prop;
      else errors.push(`包里头像「${name}」画的那件东西不对（${checked.error}），当成空手`);
    }
    const known = customFaces().find((face) => face.importedFrom?.pluginId === pluginId && face.importedFrom.faceId === id);
    const identical = known ?? customFaces().find((face) => sameFace(face, { name, emblem, flame }));
    if (identical) {
      if (!identical.importedFrom) faces.save({ ...identical, importedFrom: { pluginId, faceId: id } });
      ids.set(id, identical.id);
      continue;
    }
    const created = faces.create({ id, name, ...(emblem ? { emblem } : {}), ...(flame ? { flame } : {}), importedFrom: { pluginId, faceId: id } });
    ids.set(id, created.id);
  }
  return { ids, errors };
}

/** 包里声明的头像定义：不是数组或项不是对象就当没带。 */
export function declaredFaces(raw: unknown): AvatarSeriesFace[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is AvatarSeriesFace => Boolean(item) && typeof item === "object" && !Array.isArray(item));
}
