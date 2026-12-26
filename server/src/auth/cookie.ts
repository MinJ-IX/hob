// 一个用户自己的登录凭证：带签名的随机串，浏览器放在 Cookie 里，App 放在 Authorization 头里。
// 多用户时网关认出是谁以后，也用它把请求交给那个人的服务（见 gateway.ts）。
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE = "hob";

type Secret = { cookieSecret: string };

function signature(secret: string, token: string): string {
  return createHmac("sha256", secret).update(token).digest("hex");
}

export function issueCookie(config: Secret): string {
  const token = randomBytes(24).toString("hex");
  return `${token}.${signature(config.cookieSecret, token)}`;
}

export function validCookie(config: Secret, value: string | undefined): boolean {
  if (!value) return false;
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return false;
  const given = Buffer.from(value.slice(dot + 1), "utf8");
  const expected = Buffer.from(signature(config.cookieSecret, value.slice(0, dot)), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** 请求头里带的凭证：有 Cookie 用 Cookie，没有再看 Authorization: Bearer。 */
export function sessionToken(cookie: string | null | undefined, authorization: string | null | undefined): string | undefined {
  for (const part of (cookie ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${COOKIE}=`)) return trimmed.slice(COOKIE.length + 1);
  }
  return /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "")?.[1];
}
