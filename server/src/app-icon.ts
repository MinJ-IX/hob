// 应用的图标（票 359）：用户或助手设过的优先，其次是带网页的应用自己的图标，都没有时是通用的「应用」预设。
// 应用自己的图标按这个顺序找：index.html 里 <link rel="apple-touch-icon"> / <link rel="icon"> 指的文件、
// manifest 里最大的那张、根目录的 apple-touch-icon.png / favicon.png / favicon.svg / favicon.ico。只认应用目录里的文件。
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { APP_ICON_PRESET_NAMES, appIconTint, isAppIconPreset } from "../../shared/app-icons.ts";
import { hobBuiltinSkillFile } from "./skills.ts";
import type { AppIconChoice } from "../../shared/types.ts";
import { readInside } from "./sandbox/workspace.ts";

/** 图标认的图片类型；也用来看 icon 参数像不像一张图。 */
export const ICON_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i;
/** 换上传的图标时把同名的旧文件删掉：这些扩展名都算。 */
export const ICON_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "ico"];
/** 根目录里的图标，按这个顺序找。 */
const ROOT_ICONS = ["apple-touch-icon.png", "favicon.png", "favicon.svg", "favicon.ico"];

/**
 * 应用里的一个文件：rel 是应用目录里的相对路径（<img src> 里怎么写就怎么给，前面带不带斜杠都行）。
 * 和 apps-serve 的 serveStatic 一样检查不许跑出 root；https:// 这类地址、不存在、不是文件时都没有。
 */
export function appFile(root: string, rel: string): string | undefined {
  let path = rel.trim();
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) return undefined;
  path = path.replace(/[?#].*$/, "");
  try { path = decodeURIComponent(path); } catch { /* 保持原样，下一步会当成不存在的文件 */ }
  const base = resolve(root);
  const file = resolve(base, `.${path.startsWith("/") ? path : `/${path}`}`);
  if (file !== base && !file.startsWith(`${base}${sep}`)) return undefined;
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/** 标签里的属性；href 里的 &amp; 这类实体换回来。 */
function attributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? "").replace(/&amp;|&#0*38;|&#x0*26;/gi, "&");
  }
  return out;
}

/** index.html 里的 <link>，按写的先后。 */
function links(html: string): Record<string, string>[] {
  return [...html.matchAll(/<link\b([^>]*)>/gi)].map((m) => attributes(m[1]!)).filter((attrs) => attrs.href);
}

/** manifest 的 sizes 里最大的一边的平方（「512x512」「48x48 72x72」）；认不出来算 0，「any」按 1 算。 */
function iconArea(sizes: unknown): number {
  if (typeof sizes !== "string") return 0;
  let best = 0;
  for (const part of sizes.trim().split(/\s+/)) {
    const m = /^(\d+)x(\d+)$/i.exec(part);
    if (m) best = Math.max(best, Number(m[1]) * Number(m[2]));
    else if (part.toLowerCase() === "any") best = Math.max(best, 1);
  }
  return best;
}

/** manifest 里最大的那张：icons 的 src 按 manifest 自己所在的目录算。 */
function manifestIcon(html: string, dir: string, home: string): string | undefined {
  const link = links(html).find((attrs) => (attrs.rel ?? "").toLowerCase().split(/\s+/).includes("manifest"));
  const file = link?.href ? appFile(dir, link.href) : undefined;
  if (!file) return undefined;
  let data: { icons?: { src?: unknown; sizes?: unknown }[] };
  try { data = JSON.parse(readInside(home, file).toString()) as typeof data; } catch { return undefined; }
  let best: { src: string; area: number } | undefined;
  for (const icon of Array.isArray(data.icons) ? data.icons : []) {
    if (typeof icon?.src !== "string" || !icon.src) continue;
    const area = iconArea(icon.sizes);
    if (!best || area > best.area) best = { src: icon.src, area };
  }
  return best ? appFile(dirname(file), best.src) : undefined;
}

/**
 * 带网页的应用自己带的图标（磁盘上的绝对路径）。读不到 index.html 时只找根目录的那几个；
 * 有后端（command）的应用不调用它：它运行时的页面在进程里，Hob 不去请求它的端口。
 */
