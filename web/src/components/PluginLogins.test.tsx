import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createMock } from "../mock.ts";
vi.mock("../store.ts", () => ({ deletePluginLogin: vi.fn(), loadPluginLoginSecret: vi.fn(), savePluginLogin: vi.fn() }));
import { LoginEditForm, PluginLogins, buildEditSavePayload, buildImportSavePayload, fetchEditSecret, parseLoginCsv } from "./PluginLogins.tsx";

describe("password vault CSV import", () => {
  it("renders the enabled status, gray folder text, and import action", () => {
    const html = renderToStaticMarkup(<PluginLogins id="vault" data={{ service: "vault", folders: ["工作"], logins: [{ id: "one", name: "Example", username: "user", uris: ["https://example.test"], folder: "工作", hasPassword: true, hasTotp: false }] }} canSave canDelete browse reload={async () => undefined} />);
    expect(html).toContain("已开启");
    expect(html).toContain("1 个登录");
    expect(html).toContain("plugin-login-import");
    expect(html).toContain("plugin-login-folder");
    expect(html).not.toContain("name=\"folder\"");
  });

  it("lists Hob's own logins 20 at a time and shows an external manager's logins only when searched", () => {
    const logins = Array.from({ length: 45 }, (_, i) => ({ id: `l${i}`, name: `站点${i}`, username: `user${i}`, uris: [`https://s${i}.example.test`], hasPassword: true, hasTotp: false }));
    const own = renderToStaticMarkup(<PluginLogins id="vault" data={{ service: "vault", folders: [], logins }} canSave canDelete browse reload={async () => undefined} />);
    expect(own.match(/plugin-login-row/g)).toHaveLength(20);
    expect(own).toContain("再显示 20 个");
    const external = renderToStaticMarkup(<PluginLogins id="bitwarden" data={{ service: "bitwarden", folders: [], logins }} canSave canDelete browse={false} reload={async () => undefined} />);
    expect(external).not.toContain("plugin-login-row");
    expect(external).toContain("45 个登录");
  });

  it("recognizes Bitwarden, Chrome, and 1Password headers in memory", () => {
    expect(parseLoginCsv("name,login_uri,login_username,login_password,folder\n论坛,https://forum.example,lin@example.com,secret,工作")).toEqual([{ name: "论坛", uri: "https://forum.example", username: "lin@example.com", password: "secret", folder: "工作" }]);
    expect(parseLoginCsv("\ufeffname,url,username,password\n商城,https://shop.example,buyer@example.com,shop-secret")).toEqual([{ name: "商城", uri: "https://shop.example", username: "buyer@example.com", password: "shop-secret" }]);
    expect(parseLoginCsv("Title,Url,Username,Password\n文档,https://docs.example,writer@example.com,doc-secret")).toEqual([{ name: "文档", uri: "https://docs.example", username: "writer@example.com", password: "doc-secret" }]);
  });

  it("imports the notes column from Bitwarden, 1Password, and Chrome exports", () => {
    expect(parseLoginCsv("name,url,username,password,notes\n日志,https://journal.example,writer@example.com,secret,工作用；恢复码在抽屉里")).toEqual([{ name: "日志", uri: "https://journal.example", username: "writer@example.com", password: "secret", notes: "工作用；恢复码在抽屉里" }]);
    expect(parseLoginCsv("Title,Url,Username,Password,Notes\n文档,https://docs.example,writer@example.com,doc-secret,团队文档")).toEqual([{ name: "文档", uri: "https://docs.example", username: "writer@example.com", password: "doc-secret", notes: "团队文档" }]);
    expect(parseLoginCsv("name,url,username,password,note\n商城,https://shop.example,buyer@example.com,shop-secret,买日用品")).toEqual([{ name: "商城", uri: "https://shop.example", username: "buyer@example.com", password: "shop-secret", notes: "买日用品" }]);
    expect(parseLoginCsv("name,url,username,password,notes\n无备注,https://empty.example,user,secret,")).toEqual([{ name: "无备注", uri: "https://empty.example", username: "user", password: "secret" }]);
  });

  it("handles quoted commas and skips rows without a password", () => {
    expect(parseLoginCsv("name,url,username,password\n\"带,逗号\",https://example.test,user,secret\n空密码,https://empty.test,user,")).toEqual([{ name: "带,逗号", uri: "https://example.test", username: "user", password: "secret" }]);
  });

  it("parses login_totp and totp columns and forwards non-empty values on import", () => {
    const bitwarden = parseLoginCsv("name,login_uri,login_username,login_password,login_totp\n论坛,https://forum.example,lin@example.com,secret,JBSWY3DPEHPK3PXP");
    expect(bitwarden).toEqual([{ name: "论坛", uri: "https://forum.example", username: "lin@example.com", password: "secret", totp: "JBSWY3DPEHPK3PXP" }]);
    expect(buildImportSavePayload("vault", bitwarden[0]!)).toEqual({ service: "vault", name: "论坛", uris: ["https://forum.example"], username: "lin@example.com", password: "secret", totp: "JBSWY3DPEHPK3PXP" });

    const generic = parseLoginCsv("name,url,username,password,totp\n文档,https://docs.example,writer@example.com,doc-secret,KRSXG5CTMVRXEZLU\n无验证,https://plain.example,user,plain-secret,");
    expect(generic).toEqual([
      { name: "文档", uri: "https://docs.example", username: "writer@example.com", password: "doc-secret", totp: "KRSXG5CTMVRXEZLU" },
      { name: "无验证", uri: "https://plain.example", username: "user", password: "plain-secret" },
    ]);
    expect(buildImportSavePayload("vault", generic[1]!)).not.toHaveProperty("totp");
  });

  it("renders the totp field in edit form as password type and passes totp (including empty string to clear) on save", () => {
    const html = renderToStaticMarkup(<LoginEditForm edit={{ id: "l1", name: "论坛", folder: "工作", uri: "https://forum.example", username: "lin@example.com", password: "secret", totp: "JBSWY3DPEHPK3PXP", notes: "" }} onChange={() => undefined} onSave={() => undefined} onCancel={() => undefined} />);
    expect(html).toMatch(/<label[^>]*>两步验证密钥<input[^>]*type="password"[^>]*><\/label>/);
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>保存<\/button>/);
    expect(buildEditSavePayload("vault", { id: "l1", name: "论坛", folder: "工作", uri: "https://forum.example", username: "lin@example.com", password: "secret", totp: "KRSXG5CTMVRXEZLU", notes: "备注" })).toMatchObject({ id: "l1", service: "vault", totp: "KRSXG5CTMVRXEZLU" });
    expect(buildEditSavePayload("vault", { id: "l1", name: "论坛", folder: "工作", uri: "https://forum.example", username: "lin@example.com", password: "secret", totp: "", notes: "" })).toMatchObject({ id: "l1", service: "vault", totp: "" });
    // 保存是整份替换：表单里没显示的其余网址要一起带回去
    expect(buildEditSavePayload("vault", { id: "l1", name: "论坛", folder: "", uri: "https://new.example", others: ["https://b.example", "https://c.example"], username: "lin@example.com", password: "secret", totp: "", notes: "" }).uris).toEqual(["https://new.example", "https://b.example", "https://c.example"]);
    expect(parseLoginCsv("Title,URL,Username,Password,Notes,OTPAuth\n文档,https://docs.example,writer@example.com,doc-secret,,otpauth://totp/x?secret=KRSXG5CTMVRXEZLU")[0]?.totp).toBe("otpauth://totp/x?secret=KRSXG5CTMVRXEZLU");
  });

  it("disables saving in edit form until secret loads and reports failure without enabling save", async () => {
    const blockedHtml = renderToStaticMarkup(<LoginEditForm edit={{ id: "l1", name: "论坛", folder: "工作", uri: "https://forum.example", username: "lin@example.com", password: "", totp: "", notes: "" }} canSave={false} onChange={() => undefined} onSave={() => undefined} onCancel={() => undefined} />);
    expect(blockedHtml).toMatch(/<button[^>]*disabled[^>]*>保存<\/button>/);
    expect(blockedHtml).not.toMatch(/<button[^>]*disabled[^>]*>取消<\/button>/);

    const failed = await fetchEditSecret(async () => { throw new Error("读取密钥失败"); });
    expect(failed).toEqual({ ok: false, error: "读取密钥失败" });

    const loaded = await fetchEditSecret(async () => ({ password: "secret", totp: "JBSWY3DPEHPK3PXP", notes: "备注" }));
    expect(loaded).toEqual({ ok: true, value: { password: "secret", totp: "JBSWY3DPEHPK3PXP", notes: "备注" } });
  });

  it("loads mock totp secret for vault-forum without echoing it in the login list", async () => {
    const mock = createMock();
    const listed = await mock.pluginLogins("vault");
    const forum = listed.logins.find(login => login.id === "vault-forum");
    expect(forum?.hasTotp).toBe(true);
    const secret = await mock.pluginLoginSecret("vault", "vault-forum");
    expect(secret.totp).toBeTruthy();
    expect(JSON.stringify(listed)).not.toContain(secret.totp!);
  });
});
