import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PasswordView, PluginsView } from "../../../shared/types.ts";
import { createMock } from "../mock.ts";
import {
  daysLeftBeforePurge,
  formatTotpCode,
  parsePasswordCsv,
} from "./password-utils.ts";
import { buildPasswordPayload } from "./PasswordForm.tsx";

vi.mock("../store.ts", () => ({
  MOCK: true,
  closePlugins: vi.fn(),
  closeSub: vi.fn(),
  deletePassword: vi.fn(),
  exportPasswords: vi.fn(),
  importPasswords: vi.fn(),
  importPasswordsFromPlugin: vi.fn(),
  loadPasswordCode: vi.fn(),
  loadPasswordSecret: vi.fn(),
  loadPasswords: vi.fn(),
  loadPluginLogins: vi.fn(),
  loadPlugins: vi.fn(),
  openPlugins: vi.fn(),
  openSub: vi.fn(),
  patchPlugin: vi.fn(),
  removePluginLoginAuto: vi.fn(),
  restorePassword: vi.fn(),
  savePassword: vi.fn(),
  saveSettings: vi.fn(),
  useApp: vi.fn(() => ({
    assistants: [],
    settings: { revision: 1, settings: { general: { theme: "light", timezone: "UTC", proxy: "", noProxy: "", aboutYou: { name: "", language: "", notes: "" } } } },
    sub: null,
  })),
}));

import { PasswordDetailView } from "./PasswordDetail.tsx";
import { PasswordListRow } from "./PasswordsSettings.tsx";
import { PluginNav } from "./Plugins.tsx";

