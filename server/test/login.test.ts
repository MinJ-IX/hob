import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { answerApproval } from "../src/actions.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { DesktopToolSession, desktopScreenUsers, filledSecretsFor } from "../src/desktop-tools.ts";
import { ADD_PASSKEY_DESCRIPTION, credentialCandidates, decideLogin, fillLoginPage, hostsMatch, inspectCurrentPage, loginCard, matchingCandidates, pageInfo, prepareLogin, preparePasskeyAdd, rememberAutoLogin, savedUriFor, type PageInfo } from "../src/login.ts";
import { PasskeySession, passkeySessions, stopPasskeySessions } from "../src/passkey.ts";
import { readLoginAuto, saveLoginAuto } from "../src/login-auto.ts";
import { answerLoginCapture } from "../src/login-capture.ts";
import { generateSaveAndFill } from "../src/new-password.ts";
import { writeSecret } from "../src/secrets.ts";
import { saveTotpFromPage } from "../src/totp-setup.ts";
import { URI_MATCH_BASE_DOMAIN, URI_MATCH_EXACT, URI_MATCH_HOST, URI_MATCH_NEVER, URI_MATCH_REGEX, URI_MATCH_STARTS_WITH } from "../src/uri-match.ts";
import { registerAddPasskeyTool, registerFillNewPasswordTool, registerLoginTool, registerSave2faTool } from "../src/worker-tools.ts";
import { makeHob, waitFor } from "./helpers.ts";
import { readFileSync } from "./stored-files.ts";

/** 一把 P-256 私钥（PKCS#8，base64）：测试里当通行密钥的 keyValue。 */
const PKCS8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");

// Browser transport double. Real form and document changes are exercised in login-execution-guard-e2e.
function fakeLoginDom(url:()=>string, mode:string, fill:(index:number,value:string)=>void) {
  const fields = (mode==="both"?["username","password"]:mode==="none"?[]:[mode]).map((v,index)=>({
    index, ref:String(index), type:v==="password"?v:"text", autocomplete:v==="otp"?"one-time-code":v==="password"?"current-password":"username",editable:true,value:"",
  }));
  const page:any = {
    url, mainFrame:()=>page, frames:()=>[page], isClosed:()=>false,
    context:()=>({pages:()=>[],newCDPSession:async()=>({detach:async()=>{}, send:async(method:string)=>method==="Target.getTargetInfo"?{targetInfo:{targetId:"tab"}}:{frameTree:{frame:{id:"frame",loaderId:"doc",url:url()}}}})}),
    evaluate:async(fn:Function,arg?:any)=>{
      if(fn.toString().includes("innerText")) return "";
      if(arg?.kind) {fill(arg.index,arg.value);return true;}
      return fields.length?[{ref:"form",hasForm:true,nativeSubmitSafe:true,unsafe:false,fields,submitters:[{ref:"btn",safe:true,explicitUnsafe:false}],signature:"signature"}]:[];
    },
  };
  return page;
}

describe("通行密钥页：存了通行密钥、插件开了「使用通行密钥」才由 Hob 挂到浏览器上代为验证，其余返回原因", () => {
  const page = (url: string): PageInfo => ({ url, pageUrl: url, host: new URL(url).hostname, port: "", frameUrl: url, frameOrdinal: 0, inputs: [] });
  const logins = [
    { id: "key", name: "Example 钥匙站", username: "lin@example.com", uris: ["https://passkey.example.org/"], hasPasskey: true, rpIds: ["passkey.example.org"] },
    { id: "key-none", name: "Example 钥匙站（没存钥匙）", username: "lin2@example.com", uris: ["https://passkey.example.org/"], hasPasskey: false },
  ];
  const makeRuntime = (hob: ReturnType<typeof makeHob>, options: { logins?: unknown[]; usesPasskeys?: boolean; secret?: Record<string, unknown> } = {}) => ({
    ...hob.runtime,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins: options.logins ?? logins } : options.secret ?? { username: "lin@example.com", password: "", passkeys: [] },
      fillsTotp: () => false,
      usesPasskeys: () => options.usesPasskeys ?? false,
      credentialRolesForPlugin: () => ["list", "secret", "save"],
      supportsPasskeys: () => true,
    },
  }) as any;

  it("开关关着：页面上没有账号密码框、登录存了通行密钥 → 自己登录卡，卡上和回模型的那句都说清开关在哪，不让人白找登录框", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"), {action:"passkey"});
      expect(prepared).toMatchObject({kind:"self",detail:expect.stringContaining("使用通行密钥")});
    } finally { hob.close(); }
  });

  it("开关开着：出批准卡（用通行密钥登录），不出「没有账号密码框」那句", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob, { usesPasskeys: true }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"), {action:"passkey"});
      expect(prepared).toMatchObject({ kind: "approval", passkey: true, title: "用通行密钥登录 passkey.example.org", approval: { host: "passkey.example.org", pageUrl: "https://passkey.example.org", candidates: [{ provider: "vault", id: "key", hasPasskey: true }], state: "pending", passkey: { rpIds: ["passkey.example.org"] } } });
      expect(loginCard(prepared as any, "passkey.example.org", "看钥匙串要先登录").endTurn).toBe("已请用户批准用通行密钥登录 passkey.example.org，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。");
    } finally { hob.close(); }
  });

  it("页面上还有账号框：照旧填密码；助手明说 passkey 时才按通行密钥走", async () => {
    const hob = makeHob();
    const withFields: PageInfo = { ...page("https://passkey.example.org/login"), inputs: [], usernameIndex: 0 };
    try {
      const prepared = await decideLogin(makeRuntime(hob, { usesPasskeys: true, secret: { username: "lin@example.com", password: "pw-value" } }), "hob", "passkey.example.org", undefined, withFields);
      expect(prepared).toMatchObject({ kind: "approval", title: "在 passkey.example.org 登录" });
      expect((prepared as any).passkey).toBe(false);
      const explicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true }), "hob", "passkey.example.org", undefined, withFields, { action:"passkey" });
      expect(explicit).toMatchObject({ kind: "approval", passkey: true, title: "用通行密钥登录 passkey.example.org" });
    } finally { hob.close(); }
  });

  it("登录没存通行密钥：隐式触发时不走这条路（照旧回「没有账号密码框」），助手明说 passkey 时自己登录卡并指路 add_passkey", async () => {
    const hob = makeHob();
    try {
      const implicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"));
      expect(implicit.kind).toBe("message");
      if (implicit.kind !== "message") throw new Error("unreachable");
      expect(implicit.text).toContain("check_action");
      const explicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"), { action:"passkey" });
      expect(explicit).toMatchObject({kind:"self",detail:expect.stringContaining("通行密钥")});
    } finally { hob.close(); }
  });

  it("add_passkey 只在有能存取通行密钥的插件时提供（开关开不开都提供：关着时调了会说明开关在哪）；说明只写做什么、参数怎么填", () => {
    const hob = makeHob();
    try {
      hob.runtime.desktop.view = () => ({ revision: 1, enabled: true, url: "http://127.0.0.1:6080", deployed: false, tokenConfigured: true });
      const plugins = hob.runtime.plugins as any;
      plugins.hasCredentialProvider = () => true;
      const provider = { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: "credentials_list", role: "list", passkeys: true };
      plugins.credentialProviders = (_assistant: string, role?: string) => role && role !== "list" ? [] : [provider];
      plugins.credentialRolesForPlugin = () => ["list", "secret", "save"];
      plugins.supportsPasskeys = () => true;
      plugins.usesPasskeys = () => false;
      const names = buildRouterTools(hob.runtime, "hob").map((tool) => tool.name);
      expect(names).toContain("add_passkey");
      expect(Object.keys(buildRouterTools(hob.runtime,"hob").find(t=>t.name==="login")!.parameters.properties)).toEqual(["site","reason","account","action","form","usernameField","codeField","submitter","submit"]);
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "add_passkey")!;
      expect(tool.description).toBe(ADD_PASSKEY_DESCRIPTION);
      expect(Object.keys(tool.parameters.properties)).toEqual(["site", "account"]);
      plugins.supportsPasskeys = () => false;
      expect(buildRouterTools(hob.runtime, "hob").map((item) => item.name)).not.toContain("add_passkey");
    } finally { hob.close(); }
  });

  it("add_passkey：开关关着或密码管理器里没有这个网站的登录时直接回一句原因和下一步；都齐了出批准卡（没有「以后都允许」）", async () => {
    const hob = makeHob();
    const fakePage = fakeLoginDom(()=>"https://passkey.example.org/account/passkeys","none",()=>{});
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const off = await preparePasskeyAdd(makeRuntime(hob), "hob", "passkey.example.org", undefined);
      expect(off).toEqual({ kind: "message", text: "测试密码库没开「使用通行密钥」，Hob 不能替用户注册通行密钥。告诉用户：要 Hob 代办，到「插件 → 测试密码库」打开「使用通行密钥」；不打开就请用户自己在网站上添加，用手机或 USB 安全密钥。" });
      const none = await preparePasskeyAdd(makeRuntime(hob, { usesPasskeys: true, logins: [] }), "hob", "passkey.example.org", undefined);
      expect(none).toEqual({ kind: "message", text: "密码管理器里没有 passkey.example.org 的登录，不知道把新的通行密钥存到哪一条。先用 login 登录一次（没存账号时 Hob 会请用户在卡片上填，存进密码管理器），再回到添加通行密钥的页面调一次。" });
      const prepared = await preparePasskeyAdd(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", undefined, undefined);
      expect(prepared).toMatchObject({ kind: "approval", passkey: true, title: "在 passkey.example.org 添加通行密钥", detail: "Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 测试密码库 里的这条登录，助手看不到私钥。", approval: { host: "passkey.example.org", pageUrl: "https://passkey.example.org", state: "pending", passkey: { rpIds: [], register: true }, candidates: [{ provider: "vault", id: "key-none" }] } });
      expect(loginCard(prepared as any, "passkey.example.org", "加一个").endTurn).toBe("已请用户批准在 passkey.example.org 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。");
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("「以后都允许」或 10 分钟内批准过：直接出示，回模型的那句带有效期，不提密码；这一轮挂着，直到网站回应或超时才摘掉", async () => {
    const hob = makeHob();
    const sent: string[] = [];
    const listeners = new Map<string, () => void>();
    const cdp = {
      send: async (method: string) => { sent.push(method); return method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "auth-1" } : {}; },
      on: (name: string, listener: () => void) => { listeners.set(name, listener); },
      off: () => {},
      detach: async () => {},
    };
    const browser = { on: () => {}, off: () => {} };
    const fakePage = fakeLoginDom(()=>"https://passkey.example.org/login","none",()=>{});
    const context = fakePage.context();
    fakePage.context = () => ({...context,newCDPSession:async()=>{const session=await context.newCDPSession();return {...cdp,send:(method:string)=>method.startsWith("WebAuthn.")?cdp.send(method):session.send(method)};}});
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async () => ({ page: fakePage as any, browser: browser as any, close: async () => {} }));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const runtime = makeRuntime(hob, { usesPasskeys: true, secret: { username: "lin@example.com", password: "", passkeys: [{ credentialId: "a2V5", rpId: "passkey.example.org", userHandle: "", keyValue: PKCS8, counter: 3, discoverable: true }] } });
      rememberAutoLogin(runtime, { provider: "vault", providerName: "测试密码库", id: "key", name: "Example 钥匙站", username: "lin@example.com", uris: ["https://passkey.example.org/"] }, "passkey.example.org", { methods: ["passkey"], autoSubmit: false });
      const prepared = await prepareLogin(runtime, "hob", "passkey.example.org",undefined,{action:"passkey"});
      expect(prepared.kind === "failed" ? prepared.text : prepared.kind).toBe("message");
      if (prepared.kind !== "message") throw new Error("unreachable");
      expect(prepared.text).toBe("已按你之前的允许，用 lin@example.com 的通行密钥登录 passkey.example.org：Hob 把通行密钥挂到了这个页面上（2 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 2 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。");
      // 挂上了：开了 WebAuthn、建了认证器、装了这把钥匙；还挂着（等网站回应）
      expect(sent.slice(0, 3)).toEqual(["WebAuthn.enable", "WebAuthn.addVirtualAuthenticator", "WebAuthn.addCredential"]);
      expect(passkeySessions(runtime)).toHaveLength(1);
      // 网站发起验证：新的计数存回密码管理器，然后摘掉
      stopPasskeySessions(runtime);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sent.at(-1)).toBe("WebAuthn.removeVirtualAuthenticator");
      expect(passkeySessions(runtime)).toHaveLength(0);
    } finally {
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});

