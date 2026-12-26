// 迁到「图按头像取」：启动时跑一次（有标记文件就跳过），迁之前备份 avatars/ 和助手档案。
// 目标：当前在用的那一套里每个助手看起来和迁之前一样，用户画过的图不丢。
// 旧数据：图带 owner（助手 id，只给这个助手用）；每个形象各存一份「哪个助手演哪个角色」（avatars/casts/<形象>/casting.json）；
// 自己设计的系列里还有不带 face 的图。迁完：每张图带 face，助手只指向头像，选角结果删掉。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { castById, castFaceOf } from "../../shared/avatar-cast.ts";
import { avatarSeriesDirName, registeredAvatarSeries } from "../../shared/avatar-series.ts";
import { faceById, faceSprite } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { avatarsDir, systemDir } from "./config.ts";
import { listFiles, listSubdirs } from "./fs-scan.ts";
import type { AvatarStore } from "./avatars.ts";
import type { FaceStore } from "./faces.ts";
import type { Store } from "./store.ts";

const MIGRATION_MARKER = "faces-pictures-migrated.json";
const CHARACTER_FILE = /^gen-[a-z0-9]{6,}\.json$/;

/** 旧格式的生成图：带 owner（助手 id），没有 face。 */
interface LegacyPicture {
  id: string;
  seriesId: string;
  owner: string;
  createdAt: string;
  subject: string;
  character: Record<string, unknown> & { id: string; name: string };
  [key: string]: unknown;
}

/** 旧选角文件里的一行。 */
interface LegacyCastingRow {
  characterId: string;
  fallback?: string;
  picked?: boolean;
}