export function findAppIcon(dir: string, home = dir): string | undefined {
  const index = appFile(dir, "index.html");
  let html = "";
  if (index) {
    try { html = readInside(home, index).toString(); } catch { html = ""; }
  }
  const declared = links(html);
  // apple-touch-icon 是给主屏幕用的、通常是整块方图，排在 <link rel="icon"> 前面
  for (const wanted of [/apple-touch-icon/i, /(?:^|\s)icon(?:\s|$)/i]) {
    for (const attrs of declared) {
      if (!wanted.test((attrs.rel ?? "").toLowerCase())) continue;
      const file = appFile(dir, attrs.href!);
      if (file) return file;
    }
  }
  const fromManifest = manifestIcon(html, dir, home);
  if (fromManifest) return fromManifest;
  for (const name of ROOT_ICONS) {
    const file = appFile(dir, name);
    if (file) return file;
  }
  return undefined;
}

/**
 * start_app / set_app_icon 的 icon 参数：一个预设图标的名字，或者一张图片。
 * 图片可以是应用目录里的相对路径，也可以是助手用 generate_image 生成的那张（imagesDir 里的绝对路径）——
 * 后者的文件不在应用目录里，交给调用方复制进应用数据（image.file 是要读的那个文件）。
 */
export type IconArg =
  | { ok: true; choice: AppIconChoice }
  | { ok: true; image: { file: string; ext: string } }
  | { ok: false; error: string };

/** 上传/交来的图片存成什么扩展名；jpg 统一记成 jpg。 */
function extOf(name: string): string | undefined {
  const ext = ICON_EXT.exec(name)?.[0].slice(1).toLowerCase();
  if (!ext) return undefined;
  return ext === "jpeg" ? "jpg" : ext;
}

/** file 是不是 dir 里面的一个文件（符号链接按真实路径算，跑出去的不算）；给了 namePrefix 时文件名还要照它开头。 */
function insideDir(dir: string | undefined, file: string, namePrefix?: string): string | undefined {
  if (!dir || !isAbsolute(file)) return undefined;
  try {
    const base = realpathSync(dir);
    const target = realpathSync(file);
    if (!target.startsWith(`${base}${sep}`)) return undefined;
    if (namePrefix && !basename(target).startsWith(namePrefix)) return undefined;
    return statSync(target).isFile() ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * icon 参数：预设的名字就用它，底色按 seed（应用 id）挑一个；图片按上面写的位置找。
 * 图片这里只判断认不认，应用目录里的记成相对路径，别处的交给调用方复制。
 * 任务里生图写在会话工作目录（img- 开头的文件名），和对话里的 files/images 不是一处，两处都认。
 */
export function iconFromArg(value: unknown, opts: { dir: string; imagesDir?: string; cwd?: string; seed: string }): IconArg {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return { ok: false, error: "icon 要填一个预设图标的名字，或者一张图片的路径。" };
  if (isAppIconPreset(text)) return { ok: true, choice: { kind: "preset", name: text, color: appIconTint(opts.seed), by: "assistant" } };
  if (ICON_EXT.test(text)) {
    const inApp = appFile(opts.dir, text);
    if (inApp) return { ok: true, choice: { kind: "image", path: relative(resolve(opts.dir), inApp).split(sep).join("/"), by: "assistant" } };
    const generated = insideDir(opts.imagesDir, text) ?? insideDir(opts.cwd, text, "img-");
    if (generated) return { ok: true, image: { file: generated, ext: extOf(basename(generated)) ?? "png" } };
    return { ok: false, error: `没有这张图：${text}。图片写应用目录里的相对路径（如 icons/app.png），或者 generate_image 返回的那个绝对路径。图标怎么填见技能 hob-apps：${hobBuiltinSkillFile("hob-apps")}` };
  }
  return { ok: false, error: `没有「${text}」这个预设图标。可以填的名字：${APP_ICON_PRESET_NAMES.join("、")}；也可以填一张图片的路径。图标怎么填见技能 hob-apps：${hobBuiltinSkillFile("hob-apps")}` };
}

/** 上传的图片存成什么扩展名：只收这几种图片类型（mime 认不出来时看文件名），别的（网页、脚本）不收。 */
export function iconUploadExt(mime: string, name: string): string | undefined {
  const byMime: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "image/avif": "avif",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
  };
  const clean = mime.split(";")[0]!.trim().toLowerCase();
  if (byMime[clean]) return byMime[clean];
  if (clean && clean !== "application/octet-stream") return undefined;
  const ext = ICON_EXT.exec(name.toLowerCase())?.[0]?.slice(1).toLowerCase();
  if (ext === "jpeg") return "jpg";
  return ext && ICON_EXTS.includes(ext) ? ext : undefined;
}

/** 图标地址里的版本：文件变了版本跟着变，浏览器就不会一直用旧图。 */
export function iconVersion(file: string): string {
  const stat = statSync(file);
  return `${Math.floor(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}`;
}