describe("login safety boundaries", () => {
  it("only accepts the saved host or one of its subdomains", () => {
    expect(hostsMatch("login.example.net", "example.net")).toBe(true);
    expect(hostsMatch("example.net", "login.example.net")).toBe(false);
    expect(hostsMatch("forum-example.net.verify-login.io", "forum.example.net")).toBe(false);
    expect(hostsMatch("example.net.", "example.net")).toBe(true);
  });

  it("persists only the auto-fill identity and never a password", () => {
    const hob = makeHob();
    const password = "unique-password-that-must-not-be-written";
    try {
      saveLoginAuto(hob.home, { provider: "bitwarden", itemId: "item-1", host: "forum.example.net", username: "user@example.net" });
      assert.deepEqual(readLoginAuto(hob.home), [{ provider: "bitwarden", itemId: "item-1", host: "forum.example.net", username: "user@example.net", at: readLoginAuto(hob.home)[0]!.at }]);
      expect(readFileSync(join(hob.home, "system", "login-auto.json"), "utf8")).not.toContain(password);
    } finally { hob.close(); }
  });

  it("login 没有凭据提供者时只请用户自己登录：没有 account 参数，说明是那一段短话", () => {
    const hob = makeHob();
    try {
      const tool = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "login")!;
      expect(tool).toBeDefined();
      expect(tool.parameters.properties).toEqual({ site: expect.anything(), reason: expect.anything() });
      expect(tool.description).toBe("请用户在云桌面里登录一个网站：会出一张卡，用户登录完会告诉你；共享登录屏幕之间共用登录态，独立登录屏幕各自单独保存。site 写哪个网站，reason 一句话写为什么要登录。");
      expect(buildRouterTools(hob.runtime, "hob").some((tool) => tool.name === "login")).toBe(true);
    } finally { hob.close(); }
  });

  it("finds candidates by name and by host, including a saved parent or child domain, exact host first", async () => {
    const logins = [
      { id: "community", name: "Example 社区", username: "reader@example.net", uris: ["https://example.net/"], folder: "论坛账号" },
      { id: "forum-alt", name: "Example 论坛（小号）", username: "lin.alt@example.com", uris: ["https://forum.example.net/"] },
      { id: "photo", name: "摄影社区", username: "linphoto", uris: ["https://photo.example.org/"] },
    ];
    const runtime = { plugins: { credentialProviders: () => [{ pluginId: "vault", providerName: "测试密码库" }], callCredential: async () => ({ logins }) } } as any;
    const ids = async (site: string, account?: string) => (await credentialCandidates(runtime, "hob", site, account)).map((candidate) => candidate.id);
    // 页面 login.example.net、保存 example.net：按页面网址找也找得到
    expect(await ids("login.example.net")).toEqual(["community"]);
    // 完全一样的排前面，父域名的跟在后面；别的站点不进来
    expect(await ids("forum.example.net")).toEqual(["forum-alt", "community"]);
    expect(await ids("Example 论坛")).toEqual(["forum-alt"]);
    expect(await ids("example.net", "lin.alt")).toEqual(["forum-alt"]);
    expect(await ids("photo.example.org")).toEqual(["photo"]);
    expect(await ids("wiki.example.org")).toEqual([]);
  });

  it("deduplicates identical provider+id entries while preserving distinct entries that share a username", async () => {
    const runtime = {
      plugins: {
        credentialProviders: () => [
          { pluginId: "bitwarden", providerName: "Bitwarden" },
          { pluginId: "bitwarden", providerName: "Bitwarden" },
        ],
        callCredential: async () => ({
          logins: [
            { id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org/"] },
            { id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org/"] },
            { id: "bw-2", name: "云盘（备用）", username: "13800138000", uris: ["https://cloud.example.org/"] },
          ],
        }),
      },
    } as any;
    const list = await credentialCandidates(runtime, "hob", "cloud.example.org");
    expect(list.map((candidate) => `${candidate.provider}:${candidate.id}`)).toEqual(["bitwarden:bw-1", "bitwarden:bw-2"]);
  });

  it("filters same-IP different-port accounts when provider returns Host match, while supporting legacy strings and other match modes", async () => {
    const makeRuntime = (logins: unknown[]) => ({
      plugins: { credentialProviders: () => [{ pluginId: "bitwarden", providerName: "Bitwarden" }], callCredential: async () => ({ logins }) },
    }) as any;

    // 老插件纯字符串和未设 match 的默认按基础域名：8080 和 9090 都命中，但「从不」和坏正则不命中
    const legacyLogins = [
      { id: "svc-legacy", name: "内网看板", username: "ops-a", uris: ["http://10.0.0.5:8080/login"] },
      { id: "svc-unset", name: "内网仓库", username: "ops-b", uris: [{ uri: "http://10.0.0.5:9090/login", match: null }] },
      { id: "svc-regex-bad", name: "坏正则条目", username: "ops-bad", uris: [{ uri: "[invalid-regex(", match: URI_MATCH_REGEX }] },
      { id: "svc-never", name: "不自动匹配", username: "ops-never", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_NEVER }] },
    ];
    const baseCandidates = await credentialCandidates(makeRuntime(legacyLogins), "hob", "10.0.0.5", undefined, "http://10.0.0.5:8080/login");
    expect(matchingCandidates(baseCandidates, "http://10.0.0.5:8080/login").map((c) => c.id)).toEqual(["svc-legacy", "svc-unset"]);

    // 插件把 match 设为「主机」(1) 时，同 IP 不同端口（9090）不再被列出来；单条覆盖为基础域名（0）的仍命中
    const hostLogins = [
      { id: "svc-8080", name: "内网看板", username: "ops-a", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_HOST }] },
      { id: "svc-9090", name: "内网仓库", username: "ops-b", uris: [{ uri: "http://10.0.0.5:9090/login", match: URI_MATCH_HOST }] },
      { id: "svc-base-override", name: "全端口共用", username: "ops-all", uris: [{ uri: "http://10.0.0.5:7000", match: URI_MATCH_BASE_DOMAIN }] },
      { id: "svc-starts", name: "前缀匹配", username: "ops-prefix", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_STARTS_WITH }] },
      { id: "svc-exact", name: "精确匹配", username: "ops-exact", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_EXACT }] },
    ];
    const hostCandidates = await credentialCandidates(makeRuntime(hostLogins), "hob", "10.0.0.5", undefined, "http://10.0.0.5:8080/login?from=home");
    // 匹配模式更具体者优先：开始于（4）> 主机（3）> 基础域名（1）
    expect(matchingCandidates(hostCandidates, "http://10.0.0.5:8080/login?from=home").map((c) => c.id)).toEqual(["svc-starts", "svc-8080", "svc-base-override"]);
  });

  it("always-allow recorded on one port does not auto-fill another port under Host match", async () => {
    const hob = makeHob();
    const filled: { url: string; values: string[] }[] = [];
    let currentUrl = "http://10.0.0.5:8080/login";
    const fakePage = fakeLoginDom(()=>currentUrl,"both",(_,value)=>filled.push({url:currentUrl,values:[value]}));
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const logins = [
        {
          id: "shared-item",
          name: "内网管理",
          username: "admin",
          uris: [
            { uri: "http://10.0.0.5:8080", match: URI_MATCH_HOST },
            { uri: "http://10.0.0.5:9090", match: URI_MATCH_HOST },
          ],
        },
      ];
      const runtime = {
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role }],
          callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins } : { username: "admin", password: "secret-port-value" },
        },
      } as any;

      // 在 8080 端口记下「总是允许」
      rememberAutoLogin(runtime, { provider: "bitwarden", providerName: "Bitwarden", id: "shared-item", name: "内网管理", username: "admin", uris: logins[0]!.uris }, "10.0.0.5:8080");

      // 打开 8080 端口：自动填写，不出批准卡
      currentUrl = "http://10.0.0.5:8080/login";
      const port8080 = await prepareLogin(runtime, "hob", "10.0.0.5:8080",undefined,{action:"password"});
      expect(port8080.kind).toBe("message");
      expect(filled.some((entry) => entry.url === "http://10.0.0.5:8080/login")).toBe(true);

      // 打开同一 IP 的 9090 端口：不会自动填写，必须出批准卡
      filled.length = 0;
      currentUrl = "http://10.0.0.5:9090/login";
      const port9090 = await prepareLogin(runtime, "hob", "10.0.0.5:9090",undefined,{action:"password"});
      expect(port9090.kind).toBe("approval");
      expect(filled).toHaveLength(0);
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("updates existing same-site same-username login in entry approval and login capture instead of creating duplicates", async () => {
    const hob = makeHob();
    const values = ["", ""];
    const fakePage = fakeLoginDom(()=>"https://registry.example.test/packages/demo/settings","both",(index,value)=>{values[index]=value});
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      expect(savedUriFor("registry.example.test", "https://registry.example.test/packages/demo/settings")).toBe("https://registry.example.test");
      expect(savedUriFor("127.0.0.1:8080", "http://127.0.0.1:8080/packages/demo/settings")).toBe("http://127.0.0.1:8080");
      expect(savedUriFor("auth.example.test", "https://auth.example.test/oauth/login")).toBe("https://auth.example.test");

      const items = [
        { id: "item-1", name: "Example 包仓库", username: "alice", password: "old-password", uris: [{ uri: "https://registry.example.test", match: URI_MATCH_HOST }] },
      ];
      const runtime = {
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "ext", providerName: "外部密码库", service: "ext", tool: role, role }],
          callCredential: async (provider: { role: string }, args: Record<string, unknown>) => {
            if (provider.role === "list") return { logins: items.map(({ password: _p, ...rest }) => rest) };
            if (provider.role === "save") {
              if (args.id) {
                const idx = items.findIndex((item) => item.id === args.id);
                items[idx] = { ...items[idx]!, name: String(args.name), username: String(args.username), password: String(args.password), uris: (args.uris as string[]).map((uri) => ({ uri, match: URI_MATCH_HOST })) };
                return { id: String(args.id) };
              }
              const id = `item-${items.length + 1}`;
              items.push({ id, name: String(args.name), username: String(args.username), password: String(args.password), uris: (args.uris as string[]).map((uri) => ({ uri, match: URI_MATCH_HOST })) });
              return { id };
            }
            return {};
          },
        },
      } as any;
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

      // 1. 录入卡保存时，若同插件里已有同网站 + 同用户名，更新原条目而不是新建
      const entryApproval = {
        id: "appr-entry",
        assistantId: "hob",
        title: "在 registry.example.test 登录",
        options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
        status: "pending" as const,
        createdAt: new Date().toISOString(),
        login: {
          site: "registry.example.test",
          reason: "登录",
          entry: {
            host: "registry.example.test",
            pageUrl: "https://registry.example.test/packages/demo/settings",
            providers: [{ provider: "ext", providerName: "外部密码库" }],
            state: "pending" as const,
          },
        },
      };
      hob.runtime.store.saveApproval(entryApproval);
      const entryRes = await answerApproval({ ...hob.runtime, plugins: runtime.plugins } as any, "appr-entry", { key: "B", username: "alice", password: "new-entry-password", provider: "ext" });
      expect(entryRes.status).toBe(200);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ id: "item-1", password: "new-entry-password" });

      // 同插件内不同端口在 Host(1) 匹配下互不覆盖，会按规则新建一条
      hob.runtime.store.saveApproval({
        ...entryApproval,
        id: "appr-entry-port",
        login: {
          ...entryApproval.login,
          entry: { ...entryApproval.login.entry, host: "registry.example.test:8443", pageUrl: "https://registry.example.test:8443/login" },
        },
      });
      // mock 页面切到 8443 端口
      fakePage.url = () => "https://registry.example.test:8443/login";
      const portRes = await answerApproval({ ...hob.runtime, plugins: runtime.plugins } as any, "appr-entry-port", { key: "B", username: "alice", password: "port-password", provider: "ext" });
      expect(portRes.status).toBe(200);
      expect(items).toHaveLength(2);
      expect(items[1]).toMatchObject({ password: "port-password", uris: [{ uri: "https://registry.example.test:8443" }] });
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});

