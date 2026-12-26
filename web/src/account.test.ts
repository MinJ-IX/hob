import { beforeEach, expect, it, vi } from "vitest";
import type { Me } from "../../shared/accounts.ts";
import type { DesktopView } from "../../shared/types.ts";
import { deviceLabel, forgetPreviousUser, readAuthEntry } from "./account.ts";
import { sectionGroups } from "./settings-nav.ts";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } });
});

it("网址里带进来的：重设链接、从 App 来的登录、第三方登录没成", () => {
  expect(readAuthEntry("")).toEqual({ app: false, failed: false });
  expect(readAuthEntry("?reset=abc")).toMatchObject({ reset: "abc" });
  expect(readAuthEntry("?app-login=1&provider=apple")).toEqual({ app: true, failed: false, provider: "apple" });
  expect(readAuthEntry("?auth-error=1").failed).toBe("failed");
  expect(readAuthEntry("?auth-error=1&app-login=1&error=SIGN_UP_CLOSED")).toEqual({ app: true, failed: "SIGN_UP_CLOSED" });
});

it("同一个浏览器换了人登录：上一个人的界面状态清掉，主题和语言留着", () => {
  localStorage.setItem("hob.ui", "{}");
  localStorage.setItem("hob.theme", "dark");
  // 升级前就在用的人：没记过是谁，不清
  expect(forgetPreviousUser("owner")).toBe(false);
  expect(localStorage.getItem("hob.ui")).toBe("{}");
  expect(forgetPreviousUser("owner")).toBe(false);
  expect(forgetPreviousUser("uabc")).toBe(true);
  expect(localStorage.getItem("hob.ui")).toBeNull();
  expect(localStorage.getItem("hob.theme")).toBe("dark");
});

it("设备名认得出浏览器和系统", () => {
  const web = (name: string) => deviceLabel({ kind: "web", name });
  expect(web("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36")).toBe("Chrome · macOS");
  expect(web("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe("Edge · Windows");
  expect(web("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1")).toBe("Safari · iOS");
  expect(deviceLabel({ kind: "ios", name: "Test phone · iPhone 17" })).toBe("Test phone · iPhone 17");
});

it("设置里有哪几块：账号只在多用户时有；应用的地址归服务器的管理员；云桌面开通了才有", () => {
  const ids = (me: Partial<Me> | null) => sectionGroups(me as Me | null).flatMap((group) => group.items.map((item) => item.id));
  const member = ids({ email: "a@example.com", can: { hostSettings: false } });
  expect(member).toContain("account");
  expect(member).toContain("storage");
  expect(member).not.toContain("desktop");
  expect(member).not.toContain("apps");
  const desktop = (managed: { allowed: boolean }) => sectionGroups({ email: "a@example.com", can: { hostSettings: false } } as Me, { managed } as DesktopView).flatMap((group) => group.items.map((item) => item.id)).includes("desktop");
  expect(desktop({ allowed: true })).toBe(true);
  expect(desktop({ allowed: false })).toBe(false);
  expect(ids({ email: "a@example.com", can: { hostSettings: true } })).toContain("desktop");
  expect(ids(null)).not.toContain("account");
  expect(ids({ id: "owner" })).not.toContain("account");
  expect(ids({ email: "" })).toContain("account");
  // 不能用自己的 Key：服务商页一直在，看得到服务方那一家；另外三页有东西可看才在
  const trial = ids({ email: "a@example.com", can: { hostSettings: false, ownKeys: false, image: true, search: false, knowledge: false } });
  expect(trial).toEqual(expect.arrayContaining(["providers", "models", "image"]));
  expect(trial).not.toContain("search");
  expect(trial).not.toContain("knowledge");
});
