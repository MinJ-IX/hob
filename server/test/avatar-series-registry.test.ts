import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, getAvatarSeries, isAvatarSeriesId, type AvatarSeries, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import type { AvatarGenView, PluginView } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function pluginHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hob-series-"));
  homes.push(home);
  return home;
}

/** 在数据目录里装一个只带头像系列的插件（不走安装接口）。manifest 里给了 extensions 就用它的。 */
function installSeriesPlugin(home: string, pluginId: string, series: Record<string, unknown>, files: Record<string, Buffer> = {}, manifest: Record<string, unknown> = {}): void {
  const dir = join(home, "plugins", pluginId);
  mkdirSync(join(dir, "avatars", String(series.id)), { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name: pluginId, version: "1.0.0", ...manifest, extensions: (manifest.extensions as Record<string, unknown> | undefined) ?? { "com.hob.plugins": { avatarSeries: [{ path: `avatars/${series.id}/series.json` }] } } }));
  writeFileSync(join(dir, "avatars", String(series.id), "series.json"), JSON.stringify(series));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const pluginsJson = join(home, "system", "plugins.json");
  const doc = existsSync(pluginsJson) ? (JSON.parse(readFileSync(pluginsJson, "utf8")) as { plugins: { id: string }[] }) : { plugins: [] };
  if (!doc.plugins.some((plugin) => plugin.id === pluginId)) doc.plugins.push({ id: pluginId, version: "1.0.0", source: "custom", enabled: true, tools: {}, config: {} } as { id: string });
  mkdirSync(join(pluginsJson, ".."), { recursive: true });
  writeFileSync(pluginsJson, JSON.stringify(doc));
}