export interface FacePicturesMigrationResult {
  status: "migrated" | "skipped";
  /** 新建的自定义头像数 */
  faces: number;
  /** 改成按头像存的图 / 改了指向的助手 / 改了定义文件的系列 */
  pictures: number;
  assistants: number;
  series: number;
  backupDir?: string;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 一个系列的目录名（系列 id 里的「/」换成「__」）。 */
function dirOf(seriesId: string): string {
  return avatarSeriesDirName(seriesId);
}

/** 全部旧格式的生成图（图上带 owner、没有 face）。 */
function legacyPictures(home: string): { path: string; entry: LegacyPicture }[] {
  const root = avatarsDir(home);
  const out: { path: string; entry: LegacyPicture }[] = [];
  for (const dirName of listSubdirs(root)) {
    if (dirName === "casts" || dirName === "faces") continue;
    for (const file of listFiles(join(root, dirName))) {
      if (!CHARACTER_FILE.test(file)) continue;
      const path = join(root, dirName, file);
      const raw = readJson<Record<string, unknown>>(path);
      if (!isObject(raw) || typeof raw.owner !== "string" || !raw.owner || typeof raw.face === "string") continue;
      if (typeof raw.id !== "string" || typeof raw.character !== "object" || !raw.character) continue;
      if (typeof raw.seriesId !== "string" || dirOf(raw.seriesId) !== dirName) continue;
      out.push({ path, entry: raw as unknown as LegacyPicture });
    }
  }
  return out;
}

/** 全部旧选角文件：形象 id → 助手 id → 一行。 */
function legacyCastingRows(home: string): Map<string, Map<string, LegacyCastingRow>> {
  const out = new Map<string, Map<string, LegacyCastingRow>>();
  const root = join(avatarsDir(home), "casts");
  for (const dirName of listSubdirs(root)) {
    const file = join(root, dirName, "casting.json");
    const raw = readJson<{ version?: unknown; rows?: unknown }>(file);
    if (!isObject(raw) || !isObject(raw.rows)) continue;
    const rows = new Map<string, LegacyCastingRow>();
    for (const [assistantId, value] of Object.entries(raw.rows)) {
      if (!isObject(value) || typeof value.characterId !== "string" || !value.characterId) continue;
      rows.set(assistantId, { characterId: value.characterId, ...(typeof value.fallback === "string" && value.fallback ? { fallback: value.fallback } : {}), ...(value.picked === true ? { picked: true } : {}) });
    }
    out.set(dirName, rows);
  }
  return out;
}

function backup(home: string, store: Store): string {
  const target = join(home, `backup-v1-face-pictures-${new Date().toISOString().replace(/[:.]/g, "-")}`);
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

/** 一个形象在选角文件里的键：有角色表就是角色表 id，没有就是系列自己。 */
function castKeyOf(series: { id: string; cast?: string }): string {
  return series.cast ?? series.id;
}

function hasLegacyCastingFile(home: string): boolean {
  const root = join(avatarsDir(home), "casts");
  for (const dirName of listSubdirs(root)) {
    if (existsSync(join(root, dirName, "casting.json"))) return true;
  }
  return false;
}

function userSeriesNeedsMigration(avatars: AvatarStore): boolean {
  for (const seriesId of avatars.userSeriesDirs()) {
    const raw = readJson<Record<string, unknown>>(avatars.seriesFile(seriesId));
    if (!isObject(raw)) continue;
    const characters = Array.isArray(raw.characters) ? (raw.characters as Record<string, unknown>[]) : [];
    if (raw.supportsProps !== true) {
      for (const character of characters) {
        if (isObject(character) && !(typeof character.face === "string" && character.face)) return true;
      }
    }
    const design = isObject(raw.design) ? raw.design : undefined;
    if (design && Array.isArray(design.roles)) {
      for (const row of design.roles) {
        if (isObject(row) && !(typeof row.face === "string" && row.face)) return true;
      }
    }
  }
  return false;
}

/**
 * 迁一次：图按头像存、助手只指向头像、选角结果删掉。迁完以后当前这一套里每个助手显示的还是原来那张图。
 * 规则（票里定的）：
 * 1. 当前在用的那一套不是火苗时，按它的选角结果定每个助手的头像：行指着自带的图，就把助手的头像换成这张图对应的头像，颜色不变。
 * 2. 生成出来的图（带 owner）：有选角行指着它的（任何形象里）才迁，图归它主人迁完以后的头像，主人照旧显示这张，不另建头像。
 *    两种情况单独建一个自定义头像：当前这一套里主人正显示着这张、而它的头像还有别的助手在用（主人改指向新头像，别人看到的不变）；
 *    同一套里这个头像已经迁过来一张了（留着可以挑）。没有选角行指着的生成图不迁，留在备份里。
 * 3. 自己设计的系列里不带 face 的图：沿用自带角色表画的照角色表对头像；老流程画的每张建一个自定义头像，图归它。
 * 4. design.roles[].assistantId 换成助手迁完以后的头像；助手已经不在的行删掉；几行落到同一个头像时留第一行。
 * 5. 迁完删掉所有 casts/<形象>/casting.json。
 */
export function migrateFacePictures(home: string, store: Store, faces: FaceStore, avatars: AvatarStore, currentSeriesId: string): FacePicturesMigrationResult {
  const marker = join(systemDir(home), MIGRATION_MARKER);
  if (existsSync(marker)) return { status: "skipped", faces: 0, pictures: 0, assistants: 0, series: 0 };
  const casting = legacyCastingRows(home);
  const pictures = legacyPictures(home);
  if (casting.size === 0 && !hasLegacyCastingFile(home) && pictures.length === 0 && !userSeriesNeedsMigration(avatars)) {
    writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), faces: 0, pictures: 0, assistants: 0, series: 0 });
    return { status: "migrated", faces: 0, pictures: 0, assistants: 0, series: 0 };
  }
  const backupDir = backup(home, store);
  const assistants = store.assistants();
  let faceCount = 0;

  // 哪些生成图被选角行指着
  const pointed = new Set<string>();
  for (const rows of casting.values()) for (const row of rows.values()) pointed.add(row.characterId);

  // 1. 自己设计的系列：不带 face 的图定下头像
  const userSeries: { file: string; raw: Record<string, unknown>; changed: boolean }[] = [];
  /** 自己设计的系列里每张图迁完以后对应的头像（内存里的登记表还是迁之前的）。 */
  const seriesFaces = new Map<string, Map<string, string>>();
  for (const seriesId of avatars.userSeriesDirs()) {
    const file = avatars.seriesFile(seriesId);
    const raw = readJson<Record<string, unknown>>(file);
    if (!isObject(raw)) continue;
    let changed = false;
    const characters = Array.isArray(raw.characters) ? (raw.characters as Record<string, unknown>[]) : [];
    if (raw.supportsProps !== true) {
      // 沿用自带角色表画的那几张（只换画风的系列）：图对应的头像照角色表来，和自带的那几套一致；老流程画的各建一个自定义头像
      const cast = typeof raw.cast === "string" ? castById(raw.cast) : undefined;
      const known = new Map<string, string>();
      for (const character of characters) {
        const characterId = typeof character.id === "string" ? character.id : "";
        if (!(typeof character.face === "string" && character.face)) {
          const fromCast = cast?.characters.some((item) => item.id === characterId) ? castFaceOf(characterId) : undefined;
          if (fromCast) {
            character.face = fromCast;
          } else {
            const name = typeof character.name === "string" && character.name ? character.name : String(character.id ?? "头像");
            character.face = faces.create({ name }).id;
            faceCount++;
          }
          changed = true;
        }
        if (characterId) known.set(characterId, character.face as string);
      }
      seriesFaces.set(seriesId, known);
    }
    userSeries.push({ file, raw, changed });
  }

  // 2. 每个助手迁完以后的头像：照现在的；当前这一套不是火苗时，它的行指着自带的图，就换成那张图对应的头像
  const finalFace = new Map<string, string>();
  for (const assistant of assistants) {
    const face = parseSprite(assistant.sprite)?.face;
    if (face) finalFace.set(assistant.id, face);
  }
  const pictureById = new Map(pictures.map((picture) => [picture.entry.id, picture]));
  /** 当前这一套里正显示着自己生成的那张图的助手 → 图 id。 */
  const ownShown = new Map<string, string>();
  const current = currentSeriesId ? registeredAvatarSeries().find((series) => series.id === currentSeriesId) : undefined;
  if (current && !current.supportsProps) {
    const rows = casting.get(castKeyOf(current)) ?? new Map<string, LegacyCastingRow>();
    const builtin = new Map(current.characters.map((character) => [character.id, character.face]));
    const migrated = seriesFaces.get(current.id);
    const faceOfPicture = (id: string | undefined) => (id ? builtin.get(id) ?? migrated?.get(id) : undefined);
    for (const assistant of assistants) {
      const row = rows.get(assistant.id);
      if (!row) continue;
      const own = pictureById.get(row.characterId);
      if (own && own.entry.seriesId === current.id && own.entry.owner === assistant.id) {
        ownShown.set(assistant.id, own.entry.id);
        continue;
      }
      // 行指着的图不在这一套里（别的画风里生成的）：现在显示的是退回的那张
      const face = faceOfPicture(row.characterId) ?? faceOfPicture(row.fallback);
      if (face && faceById(face)) finalFace.set(assistant.id, face);
    }
  }

  // 3. 生成的图（带 owner）：有选角行指着的才迁，图归它主人迁完以后的头像，主人照旧显示这张。
  const ownFaceFor = (assistant: Assistant): string => {
    const from = faceById(finalFace.get(assistant.id));
    const created = faces.create({
      name: `${assistant.name}的头像`,
      ...(from?.flame ? { flame: from.flame } : {}),
      ...(from?.emblem ? { emblem: from.emblem } : {}),
      ...(from?.emblemBy ? { emblemBy: from.emblemBy } : {}),
      createdBy: assistant.id,
    });
    faceCount++;
    return created.id;
  };
  // 当前这一套里正显示着自己那张、而它的头像还有别的助手在用：给它单独建一个头像并指过去，别的助手看到的不变
  for (const assistantId of ownShown.keys()) {
    const assistant = store.assistant(assistantId);
    if (!assistant) continue;
    const face = finalFace.get(assistantId);
    const shared = face ? assistants.filter((item) => finalFace.get(item.id) === face).length > 1 : true;
    if (shared) finalFace.set(assistantId, ownFaceFor(assistant));
  }
  const migratedPaths = new Set<string>();
  /** 一套里一个头像只留一张迁过来的图：`系列\n头像`。 */
  const bound = new Set<string>();
  const toMigrate = pictures
    .filter((picture) => pointed.has(picture.entry.id) && store.assistant(picture.entry.owner))
    // 当前这一套里正显示着的排前面，先占住主人的头像
    .sort((x, y) => Number(ownShown.get(y.entry.owner) === y.entry.id) - Number(ownShown.get(x.entry.owner) === x.entry.id));
  for (const picture of toMigrate) {
    const owner = store.assistant(picture.entry.owner)!;
    let face = finalFace.get(owner.id);
    // 这一套里这个头像已经有一张迁过来的图了（两个助手同一个头像、各画过一张）：这张单独建一个头像，留着可以挑
    if (!face || bound.has(`${picture.entry.seriesId}\n${face}`)) face = ownFaceFor(owner);
    bound.add(`${picture.entry.seriesId}\n${face}`);
    migratedPaths.add(picture.path);
    writeJsonAtomic(picture.path, { ...picture.entry, owner: undefined, face, character: { ...picture.entry.character, face } });
  }
  // 没有选角行指着的生成图不迁：json 和图删掉（备份里还在）
  for (const picture of pictures) {
    if (migratedPaths.has(picture.path)) continue;
    rmSync(picture.path, { force: true });
    for (const ext of ["webp", "png"]) rmSync(join(dirname(picture.path), `${picture.entry.id}.${ext}`), { force: true });
  }

  // 4. 自己设计的系列的选角表：一行一个头像（那个助手迁完以后的头像）；助手已经不在的行删掉，几行落到同一个头像留第一行
  let seriesChanged = 0;
  for (const item of userSeries) {
    const design = isObject(item.raw.design) ? item.raw.design : undefined;
    if (design && Array.isArray(design.roles)) {
      const byFace = new Map<string, Record<string, unknown>>();
      for (const row of design.roles) {
        if (!isObject(row)) continue;
        if (typeof row.face === "string" && row.face) {
          if (!byFace.has(row.face)) byFace.set(row.face, row);
          continue;
        }
        const assistantId = typeof row.assistantId === "string" ? row.assistantId : "";
        const face = assistantId && store.assistant(assistantId) ? finalFace.get(assistantId) : undefined;
        item.changed = true;
        if (!face) continue;
        const next: Record<string, unknown> = { ...row, face };
        delete next.assistantId;
        if (!byFace.has(face)) byFace.set(face, next);
      }
      design.roles = [...byFace.values()];
      item.raw.design = design;
    }
    if (item.changed) {
      writeJsonAtomic(item.file, item.raw);
      seriesChanged++;
    }
  }

  // 5. 助手改指向迁完以后的头像，颜色不变
  let assistantChanged = 0;
  for (const assistant of assistants) {
    const parsed = parseSprite(assistant.sprite);
    const face = finalFace.get(assistant.id);
    if (!face || face === parsed?.face || !faceById(face)) continue;
    store.saveAssistant({ ...assistant, sprite: faceSprite(face, parsed?.color ?? "orange") } as Assistant);
    assistantChanged++;
  }
  const pictureCount = migratedPaths.size;

  // 6. 选角结果删掉（迁完不再按形象选角）
  const castsDir = join(avatarsDir(home), "casts");
  for (const dirName of listSubdirs(castsDir, { followSymlinks: false })) {
    rmSync(join(castsDir, dirName, "casting.json"), { force: true });
    const rest = readdirSync(join(castsDir, dirName));
    if (!rest.length) rmSync(join(castsDir, dirName), { recursive: true, force: true });
  }

  // 迁完重新读一遍：图换成按头像存的了，自己设计系列的定义也改了
  avatars.load();
  writeJsonAtomic(marker, { version: 1, migratedAt: new Date().toISOString(), backupDir, faces: faceCount, pictures: pictureCount, assistants: assistantChanged, series: seriesChanged });
  return { status: "migrated", faces: faceCount, pictures: pictureCount, assistants: assistantChanged, series: seriesChanged, backupDir };
}
