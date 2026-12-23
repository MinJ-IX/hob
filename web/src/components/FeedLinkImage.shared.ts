// 代理地址构造与占位块样式计算：不依赖 React，方便直跑验证。
import { appUrl } from "../base-url.ts";

/** 站点名首字符：中英文都取第一个有意义的字符。 */
export function siteInitial(site: string | undefined): string {
  const name = (site ?? "").trim();
  if (!name) return "?";
  const first = Array.from(name)[0] ?? "?";
  return first.toUpperCase();
}

/** 站点名散列成 0–5 的档位，同一站点颜色稳定，不同站点尽量错开。 */
export function siteHueIndex(site: string | undefined): number {
  const name = (site ?? "").trim();
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return hash % 6;
}

/** 站点首字占位块的色相（按 siteHueIndex 取）。 */
export function siteHue(site: string | undefined): number {
  return [212, 158, 96, 340, 268, 40][siteHueIndex(site)] ?? 212;
}

/** 把外链图地址换成服务端代理地址；data:/blob:/站内相对地址不走代理。 */
export function proxiedImageUrl(image: string | undefined): string | undefined {
  if (!image) return undefined;
  if (/^data:/i.test(image) || /^blob:/i.test(image)) return image;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(image)) {
    return appUrl(`/api/feed/image?url=${encodeURIComponent(image)}`);
  }
  return appUrl(image);
}
