import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  candidates: vi.fn(),
  pageInfo: vi.fn(),
  fills: [] as { index: number; value: string }[],
  sessionArgs: [] as unknown[][],
  remembered: [] as { screenId: string; secrets: string[] }[],
}));

vi.mock("../src/login.ts", () => ({
  assertScreenBelongsToAssistant: (runtime: { desktopScreens?: { resolve: (id: string) => { assistantId: string } | undefined } }, assistantId: string, screenId: string) => {
    const screens = runtime.desktopScreens;
    if (!screens) return;
    const meta = screens.resolve(screenId);
    if (!meta || meta.assistantId !== assistantId) throw new Error("目标云桌面屏幕不存在或不属于当前助手。");
  },
  credentialCandidates: mocks.candidates,
  inspectCurrentPage: mocks.inspect,
  pageInfo: mocks.pageInfo,
  fillInputAt: async (page: { locator: (selector: string) => { nth: (index: number) => { fill: (value: string) => Promise<void> } } }, _info: unknown, index: number, value: string) => {
    await page.locator("input").nth(index).fill(value);
  },
}));

vi.mock("../src/desktop-tools.ts", () => ({
  rememberFilledSecret: (_runtime: unknown, screenId: string, ...secrets: string[]) => {
    mocks.remembered.push({ screenId, secrets });
  },
  DesktopToolSession: class {
    constructor(...args: unknown[]) {
      mocks.sessionArgs.push(args);
    }
    async withCurrentPage(run: (page: unknown) => Promise<unknown>) {
      const page = { locator: () => ({ nth: (index: number) => ({ fill: async (value: string) => mocks.fills.push({ index, value }) }) }) };
      return run(page);
    }
    async dispose() {}
  },
}));

import type { FillNewPasswordApproval } from "../../shared/types.ts";
import { generateSaveAndFill, NewPasswordError, passwordCharactersText, passwordTargets, prepareFillNewPassword } from "../src/new-password.ts";

