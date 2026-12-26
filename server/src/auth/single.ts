// 单机的登录：一个密码。接口形状和多用户的一致（见 routes.ts），App 和网页不用分两套写。
import type { Hono } from "hono";
import { setCookie } from "hono/cookie";
import type { AppSession, AuthInfo, Device, Me } from "../../../shared/accounts.ts";
import { t } from "../../../shared/i18n.ts";
import { setPassword } from "../config.ts";
import { verifyPassword } from "../password.ts";
import type { HobRuntime } from "../runtime.ts";
import { AttemptLimit, clientAddress, smallBody } from "./attempt-limit.ts";
import { COOKIE, issueCookie } from "./cookie.ts";

const THIRTY_DAYS = 30 * 24 * 3600;
const OWNER: Me = { id: "owner", name: "", role: "owner", can: { hostSettings: true } };

/** 不用登录就能调的几条。 */
export const isOpenSingleAuthPath = (path: string): boolean => ["/api/login", "/api/auth/info", "/api/auth/app/password"].includes(path);

export function singleAuthRoutes(app: Hono, runtime: HobRuntime, home: string): void {
  const limit = new AttemptLimit({ max: 10, windowMs: 10 * 60_000 });
  const setSession = (c: Parameters<typeof setCookie>[0], value: string) =>
    setCookie(c, COOKIE, value, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: value ? THIRTY_DAYS : 0 });

  /** 密码对不对；错太多次就先等着，对的也不收。 */
  const refuse = (c: Parameters<typeof setCookie>[0], password: unknown, wrong: { status: 401 | 403; error: string }): Response | undefined => {
    const from = clientAddress(c.req.raw.headers, (c.env as { incoming?: { socket: { remoteAddress?: string } } } | undefined)?.incoming?.socket.remoteAddress);
    const retryAfter = limit.wait(from);
    if (retryAfter) return c.json({ error: t("操作过于频繁，请在 {seconds} 秒后重试。", { seconds: retryAfter }), code: "auth.rate_limited", retryAfter }, 429);
    if (verifyPassword(runtime.config.passwordHash, typeof password === "string" ? password : "")) { limit.clear(from); return undefined; }
    limit.miss(from);
    return c.json({ error: wrong.error, code: "auth.wrong_password" }, wrong.status);
  };

  app.get("/api/auth/info", (c) => c.json({
    mode: "single", serverVersion: runtime.update.currentVersion, password: true, signUp: "closed", canResetPassword: false, providers: [],
  } satisfies AuthInfo));

  for (const path of ["/api/login", "/api/auth/app/password"]) app.use(path, smallBody);

  app.post("/api/login", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { password?: string };
    const refused = refuse(c, body.password, { status: 401, error: t("密码不正确") });
    if (refused) return refused;
    setSession(c, issueCookie(runtime.config));
    return c.json({ ok: true });
  });

  app.post("/api/auth/app/password", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { password?: string; device?: Device };
    return refuse(c, body.password, { status: 401, error: t("密码不正确") })
      ?? c.json({ token: issueCookie(runtime.config), user: OWNER } satisfies AppSession, 200, { "cache-control": "no-store" });
  });

  app.post("/api/auth/web-session", (c) => c.json({
    name: COOKIE, value: issueCookie(runtime.config), path: "/", secure: false, expiresAt: new Date(Date.now() + THIRTY_DAYS * 1000).toISOString(),
  }, 200, { "cache-control": "no-store" }));

  app.post("/api/logout", (c) => { setSession(c, ""); return c.json({ ok: true }); });

  app.get("/api/me", (c) => c.json({ ok: true, ...OWNER }));

  app.post("/api/password", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { old?: string; new?: string };
    const refused = refuse(c, body.old, { status: 403, error: t("旧密码不正确") });
    if (refused) return refused;
    const next = (body.new ?? "").trim();
    if (next.length < 4) return c.json({ error: t("新密码至少 4 位"), code: "auth.weak_password" }, 400);
    // 签名密钥跟着换：别的设备都要重新登录，这一台给新的
    runtime.config = setPassword(home, runtime.config, next);
    const token = issueCookie(runtime.config);
    setSession(c, token);
    return c.json({ ok: true, token });
  });
}
