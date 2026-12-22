import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REQUIRED_DESKTOP_VERSION } from "../../shared/desktop-version.ts";
import { needsDesktopUpdate } from "../src/desktop-version.ts";
import { makeHob } from "./helpers.ts";

const desktopPackage = JSON.parse(
  readFileSync(new URL("../../desktop/desktopd/package.json", import.meta.url), "utf8"),
) as { version?: unknown };

describe("云桌面版本", () => {
  it("共享的需要版本与 desktopd package.json 同步", () => {
    expect(desktopPackage.version).toBe(REQUIRED_DESKTOP_VERSION);
  });

  it("低版本、缺失版本和无法解析的版本需要更新", () => {
    expect(needsDesktopUpdate("1.29.9")).toBe(true);
    expect(needsDesktopUpdate(undefined)).toBe(true);
    expect(needsDesktopUpdate("legacy")).toBe(true);
    expect(needsDesktopUpdate("1.33.0-test")).toBe(true);
  });

  it("当前版本或更高版本不需要更新", () => {
    expect(needsDesktopUpdate("1.33.0")).toBe(false);
    expect(needsDesktopUpdate("1.34.0")).toBe(false);
  });

  it("健康检查会记住版本和更新状态，断线后清空", () => {
    const hob = makeHob();
    try {
      hob.runtime.desktopScreens.updateHealth({ version: "1.29.0" });
      expect(hob.runtime.desktopScreens.desktopVersionState()).toEqual({ version: "1.29.0", needsUpdate: true });
      hob.runtime.desktopScreens.updateHealth({});
      expect(hob.runtime.desktopScreens.desktopVersionState()).toEqual({ needsUpdate: true });
      hob.runtime.desktopScreens.resetHealth();
      expect(hob.runtime.desktopScreens.desktopVersionState()).toEqual({});
    } finally {
      hob.close();
    }
  });
});
