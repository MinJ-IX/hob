import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import { filterSettings, firstMatchingSetting, sectionGroups } from "../src/settings-nav.ts";

afterEach(() => setLocale("zh-CN"));

/** 新界面上的字都要在 web/src/i18n/en 里有英文；t() 找不到词条时原样返回中文。 */
const files = ["../src/components/WebhooksSettings.tsx"];

describe("Webhook 分栏的中英文词条", () => {
  it("组件里每一句 t() 都有英文", () => {
    setLocale("en");
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const match of source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) {
        // 源码里的 \n 在字符串里是换行
        const key = match[1]!.replace(/\\n/g, "\n");
        expect(t(key), `${file}: ${key}`).not.toBe(key);
      }
    }
    // 带占位符的那几句单独确认（正则只抓到了原文，值里的 {n} 也要在）
    expect(t("{n} 次投递", { n: 2 })).toBe("2 deliveries");
    expect(t("删除「{name}」？发送方将立即收到 404。", { name: "手机脚本结束" })).toContain("手机脚本结束");
  });

  it("设置里搜 webhook 能找到这一栏", () => {
    expect(firstMatchingSetting(sectionGroups(), "webhook")).toBe("webhooks");
    expect(firstMatchingSetting(sectionGroups(), "入站")).toBe("webhooks");
    expect(filterSettings(sectionGroups(), "签名").some((group) => group.items.some((item) => item.id === "webhooks"))).toBe(true);
  });
});
