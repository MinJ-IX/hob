// 配对链接、登录码 → 二维码图。
import { renderSVG } from "uqr";

export const qrSvg = (content: string): string => renderSVG(content, { ecc: "M", border: 2 });
