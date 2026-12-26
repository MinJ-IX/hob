import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../../shared/i18n.ts";
import "./i18n/en/index.ts";

afterEach(() => setLocale("zh-CN"));

/** 新界面上的字都要在 web/src/i18n/en 里有英文；t() 找不到词条时原样返回中文。 */
const files = ["./components/Apps.tsx", "./components/AppsSettings.tsx"];

describe("应用的中英文词条", () => {
  it("新组件里每一句 t() 都有英文", () => {
    setLocale("en");
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const match of source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) {
        const key = match[1]!;
        expect(t(key), `${file}: ${key}`).not.toBe(key);
      }
    }
  });

  it("应用操作失败的提示也有英文", () => {
    setLocale("en");
    for (const key of ["获取输出失败：{error}", "操作失败：{error}", "修改访问权限失败：{error}", "删除应用失败：{error}"]) {
      expect(t(key), key).not.toBe(key);
    }
  });
});
