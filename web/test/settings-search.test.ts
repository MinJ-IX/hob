import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import {
  filterSettings,
  firstMatchingSetting,
  isAssistantAdjustableSection,
  sectionGroups,
  settingsAskPrompt,
  settingsEscapeAction,
} from "../src/settings-nav.ts";
import { parseRoute, SETTINGS_SECTIONS } from "../src/route.ts";

afterEach(() => setLocale("zh-CN"));

describe("设置搜索", () => {
  it("按分区名匹配", () => {
    const groups = filterSettings(sectionGroups(), "通知");
    expect(groups.flatMap((group) => group.items.map((item) => item.id))).toEqual(["push"]);
  });

  it("按分区里各项的标题匹配", () => {
    expect(firstMatchingSetting(sectionGroups(), "向量模型")).toBe("knowledge");
    expect(firstMatchingSetting(sectionGroups(), "最大并行任务数")).toBe("work");
    expect(firstMatchingSetting(sectionGroups(), "推送服务联系邮箱")).toBe("push");
    expect(firstMatchingSetting(sectionGroups(), "头像")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "形象")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "画风")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "配色")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "界面样式")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "圆角")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "平铺")).toBe("appearance");
    expect(firstMatchingSetting(sectionGroups(), "kioku")).toBe("memory");
    expect(firstMatchingSetting(sectionGroups(), "设备授权")).toBe("memory");
    expect(firstMatchingSetting(sectionGroups(), "导入本地记忆")).toBe("memory");
    expect(firstMatchingSetting(sectionGroups(), "立即清理")).toBe("storage");
    expect(firstMatchingSetting(sectionGroups(), "任务工作目录")).toBe("storage");
    expect(firstMatchingSetting(sectionGroups(), "存储空间")).toBe("storage");
    expect(firstMatchingSetting(sectionGroups(), "备份")).toBe("storage");
    expect(firstMatchingSetting(sectionGroups(), "WebDAV")).toBe("storage");
    expect(parseRoute("#/settings/backup").section).toBe("storage");
    expect(parseRoute("#/settings/backup").settingsAnchor).toBe("backup");
    expect(parseRoute("#/settings/storage").section).toBe("storage");
    expect(parseRoute("#/settings/storage").settingsAnchor).toBe("storage");
  });

  it("多个匹配时给出第一个匹配的分区", () => {
    const groups = filterSettings(sectionGroups(), "思考");
    expect(groups.flatMap((group) => group.items.map((item) => item.id))).toContain("models");
    expect(firstMatchingSetting(sectionGroups(), "思考")).toBe("models");
  });

  it("没有匹配时为空", () => {
    expect(filterSettings(sectionGroups(), "完全不存在的设置")).toEqual([]);
    expect(firstMatchingSetting(sectionGroups(), "完全不存在的设置")).toBeNull();
  });

  it("按当前界面语言匹配中英文", () => {
    setLocale("en");
    const groups = sectionGroups();
    expect(filterSettings(groups, "embedding").flatMap((group) => group.items.map((item) => item.id))).toEqual(["knowledge"]);
    expect(firstMatchingSetting(groups, "stall timeout")).toBe("work");
    expect(firstMatchingSetting(groups, "通知")).toBeNull();
    expect(firstMatchingSetting(groups, "layout style")).toBe("appearance");
    expect(firstMatchingSetting(groups, "kioku")).toBe("memory");
    expect(firstMatchingSetting(groups, "device authorization")).toBe("memory");
  });

  it("Escape 先清空搜索，再退出子页，再回到列表，最后离开设置", () => {
    expect(settingsEscapeAction({ query: "模型", hasSub: true, narrow: true, section: "models" })).toBe("clear-search");
    expect(settingsEscapeAction({ query: "", hasSub: true, narrow: true, section: "models" })).toBe("close-sub");
    expect(settingsEscapeAction({ query: "", hasSub: false, narrow: true, section: "models" })).toBe("back-to-list");
    expect(settingsEscapeAction({ query: "", hasSub: false, narrow: false, section: "models" })).toBe("close-settings");
  });

  it("按分区可代调性与搜索词生成主助手预填引导语", () => {
    const adjustable = SETTINGS_SECTIONS.filter((id) => isAssistantAdjustableSection(id));
    expect(adjustable).toHaveLength(18);
    expect(adjustable).toContain("remote-access");
    expect(adjustable).toContain("webhooks");
    expect(isAssistantAdjustableSection("apps")).toBe(false);
    expect(isAssistantAdjustableSection("about")).toBe(false);
    expect(isAssistantAdjustableSection(null)).toBe(false);

    expect(settingsAskPrompt({ section: "search" })).toBe("帮我调整「联网搜索」里的设置：");
    expect(settingsAskPrompt({ section: "webhooks" })).toBe("帮我调整「Webhook」里的设置：");
    expect(settingsAskPrompt({ section: "apps" })).toBe("帮我调整 Hob 的设置：");
    expect(settingsAskPrompt({ section: "about" })).toBe("帮我调整 Hob 的设置：");
    expect(settingsAskPrompt({ section: null })).toBe("帮我调整 Hob 的设置：");
    expect(settingsAskPrompt({ section: "models", query: "  代理白名单  " })).toBe("帮我找一下和「代理白名单」相关的设置，并按我的需要调整：");
    expect(settingsAskPrompt({ section: "models", query: "   " })).toBe("帮我调整「模型」里的设置：");

    setLocale("en");
    expect(settingsAskPrompt({ section: "search" })).toBe("Help me adjust the settings in “Web search”: ");
    expect(settingsAskPrompt({ section: "about" })).toBe("Help me adjust Hob settings: ");
    expect(settingsAskPrompt({ query: "proxy bypass" })).toBe("Help me find settings related to “proxy bypass” and adjust them: ");
  });
});
