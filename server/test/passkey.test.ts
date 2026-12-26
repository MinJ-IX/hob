import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { FillLoginCandidate, PasskeyCredential } from "../../shared/types.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import {
  decodePasskeyCredentialId,
  decodePasskeyPrivateKey,
  decodePasskeyUserHandle,
  fromCdpCredential,
  normalizePasskeyRpId,
  PasskeySession,
  passkeysForHost,
  passkeyWaitMs,
  samePasskeyCredentialId,
  toCdpCredential,
  usablePasskeys,
} from "../src/passkey.ts";
import { readPasskeys, settlePasskeyOutcome } from "../src/login.ts";
import { makeHob } from "./helpers.ts";

const pkcs8 = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const key = (overrides: Partial<PasskeyCredential> = {}): PasskeyCredential => ({ credentialId: "a2V5LTE=", rpId: "example.org", userHandle: "bGlu", keyValue: pkcs8(), counter: 4, discoverable: true, userName: "lin@example.org", ...overrides });

describe("passkey credentials", () => {
  it("maps the protocol shape to the CDP credential and back", () => {
    const value = pkcs8();
    const cdp = toCdpCredential(key({ keyValue: value }));
    expect(cdp).toEqual({ credentialId: "a2V5LTE=", rpId: "example.org", privateKey: value, userHandle: "bGlu", signCount: 4, isResidentCredential: true, userName: "lin@example.org" });
    expect(cdp.privateKey).toMatch(/^MIGH/);
    expect(fromCdpCredential(cdp)).toEqual({ credentialId: "a2V5LTE=", rpId: "example.org", userHandle: "bGlu", keyValue: value, counter: 4, discoverable: true, userName: "lin@example.org" });
    // 不是可发现密钥、没有用户名
    expect(toCdpCredential(key({ discoverable: false, userName: undefined }))).toMatchObject({ isResidentCredential: false });
    expect("userName" in toCdpCredential(key({ userName: undefined }))).toBe(false);
  });

  it("reads passkeys from a provider's secret, dropping malformed entries", () => {
    const good = key();
    const read = readPasskeys([good, { ...good, credentialId: "" }, { ...good, keyValue: 5 }, { ...good, counter: -1 }, null, "x", { ...good, counter: "7" }]);
    expect(read).toHaveLength(1);
    expect(read[0]).toEqual(good);
    expect(readPasskeys(undefined)).toEqual([]);
    expect(readPasskeys({ passkeys: [] })).toEqual([]);
  });

  it("only loads keys whose rpId is the page host or a parent of it, and only usable P-256 keys", () => {
    const keys = [key(), key({ credentialId: "b3RoZXI=", rpId: "login.example.org" }), key({ credentialId: "YmFk=", rpId: "other.test" }), key({ credentialId: "YnJva2Vu", keyValue: "bm90IGEga2V5" })];
    // 页面 login.example.org：rpId 是它自己的、它上级域名 example.org 的都装（坏私钥在这一步不挑，挂的时候才挑）；别的网站的不装
    expect(passkeysForHost(keys, "login.example.org").map((item) => item.credentialId).sort()).toEqual(["a2V5LTE=", "b3RoZXI=", "YnJva2Vu"].sort());
    // 反过来不行：example.org 的页面用不了 login.example.org 的钥匙
    expect(passkeysForHost(keys, "example.org").map((item) => item.credentialId)).toEqual(["a2V5LTE=", "YnJva2Vu"]);
    const { ok, broken } = usablePasskeys(keys);
    expect(ok).toHaveLength(3);
    expect(broken).toBe(1);
    expect(usablePasskeys([key({ keyValue: "bm90IGEga2V5" }), key({ keyValue: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") })]).ok).toEqual([]);
  });

  it("waits two minutes by default (HOB_PASSKEY_WAIT_MS overrides it; the e2e test sets it to keep the timeout case short)", () => {
    expect(passkeyWaitMs()).toBe(120_000);
  });

  it("PasskeySession.mount targets explicit screenId and ownerJobId without defaulting to primary screen", async () => {
    const hob = makeHob();
    const mountedTargets: Array<{ screenId: string; ownerJobId?: string }> = [];
    const cdpSent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const fakeCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpSent.push({ method, params });
        if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-sc-1" };
        return {};
      },
      on: () => {},
      off: () => {},
      detach: async () => {},
    };
    const fakeBrowser = { on: () => {}, off: () => {} };
    const fakePage = {
      url: () => "https://example.org/login",
      context: () => ({ newCDPSession: async () => fakeCdp }),
    };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async function (this: DesktopToolSession) {
      mountedTargets.push({ screenId: this.screenId, ownerJobId: this.ownerJobId });
      return { page: fakePage as any, browser: fakeBrowser as any, close: async () => {} };
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    const resolveSpy = vi.spyOn(hob.runtime.desktopScreens, "resolve").mockImplementation((screenId: string) => {
      if (screenId === "ep-pk427") return { id: "ep-pk427", assistantId: "hob", kind: "ephemeral", loginIsolation: "isolated" } as any;
      if (screenId === "ep-other") return { id: "ep-other", assistantId: "other", kind: "ephemeral", loginIsolation: "shared" } as any;
      return undefined;
    });
    try {
      const session = await PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-pk427",
        ownerJobId: "t-pk427",
        place: { topicId: "tp-1" },
      });
      expect(session.screenId).toBe("ep-pk427");
      expect(mountedTargets).toEqual([{ screenId: "ep-pk427", ownerJobId: "t-pk427" }]);
      expect(cdpSent.map((c) => c.method)).toEqual(["WebAuthn.enable", "WebAuthn.addVirtualAuthenticator", "WebAuthn.addCredential"]);
      await session.dispose();

      // 不存在或跨助手屏幕拒绝挂载，不调用 openCurrentPage
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-missing",
      })).rejects.toThrow("不存在或不属于当前助手");
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-other",
      })).rejects.toThrow("不存在或不属于当前助手");
      expect(mountedTargets).toHaveLength(1);

      // 异步打开页面后若切屏，中止在 addVirtualAuthenticator 之前
      let checks = 0;
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-pk427",
        assertScreenUnchanged: () => {
          checks += 1;
          if (checks >= 2) throw new Error("已切换屏幕");
        },
      })).rejects.toThrow("已切换屏幕");
      expect(cdpSent.filter((c) => c.method === "WebAuthn.addVirtualAuthenticator")).toHaveLength(1);
    } finally {
      resolveSpy.mockRestore();
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("restores the user handle Chrome leaves out of credentialAsserted for non-resident keys, so the counter can be saved", async () => {
    const hob = makeHob();
    const handlers = new Map<string, (event: unknown) => void>();
    const cdp = {
      send: async (method: string) => (method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "auth-1" } : {}),
      on: (name: string, handler: (event: unknown) => void) => { handlers.set(name, handler); },
      off: () => {},
      detach: async () => {},
    };
    const page = { url: () => "https://example.org/login", context: () => ({ newCDPSession: async () => cdp }) };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockResolvedValue({ page, browser: { on: () => {}, off: () => {} }, close: async () => {} } as any);
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const original = key({ discoverable: false });
      const session = await PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"], expectedUrl: "https://example.org/login", host: "example.org", passkeys: [original], purpose: "present",
      });
      const { userHandle: _omitted, ...signed } = toCdpCredential(original);
      handlers.get("WebAuthn.credentialAsserted")!({ credential: { ...signed, signCount: 5 } });
      expect(await session.done).toMatchObject({ kind: "asserted", original, credential: { userHandle: toCdpCredential(original).userHandle, signCount: 5 } });
      await session.dispose();
    } finally {
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("decodes Bitwarden native UUID, b64. prefix, unpadded base64url, and PEM passkey formats into canonical CDP base64", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
    const pem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const keyB64Url = der.toString("base64url");
    const keyStdB64 = der.toString("base64");

    // 1. UUID credentialId：必须按 16 字节大端 hex 解码，绝不能误按 27 字节 base64url 解码
    const uuid = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
    const uuidBytes = Buffer.from("08d70b74e9f54522a425e5dcd40107e7", "hex");
    expect(decodePasskeyCredentialId(uuid)?.equals(uuidBytes)).toBe(true);
    expect(decodePasskeyCredentialId(uuid.toUpperCase())?.equals(uuidBytes)).toBe(true);
    expect(decodePasskeyCredentialId(uuid)?.length).toBe(16);

    // 2. b64. 前缀（base64url 无填充与 standard base64）和裸无填充 base64url
    const raw32 = Buffer.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const b64Prefix = `b64.${raw32.toString("base64url")}`;
    expect(decodePasskeyCredentialId(b64Prefix)?.equals(raw32)).toBe(true);
    expect(decodePasskeyCredentialId(`b64.${raw32.toString("base64")}`)?.equals(raw32)).toBe(true);
    expect(decodePasskeyCredentialId(raw32.toString("base64url"))?.equals(raw32)).toBe(true);
    expect(samePasskeyCredentialId(uuid, uuidBytes.toString("base64"))).toBe(true);
    expect(samePasskeyCredentialId(b64Prefix, raw32.toString("base64"))).toBe(true);
    expect(samePasskeyCredentialId(uuid, b64Prefix)).toBe(false);

    // 3. 无效 credentialId 拒绝
    for (const bad of ["", "   ", "b64.", "b64.#$%&", "abc+def-ghi", "abcde", "AB", "a".repeat(2000)]) {
      expect(decodePasskeyCredentialId(bad), `bad=${bad}`).toBeUndefined();
    }

    // 4. userHandle：空串/省略 -> 空 Buffer；base64url（含 -/_ 无填充）正常解码；> 64 字节拒绝
    const uhBytes = Buffer.from([0xff, 0xfe, 0xfb, 0x3e, 0x3f, 0x01, 0x02]);
    expect(decodePasskeyUserHandle("")?.length).toBe(0);
    expect(decodePasskeyUserHandle(undefined)?.length).toBe(0);
    expect(decodePasskeyUserHandle(uhBytes.toString("base64url"))?.equals(uhBytes)).toBe(true);
    expect(decodePasskeyUserHandle(`b64.${uhBytes.toString("base64url")}`)?.equals(uhBytes)).toBe(true);
    expect(decodePasskeyUserHandle(Buffer.alloc(64, 7).toString("base64url"))?.length).toBe(64);
    expect(decodePasskeyUserHandle(Buffer.alloc(65, 7).toString("base64url"))).toBeUndefined();
    expect(decodePasskeyUserHandle("bad!user")).toBeUndefined();

    // 5. 私钥：base64url 无填充 / standard base64 / b64. / PEM 均还原为一致 PKCS#8 P-256 DER；P-384 与 RSA 拒绝
    expect(decodePasskeyPrivateKey(keyB64Url)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(keyStdB64)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(`b64.${keyB64Url}`)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(pem)?.equals(der)).toBe(true);
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
    expect(decodePasskeyPrivateKey(p384)).toBeUndefined();

    // 6. toCdpCredential 输出规范标准 base64、小写无尾点 rpId，且 readPasskeys 兼容省略/null userHandle
    expect(normalizePasskeyRpId("  EXAMPLE.ORG. ")).toBe("example.org");
    const cdp = toCdpCredential({
      credentialId: uuid,
      rpId: "EXAMPLE.ORG.",
      userHandle: uhBytes.toString("base64url"),
      keyValue: keyB64Url,
      counter: 12,
      discoverable: true,
      userName: "alice@example.org",
    });
    expect(cdp).toEqual({
      credentialId: uuidBytes.toString("base64"),
      rpId: "example.org",
      privateKey: keyStdB64,
      userHandle: uhBytes.toString("base64"),
      signCount: 12,
      isResidentCredential: true,
      userName: "alice@example.org",
    });
    const parsedOmittedUh = readPasskeys([{ credentialId: uuid, rpId: "example.org", keyValue: keyB64Url, counter: 0, discoverable: true }]);
    expect(parsedOmittedUh).toHaveLength(1);
    expect(parsedOmittedUh[0]!.userHandle).toBe("");

    // 7. usablePasskeys 拦截坏 credentialId、超长 userHandle、溢出 counter 并给出脱敏原因
    const checked = usablePasskeys([
      key({ credentialId: "b64.#$%&" }),
      key({ userHandle: Buffer.alloc(65, 1).toString("base64") }),
      key({ counter: 0x1_0000_0000 }),
    ]);
    expect(checked.ok).toHaveLength(0);
    expect(checked.broken).toBe(3);
    expect(checked.issues).toEqual(["invalid_credential_id", "invalid_user_handle", "invalid_counter"]);
  });

  it("PasskeySession.mount deduplicates equivalent credentialIds across encodings and scrubs CDP errors without leaking secrets", async () => {
    const hob = makeHob();
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
    const uuid = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
    const uuidB64 = Buffer.from(uuid.replace(/-/g, ""), "hex").toString("base64");
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let failAddCredential = false;
    const fakeCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-dedup" };
        if (method === "WebAuthn.addCredential" && failAddCredential) {
          throw new Error(`Protocol error (WebAuthn.addCredential): Invalid parameters privateKey=${der.toString("base64")}`);
        }
        return {};
      },
      on: () => {},
      off: () => {},
      detach: async () => {},
    };
    const fakePage = {
      url: () => "https://example.org/login",
      context: () => ({ newCDPSession: async () => fakeCdp }),
    };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockResolvedValue({
      page: fakePage as any,
      browser: { on: () => {}, off: () => {} } as any,
      close: async () => {},
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      // 同一原始 credentialId 以 UUID 与 standard base64 两种编码并存时只装载一次（即使是 non-resident）
      const session = await PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [
          key({ credentialId: uuid, keyValue: der.toString("base64url"), discoverable: false }),
          key({ credentialId: uuidB64, keyValue: der.toString("base64"), discoverable: false }),
        ],
        purpose: "present",
      });
      expect(cdpCalls.filter((c) => c.method === "WebAuthn.addCredential")).toHaveLength(1);
      await session.dispose();

      // CDP 拒绝 addCredential 时：清除已挂虚拟认证器，且报错不泄露私钥与原始 Invalid parameters
      cdpCalls.length = 0;
      failAddCredential = true;
      let caught: unknown;
      try {
        await PasskeySession.mount(hob.runtime, "hob", {
          uris: ["https://example.org/"],
          expectedUrl: "https://example.org/login",
          host: "example.org",
          passkeys: [key({ credentialId: uuid, keyValue: der.toString("base64url") })],
          purpose: "present",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).not.toContain(der.toString("base64"));
      expect(msg).not.toContain("Invalid parameters");
      expect(cdpCalls.some((c) => c.method === "WebAuthn.removeVirtualAuthenticator")).toBe(true);
    } finally {
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("asserted 计数写回双重核对原条目与实际出示凭据：合法场景保留原编码与实时元数据，篡改/换站/换账号/冲突/不唯一均安全跳过且不泄露凭据", async () => {
    const hob = makeHob({}, { memory: "off" });
    type SimItem = {
      id: string;
      name: string;
      username: string;
      password: string;
      uris: Array<string | { uri: string; match?: number }>;
      folder?: string;
      notes?: string;
      passkeys: Array<Record<string, unknown>>;
    };

    const keyADer = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" });
    const keyBDer = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" });
    const keyAB64 = keyADer.toString("base64");
    const keyAB64Url = keyADer.toString("base64url");
    const keyBB64Url = keyBDer.toString("base64url");
    const uuidId = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
    const uuidRaw = Buffer.from(uuidId.replace(/-/g, ""), "hex");
    const uuidStdB64 = uuidRaw.toString("base64");
    const unpaddedRaw = Buffer.from([0xfb, 0xff, 0x3e, 0x3f, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const unpaddedId = unpaddedRaw.toString("base64url");
    const unpaddedB64Prefix = `b64.${unpaddedId}`;
    const unpaddedStdB64 = unpaddedRaw.toString("base64");
    const uhABytes = Buffer.from([0xfe, 0xff, 0x01, 0x02, 0x03, 0x04, 0x05]);
    const uhBBytes = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01, 0x02]);
    const uhAB64 = uhABytes.toString("base64");
    const uhAB64Url = uhABytes.toString("base64url");
    const uhBB64Url = uhBBytes.toString("base64url");
    const secretPw = "VaultOnlyPass#7719";
    const otherUser = "mallory-other@example.test";

    let items: SimItem[] = [];
    let saveCalls: Array<Record<string, unknown>> = [];

    // 纯模拟提供者：精确还原内置库与 Bitwarden 插件按精确字符串 credentialId 合并并覆盖 name/uris/username/folder 的行为
    const providersSpy = vi.spyOn(hob.runtime.plugins, "credentialProviders").mockImplementation((_assistantId, role) => {
      if (role === "list" || role === "secret" || role === "save") {
        return [
          { pluginId: "vault", providerName: "模拟内置库", toolName: `vault_${role}` },
          { pluginId: "bw", providerName: "模拟Bitwarden", toolName: `bw_${role}` },
        ] as any;
      }
      return [];
    });
    const callSpy = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args) => {
      const tool = provider.toolName;
      if (tool.endsWith("_list")) {
        return {
          logins: items.map((item) => ({
            id: item.id,
            name: item.name,
            username: item.username,
            uris: item.uris,
            ...(item.folder ? { folder: item.folder } : {}),
            hasPassword: Boolean(item.password),
            hasPasskey: item.passkeys.length > 0,
          })),
        };
      }
      if (tool.endsWith("_secret")) {
        const hit = items.find((item) => item.id === String(args.id));
        if (!hit) throw new Error("密码库里没有这个登录");
        return {
          username: hit.username,
          password: hit.password,
          ...(hit.notes !== undefined ? { notes: hit.notes } : {}),
          passkeys: hit.passkeys.map((pk) => ({ ...pk })),
        };
      }
      if (tool.endsWith("_save")) {
        saveCalls.push({ ...args });
        const hit = items.find((item) => item.id === String(args.id));
        if (!hit) throw new Error("密码库里没有这个登录");
        hit.name = String(args.name ?? hit.name);
        hit.username = String(args.username ?? hit.username);
        hit.password = String(args.password ?? hit.password);
        if (Array.isArray(args.uris)) hit.uris = args.uris.map((u) => String(u));
        if (args.folder !== undefined) hit.folder = String(args.folder);
        if (args.notes !== undefined) hit.notes = String(args.notes);
        if (Array.isArray(args.passkeys)) {
          const merged = hit.passkeys.map((e) => ({ ...e }));
          for (const incoming of args.passkeys as Array<Record<string, unknown>>) {
            const idx = merged.findIndex((c) => c.credentialId === incoming.credentialId);
            if (idx >= 0) merged[idx] = { ...merged[idx], ...incoming };
            else merged.push({ ...incoming });
          }
          hit.passkeys = merged;
        }
        return { id: hit.id };
      }
      throw new Error(`unexpected tool ${tool}`);
    });

    const makeCandidate = (provider: "vault" | "bw", overrides: Partial<FillLoginCandidate> = {}): FillLoginCandidate => ({
      provider,
      providerName: provider === "bw" ? "模拟Bitwarden" : "模拟内置库",
      id: "item-1",
      name: "IdP 账号",
      username: "alice@example.test",
      uris: ["https://idp.example.org/"],
      ...overrides,
    });
    const completedCheck = { phase: "completed" as const, reason: "ok" as const, host: "idp.example.org", pageUrl: "https://idp.example.org/done" };
    const rejectedCheck = { phase: "failed" as const, reason: "site_rejected" as const, host: "idp.example.org", pageUrl: "https://idp.example.org/login", siteError: "网站拒绝了本次签名" };
    const allSensitive = [secretPw, keyAB64, keyAB64Url, keyBB64Url, uhAB64, uhAB64Url, uhBB64Url, otherUser];
    const assertNoLeak = (settled: { result: string; tell?: string; flow: unknown }) => {
      const dump = JSON.stringify(settled);
      for (const s of allSensitive) expect(dump).not.toContain(s);
    };

    try {
      // 1a. 合法内置库标准 base64：写回计数，同时保留用户期间改名与新增的第二网址不被旧候选冲掉
      saveCalls = [];
      items = [{
        id: "item-1",
        name: "用户刚改的新名称",
        username: "alice@example.test",
        password: secretPw,
        uris: ["https://idp.example.org/", "https://backup.example.org/"],
        folder: "工作",
        passkeys: [{
          credentialId: uuidStdB64,
          rpId: "idp.example.org",
          userHandle: uhAB64,
          keyValue: keyAB64,
          counter: 3,
          discoverable: true,
          userName: "alice@example.test",
        }],
      }];
      const vaultOrig: PasskeyCredential = {
        credentialId: uuidStdB64,
        rpId: "idp.example.org",
        userHandle: uhAB64,
        keyValue: keyAB64,
        counter: 3,
        discoverable: true,
        userName: "alice@example.test",
      };
      const okVault = await settlePasskeyOutcome(hob.runtime, "hob", makeCandidate("vault"), "idp.example.org", {
        kind: "asserted",
        original: vaultOrig,
        credential: { credentialId: uuidStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: uhAB64, signCount: 4, isResidentCredential: true, userName: "alice@example.test" },
        check: completedCheck,
      });
      expect(okVault.flow).toMatchObject({ phase: "completed", reason: "ok" });
      expect(saveCalls).toHaveLength(1);
      expect(items[0]).toMatchObject({
        name: "用户刚改的新名称",
        uris: ["https://idp.example.org/", "https://backup.example.org/"],
        folder: "工作",
      });
      expect(items[0]!.passkeys).toHaveLength(1);
      expect(items[0]!.passkeys[0]).toMatchObject({ credentialId: uuidStdB64, counter: 4 });

      // 1b. 合法 Bitwarden 原生 UUID + base64url：写回计数并保留原始 UUID、base64url 与 rpName 元数据
      saveCalls = [];
      items = [{
        id: "item-1",
        name: "Bitwarden IdP",
        username: "alice@example.test",
        password: secretPw,
        uris: ["https://idp.example.org/"],
        passkeys: [{
          credentialId: uuidId,
          rpId: "IDP.EXAMPLE.ORG.",
          userHandle: uhAB64Url,
          keyValue: keyAB64Url,
          counter: 7,
          discoverable: true,
          userName: "alice@example.test",
          rpName: "IdP Custom Meta",
        }],
      }];
      const bwOrig: PasskeyCredential = {
        credentialId: uuidId,
        rpId: "IDP.EXAMPLE.ORG.",
        userHandle: uhAB64Url,
        keyValue: keyAB64Url,
        counter: 7,
        discoverable: true,
        userName: "alice@example.test",
      };
      const okBw = await settlePasskeyOutcome(hob.runtime, "hob", makeCandidate("bw"), "idp.example.org", {
        kind: "asserted",
        original: bwOrig,
        credential: { credentialId: uuidStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: uhAB64, signCount: 8, isResidentCredential: true, userName: "alice@example.test" },
        check: completedCheck,
      });
      expect(okBw.flow).toMatchObject({ phase: "completed", reason: "ok" });
      expect(saveCalls).toHaveLength(1);
      expect(items[0]!.passkeys).toHaveLength(1);
      expect(items[0]!.passkeys[0]).toMatchObject({
        credentialId: uuidId,
        keyValue: keyAB64Url,
        userHandle: uhAB64Url,
        rpName: "IdP Custom Meta",
        counter: 8,
      });

      // 1c. 同条目含等价编码别名（无填充 base64url + b64. 前缀，同一把钥匙/RP/userHandle/账号）：带 original 时精准更新原编码且零重复
      saveCalls = [];
      items = [{
        id: "item-1",
        name: "Alias Item",
        username: "alice@example.test",
        password: secretPw,
        uris: ["https://idp.example.org/"],
        passkeys: [
          { credentialId: unpaddedId, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64Url, counter: 4, discoverable: false, userName: "alice@example.test" },
          { credentialId: unpaddedB64Prefix, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64, counter: 4, discoverable: false, userName: "alice@example.test" },
        ],
      }];
      const aliasOrig: PasskeyCredential = { credentialId: unpaddedId, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64Url, counter: 4, discoverable: false, userName: "alice@example.test" };
      const okAlias = await settlePasskeyOutcome(hob.runtime, "hob", makeCandidate("bw"), "idp.example.org", {
        kind: "asserted",
        original: aliasOrig,
        credential: { credentialId: unpaddedStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: "", signCount: 5, isResidentCredential: false, userName: "alice@example.test" },
        check: completedCheck,
      });
      expect(okAlias.flow).toMatchObject({ phase: "completed", reason: "ok" });
      expect(saveCalls).toHaveLength(1);
      expect(items[0]!.passkeys).toHaveLength(2);
      expect(items[0]!.passkeys[0]).toMatchObject({ credentialId: unpaddedId, counter: 5 });
      expect(items[0]!.passkeys[1]).toMatchObject({ credentialId: unpaddedB64Prefix, counter: 4 });

      // 1d. 原编码被同步就地改写为唯一等价编码别名（同原始 ID 字节、同 RP、同私钥、同 userHandle、同账号、无冲突）：安全更新且不插重复项
      saveCalls = [];
      items = [{
        id: "item-1",
        name: "Reencoded Item",
        username: "alice@example.test",
        password: secretPw,
        uris: ["https://idp.example.org/"],
        passkeys: [
          { credentialId: unpaddedB64Prefix, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64Url, counter: 4, discoverable: false, userName: "alice@example.test" },
        ],
      }];
      const okReencoded = await settlePasskeyOutcome(hob.runtime, "hob", makeCandidate("bw"), "idp.example.org", {
        kind: "asserted",
        original: aliasOrig,
        credential: { credentialId: unpaddedStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: "", signCount: 6, isResidentCredential: false, userName: "alice@example.test" },
        check: completedCheck,
      });
      expect(okReencoded.flow).toMatchObject({ phase: "completed", reason: "ok" });
      expect(saveCalls).toHaveLength(1);
      expect(items[0]!.passkeys).toHaveLength(1);
      expect(items[0]!.passkeys[0]).toMatchObject({ credentialId: unpaddedB64Prefix, counter: 6 });

      // 2. 所有危险/变更/冲突场景：安全跳过回写（saveCalls === 0）、库内原样保留、无重复、无明文泄露、网站结果独立判断
      const baseAsserted = {
        kind: "asserted" as const,
        original: bwOrig,
        credential: { credentialId: uuidStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: uhAB64, signCount: 9, isResidentCredential: true, userName: "alice@example.test" },
      };
      const baseItem = (): SimItem => ({
        id: "item-1",
        name: "Bitwarden IdP",
        username: "alice@example.test",
        password: secretPw,
        uris: ["https://idp.example.org/"],
        passkeys: [{
          credentialId: uuidId,
          rpId: "idp.example.org",
          userHandle: uhAB64Url,
          keyValue: keyAB64Url,
          counter: 7,
          discoverable: true,
          userName: "alice@example.test",
        }],
      });

      const unsafeCases: Array<{
        label: string;
        setup: () => SimItem[];
        outcome?: typeof baseAsserted | { kind: "asserted"; original?: PasskeyCredential; credential: typeof baseAsserted.credential };
        check?: typeof completedCheck | typeof rejectedCheck;
      }> = [
        { label: "条目被删除", setup: () => [] },
        { label: "通行密钥被删除", setup: () => [{ ...baseItem(), passkeys: [] }] },
        {
          label: "条目被换站（uris 改到其他站点，原 name/uris 绝不被写回覆盖）",
          setup: () => [{ ...baseItem(), name: "新站点银行", uris: ["https://bank.example.net/"] }],
        },
        {
          label: "同编号但 rpId 变更",
          setup: () => {
            const it = baseItem();
            it.passkeys[0]!.rpId = "other.example.net";
            return [it];
          },
        },
        {
          label: "条目被换账号（login.username 变更）",
          setup: () => [{ ...baseItem(), username: otherUser }],
        },
        {
          label: "同编号但 passkey.userName 变更",
          setup: () => {
            const it = baseItem();
            it.passkeys[0]!.userName = otherUser;
            return [it];
          },
        },
        {
          label: "同编号但私钥 keyValue 变更",
          setup: () => {
            const it = baseItem();
            it.passkeys[0]!.keyValue = keyBB64Url;
            return [it];
          },
        },
        {
          label: "同编号但 userHandle 变更",
          setup: () => {
            const it = baseItem();
            it.passkeys[0]!.userHandle = uhBB64Url;
            return [it];
          },
        },
        {
          label: "条目内通行密钥被替换为另一把",
          setup: () => [{
            ...baseItem(),
            passkeys: [{ credentialId: "11111111-2222-4333-8444-555555555555", rpId: "idp.example.org", userHandle: uhBB64Url, keyValue: keyBB64Url, counter: 1, discoverable: true, userName: "alice@example.test" }],
          }],
        },
        {
          label: "已存在冲突的精确 ID（同条内 2 条相同精确 credentialId 字符串）",
          setup: () => {
            const it = baseItem();
            it.passkeys.push({ credentialId: uuidId, rpId: "other.example.net", userHandle: uhBB64Url, keyValue: keyBB64Url, counter: 1, discoverable: true, userName: otherUser });
            return [it];
          },
        },
        {
          label: "已存在冲突的精确 ID（首条损坏但同精确 ID，会误击中 provider findIndex）",
          setup: () => {
            const it = baseItem();
            it.passkeys.unshift({ credentialId: uuidId, rpId: "other.example.net", userHandle: "", keyValue: "", counter: -1 });
            return [it];
          },
        },
        {
          label: "同原始 ID 等价别名持有不同私钥冲突",
          setup: () => {
            const it = baseItem();
            it.passkeys.push({ credentialId: `b64.${uuidRaw.toString("base64url")}`, rpId: "idp.example.org", userHandle: uhAB64Url, keyValue: keyBB64Url, counter: 2, discoverable: true, userName: "alice@example.test" });
            return [it];
          },
        },
        {
          label: "归属不唯一：list 返回重复同 id 条目",
          setup: () => [baseItem(), { ...baseItem(), name: "重复编号另一条" }],
        },
        {
          label: "归属不唯一：无 original 且同条目有两条等价编码别名",
          setup: () => [{
            id: "item-1",
            name: "Two Aliases",
            username: "alice@example.test",
            password: secretPw,
            uris: ["https://idp.example.org/"],
            passkeys: [
              { credentialId: unpaddedId, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64Url, counter: 4, discoverable: false, userName: "alice@example.test" },
              { credentialId: unpaddedB64Prefix, rpId: "idp.example.org", userHandle: "", keyValue: keyAB64, counter: 4, discoverable: false, userName: "alice@example.test" },
            ],
          }],
          outcome: {
            kind: "asserted",
            credential: { credentialId: unpaddedStdB64, rpId: "idp.example.org", privateKey: keyAB64, userHandle: "", signCount: 5, isResidentCredential: false, userName: "alice@example.test" },
          },
        },
        {
          label: "双重核对失败：original 与实际出示 credential 的私钥不一致",
          setup: () => [baseItem()],
          outcome: {
            kind: "asserted",
            original: { ...bwOrig, keyValue: keyBB64Url },
            credential: baseAsserted.credential,
          },
        },
        {
          label: "网站拒签且条目已换站：同时保留站点失败判断与计数未存回",
          setup: () => [{ ...baseItem(), uris: ["https://bank.example.net/"] }],
          check: rejectedCheck,
        },
      ];

      for (const tc of unsafeCases) {
        saveCalls = [];
        items = tc.setup();
        const snapshotBefore = JSON.stringify(items);
        const check = tc.check ?? completedCheck;
        const settled = await settlePasskeyOutcome(hob.runtime, "hob", makeCandidate("bw"), "idp.example.org", {
          ...(tc.outcome ?? baseAsserted),
          check,
        });
        expect(saveCalls, tc.label).toHaveLength(0);
        expect(JSON.stringify(items), tc.label).toBe(snapshotBefore);
        expect(settled.result, tc.label).toMatch(/计数(?:没|未)存回/);
        expect(settled.tell, tc.label).toBeTruthy();
        if (check.phase === "completed") {
          expect(settled.flow, tc.label).toMatchObject({ phase: "completed", reason: "passkey_save_failed" });
        } else {
          expect(settled.flow, tc.label).toMatchObject({ phase: "failed", reason: "site_rejected" });
          expect(settled.result, tc.label).toContain("网站拒绝了验证");
        }
        assertNoLeak(settled);
      }
    } finally {
      providersSpy.mockRestore();
      callSpy.mockRestore();
      hob.close();
    }
  });
});
