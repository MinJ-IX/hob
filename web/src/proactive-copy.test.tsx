import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../../shared/i18n.ts";
import "./i18n/en/index.ts";

afterEach(() => setLocale("zh-CN"));

describe("主动联系的界面词条", () => {
  it("设置页的后台功能和定时列表的跟进都有英文", () => {
    setLocale("en");
    expect(t("主动联系")).toBe("Proactive messages");
    expect(t("关闭{name}", { name: t("主动联系") })).toBe("Turn off Proactive messages");
    expect(t("开启{name}", { name: t("主动联系") })).toBe("Turn on Proactive messages");
    expect(t("后台功能")).toBe("Background features");
    expect(t("首页推荐")).toBe("Home suggestions");
    expect(t("话题自动起名")).toBe("Topic titles");
    expect(t("头像标志物")).toBe("Avatar emblems");
    expect(t("近 7 天 {cost}", { cost: "$0.12" })).toBe("Last 7 days $0.12");
    expect(t("巡查间隔")).toBe("Check in every");
    expect(t("30 分钟")).toBe("30 minutes");
    expect(t("1 小时")).toBe("1 hour");
    expect(t("2 小时")).toBe("2 hours");
    expect(t("4 小时")).toBe("4 hours");
    expect(t("每日主动联系上限")).toBe("At most per day");
    expect(t("不限")).toBe("No limit");
    expect(t("安静时段")).toBe("Quiet hours");
    expect(t("到")).toBe("to");
    expect(t("跟进")).toBe("Follow-up");
  });
});
