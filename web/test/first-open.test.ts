import { expect, it, vi } from "vitest";
import type { SettingsFile } from "../../shared/types.ts";

const { putSettings, boot } = vi.hoisted(() => ({ putSettings: vi.fn(), boot: {} as { settings: SettingsFile; me: object } }));
vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return {
    ...original,
    realApi: {
      ...original.realApi,
      me: async () => boot.me,
      bootstrap: async () => ({ assistants: [], jobs: [], routines: [], approvals: [], settings: boot.settings }),
      groups: async () => [],
      projects: async () => [],
      visibility: async () => undefined,
      events: () => () => undefined,
      putSettings,
    },
  };
});
vi.mock("../src/theme.ts", () => ({ resolveTheme: () => ({ dark: false }), updateStatusColor: () => undefined, updateManifest: () => undefined, isNarrow: () => false }));

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
it.each([
  ["注册的账号：语言、浏览器的时区、注册时填的名字一起存下", { id: "u1", name: "示例", email: "demo@example.test" }, 3, { timezone, aboutYou: { name: "示例" } }],
  ["自己新装的：没有名字，时区跟着浏览器", { id: "owner" }, 1, { timezone }],
  ["早先装的、存过设置：选过的时区不动", { id: "owner" }, 7, {}],
])("第一次打开。%s", async (_, me, revision, saved) => {
  vi.resetModules();
  putSettings.mockReset();
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => undefined, documentElement: { classList: { toggle: () => undefined }, style: {} } });
  const store = await import("../src/store.ts");
  const { settings } = store.getState().settings;
  boot.me = me;
  boot.settings = { revision, settings: { ...settings, general: { ...settings.general, locale: undefined } } };
  putSettings.mockImplementation(async () => (boot.settings = { revision: revision + 1, settings: { ...settings, general: { ...settings.general, locale: "zh-CN" } } }));
  await store.start();
  await vi.waitFor(() => expect(putSettings).toHaveBeenCalled());
  expect(putSettings.mock.calls).toEqual([[revision, { general: { locale: expect.any(String), ...saved } }]]);
});