describe("settings passwords page", () => {
  it("parses Bitwarden multi-URI CSV, Firefox host fallback, Safari, Chrome, and 1Password exports", () => {
    const bw = parsePasswordCsv([
      "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp",
      "工作,,login,门户,内部说明,,0,\"https://portal.example.org, https://sso.example.org\",lin@example.org,secret-1,JBSWY3DPEHPK3PXP",
      "工作,,note,安全笔记,忽略非登录,,0,,,secret-note,",
    ].join("\n"));
    expect(bw.source).toBe("bitwarden");
    expect(bw.rows).toEqual([
      {
        name: "门户",
        uris: ["https://portal.example.org", "https://sso.example.org"],
        username: "lin@example.org",
        password: "secret-1",
        folder: "工作",
        totp: "JBSWY3DPEHPK3PXP",
        notes: "内部说明",
      },
    ]);

    // Firefox CSV 没有名称列，用网站主机名作为名称
    const ff = parsePasswordCsv([
      "url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged",
      "https://wiki.example.net/login,reader@example.net,ff-secret,,,g1,1,2,3",
    ].join("\n"));
    expect(ff.source).toBe("firefox");
    expect(ff.rows).toEqual([
      {
        name: "wiki.example.net",
        uris: ["https://wiki.example.net/login"],
        username: "reader@example.net",
        password: "ff-secret",
      },
    ]);

    const safari = parsePasswordCsv([
      "Title,URL,Username,Password,Notes,OTPAuth",
      "文档,https://docs.example.com,writer,doc-secret,团队,otpauth://totp/x?secret=KRSXG5CTMVRXEZLU",
    ].join("\n"));
    expect(safari.source).toBe("safari");
    expect(safari.rows[0]).toMatchObject({
      name: "文档",
      uris: ["https://docs.example.com"],
      totp: "otpauth://totp/x?secret=KRSXG5CTMVRXEZLU",
      notes: "团队",
    });

    const chrome = parsePasswordCsv("\ufeffname,url,username,password,note\n商城,https://shop.example.com,buyer,shop-pass,日用");
    expect(chrome.source).toBe("chrome");
    expect(chrome.rows[0]).toMatchObject({ name: "商城", uris: ["https://shop.example.com"], notes: "日用" });

    const onePass = parsePasswordCsv("Title,Website,Username,Password,Notes\n论坛,https://forum.example.org,alice,p1,社区");
    expect(onePass.source).toBe("1password");
    expect(onePass.rows[0]).toMatchObject({ name: "论坛", uris: ["https://forum.example.org"], notes: "社区" });
  });

  it("preserves all non-empty URIs when building save payloads", () => {
    const payload = buildPasswordPayload(
      {
        name: " Example 论坛 ",
        uris: [" https://forum.example.net/login ", "", "https://accounts.example.net"],
        username: " lin@example.com ",
        password: "new-password",
        totp: " JBSWY3DPEHPK3PXP ",
        folder: " 论坛账号 ",
        notes: " 备注 ",
      },
      "vault-forum",
    );
    expect(payload).toEqual({
      id: "vault-forum",
      name: "Example 论坛",
      uris: ["https://forum.example.net/login", "https://accounts.example.net"],
      username: "lin@example.com",
      password: "new-password",
      totp: "JBSWY3DPEHPK3PXP",
      folder: "论坛账号",
      notes: "备注",
    });

    const created = buildPasswordPayload({
      name: "新站点",
      uris: ["https://a.example.com", "https://b.example.com"],
      username: "u1",
      password: "p1",
      totp: "",
      folder: "",
      notes: "",
    });
    expect(created).not.toHaveProperty("id");
    expect(created.uris).toEqual(["https://a.example.com", "https://b.example.com"]);
  });

  it("renders list row with initial avatar, subtitle, and TOTP / passkey badges", () => {
    const item: PasswordView = {
      id: "vault-forum",
      name: "Example 论坛",
      username: "lin@example.com",
      uris: ["https://forum.example.net/login", "https://accounts.example.net"],
      folder: "论坛账号",
      hasPassword: true,
      hasTotp: true,
      hasPasskey: true,
      rpIds: ["forum.example.net"],
    };
    const html = renderToStaticMarkup(<PasswordListRow item={item} onOpen={() => undefined} />);
    expect(html).toContain(">E<");
    expect(html).toContain("Example 论坛");
    expect(html).toContain("lin@example.com · forum.example.net");
    expect(html).toContain("已保存两步验证码");
    expect(html).toContain("已保存通行密钥");
  });

  it("renders detail view with masked password, split TOTP code, passkey, URIs, notes, and history without leaking plaintext", () => {
    const item: PasswordView = {
      id: "vault-forum",
      name: "Example 论坛",
      username: "lin@example.com",
      uris: ["https://forum.example.net/login", "https://accounts.example.net"],
      folder: "论坛账号",
      hasPassword: true,
      hasTotp: true,
      hasPasskey: true,
      rpIds: ["forum.example.net"],
      updatedAt: "2026-12-22T08:00:00.000Z",
    };
    const html = renderToStaticMarkup(
      <PasswordDetailView
        item={item}
        folders={["论坛账号"]}
        initialSecret={{
          username: "lin@example.com",
          password: "super-secret-value",
          totp: "JBSWY3DPEHPK3PXP",
          notes: "每周摘要账号",
          history: [{ password: "old-secret-value", replacedAt: "2026-12-01T08:00:00.000Z" }],
        }}
        initialCode={{
          code: "418902",
          period: 30,
          expiresAt: new Date(Date.now() + 20_000).toISOString(),
        }}
        onReload={async () => undefined}
        onNotify={() => undefined}
      />,
    );
    expect(html).toContain("Example 论坛");
    expect(html).toContain("lin@example.com");
    expect(html).toContain("418 902");
    expect(html).toContain("forum.example.net");
    expect(html).toContain("https://forum.example.net/login");
    expect(html).toContain("https://accounts.example.net");
    expect(html).toContain("每周摘要账号");
    expect(html).toContain("以前的密码");
    // 密码默认收起，初始渲染不暴露明文密码和以前的密码
    expect(html).not.toContain("super-secret-value");
    expect(html).not.toContain("old-secret-value");

    // 无密码、无验证码、无备注的纯通行密钥条目不渲染缺失的行
    const passkeyOnly: PasswordView = {
      id: "vault-photo",
      name: "摄影社区",
      username: "linphoto",
      uris: ["https://photo.example.org"],
      hasPassword: false,
      hasTotp: false,
      hasPasskey: true,
      rpIds: ["photo.example.org"],
    };
    const pkHtml = renderToStaticMarkup(
      <PasswordDetailView
        item={passkeyOnly}
        folders={[]}
        initialSecret={{ username: "linphoto", password: "", history: [] }}
        onReload={async () => undefined}
        onNotify={() => undefined}
      />,
    );
    expect(pkHtml).toContain("photo.example.org");
    expect(pkHtml).not.toContain("两步验证码");
    expect(pkHtml).not.toContain("以前的密码");
    expect(pkHtml).not.toContain("备注");
  });

  it("formats TOTP code in two halves and computes remaining days in trash", () => {
    expect(formatTotpCode("418902")).toBe("418 902");
    expect(formatTotpCode("12345678")).toBe("1234 5678");
    const now = Date.parse("2026-12-25T00:00:00.000Z");
    expect(daysLeftBeforePurge("2026-12-21T00:00:00.000Z", now)).toBe(26);
    expect(daysLeftBeforePurge("2026-11-25T00:00:00.000Z", now)).toBe(1);
  });

  it("hides built-in vault from PluginNav while keeping external credential plugins", () => {
    const view: PluginsView = {
      migrationErrors: [],
      plugins: [
        {
          plugin: { id: "vault", version: "1.0.0", source: "builtin", enabled: true, tools: {}, config: {} },
          manifest: { name: "密码库" },
          config: {},
          missing: [],
          services: [],
        },
        {
          plugin: { id: "bitwarden", version: "2.0.3", source: "official", enabled: true, tools: {}, config: {} },
          manifest: { name: "Bitwarden" },
          config: {},
          missing: [],
          services: [],
        },
      ],
    };
    const html = renderToStaticMarkup(
      <PluginNav narrow={false} page="installed" pluginId={null} view={view} />,
    );
    expect(html).not.toContain("密码库");
    expect(html).toContain("Bitwarden");
    expect(html).toContain(">1<");
  });

  it("supports full mock passwords CRUD, trash restore/purge, import, migration, and CSV export", async () => {
    const mock = createMock("s1");
    const initial = await mock.passwords();
    expect(initial.logins.length).toBeGreaterThanOrEqual(6);
    expect(initial.deleted.length).toBe(2);
    const forum = initial.logins.find((entry) => entry.id === "vault-forum");
    expect(forum?.uris.length).toBe(2);
    expect(forum?.hasTotp).toBe(true);
    expect(forum?.hasPasskey).toBe(true);

    const secret = await mock.passwordSecret("vault-forum");
    expect(secret.history.length).toBeGreaterThanOrEqual(1);
    expect(secret.notes).toBeTruthy();

    const code = await mock.passwordCode("vault-forum");
    expect(code.code).toMatch(/^\d{6}$/);
    expect(code.period).toBe(30);

    // 软删除再恢复
    await mock.deletePassword("vault-books");
    const afterDel = await mock.passwords();
    expect(afterDel.logins.some((entry) => entry.id === "vault-books")).toBe(false);
    expect(afterDel.deleted.some((entry) => entry.id === "vault-books")).toBe(true);

    await mock.restorePassword("vault-books");
    const afterRestore = await mock.passwords();
    expect(afterRestore.logins.some((entry) => entry.id === "vault-books")).toBe(true);

    // 导出 CSV 表头与逗号连接多网址
    const csv = await mock.exportPasswords();
    expect(csv.startsWith("folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n")).toBe(true);
    expect(csv).toContain("https://forum.example.net/login,https://accounts.example.net");

    // 迁移外部插件与空场景
    const migrated = await mock.importPasswordsFromPlugin("bitwarden");
    expect(migrated.added).toBeGreaterThan(0);

    const emptyMock = createMock("vault-empty");
    const emptyList = await emptyMock.passwords();
    expect(emptyList.logins).toEqual([]);
    expect(emptyList.deleted).toEqual([]);
  });
});
