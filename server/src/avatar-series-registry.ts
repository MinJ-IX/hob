// 头像系列登记表：自带的（shared/avatar-series.ts 里）+ 自己设计的（HOB_HOME/avatars/user-*/series.json）+ 已安装插件里声明的
// （plugin.json 的 extensions["com.hob.plugins"].avatarSeries → 插件目录里的 series.json，只读数据、不运行任何代码）。
// 每套过 validateAvatarSeries；不合格的不进列表，原因留给插件详情和系列列表。登记进 shared 的表以后 isAvatarSeriesId / getAvatarSeries 就认得了。
// 当前用的系列不在登记表里（被删了、插件卸载了）时退回火苗，并记下一句原因给外观页看。
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  DEFAULT_AVATAR_SERIES,
  avatarName,
  isAvatarSeriesId,
  mergeGeneratedCharacters,
  registeredAvatarSeries,
  setExtraAvatarSeries,
  validateAvatarSeries,
  type AvatarSeries,
  type ImageAvatarSeries,
} from "../../shared/avatar-series.ts";
import { t } from "../../shared/i18n.ts";
import type { AvatarSeriesError, SettingsFile, SettingsPatch } from "../../shared/types.ts";
import type { AvatarStore } from "./avatars.ts";
import { seriesIdOfDir } from "./avatars.ts";
import { declaredFaces, importPluginFaces, type FaceStore } from "./faces.ts";
import { userDb } from "./db.ts";
import { avatarSeriesDeclarations } from "./plugin-config.ts";

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** 已安装插件的 id。 */
function installedPluginIds(home: string): string[] {
  const doc = userDb(home).read<unknown>("system/plugins.json", undefined);
  if (!isObject(doc) || !Array.isArray(doc.plugins)) return [];
  return doc.plugins.flatMap((plugin) => (isObject(plugin) && typeof plugin.id === "string" ? [plugin.id] : []));
}

/** 插件里的图片路径以 / 开头、相对插件根目录；登记时换成页面能读的接口路径。 */
function pluginSeriesSrc(pluginId: string, src: string): string {
  return `/api/plugins/${encodeURIComponent(pluginId)}/${src.replace(/^\/+/, "")}`;
}

/**
 * 没带 face 的图（插件装的、导入的系列里老格式的）：登记时跳过那一张，把是哪张写进登记表的错误里。
 * 火苗（supportsProps）只有一个本体，每个头像都用它，不需要 face。
 */
function withoutFaceless(series: AvatarSeries): { series: AvatarSeries; errors: string[] } {
  if (series.supportsProps) return { series, errors: [] };
  const dropped = series.characters.filter((character) => !character.face);
  if (!dropped.length) return { series, errors: [] };
  return {
    series: { ...series, characters: series.characters.filter((character) => character.face) } as AvatarSeries,
    errors: dropped.map((character) => t("图「{name}」（{id}）没记着对应哪个头像（缺 face），已跳过。", { name: avatarName(character), id: character.id })),
  };
}

/** 插件包里的头像 id 换成本机的头像 id：图上的 face 和构思表里的 face 跟着改。 */
function remapFaces(series: AvatarSeries, ids: ReadonlyMap<string, string>): AvatarSeries {
  const faceOf = (id: string | undefined) => (id && ids.get(id)) || id;
  const characters = series.characters.map((character) => (character.face ? { ...character, face: faceOf(character.face) } : character));
  const roles = series.design?.roles;
  const design = roles?.length
    ? { ...series.design!, roles: roles.map((role) => ({ ...role, face: faceOf(role.face) ?? role.face })) }
    : series.design;
  return { ...series, characters, ...(design ? { design } : {}) } as AvatarSeries;
}

export class AvatarSeriesRegistry {
  private series: AvatarSeries[] = [];
  private errors: AvatarSeriesError[] = [];
  private noticeValue?: string;
  /** 见过的系列叫什么：删掉以后退回火苗时还说得出是哪一套 */
  private names = new Map<string, string>();
  /** 登记表变了（刷新、退回火苗） */
  onChange?: () => void;

