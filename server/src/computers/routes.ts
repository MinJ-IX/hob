// 接入电脑的接口：设置页用的那几个，和要接入的电脑拿配对码来换令牌的那一个。
import type { Context, Hono } from "hono";
import { t } from "../../../shared/i18n.ts";
import { forwardedPrefix, requestOrigin } from "../apps.ts";
import { AttemptLimit } from "../auth/attempt-limit.ts";
import { pickHobAddress } from "../hob-address.ts";
import type { HobRuntime } from "../runtime.ts";
import { userError } from "../user-facing.ts";
import { adoptFolders, missingFolders } from "./adopt.ts";

export const COMPUTER_PAIR_PATH = "/api/computers/pair";
export const COMPUTER_LINK_PATH = "/api/computers/link";

export function registerComputerRoutes(app: Hono, runtime: HobRuntime): void {
  const { computers } = runtime;
  const failed = (c: Context, error: unknown) => c.json({ error: userError(error instanceof Error ? error.message : String(error)) }, 400);
  const missing = (c: Context) => c.json({ error: t("没有这台电脑。") }, 404);
  const body = async (c: Context) => (await c.req.json().catch(() => null) ?? {}) as Record<string, unknown>;

  app.get("/api/computers", (c) => c.json({ computers: computers.list(), missingFolders: missingFolders(runtime) }));
  app.post("/api/computers/pairings", async (c) => {
    try {
      const data = await body(c);
      if (data.address !== undefined && typeof data.address !== "string") {
        return c.json({ error: t("地址格式无效。") }, 400);
      }
      const origin = requestOrigin(c.req.raw);
      const prefix = forwardedPrefix(c.req.header("x-forwarded-prefix"));
      const current = origin ? `${origin.origin}${prefix}` : undefined;
      const { address, addresses } = pickHobAddress(runtime, current, data.address);
      return c.json(computers.startPairing(address, { addresses }), 201);
    }
    catch (error) { return failed(c, error); }
  });
  app.patch("/api/computers/:id", async (c) => {
    try {
      const view = computers.update(c.req.param("id"), await body(c));
      return view ? c.json(view) : missing(c);
    } catch (error) { return failed(c, error); }
  });
  app.post("/api/computers/:id/folders", async (c) => {
    const id = c.req.param("id");
    if (!computers.list().some((item) => item.id === id)) return missing(c);
    try { return c.json(await adoptFolders(runtime, id)); } catch (error) { return failed(c, error); }
  });
  app.delete("/api/computers/:id", (c) => (computers.remove(c.req.param("id")) ? c.json({ ok: true }) : missing(c)));

  // 不看登录：拿一次性的配对码换这台电脑自己的令牌。码有 31^8 种、十分钟作废，限次数只是不让人一直试。
  const limit = new AttemptLimit({ max: 20, windowMs: 60_000 });
  app.post(COMPUTER_PAIR_PATH, async (c) => {
    if (limit.wait("pair")) return c.json({ error: t("尝试次数过多，请一分钟后再试。") }, 429);
    const paired = computers.pair(await body(c));
    if (paired) return c.json(paired, 201);
    limit.miss("pair");
    return c.json({ error: t("配对码无效或已过期，请在 Hob 的「设置 → 电脑」中重新获取。") }, 401);
  });
}
