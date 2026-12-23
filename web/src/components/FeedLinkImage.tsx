// 动态卡片外链图的代理渲染：统一走服务端 /api/feed/image 代理（源站防盗链与混合内容都由代理解决）；
// 加载失败时渲染占位块：站点名首字 + 配色块，融入 hf-link 卡片风格。
import { useState } from "react";
import { proxiedImageUrl, siteHue } from "./FeedLinkImage.shared.ts";

/** 外链图加载失败时的占位块：站点首字 + 稳定配色，尺寸跟着容器走。 */
export function LinkImageFallback({ site, className }: { site?: string; className?: string }) {
  const initial = ((site ?? "").trim() ? Array.from((site ?? "").trim())[0]?.toUpperCase() : "?") ?? "?";
  const hue = siteHue(site);
  return (
    <span
      className={`link-img-fallback${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      style={{
        background: `color-mix(in srgb, hsl(${hue} 55% 55%) 14%, var(--field))`,
        color: `hsl(${hue} 45% 42%)`,
      }}
    >
      {initial}
    </span>
  );
}

/** 动态卡片的外链图：走代理地址，onError 换成站点首字占位块。 */
export function FeedLinkImage({ image, site, className }: { image: string; site?: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <LinkImageFallback site={site} className={className} />;
  return (
    <img
      className={className}
      src={proxiedImageUrl(image)}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}