describe("fill_new_password", () => {
  it("describes the default and constrained character sets", () => {
    expect(passwordCharactersText(["lowercase", "uppercase", "numbers", "symbols"])).toBe("含符号");
    expect(passwordCharactersText(["lowercase", "uppercase", "numbers"])).toBe("字母和数字");
    expect(passwordCharactersText(["lowercase", "symbols"])).toBe("小写字母、符号");
  });

  it("fills new-password inputs first and leaves the old password field for a change form", () => {
    const info = {
      url: "https://example.test/account/password",
      host: "example.test",
      port: "443",
      inputs: [
        { index: 0, type: "password", autocomplete: "current-password", name: "old", value: "", beforePassword: true },
        { index: 1, type: "password", autocomplete: "new-password", name: "new", value: "", beforePassword: false },
        { index: 2, type: "password", autocomplete: "new-password", name: "confirm", value: "", beforePassword: false },
      ],
    };
    expect(passwordTargets(info, "change")).toEqual([1, 2]);
    expect(passwordTargets({ ...info, inputs: info.inputs.map((input) => ({ ...input, autocomplete: "" })) }, "change")).toEqual([1, 2]);
    // 改密码页只有新密码和确认两个框（没有旧密码框）：两个都填新密码
    expect(passwordTargets({ ...info, inputs: info.inputs.slice(1).map((input, index) => ({ ...input, index })) }, "change")).toEqual([0, 1]);
  });

  it("a retry after the site rejected the password stays a registration and updates the item saved minutes ago", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    try {
      const saved = { id: "login-new", name: "shop.example.com", username: "lin@example.com", uris: ["http://shop.example.com"] };
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(join(home, "system", "new-password.json"), JSON.stringify([{ provider: "bitwarden", itemId: saved.id, host: "shop.example.com", username: "lin@example.com", name: saved.name, at: new Date().toISOString() }]));
      mocks.inspect.mockResolvedValue({ url: "http://shop.example.com/register", host: "shop.example.com", port: "80", inputs: [{ index: 0, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: true }] });
      // list 里现在有刚存的那一条
      mocks.candidates.mockResolvedValue([{ provider: "bitwarden", providerName: "Bitwarden", ...saved }]);
      const runtime = { home, plugins: { hasPasswordGenerator: () => true, displayName: () => "Bitwarden", credentialProviders: (_assistant: string, role: string) => [{ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role }] } } as any;
      const result = await prepareFillNewPassword(runtime, "hob", "lin@example.com", 12, ["lowercase", "numbers"]);
      assert.equal(result.kind, "approval");
      if (result.kind !== "approval") return;
      expect(result.title).toBe("在 shop.example.com 注册");
      expect(result.approval.mode).toBe("register");
      expect(result.approval.candidate?.id).toBe(saved.id);

      // 不是这次流程存的（30 分钟以前）：是改密码
      writeFileSync(join(home, "system", "new-password.json"), JSON.stringify([{ provider: "bitwarden", itemId: saved.id, host: "shop.example.com", username: "lin@example.com", name: saved.name, at: new Date(Date.now() - 31 * 60 * 1000).toISOString() }]));
      const change = await prepareFillNewPassword(runtime, "hob", "lin@example.com", 12);
      assert.equal(change.kind, "approval");
      if (change.kind !== "approval") return;
      expect(change.approval.mode).toBe("change");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("NewPasswordError carries the item name separately from the error class name", () => {
    const error = new NewPasswordError("页面跳走了", true, "Bitwarden", "Example 商城");
    expect(error.name).toBe("NewPasswordError");
    expect(error.itemName).toBe("Example 商城");
    expect(error.saved).toBe(true);
  });

  it("classifies an existing same-user item as a change and carries only metadata in the approval", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    try {
      mocks.inspect.mockResolvedValue({ url: "https://shop.example.test/register", host: "shop.example.test", port: "443", inputs: [{ index: 1, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: true }] });
      mocks.candidates.mockResolvedValue([{ provider: "bitwarden", providerName: "Bitwarden", id: "item-1", name: "Example 商城", username: "lin@example.com", folder: "购物", uris: ["https://shop.example.test"] }]);
      const runtime = { home, plugins: { hasPasswordGenerator: () => true, credentialProviders: () => [{ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: "tool", role: "generate" }] } } as any;
      const result = await prepareFillNewPassword(runtime, "hob", "lin@example.com", 16, ["lowercase", "uppercase", "numbers"]);
      assert.equal(result.kind, "approval");
      if (result.kind !== "approval") return;
      expect(result.approval.mode).toBe("change");
      expect(result.approval.candidate?.id).toBe("item-1");
      expect(JSON.stringify(result.approval)).not.toContain("password");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("saves the generated password without writing it into HOB_HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    const generated = "generated-secret-never-persisted";
    try {
      mocks.fills.length = 0;
      mocks.pageInfo.mockResolvedValue({ url: "https://shop.example.test/register", host: "shop.example.test", port: "443", inputs: [
        { index: 0, type: "email", autocomplete: "username", name: "email", value: "", beforePassword: true },
        { index: 1, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: false },
        { index: 2, type: "password", autocomplete: "new-password", name: "confirm", value: "", beforePassword: false },
      ], usernameIndex: 0, passwordIndex: 1 });
      const calls: { role: string; args: Record<string, unknown> }[] = [];
      const provider = (role: string) => ({ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role });
      const runtime = {
        home,
        plugins: {
          credentialProviders: (_assistant: string, role: string) => [provider(role)],
          callCredential: async (selected: { role: string }, args: Record<string, unknown>) => {
            calls.push({ role: selected.role, args });
            return selected.role === "generate" ? { password: generated } : { id: "new-item", folder: "购物" };
          },
        },
      } as any;
      const approval: FillNewPasswordApproval = { host: "shop.example.test", pageUrl: "https://shop.example.test/register", username: "lin@example.com", mode: "register", provider: "bitwarden", providerName: "Bitwarden", length: 16, characters: ["lowercase", "uppercase", "numbers"], name: "Example 商城", origin: "https://shop.example.test", folders: ["购物"], state: "pending" };
      await generateSaveAndFill(runtime, "hob", approval, "购物");
      expect(calls.map((call) => call.role)).toEqual(["generate", "save"]);
      expect(calls[1]!.args.password).toBe(generated);
      expect(mocks.fills).toEqual([{ index: 0, value: "lin@example.com" }, { index: 1, value: generated }, { index: 2, value: generated }]);
      expect(readFileSync(join(home, "system", "new-password.json"), "utf8")).not.toContain(generated);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("uses URI match mode so same-IP different-port items stay separate registrations under Host mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    try {
      mocks.inspect.mockResolvedValue({ url: "http://10.0.0.5:8080/register", host: "10.0.0.5", port: "8080", inputs: [{ index: 0, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: true }] });
      mocks.candidates.mockResolvedValue([{ provider: "bitwarden", providerName: "Bitwarden", id: "item-9090", name: "内网服务 9090", username: "admin", uris: [{ uri: "http://10.0.0.5:9090", match: 1 }] }]);
      const runtime = { home, plugins: { hasPasswordGenerator: () => true, credentialProviders: () => [{ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: "tool", role: "generate" }] } } as any;
      const result = await prepareFillNewPassword(runtime, "hob", "admin", 16);
      assert.equal(result.kind, "approval");
      if (result.kind !== "approval") return;
      expect(result.approval.mode).toBe("register");
      expect(result.approval.candidate).toBeUndefined();
      expect(result.approval.host).toBe("10.0.0.5:8080");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("forwards explicit screenId and ownerJobId to inspectCurrentPage, DesktopToolSession, and rememberFilledSecret", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    const generated = "ScreenScopedPass#427";
    try {
      mocks.inspect.mockClear();
      mocks.sessionArgs.length = 0;
      mocks.remembered.length = 0;
      mocks.fills.length = 0;
      mocks.inspect.mockResolvedValue({
        url: "https://shop.example.test/register",
        host: "shop.example.test",
        port: "443",
        inputs: [{ index: 0, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: true }],
      });
      mocks.candidates.mockResolvedValue([]);
      mocks.pageInfo.mockResolvedValue({
        url: "https://shop.example.test/register",
        host: "shop.example.test",
        port: "443",
        inputs: [
          { index: 0, type: "email", autocomplete: "username", name: "email", value: "", beforePassword: true },
          { index: 1, type: "password", autocomplete: "new-password", name: "password", value: "", beforePassword: false },
        ],
        usernameIndex: 0,
        passwordIndex: 1,
      });
      const provider = (role: string) => ({ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role });
      const runtime = {
        home,
        plugins: {
          hasPasswordGenerator: () => true,
          credentialProviders: (_assistant: string, role: string) => [provider(role)],
          callCredential: async (selected: { role: string }) => selected.role === "generate" ? { password: generated } : { id: "new-item-sc" },
        },
      } as any;

      const prepared = await prepareFillNewPassword(runtime, "hob", "alt@example.com", 18, ["lowercase", "uppercase", "numbers"], undefined, { screenId: "ep-427abc", ownerJobId: "t-job427" });
      assert.equal(prepared.kind, "approval");
      expect(mocks.inspect).toHaveBeenCalledWith(runtime, "hob", { screenId: "ep-427abc", ownerJobId: "t-job427" }, undefined, { purpose: "new-password" });

      if (prepared.kind !== "approval") return;
      mocks.pageInfo.mockClear();
      await generateSaveAndFill(runtime, "hob", prepared.approval, undefined, { screenId: "ep-427abc", ownerJobId: "t-job427" });
      expect(mocks.pageInfo).toHaveBeenCalledWith(expect.anything(), {}, { purpose: "new-password" });
      expect(mocks.sessionArgs).toHaveLength(1);
      expect(mocks.sessionArgs[0]?.[7]).toEqual({ screenId: "ep-427abc", ownerJobId: "t-job427" });
      expect(mocks.remembered).toEqual([{ screenId: "ep-427abc", secrets: [generated, ""] }]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("fills password boxes even when username lives in a separate frame (no usernameIndex)", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-new-password-"));
    const generated = "CrossFramePass#99";
    try {
      mocks.fills.length = 0;
      mocks.pageInfo.mockClear();
      mocks.pageInfo.mockResolvedValue({
        url: "https://shop.example.test/signup",
        host: "shop.example.test",
        port: "443",
        inputs: [
          { index: 0, type: "password", autocomplete: "new-password", name: "password", value: "", editable: true, beforePassword: false },
          { index: 1, type: "password", autocomplete: "new-password", name: "confirm", value: "", editable: true, beforePassword: false },
        ],
        usernameIndex: undefined,
        passwordIndex: 0,
      });
      const provider = (role: string) => ({ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role });
      const runtime = {
        home,
        plugins: {
          credentialProviders: (_assistant: string, role: string) => [provider(role)],
          callCredential: async (selected: { role: string }) => selected.role === "generate" ? { password: generated } : { id: "new-item-cf" },
        },
      } as any;
      const approval: FillNewPasswordApproval = {
        host: "shop.example.test",
        pageUrl: "https://shop.example.test/signup",
        username: "lin@example.com",
        mode: "register",
        provider: "bitwarden",
        providerName: "Bitwarden",
        length: 16,
        characters: ["lowercase", "uppercase", "numbers", "symbols"],
        name: "shop.example.test",
        origin: "https://shop.example.test",
        folders: [],
        state: "pending",
      };
      await generateSaveAndFill(runtime, "hob", approval);
      expect(mocks.pageInfo).toHaveBeenCalledWith(expect.anything(), {}, { purpose: "new-password" });
      expect(mocks.fills).toEqual([{ index: 0, value: generated }, { index: 1, value: generated }]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