  constructor(private readonly home: string, private readonly avatars: AvatarStore, private readonly faces: FaceStore) {}

  list(): readonly AvatarSeries[] {
    return this.series;
  }

  errorsList(): readonly AvatarSeriesError[] {
    return this.errors;
  }

  view(): { series: AvatarSeries[]; seriesErrors: AvatarSeriesError[]; notice?: string } {
    return { series: [...this.series], seriesErrors: this.errors.map((error) => ({ ...error, errors: [...error.errors] })), ...(this.noticeValue ? { notice: this.noticeValue } : undefined) };
  }

  /** 用户看过退回火苗的那句说明了 */
  clearNotice(): void {
    if (this.noticeValue === undefined) return;
    this.noticeValue = undefined;
    this.onChange?.();
  }

  /**
   * 读盘重建登记表。自己设计的系列是自己写的：还在设计中、一个角色都没有时不拿格式校验拦它（hob 位要等主角生成出来才有），
   * 有了角色就和插件的一样要过校验。
   */
  refresh(): { series: AvatarSeries[]; errors: AvatarSeriesError[] } {
    const series: AvatarSeries[] = [];
    const errors: AvatarSeriesError[] = [];
    for (const dir of this.avatars.userSeriesDirs()) {
      const id = seriesIdOfDir(dir);
      const raw = this.avatars.readSeries(id) as unknown;
      if (!isObject(raw)) {
        errors.push({ id, source: "user", errors: [t("series.json 读不到，或不是 JSON")] });
        continue;
      }
      const design = isObject(raw.design) ? raw.design : undefined;
      const draft = design?.status === "draft";
      // 自己设计的系列文件里只有定义，角色是旁边的 gen-*.json：并进来再校验
      const base = { ...raw, id, origin: { source: "user" } } as AvatarSeries;
      const merged = mergeGeneratedCharacters(base, this.avatars.list());
      const result = validateAvatarSeries(merged);
      if (!result.ok && !(draft && merged.characters.length === 0)) {
        errors.push({ id, source: "user", ...(typeof raw.name === "string" ? { name: raw.name } : {}), errors: result.ok ? [] : result.errors });
        continue;
      }
      if (typeof raw.name === "string") this.names.set(id, raw.name);
      const cleaned = withoutFaceless(merged);
      if (cleaned.errors.length) errors.push({ id, source: "user", ...(typeof raw.name === "string" ? { name: raw.name } : {}), errors: cleaned.errors });
      series.push(cleaned.series);
    }
    for (const pluginId of installedPluginIds(this.home)) {
      const pluginDir = join(this.home, "plugins", pluginId);
      if (!existsSync(pluginDir)) continue;
      const pluginRoot = realpathSync(pluginDir);
      const manifest = readJson(join(pluginDir, "plugin.json"));
      const pluginName = isObject(manifest) && typeof manifest.displayName === "string" ? manifest.displayName : isObject(manifest) && typeof manifest.name === "string" ? manifest.name : pluginId;
      let paths: string[];
      try {
        paths = avatarSeriesDeclarations(manifest);
      } catch (error) {
        errors.push({ id: pluginId, source: "plugin", pluginId, errors: [error instanceof Error ? error.message : String(error)] });
        continue;
      }
      for (const path of paths) {
        const file = resolve(pluginRoot, path);
        if (relative(pluginRoot, file).startsWith("..") || !existsSync(file)) {
          errors.push({ id: `${pluginId}/${path}`, source: "plugin", pluginId, errors: [t("系列文件不存在：{path}", { path })] });
          continue;
        }
        const raw = readJson(file);
        if (!isObject(raw)) {
          errors.push({ id: `${pluginId}/${path}`, source: "plugin", pluginId, errors: [t("系列文件读不到，或不是 JSON：{path}", { path })] });
          continue;
        }
        const result = validateAvatarSeries(raw);
        const id = `${pluginId}/${typeof raw.id === "string" ? raw.id : path}`;
        if (typeof raw.name === "string") this.names.set(id, raw.name);
        if (!result.ok) {
          errors.push({ id, source: "plugin", pluginId, ...(typeof raw.name === "string" ? { name: raw.name } : {}), errors: result.errors });
          continue;
        }
        const withSrc = result.series.kind === "image"
          ? { ...result.series, characters: (result.series as ImageAvatarSeries).characters.map((character) => ({ ...character, src: pluginSeriesSrc(pluginId, character.src) })) }
          : result.series;
        // 包里带的头像定义：本来一样就直接用，没有的就建成自定义头像；图上的 face 跟着换成本机 id
        const declared = declaredFaces((raw as Record<string, unknown>).faces);
        const imported = declared.length ? importPluginFaces(this.faces, pluginId, declared) : undefined;
        if (imported?.errors.length) errors.push({ id: `${pluginId}/${path}`, source: "plugin", pluginId, errors: imported.errors });
        const remapped = imported ? remapFaces(withSrc as AvatarSeries, imported.ids) : withSrc;
        const cleaned = withoutFaceless(mergeGeneratedCharacters({ ...(remapped as AvatarSeries), id, origin: { source: "plugin", pluginId, pluginName } }, this.avatars.list()));
        if (cleaned.errors.length) errors.push({ id, source: "plugin", pluginId, ...(typeof raw.name === "string" ? { name: raw.name } : {}), errors: cleaned.errors });
        series.push(cleaned.series);
      }
    }
    this.series = series;
    this.errors = errors;
    setExtraAvatarSeries(series);
    this.onChange?.();
    return { series: [...series], errors: [...errors] };
  }

