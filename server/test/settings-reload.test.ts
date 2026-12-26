import { describe, expect, it, vi } from "vitest";
import type { SettingsPatch } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { applySettingsPatch } from "../src/settings-areas.ts";
import { makeHob } from "./helpers.ts";
import { fileOf, writeFileSync } from "./stored-files.ts";

// collectFacts 是 homeMaterial 的第一步。监视实际调用边界，避免同模块导出 spy
// 拦不到内部 homeMaterial 调用而产生假通过；allItems 同时覆盖后续会话扫描。
describe("设置只重载受影响的模块", () => {
  it("超过 500 条的会话开启首页推荐，普通 HTTP 保存不扫描材料且在 100ms 内返回", async () => {
    const hob = makeHob({ port: 31503 }, { followUpSuggestions: true, models: [{ id: "faux-1" }, { id: "faux-2" }] });
    try {
      const timestamp = new Date().toISOString();
      writeFileSync(fileOf(hob.runtime.store.routerLog("hob")), [
        JSON.stringify({ type: "session", version: 3, id: "settings-test", timestamp, cwd: hob.home }),
        ...Array.from({ length: 550 }, (_, i) => JSON.stringify({
          type: "custom", customType: "hob.user", id: `m${i}`, parentId: i ? `m${i - 1}` : null, timestamp,
          data: { text: `整理植物观察记录 ${i}` },
        })),
      ].join("\n") + "\n");
      expect(hob.runtime.router.allItems("hob")).toHaveLength(550);
      await hob.runtime.models.get();
      const material = vi.spyOn(hob.runtime.proactive, "collectFacts");
      const items = vi.spyOn(hob.runtime.router, "allItems");
      const reload = vi.spyOn(hob.runtime.homeSuggestions, "reload");
      const routines = vi.spyOn(hob.runtime.routines, "reload");
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const patches: SettingsPatch[] = [
        { general: { theme: "dark" } },
        { general: { proactive: { intervalMinutes: 120 } } },
        { general: { background: { topicName: false } } },
        { models: { roster: [{ ref: "hob-faux/faux-1", note: "" }, { ref: "hob-faux/faux-2", note: "" }], work: { ref: "hob-faux/faux-2", thinking: "off" } } },
      ];
      for (const patch of patches) {
        const started = performance.now();
        const response = await app.request("/api/settings", {
          method: "PUT", headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ revision: hob.runtime.settings.get().revision, patch }),
        });
        expect(response.status).toBe(200);
        expect(performance.now() - started).toBeLessThan(100);
      }
      expect(hob.runtime.settings.settings.general.proactive).toMatchObject({ enabled: true, intervalMinutes: 120, dailyLimit: 3 });
      expect(reload).not.toHaveBeenCalled();
      expect(material).not.toHaveBeenCalled();
      expect(items).not.toHaveBeenCalled();
      expect(routines).not.toHaveBeenCalled();
    } finally { hob.close(); }
  });

  it("开关和时区实际变化才重载；关闭不扫描，开启及改时区重算；相同值、失败不触发", async () => {
    const hob = makeHob({ port: 31503 }, { followUpSuggestions: true });
    try {
      const ctx = { runtime: hob.runtime, home: hob.home, releaseSessions: vi.fn() };
      const save = (patch: SettingsPatch) => applySettingsPatch(ctx, hob.runtime.settings.get().revision, patch);
      const material = vi.spyOn(hob.runtime.proactive, "collectFacts");
      const reload = vi.spyOn(hob.runtime.homeSuggestions, "reload");
      const routines = vi.spyOn(hob.runtime.routines, "reload");
      const clear = vi.spyOn(hob.runtime.router, "clearAllSuggestions");
      const pump = vi.spyOn(hob.runtime.jobs, "pump");
      const plugins = vi.spyOn(hob.runtime.plugins, "reload");
      await save({ general: { background: { homeSuggestions: true } } });
      expect(reload).not.toHaveBeenCalled();
      await save({ general: { background: { homeSuggestions: false, followUp: false } } });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(material).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledTimes(1);
      await save({ general: { background: { homeSuggestions: false, followUp: false } } });
      expect(clear).toHaveBeenCalledTimes(1);
      await save({ general: { background: { homeSuggestions: true } } });
      expect(reload).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(material).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(hob.runtime.homeSuggestions.running).toBe(false));
      await save({ general: { timezone: "UTC" } });
      expect(reload).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => expect(material).toHaveBeenCalledTimes(2));
      expect(routines).toHaveBeenCalledTimes(1);
      await save({ general: { timezone: "UTC", proxy: hob.runtime.settings.settings.general.proxy, noProxy: hob.runtime.settings.settings.general.noProxy } });
      await save({ models: { work: hob.runtime.settings.settings.models.work } });
      expect(ctx.releaseSessions).not.toHaveBeenCalled();
      expect(plugins).not.toHaveBeenCalled();
      expect(pump).not.toHaveBeenCalled();
      await save({ work: { maxJobs: hob.runtime.settings.settings.work.maxJobs === 1 ? 2 : 1 } });
      expect(pump).toHaveBeenCalledTimes(1);
      await expect(applySettingsPatch(ctx, -1, { general: { timezone: "Europe/Paris" } })).rejects.toMatchObject({ status: 409 });
      await expect(save({ general: { timezone: "invalid" } })).rejects.toThrow();
      expect(reload).toHaveBeenCalledTimes(3);
    } finally { hob.close(); }
  });

  it("主助手的设置工具也走依赖判断", async () => {
    const hob = makeHob({ port: 31503 }, { followUpSuggestions: true });
    try {
      const reload = vi.spyOn(hob.runtime.homeSuggestions, "reload");
      const material = vi.spyOn(hob.runtime.proactive, "collectFacts");
      const update = buildRouterTools(hob.runtime, "hob").find(tool => tool.name === "update_settings")!;
      const result = await update.execute("settings-test", { area: "appearance", changes: { theme: "dark" } });
      expect(result.isError).not.toBe(true);
      expect(hob.runtime.settings.settings.general.theme).toBe("dark");
      expect(reload).not.toHaveBeenCalled();
      expect(material).not.toHaveBeenCalled();
    } finally { hob.close(); }
  });
});