describe("验证码页：存了两步验证密钥、插件开了代填才由 Hob 算出验证码填，其余请用户自己填并说明原因", () => {
  const TOTP = "JBSWY3DPEHPK3PXP";
  const otpPage = (url: string): PageInfo => ({ url, pageUrl: url, host: new URL(url).hostname, port: "", frameUrl: url, frameOrdinal: 0, inputs: [], otpIndex: 0, submitMode: "native" });
  const logins = [
    { id: "bank", name: "Example 银行", username: "lin@example.com", uris: ["https://bank.example.org/"], hasTotp: true },
    { id: "bank-no-totp", name: "Example 银行（没存密钥）", username: "lin2@example.com", uris: ["https://bank.example.org/"], hasTotp: false },
  ];
  const makeRuntime = (hob: ReturnType<typeof makeHob>, options: { logins?: unknown[]; fillsTotp?: boolean; secret?: Record<string, unknown> } = {}) => ({
    ...hob.runtime,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins: options.logins ?? logins } : options.secret ?? { username: "lin@example.com", password: "bank-password-value", totp: TOTP },
      fillsTotp: () => options.fillsTotp ?? false,
    },
  }) as any;

  it("开关关着：请用户自己填，原因里说在哪个插件的设置里开", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"), {action:"totp"});
      expect(prepared).toMatchObject({kind:"self",detail:expect.stringContaining("代填两步验证码")});
      expect(JSON.stringify(prepared)).not.toContain(TOTP);
    } finally { hob.close(); }
  });

  it("开关开着、存了密钥：出批准卡（候选只有存了密钥的那条），说明是算出验证码填", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob, { fillsTotp: true }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"), {action:"totp"});
      expect(prepared).toMatchObject({ kind: "approval", totp: true, title: "在 bank.example.org 填两步验证码", approval: { host: "bank.example.org", pageUrl: "http://bank.example.org", candidates: [{ provider: "vault", id: "bank", hasTotp: true }], scope: { methods: ["totp"], autoSubmit: true } } });
      expect(JSON.stringify(prepared)).not.toContain(TOTP);
      expect(loginCard(prepared as any, "bank.example.org", "看余额要先验证").endTurn).toBe("已请用户批准在 bank.example.org 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    } finally { hob.close(); }
  });

  it("没存密钥、没有这个网站的登录、保存的网址对不上：各自说明原因", async () => {
    const hob = makeHob();
    try {
      const noSecret = await decideLogin(makeRuntime(hob, { fillsTotp: true, logins: [logins[1]] }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"), {action:"totp"});
      expect(noSecret).toMatchObject({kind:"self",detail:expect.stringContaining("没有存两步验证密钥")});
      const none = await decideLogin(makeRuntime(hob, { fillsTotp: true, logins: [] }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"), {action:"totp"});
      expect(none).toMatchObject({kind:"self",detail:expect.stringContaining("没有保存")});
      const mismatch = await decideLogin(makeRuntime(hob, { fillsTotp: true }), "hob", "bank.example.org", undefined, otpPage("http://bank-example.net.verify-login.io/verify"), {action:"totp"});
      expect(mismatch.kind).toBe("mismatch");
    } finally { hob.close(); }
  });

  it("开关开着、十分钟内批准过或以后都允许：直接算出验证码填进去，返回里没有码，码登记进抹掉清单", async () => {
    const hob = makeHob();
    const filled: string[] = [];
    const fakePage = fakeLoginDom(()=>"http://bank.example.org/verify","otp",(_,value)=>filled.push(value));
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const runtime = makeRuntime(hob, { fillsTotp: true });
      rememberAutoLogin(runtime, { provider: "vault", providerName: "测试密码库", id: "bank", name: "Example 银行", username: "lin@example.com", uris: ["https://bank.example.org/"] }, "bank.example.org", { methods: ["totp"], autoSubmit: false });
      const prepared = await prepareLogin(runtime, "hob", "bank.example.org",undefined,{action:"totp"});
      expect(prepared.kind).toBe("message");
      if (prepared.kind !== "message") throw new Error("unreachable");
      expect(prepared.text).toContain("未提交");
      expect(filled).toHaveLength(1);
      expect(filled[0]).toMatch(/^\d{6}$/);
      expect(prepared.text).not.toContain(filled[0]!);
      expect(JSON.stringify(prepared)).not.toContain(TOTP);
      expect(filledSecretsFor(runtime, "hob")).toContain(filled[0]);
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});

describe("多屏幕登录解耦与隔离（票 427）", () => {
  async function startMultiScreenDesktopd() {
    const token = "ms-token-427";
    const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthorized", message: "unauthorized" } }));
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: Record<string, unknown> | null = null;
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { body = null; } }
      requests.push({ method: req.method ?? "GET", pathname, body });
      if (req.method === "GET" && pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          version: "2.0.0-test",
          display: { width: 1280, height: 800 },
          maxScreens: 6,
          capabilities: [...MULTI_SCREEN_CAPABILITIES],
          screens: [],
        }));
        return;
      }
      const del = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
      if (del && req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ deleted: true }));
        return;
      }
      const action = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|browser\/(?:start|focus|sync))$/.exec(pathname);
      if (action && req.method === "POST") {
        const [, id, op] = action;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(op === "browser/start" ? { cdp: `/cdp/${id}` } : { ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    server.on("upgrade", (req, socket, head) => {
      if (req.headers.authorization !== `Bearer ${token}`) { socket.destroy(); return; }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (!/^\/cdp\/([a-z0-9-]{1,64})$/.test(pathname)) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => ws.send(data));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    return {
      url: `http://127.0.0.1:${port}`,
      token,
      requests,
      close: async () => {
        for (const client of wss.clients) client.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      },
    };
  }

  function enableDesktop(hob: ReturnType<typeof makeHob>, url: string, token: string) {
    hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
    writeSecret(hob.home, "desktop:token", token);
  }

  function makeFakeLoginPage(url: () => string, mode: "both" | "username" | "password" | "otp" = "both", filled?: Array<{ screenId: string; index: number; value: string }>, screenIdRef?: () => string) {
    return fakeLoginDom(url,mode,(index,value)=>filled?.push({ screenId:screenIdRef?.() ?? "", index,value }));
  }

  it("isolated 屏跳过主屏「以后都允许」（密码/TOTP/通行密钥），shared 非主屏仍按目标屏自动填并按屏隔离脱敏", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const scIso = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "账号B", loginIsolation: "isolated" });
    const scShared = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "并行共享屏", loginIsolation: "shared" });

    const seenScreens: string[] = [];
    const filled: Array<{ screenId: string; index: number; value: string }> = [];
    let currentScreen = "";
    const fakePage = makeFakeLoginPage(() => "https://forum.example.net/login", "both", filled, () => currentScreen);
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, run) {
      currentScreen = this.screenId;
      seenScreens.push(this.screenId);
      return run(fakePage);
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const candidate = {
        provider: "vault",
        providerName: "测试密码库",
        id: "acc-a",
        name: "Example 论坛",
        username: "main@example.com",
        uris: ["https://forum.example.net/"],
        hasTotp: true,
        hasPasskey: true,
        rpIds: ["forum.example.net"],
      };
      const runtime = {
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
          callCredential: async (provider: { role: string }) => provider.role === "list"
            ? { logins: [candidate] }
            : { username: "main@example.com", password: "MainPassword#427", totp: "JBSWY3DPEHPK3PXP", passkeys: [{ credentialId: "a2V5", rpId: "forum.example.net", userHandle: "bGlu", keyValue: PKCS8, counter: 1, discoverable: true }] },
          fillsTotp: () => true,
          usesPasskeys: () => true,
          credentialRolesForPlugin: () => ["list", "secret", "save"],
          supportsPasskeys: () => true,
        },
      } as any;

      // 主屏已授权「以后都允许」
      rememberAutoLogin(runtime, candidate, "forum.example.net");

      const pwPage: PageInfo = {
        url: "https://forum.example.net/login",
        pageUrl: "https://forum.example.net/login",
        host: "forum.example.net",
        port: "443",
        frameUrl: "https://forum.example.net/login",
        frameOrdinal: 0,
        inputs: [
          { index: 0, type: "email", autocomplete: "username", name: "email", id: "email", value: "", beforePassword: true },
          { index: 1, type: "password", autocomplete: "current-password", name: "password", id: "password", value: "", beforePassword: false },
        ],
        usernameIndex: 0,
        passwordIndex: 1,
      };
      const otpPage: PageInfo = { url: "https://forum.example.net/verify", pageUrl: "https://forum.example.net/verify", host: "forum.example.net", port: "443", frameUrl: "https://forum.example.net/verify", frameOrdinal: 0, inputs: [], otpIndex: 0 };
      const passkeyPage: PageInfo = { url: "https://forum.example.net/login", pageUrl: "https://forum.example.net/login", host: "forum.example.net", port: "443", frameUrl: "https://forum.example.net/login", frameOrdinal: 0, inputs: [] };

      // 独立登录屏：密码 / TOTP / 通行密钥均跳过主屏 autoFor，改为弹审批卡
      expect((await decideLogin(runtime, "hob", "forum.example.net", undefined, pwPage, { screenId: scIso.id })).kind).toBe("approval");
      expect((await decideLogin(runtime, "hob", "forum.example.net", undefined, otpPage, { action: "totp", screenId: scIso.id })).kind).toBe("approval");
      expect((await decideLogin(runtime, "hob", "forum.example.net", undefined, passkeyPage, { action: "passkey", screenId: scIso.id })).kind).toBe("approval");
      expect(seenScreens).toEqual([]);

      // 共享登录非主屏：仍按 autoFor 自动填表，但操作和脱敏都落在 scShared.id，不串到主屏 hob
      const sharedRes = await decideLogin(runtime, "hob", "forum.example.net", undefined, pwPage, { screenId: scShared.id });
      expect(sharedRes.kind).toBe("message");
      expect(seenScreens).toEqual([scShared.id]);
      expect(filled.map((item) => item.screenId)).toEqual([scShared.id, scShared.id]);
      expect(filledSecretsFor(runtime, scShared.id)).toContain("MainPassword#427");
      expect(filledSecretsFor(runtime, "hob")).toEqual([]);
      expect(filledSecretsFor(runtime, scIso.id)).toEqual([]);
    } finally {
      withPageSpy.mockRestore();
      disposeSpy.mockRestore();
      await desktopd.close();
      hob.close();
    }
  });

  it("两步登录 recentFor 按 screenId 隔离（独立屏同屏自动填、跨屏不串屏），且独立屏点 C 不污染全局 login-auto", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const isoA = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "独立A", loginIsolation: "isolated" });
    const isoB = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "独立B", loginIsolation: "isolated" });

    let mode: "username" | "password" | "both" = "username";
    const filled: Array<{ screenId: string; index: number; value: string }> = [];
    let currentScreen = "";
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, run) {
      currentScreen = this.screenId;
      const fakePage = makeFakeLoginPage(() => "https://forum.example.net/login", mode, filled, () => currentScreen);
      return run(fakePage);
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const candidate = { provider: "vault", providerName: "测试密码库", id: "acc-b", name: "Example 论坛", username: "alt@example.com", uris: ["https://forum.example.net/"], hasTotp: true, hasPasskey: true, rpIds: ["forum.example.net"] };
      const otherAccount = { provider: "vault", providerName: "测试密码库", id: "acc-b", name: "Example 论坛", username: "other@example.com", uris: ["https://forum.example.net/"] };
      const origPlugins = hob.runtime.plugins;
      let listedCandidates: any[] = [candidate];
      (hob.runtime as any).plugins = {
        hasCredentialProvider: () => true,
        credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
        callCredential: async (provider: { role: string }) => provider.role === "list"
          ? { logins: listedCandidates }
          : { username: "alt@example.com", password: "IsoBPassword#427", totp: "JBSWY3DPEHPK3PXP" },
        fillsTotp: () => true,
        usesPasskeys: () => true,
      };
      try {
        const pwStepPage: PageInfo = {
          url: "https://forum.example.net/login",
          pageUrl: "https://forum.example.net/login",
          host: "forum.example.net",
          port: "443",
          frameUrl: "https://forum.example.net/login",
          frameOrdinal: 0,
          inputs: [{ index: 0, type: "password", autocomplete: "current-password", name: "password", id: "password", value: "", beforePassword: false }],
          passwordIndex: 0,
        };
        const otpPage: PageInfo = {
          url: "https://forum.example.net/verify",
          pageUrl: "https://forum.example.net/verify",
          host: "forum.example.net",
          port: "443",
          frameUrl: "https://forum.example.net/verify",
          frameOrdinal: 0,
          inputs: [{ index: 0, type: "text", autocomplete: "one-time-code", name: "otp", id: "otp", value: "", beforePassword: false }],
          otpIndex: 0,
        };
        const passkeyPage: PageInfo = {
          url: "https://forum.example.net/login",
          pageUrl: "https://forum.example.net/login",
          host: "forum.example.net",
          port: "443",
          frameUrl: "https://forum.example.net/login",
          frameOrdinal: 0,
          inputs: [],
        };

        // 0. 独立屏下密码、验证码、通行密钥登录卡均仅给出 A/B（无 C），共享/主屏保留 A/B/C
        const isoPwPrepared = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, pwStepPage, { screenId: isoA.id });
        expect(isoPwPrepared.kind).toBe("approval");
        expect(loginCard(isoPwPrepared as any, "forum.example.net", "登录", isoA.id).options).toEqual([{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]);
        const isoOtpPrepared = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, otpPage, { action: "totp", screenId: isoA.id });
        expect(isoOtpPrepared.kind).toBe("approval");
        expect(loginCard(isoOtpPrepared as any, "forum.example.net", "验证码", isoA.id).options).toEqual([{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]);
        const isoPkPrepared = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passkeyPage, { action: "passkey", screenId: isoA.id });
        expect(isoPkPrepared.kind).toBe("approval");
        expect(loginCard(isoPkPrepared as any, "forum.example.net", "通行密钥", isoA.id).options).toEqual([{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]);
        const primaryPwPrepared = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, pwStepPage, { screenId: "hob" });
        expect(loginCard(primaryPwPrepared as any, "forum.example.net", "登录", "hob").options).toEqual([
          { key: "A", label: "不允许" },
          { key: "B", label: "这次允许" },
          { key: "C", label: "这个网站以后都允许", always: true },
        ]);

        // 第一步：在 isoA 上填用户名（写 isoA + alt@example.com 的 recentFor）
        mode = "username";
        const step1 = await fillLoginPage(hob.runtime, "hob", candidate, "forum.example.net", async () => ({ username: "alt@example.com", password: "IsoBPassword#427" }), "https://forum.example.net/login", { screenId: isoA.id });
        expect(step1.kind).toBe("username");

        // 跨屏与跨账号检查：主屏 hob、另一独立屏 isoB 以及同屏 isoA 上的不同账号都拿不到 recentFor，必须出审批卡
        expect((await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, pwStepPage, { screenId: "hob" })).kind).toBe("approval");
        expect((await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, pwStepPage, { screenId: isoB.id })).kind).toBe("approval");
        listedCandidates = [otherAccount];
        expect((await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, pwStepPage, { screenId: isoA.id })).kind).toBe("approval");
        listedCandidates = [candidate];

        // No submit event, so even the same screen needs approval.
        expect((await decideLogin(hob.runtime,"hob","forum.example.net",undefined,pwStepPage,{screenId:isoA.id})).kind).toBe("approval");
        expect(filledSecretsFor(hob.runtime,isoA.id)).toEqual([]);
        expect(filledSecretsFor(hob.runtime, isoB.id)).toEqual([]);
        expect(filledSecretsFor(hob.runtime, "hob")).toEqual([]);

        // 删屏时清空该屏 recentFor 缓存（不残留到后续同 id 场景）
        await hob.runtime.desktopScreens.deleteScreen(isoA.id, { force: true });
        expect(hob.runtime.desktopScreens.resolve(isoA.id)).toBeUndefined();

        // 在独立屏 isoB 上：旧卡（options 含 C）与新卡（options 无 C）的长期授权请求都必须被 400 拒绝，不写 login-auto.json、不填表，卡维持 pending 可继续选 B 或 A
        mode = "both";
        const filledBeforeReject = filled.length;
        const legacyIsoApproval = {
          id: "q-iso-legacy-c",
          assistantId: "hob",
          title: "在 forum.example.net 登录",
          options: [{ key: "A" as const, label: "不允许" }, { key: "B" as const, label: "这次允许" }, { key: "C" as const, label: "这个网站以后都允许", always: true }],
          status: "pending" as const,
          source: "router" as const,
          login: {
            site: "forum.example.net",
            reason: "测试独立屏旧卡 C 拒绝",
            screenId: isoB.id,
            fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" as const },
          },
          createdAt: new Date().toISOString(),
        };
        hob.runtime.store.saveApproval(legacyIsoApproval);
        const rejLegacyC = await answerApproval(hob.runtime, legacyIsoApproval.id, { key: "C" });
        expect(rejLegacyC.status).toBe(400);
        expect((rejLegacyC.body as { error: string }).error).toContain("独立登录屏幕不支持「这个网站以后都允许」");
        expect(hob.runtime.store.approval(legacyIsoApproval.id)?.status).toBe("pending");
        expect(readLoginAuto(hob.home)).toEqual([]);
        expect(filled.length).toBe(filledBeforeReject);

        // 重选 B（这次允许）正常执行填表，仍不写 login-auto.json
        const allowB = await answerApproval(hob.runtime, legacyIsoApproval.id, { key: "B" });
        expect(allowB.status).toBe(200);
        expect(hob.runtime.store.approval(legacyIsoApproval.id)?.status).toBe("answered");
        expect(hob.runtime.store.approval(legacyIsoApproval.id)?.login?.fillLogin?.result).toBe("已填写，未提交");
        expect(readLoginAuto(hob.home)).toEqual([]);

        // 新卡（options 仅 A/B）上收到异常 key:"C" 请求同样 400 拒绝并可改选 A 拒绝结案
        const newIsoApproval = {
          id: "q-iso-new-c",
          assistantId: "hob",
          title: "用通行密钥登录 forum.example.net",
          options: [{ key: "A" as const, label: "不允许" }, { key: "B" as const, label: "这次允许" }],
          status: "pending" as const,
          source: "router" as const,
          login: {
            site: "forum.example.net",
            reason: "测试独立屏通行密钥异常 C 拒绝",
            screenId: isoB.id,
            fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" as const, passkey: { rpIds: ["forum.example.net"] } },
          },
          createdAt: new Date().toISOString(),
        };
        hob.runtime.store.saveApproval(newIsoApproval);
        const rejNewC = await answerApproval(hob.runtime, newIsoApproval.id, { key: "C" });
        expect(rejNewC.status).toBe(400);
        expect((rejNewC.body as { error: string }).error).toContain("独立登录屏幕不支持「这个网站以后都允许」");
        expect(hob.runtime.store.approval(newIsoApproval.id)?.status).toBe("pending");
        expect((await answerApproval(hob.runtime, newIsoApproval.id, { key: "A" })).status).toBe(200);
        expect(hob.runtime.store.approval(newIsoApproval.id)?.login?.fillLogin?.state).toBe("rejected");

        // 添加通行密钥卡（即使在主屏）拒绝异常 C，保持单次语义
        const regApproval = {
          id: "q-reg-pk-c",
          assistantId: "hob",
          title: "在 forum.example.net 添加通行密钥",
          options: [{ key: "A" as const, label: "不允许" }, { key: "B" as const, label: "允许" }],
          status: "pending" as const,
          source: "router" as const,
          login: {
            site: "forum.example.net",
            reason: "测试注册通行密钥异常 C",
            screenId: "hob",
            fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/account/passkeys", candidates: [candidate], state: "pending" as const, passkey: { rpIds: [], register: true } },
          },
          createdAt: new Date().toISOString(),
        };
        hob.runtime.store.saveApproval(regApproval);
        const rejRegC = await answerApproval(hob.runtime, regApproval.id, { key: "C" });
        expect(rejRegC.status).toBe(400);
        expect((rejRegC.body as { error: string }).error).toContain("添加通行密钥不支持「这个网站以后都允许」");
        expect(hob.runtime.store.approval(regApproval.id)?.status).toBe("pending");
      } finally {
        (hob.runtime as any).plugins = origPlugins;
      }
    } finally {
      withPageSpy.mockRestore();
      disposeSpy.mockRestore();
      await desktopd.close();
      hob.close();
    }
  });

  it("审批挂起期间目标临时屏已销毁：答复各类登录审批卡返回 409 中文报错且不回退主屏、不写密码库；拒绝(A)仍可正常结案", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const ep = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "ephemeral",
      name: "会被销毁的屏",
      owner: { kind: "session", sessionKey: "hob", place: {} },
    });

    let browserTouched = false;
    let credentialCalled = false;
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async () => {
      browserTouched = true;
      throw new Error("should not touch browser");
    });
    const openPageSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async () => {
      browserTouched = true;
      throw new Error("should not touch browser");
    });
    const runtime = {
      ...hob.runtime,
      plugins: {
        hasCredentialProvider: () => true,
        credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
        callCredential: async () => { credentialCalled = true; return { id: "x", password: "p" }; },
      },
    } as any;

    const candidate = { provider: "vault", providerName: "测试密码库", id: "v1", name: "Example", username: "u@example.com", uris: ["https://forum.example.net/"], hasPasskey: true, rpIds: ["forum.example.net"] };
    const now = new Date().toISOString();
    hob.runtime.store.saveApproval({
      id: "q-gone-fill",
      assistantId: "hob",
      title: "在 forum.example.net 登录",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }],
      status: "pending",
      source: "router",
      login: { site: "forum.example.net", reason: "登录", screenId: ep.id, fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" } },
      createdAt: now,
    });
    hob.runtime.store.saveApproval({
      id: "q-gone-passkey",
      assistantId: "hob",
      title: "用通行密钥登录 forum.example.net",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
      status: "pending",
      source: "router",
      login: { site: "forum.example.net", reason: "通行密钥登录", screenId: ep.id, fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending", passkey: { rpIds: ["forum.example.net"] } } },
      createdAt: now,
    });
    hob.runtime.store.saveApproval({
      id: "q-gone-entry",
      assistantId: "hob",
      title: "在 wiki.example.org 登录",
      options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
      status: "pending",
      source: "router",
      login: { site: "wiki.example.org", reason: "录入", screenId: ep.id, entry: { host: "wiki.example.org", pageUrl: "https://wiki.example.org/login", providers: [{ provider: "vault", providerName: "测试密码库" }], state: "pending" } },
      createdAt: now,
    });
    hob.runtime.store.saveApproval({
      id: "q-gone-newpw",
      assistantId: "hob",
      title: "在 shop.example.com 注册",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "生成并填写" }],
      status: "pending",
      source: "router",
      login: {
        site: "shop.example.com",
        reason: "注册",
        screenId: ep.id,
        fillNewPassword: { host: "shop.example.com", pageUrl: "https://shop.example.com/register", username: "u@example.com", mode: "register", provider: "vault", providerName: "测试密码库", length: 16, characters: ["lowercase", "numbers"], name: "shop", origin: "https://shop.example.com", folders: [], state: "pending" },
      },
      createdAt: now,
    });
    hob.runtime.store.saveApproval({
      id: "q-gone-self",
      assistantId: "hob",
      title: "需要登录：chat.example.org",
      options: [{ key: "A", label: "已登录" }],
      status: "pending",
      source: "router",
      login: { site: "chat.example.org", reason: "扫码", screenId: ep.id },
      createdAt: now,
    });

    // 模拟临时屏在审批挂起期间已被强制销毁
    await hob.runtime.desktopScreens.deleteScreen(ep.id, { force: true });
    expect(hob.runtime.desktopScreens.resolve(ep.id)).toBeUndefined();

    try {
      const rFill = await answerApproval(runtime, "q-gone-fill", { key: "B" });
      expect(rFill.status).toBe(409);
      expect((rFill.body as { error: string }).error).toContain("屏幕已关闭或销毁");

      const rSwitchSelf = await answerApproval(runtime, "q-gone-fill", { self: true });
      expect(rSwitchSelf.status).toBe(409);
      expect((rSwitchSelf.body as { error: string }).error).toContain("屏幕已关闭或销毁");

      const rPasskey = await answerApproval(runtime, "q-gone-passkey", { key: "B" });
      expect(rPasskey.status).toBe(409);

      const rEntry = await answerApproval(runtime, "q-gone-entry", { key: "B", username: "alice", password: "secret", provider: "vault" });
      expect(rEntry.status).toBe(409);

      const rNewPw = await answerApproval(runtime, "q-gone-newpw", { key: "B" });
      expect(rNewPw.status).toBe(409);

      const rSelf = await answerApproval(runtime, "q-gone-self", { key: "A" });
      expect(rSelf.status).toBe(409);

      expect(browserTouched).toBe(false);
      expect(credentialCalled).toBe(false);

      // 拒绝选项（不允许 / 不登录）无需访问屏幕，仍能正常结案
      const rRejectFill = await answerApproval(runtime, "q-gone-fill", { key: "A" });
      expect(rRejectFill.status).toBe(200);
      expect(hob.runtime.store.approval("q-gone-fill")?.login?.fillLogin?.state).toBe("rejected");
    } finally {
      withPageSpy.mockRestore();
      openPageSpy.mockRestore();
      await desktopd.close();
      hob.close();
    }
  });

  it("审批完成后不擅自销毁会话临时屏；Router 与 Worker 工具动态读写活跃 screenId 并正确归属 desktopScreenUsers", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const sessionEp = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "ephemeral",
      name: "会话临时屏",
      owner: { kind: "session", sessionKey: "hob", place: {} },
    });
    hob.runtime.desktopScreens.setSessionScreen("hob", sessionEp.id);

    const seenTargets: Array<{ screenId: string; ownerJobId?: string }> = [];
    const fakePage = makeFakeLoginPage(() => "https://forum.example.net/login", "both");
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, run) {
      seenTargets.push({ screenId: this.screenId, ownerJobId: this.ownerJobId });
      return run(fakePage);
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const candidate = { provider: "vault", providerName: "测试密码库", id: "v-router", name: "Example 论坛", username: "lin@example.com", uris: ["https://forum.example.net/"] };
      const origPlugins = hob.runtime.plugins;
      (hob.runtime as any).plugins = {
        store: origPlugins.store, // 没有这两样会话打不开，卡片放不进对话
        hooks: origPlugins.hooks,
        hasCredentialProvider: () => true,
        hasPasswordGenerator: () => true,
        displayName: () => "测试密码库",
        credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
        callCredential: async (provider: { role: string }) => provider.role === "list"
          ? { logins: [candidate] }
          : { username: "lin@example.com", password: "RouterSecret#427", id: "v-router" },
        fillsTotp: () => true,
        usesPasskeys: () => true,
        credentialRolesForPlugin: () => ["list", "secret", "save", "generate"],
        supportsPasskeys: () => true,
      };
      try {
        const routerTools = buildRouterTools(hob.runtime, "hob");
        const loginTool = routerTools.find((t) => t.name === "login")!;
        const addPasskeyTool = routerTools.find((t) => t.name === "add_passkey")!;
        const newPwTool = routerTools.find((t) => t.name === "fill_new_password")!;

        await loginTool.execute("c1", { action:"password", site: "forum.example.net", reason: "登录论坛" });
        const loginAppr = hob.runtime.store.approvals().find((a) => a.login?.fillLogin && a.status === "pending")!;
        expect(loginAppr.login?.screenId).toBe(sessionEp.id);
        expect(desktopScreenUsers(hob.runtime)).toEqual({ [sessionEp.id]: [{ assistantId: "hob", place: {} }] });

        // 审批完成后会话临时屏仍存活，不擅自销毁（先答复再发后续审批，避免同会话新审批覆盖旧审批）
        const answered = await answerApproval(hob.runtime, loginAppr.id, { key: "B" });
        expect(answered.status).toBe(200);
        expect(hob.runtime.desktopScreens.resolve(sessionEp.id)).toBeDefined();
        expect(filledSecretsFor(hob.runtime, sessionEp.id)).toContain("RouterSecret#427");
        expect(filledSecretsFor(hob.runtime, "hob")).toEqual([]);

        await addPasskeyTool.execute("c2", { site: "forum.example.net" });
        const pkAppr = hob.runtime.store.approvals().find((a) => a.login?.fillLogin?.passkey?.register)!;
        expect(pkAppr.login?.screenId).toBe(sessionEp.id);
        expect(pkAppr.status).toBe("pending");

        await newPwTool.execute("c3", { username: "lin@example.com" });
        const npAppr = hob.runtime.store.approvals().find((a) => a.login?.fillNewPassword)!;
        expect(npAppr.login?.screenId).toBe(sessionEp.id);
        expect(hob.runtime.store.approval(pkAppr.id)?.status).toBe("expired");
        expect(npAppr.status).toBe("pending");

        // Worker 工具动态读取活跃 DesktopToolSession.screenId（含 switchScreen 后），并传入 ownerJobId
        const workerEp = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "任务屏1" });
        const workerNamed = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "任务屏2" });
        const jobId = "t-w427";
        hob.runtime.store.saveJob({
          id: jobId,
          assistantId: "hob",
          title: "多屏登录任务",
          instruction: "登录",
          status: "running",
          desktop: { mode: "ephemeral", screenId: workerEp.id, loginIsolation: "shared" },
          createdAt: new Date().toISOString(),
          stats: { reads: 0, commands: 0, edits: 0 },
          activity: [],
        });
        const workerDesktop = new DesktopToolSession(hob.runtime, "hob", false, "多屏登录任务", false, undefined, { jobId, place: {} }, { screenId: workerEp.id, ownerJobId: jobId });
        const askSpy = vi.spyOn(hob.runtime.jobs, "askQuestion").mockResolvedValue("ok");
        try {
          const wLogin = registerLoginTool(hob.runtime, jobId, false, true, workerDesktop);
          const wNewPw = registerFillNewPasswordTool(hob.runtime, jobId, false, workerDesktop);
          const wAddPk = registerAddPasskeyTool(hob.runtime, jobId, false, workerDesktop);
          const wSave2fa = registerSave2faTool(hob.runtime, jobId, false, workerDesktop);

          seenTargets.length = 0;
          await wLogin.execute("w1", { action:"password", site: "forum.example.net", reason: "任务登录" });
          expect(seenTargets.at(-1)).toEqual({ screenId: workerEp.id, ownerJobId: jobId });
          expect(askSpy.mock.calls.at(-1)?.[1].login?.screenId).toBe(workerEp.id);

          // 动态切屏到 workerNamed 后，后续工具调用自动落到新屏
          await workerDesktop.switchScreen(workerNamed.id);
          seenTargets.length = 0;
          await wNewPw.execute("w2", { username: "lin@example.com" });
          expect(seenTargets.at(-1)).toEqual({ screenId: workerNamed.id, ownerJobId: jobId });
          expect(askSpy.mock.calls.at(-1)?.[1].login?.screenId).toBe(workerNamed.id);

          seenTargets.length = 0;
          await wAddPk.execute("w3", { site: "forum.example.net" });
          expect(seenTargets.at(-1)).toEqual({ screenId: workerNamed.id, ownerJobId: jobId });
          expect(askSpy.mock.calls.at(-1)?.[1].login?.screenId).toBe(workerNamed.id);

          seenTargets.length = 0;
          await wSave2fa.execute("w4", { site: "forum.example.net" });
          expect(seenTargets.at(-1)).toEqual({ screenId: workerNamed.id, ownerJobId: jobId });
        } finally {
          askSpy.mockRestore();
          await workerDesktop.dispose();
        }
      } finally {
        (hob.runtime as any).plugins = origPlugins;
      }
    } finally {
      withPageSpy.mockRestore();
      disposeSpy.mockRestore();
      await desktopd.close();
      hob.close();
    }
  });

  it("同任务内 playwright-cli 保持活跃连接时，ownerJobId 避免 login/fill_new_password/totp/passkey 自锁，而跨任务/跨会话仍互斥", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const ep = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "防自锁屏" });

    // 任务 J1 持有该屏幕上的活跃 playwright-cli WebSocket 连接
    const workerSession = new DesktopToolSession(hob.runtime, "hob", false, "任务甲", false, undefined, { jobId: "t-j1", place: {} }, { screenId: ep.id, ownerJobId: "t-j1" });
    const env = await workerSession.preparePlaywrightCli();
    const ws = new WebSocket(env.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
      headers: { Authorization: env.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length) },
    });
    await once(ws, "open");
    try {
      // pending 登录卡与活跃连接同属一个任务时，desktopScreenUsers 去重不重复展示
      hob.runtime.store.saveApproval({
        id: "q-dedup",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "job",
        jobId: "t-j1",
        login: { site: "forum.example.net", reason: "测试", screenId: ep.id },
        createdAt: new Date().toISOString(),
      });
      expect(desktopScreenUsers(hob.runtime)).toEqual({
        [ep.id]: [{ assistantId: "hob", jobId: "t-j1", place: {} }],
      });

      // 同任务（ownerJobId = t-j1）创建的内部 DesktopToolSession 不会触发占用自锁
      const sameJobHelper = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { screenId: ep.id, ownerJobId: "t-j1" });
      const sameEnv = await sameJobHelper.preparePlaywrightCli();
      const sameWs = new WebSocket(sameEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
        headers: { Authorization: sameEnv.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length) },
      });
      await once(sameWs, "open");
      sameWs.close();
      await sameJobHelper.dispose();

      // 跨任务（ownerJobId = t-j2）和跨会话（无 ownerJobId）调用 login/fill_new_password/totp/passkey 均被互斥拦住
      await expect(inspectCurrentPage(hob.runtime, "hob", { screenId: ep.id, ownerJobId: "t-j2" })).rejects.toThrow("任务「任务甲」正在用浏览器");
      await expect(inspectCurrentPage(hob.runtime, "hob", { screenId: ep.id })).rejects.toThrow("任务「任务甲」正在用浏览器");
      const origPlugins = hob.runtime.plugins;
      (hob.runtime as any).plugins = {
        credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
        fillsTotp: () => true,
        callCredential: async (provider: { role: string }) => provider.role === "generate" ? { password: "NewPass#427" } : { id: "item-1", password: "old" },
      };
      try {
        await expect(saveTotpFromPage(hob.runtime, "hob", "bank.example.org", undefined, { screenId: ep.id, ownerJobId: "t-j2" })).rejects.toThrow("任务「任务甲」正在用浏览器");
        await expect(generateSaveAndFill(hob.runtime, "hob", {
          host: "shop.example.com",
          pageUrl: "https://shop.example.com/register",
          username: "u@example.com",
          mode: "register",
          provider: "vault",
          providerName: "测试密码库",
          length: 16,
          characters: ["lowercase", "numbers"],
          name: "shop",
          origin: "https://shop.example.com",
          folders: [],
          state: "pending",
        }, undefined, { screenId: ep.id, ownerJobId: "t-j2" })).rejects.toThrow("任务「任务甲」正在用浏览器");
      } finally {
        (hob.runtime as any).plugins = origPlugins;
      }
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://passkey.example.org/"],
        expectedUrl: "https://passkey.example.org/login",
        host: "passkey.example.org",
        passkeys: [{ credentialId: "a2V5", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PKCS8, counter: 1, discoverable: true }],
        purpose: "present",
        screenId: ep.id,
        ownerJobId: "t-j2",
      })).rejects.toThrow("任务「任务甲」正在用浏览器");
    } finally {
      ws.close();
      await workerSession.dispose();
      await waitFor(() => !desktopScreenUsers(hob.runtime)[ep.id]?.some((u) => !hob.runtime.store.approval("q-dedup")), 5_000).catch(() => {});
      await desktopd.close();
      hob.close();
    }
  });

  it("审批边界：屏幕归属变化返回 409；审批挂起期间会话切屏后仍按原 screenId 填表；异步工具执行中切屏直接中止且不落脏卡", async () => {
    const desktopd = await startMultiScreenDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    hob.runtime.store.saveAssistant({ id: "ops", name: "运维", duty: "运维", createdAt: new Date().toISOString() });
    const screenA = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "独立屏甲", loginIsolation: "isolated" });
    const screenB = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "独立屏乙", loginIsolation: "isolated" });
    const opsScreen = await hob.runtime.desktopScreens.createScreen({ assistantId: "ops", kind: "named", name: "运维屏", loginIsolation: "isolated" });

    const filled: Array<{ screenId: string; value: string }> = [];
    const seenScreens: string[] = [];
    let switchMidFlight = false;
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, run) {
      const targetScreen = this.screenId;
      seenScreens.push(targetScreen);
      if (switchMidFlight) {
        switchMidFlight = false;
        hob.runtime.desktopScreens.setSessionScreen("hob", screenB.id);
      }
      return run(makeFakeLoginPage(() => "https://forum.example.net/login", "both", filled, () => targetScreen));
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    const origPlugins = hob.runtime.plugins;
    const candidate = { provider: "vault", providerName: "测试密码库", id: "acc-1", name: "Example 论坛", username: "lin@example.com", uris: ["https://forum.example.net/"] };
    let credentialCalls = 0;
    (hob.runtime as any).plugins = {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => {
        credentialCalls += 1;
        return provider.role === "list"
          ? { logins: [candidate] }
          : { username: "lin@example.com", password: "BoundaryPassword#427" };
      },
      fillsTotp: () => false,
      usesPasskeys: () => false,
      supportsPasskeys: () => false,
      credentialRolesForPlugin: () => ["list", "secret", "save"],
      hasPasswordGenerator: () => false,
    };
    try {
      // 1. 屏幕归属变化（卡的 assistantId 是 hob，但 screenId 属于 ops）：返回 409，不触碰浏览器也不读密码库
      hob.runtime.store.saveApproval({
        id: "q-wrong-owner",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "归属变化测试",
          screenId: opsScreen.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" },
        },
        createdAt: new Date().toISOString(),
      });
      const wrongOwnerRes = await answerApproval(hob.runtime, "q-wrong-owner", { key: "B" });
      expect(wrongOwnerRes.status).toBe(409);
      expect((wrongOwnerRes.body as { error: string }).error).toContain("屏幕已关闭或销毁");
      expect(seenScreens).toEqual([]);
      expect(credentialCalls).toBe(0);

      // 2. 会话在审批挂起期间从 screenA 切到 screenB：批准 screenA 的卡仍精准填在 screenA，绝不误填 screenB 或主屏
      hob.runtime.desktopScreens.setSessionScreen("hob", screenA.id);
      hob.runtime.store.saveApproval({
        id: "q-switched-session",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "挂起期间切屏",
          screenId: screenA.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" },
        },
        createdAt: new Date().toISOString(),
      });
      hob.runtime.desktopScreens.setSessionScreen("hob", screenB.id);
      const switchedAns = await answerApproval(hob.runtime, "q-switched-session", { key: "B" });
      expect(switchedAns.status).toBe(200);
      expect(seenScreens).toEqual([screenA.id]);
      expect(filled.every((f) => f.screenId === screenA.id)).toBe(true);
      expect(filledSecretsFor(hob.runtime, screenA.id)).toContain("BoundaryPassword#427");
      expect(filledSecretsFor(hob.runtime, screenB.id)).toEqual([]);
      expect(filledSecretsFor(hob.runtime, "hob")).toEqual([]);

      // 3. 异步 login 工具执行期间会话切屏：直接中止报错，不创建挂起审批卡
      hob.runtime.desktopScreens.setSessionScreen("hob", screenA.id);
      switchMidFlight = true;
      const beforeApprovals = hob.runtime.store.approvals().length;
      const loginTool = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "login")!;
      const midResult = await loginTool.execute("c-mid-switch", { action:"password", site: "forum.example.net", reason: "测试异步切屏" });
      expect((midResult as { isError?: boolean }).isError).toBe(true);
      expect((midResult.content[0] as { text: string }).text).toContain("已切换屏幕");
      expect(hob.runtime.store.approvals()).toHaveLength(beforeApprovals);

      // 4. 过期 / 拒绝 / 已答 / 切屏后转自己登录：均不走错屏，不回退主屏，不写 login-auto
      seenScreens.length = 0;
      credentialCalls = 0;
      hob.runtime.desktopScreens.setSessionScreen("hob", "hob");
      const now = new Date().toISOString();
      hob.runtime.store.saveApproval({
        id: "q-iso-expired",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "expired",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "已过期卡",
          screenId: screenA.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" },
        },
        createdAt: now,
      });
      expect((await answerApproval(hob.runtime, "q-iso-expired", { key: "B" })).status).toBe(409);
      expect(seenScreens).toEqual([]);
      expect(credentialCalls).toBe(0);

      // 切到主屏后拒绝独立屏挂起卡：零浏览器访问、零 login-auto，且重复答复返回 409
      hob.runtime.store.saveApproval({
        id: "q-iso-reject",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "拒绝独立屏卡",
          screenId: screenA.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate], state: "pending" },
        },
        createdAt: now,
      });
      const rejectedRes = await answerApproval(hob.runtime, "q-iso-reject", { key: "A" });
      expect(rejectedRes.status).toBe(200);
      expect(hob.runtime.store.approval("q-iso-reject")?.login?.fillLogin?.state).toBe("rejected");
      expect(hob.runtime.store.approval("q-iso-reject")?.login?.screenId).toBe(screenA.id);
      expect((await answerApproval(hob.runtime, "q-iso-reject", { key: "B" })).status).toBe(409);
      expect(seenScreens).toEqual([]);
      expect(credentialCalls).toBe(0);
      expect(readLoginAuto(hob.home)).toEqual([]);

      // 已答卡重复提交返回 409 且不触碰任何屏幕
      expect((await answerApproval(hob.runtime, "q-switched-session", { key: "B" })).status).toBe(409);
      expect(seenScreens).toEqual([]);

      // 会话切回主屏后在独立屏挂起卡上点「我自己登录」：保留原 screenA.id，不串主屏；重复候选在独立屏下自动去重且正常填表
      hob.runtime.store.saveApproval({
        id: "q-iso-self-switch",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "切屏后转自己登录",
          screenId: screenA.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate, candidate], state: "pending" },
        },
        createdAt: now,
      });
      const selfRes = await answerApproval(hob.runtime, "q-iso-self-switch", { self: true });
      expect(selfRes.status).toBe(200);
      expect(hob.runtime.store.approval("q-iso-self-switch")?.login?.screenId).toBe(screenA.id);
      expect(hob.runtime.store.approval("q-iso-self-switch")?.login?.fillLogin?.state).toBe("self");

      // 重复 provider:id 的旧挂起卡不传 candidateId 时也能正常在目标独立屏填表，且不触碰主屏
      hob.runtime.store.saveApproval({
        id: "q-iso-dup-legacy",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        login: {
          site: "forum.example.net",
          reason: "重复候选自动选择",
          screenId: screenA.id,
          fillLogin: { host: "forum.example.net", pageUrl: "https://forum.example.net/login", candidates: [candidate, candidate], state: "pending" },
        },
        createdAt: now,
      });
      const dupAns = await answerApproval(hob.runtime, "q-iso-dup-legacy", { key: "B" });
      expect(dupAns.status).toBe(200);
      expect(seenScreens).toEqual([screenA.id]);
    } finally {
      (hob.runtime as any).plugins = origPlugins;
      withPageSpy.mockRestore();
      disposeSpy.mockRestore();
      await desktopd.close();
      hob.close();
    }
  });
});