  /** 删掉一套自己设计的系列（整套目录）；当前在用的话退回火苗。 */
  removeUser(id: string, settings?: AvatarSeriesRegistrySettings): void {
    if (!id.startsWith("user-")) throw new Error(t("只能删除自己设计的系列。"));
    this.avatars.removeSeries(id);
    this.refresh();
    if (settings) this.ensureCurrent(settings);
  }

  /**
   * 当前用的系列不在登记表里了（自己设计的被删、插件被卸载）：退回火苗，记下一句原因。
   * 设置文件里原来的 id 原样留着（normalize 不改它），所以这里看得出是从哪一套退回来的。
   */
  ensureCurrent(settings: AvatarSeriesRegistrySettings): void {
    const current = settings.get().settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES;
    // 登记表里还有这一套（自带的、自己设计的、插件装的）就不用退
    if (isAvatarSeriesId(current)) return;
    const name = this.names.get(current) ?? current;
    settings.patch(settings.get().revision, { general: { avatarSeries: DEFAULT_AVATAR_SERIES } });
    this.noticeValue = t("头像「{name}」已不存在（所属系列已删除，或提供它的插件已卸载），已恢复为火苗。", { name });
    this.onChange?.();
  }
}

export interface AvatarSeriesRegistrySettings {
  get(): SettingsFile;
  patch(revision: number, patch: SettingsPatch): SettingsFile | undefined;
}

/** 插件目录里声明的头像系列文件（绝对路径），卸载时要知道删哪些生成角色。 */
export function pluginSeriesIds(home: string, pluginId: string): string[] {
  const manifest = readJson(join(home, "plugins", pluginId, "plugin.json"));
  let paths: string[];
  try {
    paths = avatarSeriesDeclarations(manifest);
  } catch {
    return [];
  }
  return paths.flatMap((path) => {
    const raw = readJson(join(home, "plugins", pluginId, path));
    return isObject(raw) && typeof raw.id === "string" ? [`${pluginId}/${raw.id}`] : [];
  });
}
