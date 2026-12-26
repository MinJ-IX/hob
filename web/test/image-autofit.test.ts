// 对话里的图片自适应（用户反馈「聊天窗口里打开图片会很大，不会自适应」）。
// 两类断言：
//   1. 内联图（对话里直接显示的图）不超过容器宽度、高度按比例，靠样式表保证——照 web/test/layout.test.ts、
//      CardView.test.tsx 的先例读 styles.css 断言规则；再顺手挡住把 max-height + object-fit: cover 写死的回退。
//   2. 预览页（点开看原图）保留原图尺寸、能放大——用 ImageViewer 的纯函数 imageStyle / fitScale / clampView 断言，
//      不依赖 DOM（仓库的界面测试都是 renderToStaticMarkup，没有 jsdom）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clampView, fitScale, imageStyle } from "../src/components/ImageViewer.tsx";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

/** 取一条规则的花括号内容；选择器按行首匹配，避免误取 `.col > .imgcard img` 这类别的规则。 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\})\\s*(?:[^{}]*,\\s*)?${escaped}\\s*\\{([^}]*)\\}`, "m").exec(css);
  if (!match) throw new Error(`样式表里找不到 ${selector}`);
  return match[1]!;
}

function decl(body: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|;|\\s)${name}:\\s*([^;]+);`).exec(body);
  return match?.[1]?.trim();
}

describe("对话里的内联图按容器自适应", () => {
  it("图片卡宽度跟着容器走，不再写死 320px", () => {
    const card = rule(".imgcard");
    expect(decl(card, "width")).toBe("fit-content");
    // 上限 380px，再被容器 100% 兜住
    expect(decl(card, "max-width")).toBe("min(380px, 100%)");
    expect(card).not.toMatch(/width:\s*320px/);
  });

  it("图片高度按原图比例（height:auto + max-width），不再用固定 max-height 裁切", () => {
    const img = rule(".imgcard img");
    expect(decl(img, "width")).toBe("auto");
    expect(decl(img, "height")).toBe("auto");
    // 容器 .imgcard 已有 max-width: min(380px, 100%)；图片自身必须用 100%，
    // 写成百分比会相对卡片再乘一次，造成二次缩放与右侧留白
    expect(decl(img, "max-width")).toBe("100%");
    // 超高竖图允许按视口高度再收一档，但必须按比例缩（contain），不能 cover 硬裁
    expect(decl(img, "max-height")).toBe("min(60vh, 520px)");
    expect(decl(img, "object-fit")).toBe("contain");
  });

  it("小卡片共用的那条规则不再把图片卡固定成 --card-w（含触屏手势包装）", () => {
    // 音视频卡占满 --card-w；文件卡跟着内容、最宽 --card-w；图片卡只留间距，宽度由 .imgcard 自己定
    const shared = rule(":is(.col, .vrow) > .filecard,\n:is(.col, .vrow) > .media-audio,\n:is(.col, .vrow) > .media-video");
    expect(decl(shared, "width")).toBe("var(--card-w)");
    const imageOnly = rule(":is(.col, .vrow) > .imgcard");
    expect(decl(imageOnly, "width")).toBeUndefined();
    expect(decl(imageOnly, "margin")).toBe("var(--sp-4) 0 0");

    // 触屏 (hover: none) 下 .message-card-gesture 包裹同样不能把 .imgcard 拉成 --card-w
    const touchShared = rule(":is(.col, .vrow) > .message-card-gesture > :is(.media-audio, .media-video)");
    expect(decl(touchShared, "width")).toBe("var(--card-w)");
    const touchFile = rule(":is(.col, .vrow) > .message-card-gesture > .filecard");
    expect(decl(touchFile, "width")).toBe("fit-content");
    expect(decl(touchFile, "max-width")).toBe("var(--card-w)");
    expect(css).not.toMatch(/:is\(\.col, \.vrow\) > \.message-card-gesture > :is\([^)]*\.imgcard[^)]*\)/);
    const touchImageOnly = rule(":is(.col, .vrow) > .message-card-gesture > .imgcard");
    expect(decl(touchImageOnly, "width")).toBeUndefined();
    expect(decl(touchImageOnly, "margin")).toBe("var(--sp-4) 0 0");
  });

  it("用户消息里的单张照片 / 展开后的相册项也不超过容器宽、不硬裁", () => {
    const item = rule(".album-item");
    expect(decl(item, "width")).toBe("fit-content");
    expect(decl(item, "max-width")).toBe("min(220px, 100%)");
    // 桌面 >=768px 放宽上限到 260px，同样只设 max-width 不拉宽小图
    const desktopAlbum = /@media \(min-width: 768px\) \{(?:[^{}]|\{[^}]*\})*?\.album-item \{([^}]*)\}/.exec(css)?.[1];
    expect(desktopAlbum).toBeDefined();
    expect(decl(desktopAlbum!, "max-width")).toBe("min(260px, 100%)");
    expect(decl(desktopAlbum!, "width")).toBeUndefined();

    const img = rule(".album-item img");
    expect(decl(img, "height")).toBe("auto");
    expect(decl(img, "max-width")).toBe("100%");
    expect(decl(img, "object-fit")).toBe("contain");
    // 手机上原来另有一条「max-height: 300px」把竖图压扁裁掉，现在统一按比例
    expect(css).not.toMatch(/\.mmsgs \.album-item img\s*\{/);
  });

  it("生成图卡片最宽 380px，窄屏收进容器，图不裁切", () => {
    expect(decl(rule(".igen"), "width")).toBe("min(380px, 100%)");
    expect(decl(rule(".igen-img img"), "object-fit")).toBe("contain");
  });

  it("助手正文里渲染出来的图片不会撑破气泡", () => {
    // markdown 图片没有自己的类名，靠气泡里的通用规则收住
    const body = rule(":where(.b, .u) img");
    expect(decl(body, "max-width")).toBe("100%");
    expect(decl(body, "height")).toBe("auto");
  });
});

describe("点开预览保留原图尺寸、能放大", () => {
  const img = { w: 4000, h: 3000 };
  const area = { w: 1000, h: 800 };

  it("大图的宽高就是原图像素数，缩放交给 transform（不把图缩死）", () => {
    expect(imageStyle(img, { s: 1, x: 0, y: 0 })).toEqual({ width: 4000, height: 3000, transform: "translate(0px, 0px) scale(1)" });
    // 放大到 2 倍：仍是原图尺寸 × transform，放大的是原图不是缩略图
    expect(imageStyle(img, { s: 2, x: 12, y: -8 })).toEqual({ width: 4000, height: 3000, transform: "translate(12px, -8px) scale(2)" });
  });

  it("打开时整张铺进屏幕（允许放大），长图按宽度铺开", () => {
    const fit = fitScale(img, area);
    expect(fit).toBeCloseTo(968 / 4000);
    expect(fitScale({ w: 100, h: 50 }, area)).toBe(2);
    // 整页截图那种超长竖图：按宽度铺开从顶上往下看
    expect(fitScale({ w: 900, h: 9000 }, area)).toBe(1);
    // 手机窄屏：小图也铺得下，大图只能等比缩小
    expect(fitScale(img, { w: 390, h: 844 })).toBeCloseTo(358 / 4000);
  });

  it("放大后可以拖，边界不拖出空白", () => {
    // 放大 2 倍后图比屏幕大（8000×6000 对 1000×800）：拖过头就停在图边贴着屏幕边
    expect(clampView({ s: 2, x: -9000, y: -9000 }, img, area)).toEqual({ s: 2, x: 1000 - 8000, y: 800 - 6000 });
    // 还没拖到边就照原位走
    expect(clampView({ s: 2, x: -300, y: -200 }, img, area)).toEqual({ s: 2, x: -300, y: -200 });
    // 图比屏幕小时居中（4000×3000 缩到 0.2 是 800×600，屏幕 1000×800）
    expect(clampView({ s: 0.2, x: 700, y: -900 }, img, area)).toEqual({ s: 0.2, x: 100, y: 100 });
  });
});