/** 两只像素动物组成的小系列（过得了校验）。 */
function smallPixelSeries(id: string, name: string): PixelAvatarSeries {
  const { size, ink, colorSlots } = ANIMALS_PIXEL_SERIES;
  const pick = (characterId: string) => ANIMALS_PIXEL_SERIES.characters.find((c) => c.id === characterId)!;
  return { id, name, kind: "pixel", size, ink, hob: "lion", supportsProps: false, colorSlots, characters: [pick("lion"), pick("cat")], generation: { ...ANIMALS_PIXEL_SERIES.generation!, refs: ["lion"] } };
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

function writeUserSeries(home: string, id: string, series: Record<string, unknown>): void {
  mkdirSync(join(home, "avatars", id), { recursive: true });
  writeFileSync(join(home, "avatars", id, "series.json"), JSON.stringify(series));
}

describe("头像系列登记表：自带的 + 自己设计的 + 插件装的", () => {
  it("三种来源都能列出；自己设计的 id 用 user- 前缀，插件的用 <插件 id>/<系列 id>；isAvatarSeriesId 和 getAvatarSeries 都认得", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const user = smallPixelSeries("user-k3x9q2", "小怪兽");
      (user as unknown as Record<string, unknown>).origin = { source: "user" };
      (user as unknown as Record<string, unknown>).design = { status: "ready", description: "圆滚滚的小怪兽", refs: [], createdAt: new Date().toISOString() };
      writeUserSeries(hob.home, user.id, user);
      const pluginSeries = { ...ANIMALS_FLAT_SERIES, id: "robots", name: "机器人", characters: ANIMALS_FLAT_SERIES.characters.map((character) => ({ ...character, src: `/avatars/robots/${character.id}.webp` })) };
      installSeriesPlugin(hob.home, "robot-pack", pluginSeries, { "avatars/robots/lion.webp": Buffer.from("RIFF-webp") });
      hob.runtime.avatarSeries.refresh();
      expect(isAvatarSeriesId("user-k3x9q2")).toBe(true);
      expect(isAvatarSeriesId("robot-pack/robots")).toBe(true);
      expect(isAvatarSeriesId("nope")).toBe(false);
      expect(getAvatarSeries("user-k3x9q2").name).toBe("小怪兽");
      expect(getAvatarSeries("robot-pack/robots").characters).toHaveLength(16);
      // 插件图片系列的 src 换成了接口路径，页面读得到图
      const plugin = getAvatarSeries("robot-pack/robots");
      expect(plugin.origin).toEqual({ source: "plugin", pluginId: "robot-pack", pluginName: "robot-pack" });
      expect(plugin.characters[0]).toMatchObject({ id: "lion", src: "/api/plugins/robot-pack/avatars/robots/lion.webp" });
      const image = await app.request("/api/plugins/robot-pack/avatars/robots/lion.webp", { headers: { cookie } });
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/webp");
      // 越界的文件不给
      expect((await app.request("/api/plugins/robot-pack/avatars/../plugin.json", { headers: { cookie } })).status).toBe(404);
      expect((await app.request("/api/plugins/robot-pack/avatars/robots/../x.webp", { headers: { cookie } })).status).toBe(404);
      // 视图里带着登记表：bootstrap 和 GET /api/avatar-gen
      const view = (await (await app.request("/api/avatar-gen", { headers: { cookie } })).json()) as AvatarGenView;
      expect(view.series.map((series) => series.id).sort()).toEqual(["robot-pack/robots", "user-k3x9q2"]);
      expect(view.seriesErrors).toEqual([]);
      const bootstrap = (await (await app.request("/api/bootstrap", { headers: { cookie } })).json()) as { avatars: AvatarGenView };
      expect(bootstrap.avatars.series).toHaveLength(2);
      // 插件详情里列出它的系列
      const plugins = (await (await app.request("/api/plugins", { headers: { cookie } })).json()) as { plugins: PluginView[] };
      expect(plugins.plugins.find((p) => p.plugin.id === "robot-pack")?.avatarSeries).toEqual([{ id: "robot-pack/robots", name: "机器人", errors: [] }]);
      // 设置里可以选它
      const settings = hob.runtime.settings;
      expect(settings.patch(settings.get().revision, { general: { avatarSeries: "robot-pack/robots" } })?.settings.general.avatarSeries).toBe("robot-pack/robots");
      expect(() => settings.patch(settings.get().revision, { general: { avatarSeries: "nope" as never } })).toThrow("头像系列无效");
    } finally {
      hob.close();
    }
  });

  it("不合格的不进列表，原因说清哪里不对：自己设计的在系列列表里，插件的在插件详情里", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      writeUserSeries(hob.home, "user-bad001", { ...smallPixelSeries("user-bad001", "坏系列"), characters: [{ id: "x", name: "", keywords: "a", defaultColor: "slate", art: ["..."], pal: {} }] });
      installSeriesPlugin(hob.home, "broken-pack", { ...ANIMALS_FLAT_SERIES, id: "bad", name: "坏的", characters: [{ id: "lion", name: "狮子", keywords: [], src: "C:/secret.jpg" }] });
      installSeriesPlugin(hob.home, "declared-pack", { ...ANIMALS_FLAT_SERIES, id: "declared", name: "声明格式不对" }, {}, { extensions: { "com.hob.plugins": { avatarSeries: [{ path: "../outside.json" }] } } });
      hob.runtime.avatarSeries.refresh();
      expect(isAvatarSeriesId("user-bad001")).toBe(false);
      expect(isAvatarSeriesId("broken-pack/bad")).toBe(false);
      const view = (await (await app.request("/api/avatar-gen", { headers: { cookie } })).json()) as AvatarGenView;
      expect(view.series).toEqual([]);
      const byId = Object.fromEntries(view.seriesErrors.map((error) => [error.id, error]));
      expect(byId["user-bad001"].errors.join("；")).toContain("characters");
      expect(byId["broken-pack/bad"].errors.join("；")).toContain("src");
      expect(byId["broken-pack/bad"].name).toBe("坏的");
      expect(byId["declared-pack"].errors[0]).toContain("avatarSeries 的 path 必须是插件内的相对路径");
      const plugins = (await (await app.request("/api/plugins", { headers: { cookie } })).json()) as { plugins: PluginView[] };
      expect(plugins.plugins.find((p) => p.plugin.id === "broken-pack")?.avatarSeries).toEqual([{ id: "broken-pack/bad", name: "坏的", errors: byId["broken-pack/bad"].errors }]);
      expect(plugins.plugins.find((p) => p.plugin.id === "declared-pack")?.avatarSeries?.[0]?.errors[0]).toContain("相对路径");
    } finally {
      hob.close();
    }
  });

  it("插件里的图没带 face：跳过那一张，登记表的错误里写明是哪张", () => {
    const hob = makeHob();
    try {
      const base = smallPixelSeries("half", "半套");
      const faceless = { ...base.characters.find((character) => character.id === "cat")!, face: undefined };
      installSeriesPlugin(hob.home, "half-pack", { ...base, characters: [base.characters[0]!, faceless] });
      hob.runtime.avatarSeries.refresh();
      const series = hob.runtime.avatarSeries.list().find((entry) => entry.id === "half-pack/half");
      // 系列本身还在，少了没带 face 的那一张
      expect(series?.characters.map((character) => character.id)).toEqual(["lion"]);
      const error = hob.runtime.avatarSeries.errorsList().find((entry) => entry.id === "half-pack/half");
      expect(error?.errors.join("；")).toContain("猫");
      expect(error?.errors.join("；")).toContain("缺 face");
    } finally {
      hob.close();
    }
  });

  it("还在设计中的自己设计的系列一个角色都没有也登记（不然样图没地方生成）；有了角色就要过校验", () => {
    const hob = makeHob();
    try {
      const base = smallPixelSeries("user-draft1", "草稿");
      writeUserSeries(hob.home, base.id, { ...base, hob: "", characters: [], origin: { source: "user" }, design: { status: "draft", description: "x", refs: [], createdAt: new Date().toISOString() } });
      hob.runtime.avatarSeries.refresh();
      expect(isAvatarSeriesId("user-draft1")).toBe(true);
      expect(getAvatarSeries("user-draft1").characters).toEqual([]);
      // 定基准时第一张图画出来了，主助手的图还没定（hob 空着）：照样登记，系列不能消失
      writeUserSeries(hob.home, base.id, { ...base, hob: "", origin: { source: "user" }, design: { status: "draft", step: "base", description: "x", refs: [], createdAt: new Date().toISOString() } });
      hob.runtime.avatarSeries.refresh();
      expect(isAvatarSeriesId("user-draft1")).toBe(true);
      expect(hob.runtime.avatarSeries.errorsList()).toEqual([]);
      // 设计完了（ready）但没有角色：不合格，不进列表
      writeUserSeries(hob.home, base.id, { ...base, hob: "", characters: [], origin: { source: "user" }, design: { status: "ready", description: "x", refs: [], createdAt: new Date().toISOString() } });
      hob.runtime.avatarSeries.refresh();
      expect(isAvatarSeriesId("user-draft1")).toBe(false);
      expect(hob.runtime.avatarSeries.errorsList()[0]?.id).toBe("user-draft1");
    } finally {
      hob.close();
    }
  });

  it("当前用的系列被删掉：退回火苗，视图里带一句原因；重启时设置里留着旧 id 也一样退回", async () => {
    const home = pluginHome();
    const hob = makeHob();
    try {
      writeUserSeries(hob.home, "user-gone01", { ...smallPixelSeries("user-gone01", "要走掉的"), origin: { source: "user" }, design: { status: "ready", description: "", refs: [], createdAt: "" } });
      hob.runtime.avatarSeries.refresh();
      const settings = hob.runtime.settings;
      settings.patch(settings.get().revision, { general: { avatarSeries: "user-gone01" } });
      expect(settings.get().settings.general.avatarSeries).toBe("user-gone01");
      hob.runtime.avatarSeries.removeUser("user-gone01", settings);
      expect(settings.get().settings.general.avatarSeries).toBe("flame");
      expect(existsSync(join(hob.home, "avatars", "user-gone01"))).toBe(false);
      expect(hob.runtime.avatarSeries.view().notice).toContain("「要走掉的」已不存在");
      expect(hob.runtime.avatarSeries.view().notice).toContain("恢复为火苗");
      hob.runtime.avatarSeries.clearNotice();
      expect(hob.runtime.avatarSeries.view().notice).toBeUndefined();
      expect(() => hob.runtime.avatarSeries.removeUser("flame")).toThrow("只能删除自己设计的系列");

      // 设置文件里留着一个已经不存在的 id（上次关机前系列被删了）：读设置时原样留着，登记表看了以后退回火苗
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(join(home, "system", "settings.json"), JSON.stringify({ revision: 3, settings: { ...defaultSettings("UTC"), general: { ...defaultSettings("UTC").general, avatarSeries: "user-gone02" } } }));
      const stale = new SettingsStore(home);
      expect(stale.get().settings.general.avatarSeries).toBe("user-gone02");
      const { AvatarSeriesRegistry } = await import("../src/avatar-series-registry.ts");
      const { AvatarStore } = await import("../src/avatars.ts");
      const registry = new AvatarSeriesRegistry(home, new AvatarStore(home));
      registry.refresh();
      registry.ensureCurrent(stale);
      expect(stale.get().settings.general.avatarSeries).toBe("flame");
      expect(registry.view().notice).toContain("user-gone02");
    } finally {
      hob.close();
    }
  });

  it("卸载插件：它声明的系列消失，系列名下生成的角色目录一起删，当前在用的退回火苗", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      installSeriesPlugin(hob.home, "robot-pack", smallPixelSeries("robots", "机器人"), {}, { displayName: "机器人头像包" });
      hob.runtime.avatarSeries.refresh();
      expect(getAvatarSeries("robot-pack/robots").origin?.pluginName).toBe("机器人头像包");
      // 这个系列名下生成过一个角色（目录名用 __）
      mkdirSync(join(hob.home, "avatars", "robot-pack__robots"), { recursive: true });
      writeFileSync(join(hob.home, "avatars", "robot-pack__robots", "gen-abc123.json"), "{}");
      const settings = hob.runtime.settings;
      settings.patch(settings.get().revision, { general: { avatarSeries: "robot-pack/robots" } });
      const removed = await app.request("/api/plugins/robot-pack", { method: "DELETE", headers: { cookie } });
      expect(removed.status).toBe(200);
      expect(existsSync(join(hob.home, "plugins", "robot-pack"))).toBe(false);
      expect(existsSync(join(hob.home, "avatars", "robot-pack__robots"))).toBe(false);
      expect(isAvatarSeriesId("robot-pack/robots")).toBe(false);
      expect(settings.get().settings.general.avatarSeries).toBe("flame");
      expect(hob.runtime.avatarSeries.view().notice).toContain("机器人");
    } finally {
      hob.close();
    }
  });

  it("登记表变了推 avatar-gen 事件（换整份 series）", () => {
    const hob: TestHob = makeHob();
    try {
      const events: string[] = [];
      hob.runtime.bus.subscribe((event) => { if (event.type === "avatar-gen" && event.series) events.push(event.series.map((series: AvatarSeries) => series.id).join(",")); });
      writeUserSeries(hob.home, "user-evt001", { ...smallPixelSeries("user-evt001", "事件"), origin: { source: "user" }, design: { status: "ready", description: "", refs: [], createdAt: "" } });
      hob.runtime.avatarSeries.refresh();
      expect(events).toEqual(["user-evt001"]);
    } finally {
      hob.close();
    }
  });
});
