import { origin } from "./desktop-browser-observe.ts";
import { createPrivateKey } from "node:crypto";
import type { Browser, CDPSession, Page, Response } from "playwright-core";
import type { CredentialUri, LoginTargetBinding, PasskeyCredential, Place } from "../../shared/types.ts";
import { assertBoundPageExclusive, desktopProfile, DesktopToolSession } from "./desktop-tools.ts";
import {
  assertCredentialAccountMatches,
  captureTargetBinding,
  LoginTargetMismatchError,
  observePostPasskeyAssertion,
  verifyTargetConsistency,
  type HttpErrorRecord,
  type LoginPageInfoLike,
  type PasskeyPostCheck,
} from "./login-flow.ts";
import type { HobRuntime } from "./runtime.ts";
import { displayHostOf, hostsMatch, matchCandidateUris, portOfUrl, parseUrl } from "./uri-match.ts";

/**
 * 通行密钥（WebAuthn）由 Hob 用 Chrome 调试协议的虚拟认证器出示：批准以后给这个助手的浏览器当前页面挂上认证器（ctap2、internal、
 * 驻留密钥、用户验证已通过），只装这个网站的钥匙，网站发起验证时由它回应；收到 credentialAsserted / credentialAdded 就存回、摘掉。
 *
 * 虚拟认证器的生命周期（Chrome 158 实测，见 docs/architecture.md「通行密钥」）：它跟着挂在页面上的 CDP 会话走，会话一断就没了，
 * 新会话是空的；只要会话不断，页面在同标签页里怎么跳（同源刷新、同站跨源、跨站往返换进程）它都在；它只回应这个标签页。
 * 所以这里连上以后一直握着连接等到网站回应或者超时，断开连接本身就是摘掉的第二道保险（用户接管云桌面时转发入口会断开它）。
 */

/** 挂着认证器等网站发起验证 / 注册，最多等这么久；环境变量 HOB_PASSKEY_WAIT_MS 可以改（测试用）。 */
export function passkeyWaitMs(): number {
  const value = Number(process.env.HOB_PASSKEY_WAIT_MS);
  return Number.isInteger(value) && value > 0 ? value : 120_000;
}

/** Chrome 调试协议 addCredential / getCredentials / credentialAdded / credentialAsserted 里的凭据。 */
export type CdpCredential = {
  credentialId: string;
  rpId: string;
  privateKey: string;
  userHandle: string;
  signCount: number;
  isResidentCredential: boolean;
  backupEligibility?: boolean;
  backupState?: boolean;
  userName?: string;
  userDisplayName?: string;
};

/** 调试协议事件带来的凭据：Playwright 的类型里 rpId、userHandle 等是可选的，这里按宽松的形状收。 */
export type ProtocolCredential = { credentialId?: string; rpId?: string; privateKey?: string; userHandle?: string; signCount?: number; isResidentCredential?: boolean; backupEligibility?: boolean; backupState?: boolean; userName?: string; userDisplayName?: string };

const UUID_CREDENTIAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STD_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_BASE64_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const MAX_CREDENTIAL_ID_BYTES = 1023;
const MAX_USER_HANDLE_BYTES = 64;
const MAX_SIGN_COUNT = 0xffffffff;

function decodeBase64Any(raw: string): Buffer | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const hasStd = /[+/]/.test(trimmed);
  const hasUrl = /[-_]/.test(trimmed);
  if (hasStd && hasUrl) return undefined;
  if (!(hasStd ? STD_BASE64_RE.test(trimmed) : URL_BASE64_RE.test(trimmed))) return undefined;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const unpadded = normalized.replace(/=+$/, "");
  if (!unpadded || unpadded.length % 4 === 1) return undefined;
  const padLen = (4 - (unpadded.length % 4)) % 4;
  const canonical = unpadded + "=".repeat(padLen);
  const buf = Buffer.from(canonical, "base64");
  if (!buf.length || buf.toString("base64") !== canonical) return undefined;
  return buf;
}

/** 规范化依赖方域名（小写、去首尾空白与末尾点号）。 */
export function normalizePasskeyRpId(rpId: string): string {
  return rpId.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * 解码凭据插件返回的通行密钥 credentialId 为原始字节：
 * - Bitwarden 原生格式：RFC 4122 UUID（先于裸 base64url 匹配，按大端十六进制还原为 16 字节，对应 guidToRawFormat）；
 * - Bitwarden 非 UUID/导入格式：`b64.` 前缀 + standard base64 / base64url；
 * - Hob 内置库及通用格式：裸 standard base64 或无填充 base64url。
 */
export function decodePasskeyCredentialId(raw: string): Buffer | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let buf: Buffer | undefined;
  if (trimmed.startsWith("b64.")) {
    buf = decodeBase64Any(trimmed.slice(4));
  } else if (UUID_CREDENTIAL_ID_RE.test(trimmed)) {
    buf = Buffer.from(trimmed.replace(/-/g, ""), "hex");
  } else {
    buf = decodeBase64Any(trimmed);
  }
  if (!buf || buf.length < 1 || buf.length > MAX_CREDENTIAL_ID_BYTES) return undefined;
  return buf;
}

/** 比较两个通行密钥 credentialId 是否代表同一组原始字节（兼容 UUID / b64. / base64url / standard base64 互比）。 */
export function samePasskeyCredentialId(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const da = decodePasskeyCredentialId(a);
  const db = decodePasskeyCredentialId(b);
  return Boolean(da && db && da.equals(db));
}

/** 解码通行密钥 userHandle（空串或省略返回空 Buffer；支持 b64. / base64url / standard base64，最长 64 字节）。 */
export function decodePasskeyUserHandle(raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw === null) return Buffer.alloc(0);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return Buffer.alloc(0);
  const body = trimmed.startsWith("b64.") ? trimmed.slice(4) : trimmed;
  const buf = decodeBase64Any(body);
  if (!buf || buf.length > MAX_USER_HANDLE_BYTES) return undefined;
  return buf;
}

/** 解码并校验 PKCS#8 ECDSA P-256 私钥，输出标准 DER 字节（兼容 base64url 无填充、standard base64、b64. 与 PEM）。 */
export function decodePasskeyPrivateKey(raw: string): Buffer | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    let key;
    if (trimmed.startsWith("-----BEGIN ")) {
      key = createPrivateKey({ key: trimmed, format: "pem" });
    } else {
      const body = trimmed.startsWith("b64.") ? trimmed.slice(4) : trimmed;
      const der = decodeBase64Any(body);
      if (!der) return undefined;
      key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    }
    // Node 把 P-256 叫 prime256v1（OpenSSL 的名字）；Chrome CDP 虚拟认证器仅支持 P-256
    if (key.asymmetricKeyType !== "ec" || !["prime256v1", "P-256", "secp256r1"].includes(String(key.asymmetricKeyDetails?.namedCurve))) {
      return undefined;
    }
    const exported = key.export({ format: "der", type: "pkcs8" });
    return Buffer.isBuffer(exported) ? exported : Buffer.from(exported);
  } catch {
    return undefined;
  }
}

function normalizePasskeyCounter(counter: number): number | undefined {
  if (!Number.isInteger(counter) || counter < 0 || counter > MAX_SIGN_COUNT) return undefined;
  return counter;
}

export type PasskeyValidationIssue =
  | "missing_rp_id"
  | "invalid_credential_id"
  | "invalid_private_key"
  | "invalid_user_handle"
  | "invalid_counter";

function convertPasskeyForCdp(passkey: PasskeyCredential): { cdp: CdpCredential } | { issue: PasskeyValidationIssue } {
  const rpId = normalizePasskeyRpId(passkey.rpId ?? "");
  if (!rpId) return { issue: "missing_rp_id" };
  const credId = decodePasskeyCredentialId(passkey.credentialId ?? "");
  if (!credId) return { issue: "invalid_credential_id" };
  const privateKeyDer = decodePasskeyPrivateKey(passkey.keyValue ?? "");
  if (!privateKeyDer) return { issue: "invalid_private_key" };
  const userHandle = decodePasskeyUserHandle(passkey.userHandle);
  if (!userHandle) return { issue: "invalid_user_handle" };
  const signCount = normalizePasskeyCounter(passkey.counter);
  if (signCount === undefined) return { issue: "invalid_counter" };
  return {
    cdp: {
      credentialId: credId.toString("base64"),
      rpId,
      privateKey: privateKeyDer.toString("base64"),
      userHandle: userHandle.toString("base64"),
      signCount,
      isResidentCredential: passkey.discoverable !== false,
      ...(passkey.userName ? { userName: passkey.userName } : {}),
    },
  };
}

/** 协议里的通行密钥（凭据插件 secret 返回的）→ 调试协议的凭据（全部二进制字段统一规范为 RFC 4648 standard base64）。 */
export function toCdpCredential(passkey: PasskeyCredential): CdpCredential {
  const res = convertPasskeyForCdp(passkey);
  if ("cdp" in res) return res.cdp;
  switch (res.issue) {
    case "missing_rp_id": throw new Error("通行密钥缺少有效的依赖方域名，无法挂到浏览器。");
    case "invalid_credential_id": throw new Error("通行密钥的凭据编号格式不受支持，无法挂到浏览器。");
    case "invalid_private_key": throw new Error("密码管理器里这条登录的通行密钥不是能用的 P-256 私钥，挂不上。");
    case "invalid_user_handle": throw new Error("通行密钥的用户标识格式不受支持或超过长度限制，无法挂到浏览器。");
    case "invalid_counter": throw new Error("通行密钥的签名计数无效，无法挂到浏览器。");
  }
}

/** 调试协议的凭据 → 协议里的通行密钥（存进密码管理器用）。 */
export function fromCdpCredential(credential: CdpCredential): PasskeyCredential {
  return {
    credentialId: credential.credentialId,
    rpId: credential.rpId,
    userHandle: credential.userHandle ?? "",
    keyValue: credential.privateKey,
    counter: credential.signCount,
    discoverable: credential.isResidentCredential !== false,
    ...(credential.userName ? { userName: credential.userName } : {}),
  };
}

/** 校验通行密钥能否被 Chrome 虚拟认证器加载（P-256 PKCS#8 私钥 + 合法 credentialId / userHandle / rpId / counter）。坏的不装，错误里不带任何凭据值。 */
export function usablePasskeys(passkeys: PasskeyCredential[]): { ok: PasskeyCredential[]; broken: number; issues: PasskeyValidationIssue[] } {
  const ok: PasskeyCredential[] = [];
  const issues: PasskeyValidationIssue[] = [];
  let broken = 0;
  for (const passkey of passkeys) {
    const res = convertPasskeyForCdp(passkey);
    if ("cdp" in res) {
      ok.push(passkey);
    } else {
      broken += 1;
      issues.push(res.issue);
    }
  }
  return { ok, broken, issues };
}

/** 这把钥匙能不能用在页面上：rpId 等于页面主机名，或者是它的上级域名（和网址匹配的基础域名规则一样，只认子域名）。 */
export function passkeysForHost(passkeys: PasskeyCredential[], host: string): PasskeyCredential[] {
  const page = normalizePasskeyRpId(host);
  return passkeys.filter((passkey) => {
    const rpId = normalizePasskeyRpId(passkey.rpId ?? "");
    return Boolean(rpId) && hostsMatch(page, rpId);
  });
}

export type PasskeyOutcome =
  /** 网站发起了验证，认证器已完成签名；credential 带着新的计数，original 为原密码库里的条目，check 为签名后的网站页面回查结论 */
  | { kind: "asserted"; credential: CdpCredential; original?: PasskeyCredential; check?: PasskeyPostCheck }
  /** 网站注册了一把新的钥匙（挂出来等登录时也可能碰到：助手点成了「添加」）；credential 带着私钥 */
  | { kind: "created"; credential: CdpCredential }
  /** 等到超时网站什么都没发起 */
  | { kind: "timeout" }
  /** 连接断了（用户接管云桌面、云桌面重启、标签页关了）：认证器跟着没了 */
  | { kind: "disconnected"; reason: string }
  /** 审批失效、任务停止或流程主动取消：仅清理认证器，不误报超时也不唤醒模型 */
  | { kind: "cancelled" };

/** 调试协议事件里的凭据 → 这里的 CdpCredential；缺关键字段的当没有。 */
function protocolCredential(credential: ProtocolCredential | undefined): CdpCredential | undefined {
  if (!credential || typeof credential.credentialId !== "string" || !credential.rpId || typeof credential.privateKey !== "string") return undefined;
  return {
    credentialId: credential.credentialId,
    rpId: credential.rpId,
    privateKey: credential.privateKey,
    userHandle: typeof credential.userHandle === "string" ? credential.userHandle : "",
    signCount: typeof credential.signCount === "number" ? credential.signCount : 0,
    isResidentCredential: credential.isResidentCredential === true,
    ...(credential.userName ? { userName: credential.userName } : {}),
    ...(credential.userDisplayName ? { userDisplayName: credential.userDisplayName } : {}),
  };
}

/** 挂着认证器的这一次：等网站回应，用完（或超时）dispose 摘掉。 */
export class PasskeySession {
  private timer?: NodeJS.Timeout;
  private settled = false;
  private settlingAssertion = false;
  private authenticatorRemoved = false;
  private resolveDone!: (outcome: PasskeyOutcome) => void;
  readonly done: Promise<PasskeyOutcome>;
  private closed = false;
  private readonly httpErrors: HttpErrorRecord[] = [];
  private readonly onResponse?: (response: Response) => void;
  private readonly onAsserted: (event: { credential?: ProtocolCredential }) => void;
  private readonly onAdded: (event: { credential?: ProtocolCredential }) => void;
  private readonly onSessionClosed: () => void;
  private readonly onBrowserGone: () => void;

  private constructor(
    private readonly session: DesktopToolSession,
    private readonly close: () => Promise<void>,
    private readonly page: Page,
    private readonly cdp: CDPSession,
    private readonly browser: Browser,
    private readonly authenticatorId: string,
    waitMs: number,
    meta: {
      expectedHost: string;
      uris: CredentialUri[];
      beforeUrl: string;
      expectedUsername?: string;
      readPageInfo?: (page: Page) => Promise<LoginPageInfoLike>;
      mountedOriginals: Map<string, PasskeyCredential>;
    },
  ) {
    this.done = new Promise<PasskeyOutcome>((resolve) => { this.resolveDone = resolve; });
    if (typeof page.on === "function") {
      this.onResponse = (response: Response) => {
        try {
          const status = response.status();
          if (status < 400) return;
          const req = response.request();
          const resourceType = req.resourceType();
          if (resourceType !== "document" && resourceType !== "fetch" && resourceType !== "xhr") return;
          const resUrl = response.url();
          const parsed = parseUrl(resUrl);
          if (!parsed) return;
          const hostOk = hostsMatch(parsed.hostname.toLowerCase(), meta.expectedHost)
            || hostsMatch(meta.expectedHost, parsed.hostname.toLowerCase())
            || Boolean(matchCandidateUris(meta.uris, resUrl));
          if (!hostOk) return;
          this.httpErrors.push({ status, url: resUrl.split("?")[0]!, method: req.method() });
        } catch { /* ignore */ }
      };
      page.on("response", this.onResponse);
    }
    this.onAsserted = (event) => {
      const credential = protocolCredential(event.credential);
      if (!credential || this.settled || this.settlingAssertion) return;
      this.settlingAssertion = true;
      if (this.timer) clearTimeout(this.timer);
      void this.settleAssertion(credential, meta);
    };
    this.onAdded = (event) => { const credential = protocolCredential(event.credential); if (credential) this.finish({ kind: "created", credential }); };
    this.onSessionClosed = () => { if (!this.settlingAssertion) this.finish({ kind: "disconnected", reason: "和页面的调试连接断了" }); };
    this.onBrowserGone = () => { if (!this.settlingAssertion) this.finish({ kind: "disconnected", reason: "和云桌面的连接断了（用户可能接管了云桌面，或者云桌面重启了）" }); };
    cdp.on("WebAuthn.credentialAsserted", this.onAsserted);
    cdp.on("WebAuthn.credentialAdded", this.onAdded);
    cdp.on("close", this.onSessionClosed);
    browser.on("disconnected", this.onBrowserGone);
    this.timer = setTimeout(() => this.finish({ kind: "timeout" }), waitMs);
    this.timer.unref();
  }

  private async removeAuthenticatorOnce(): Promise<void> {
    if (this.authenticatorRemoved) return;
    this.authenticatorRemoved = true;
    try { await this.cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: this.authenticatorId }); } catch { /* 会话已经断了 */ }
  }

  private async settleAssertion(
    credential: CdpCredential,
    meta: {
      expectedHost: string;
      uris: CredentialUri[];
      beforeUrl: string;
      expectedUsername?: string;
      readPageInfo?: (page: Page) => Promise<LoginPageInfoLike>;
      mountedOriginals: Map<string, PasskeyCredential>;
    },
  ): Promise<void> {
    // 签名完成后立刻摘除虚拟认证器，防止后续误自动响应第二次 get()，同时短暂观察网站验签结果
    await this.removeAuthenticatorOnce();
    const readInfo = meta.readPageInfo ?? (async (targetPage: Page): Promise<LoginPageInfoLike> => {
      const url = targetPage.url();
      const parsed = parseUrl(url);
      return {
        url,
        pageUrl: url,
        host: parsed?.hostname.toLowerCase() ?? meta.expectedHost,
        port: parsed ? portOfUrl(parsed) : "",
        frameUrl: url,
        frameOrdinal: 0,
        inputs: [],
      };
    });
    let check: PasskeyPostCheck | undefined;
    try {
      check = await observePostPasskeyAssertion({
        page: this.page,
        expectedHost: meta.expectedHost,
        expectedUsername: meta.expectedUsername,
        uris: meta.uris,
        httpErrors: this.httpErrors,
        beforeUrl: meta.beforeUrl,
        isAborted: () => this.closed || this.settled,
        readPageInfo: readInfo,
      });
    } catch {
      check = { phase: "submitted", reason: "passkey_asserted", host: meta.expectedHost, pageUrl: origin(meta.beforeUrl) };
    }
    const original = meta.mountedOriginals.get(credential.credentialId)
      ?? [...meta.mountedOriginals.values()].find((item) => samePasskeyCredentialId(item.credentialId, credential.credentialId));
    // 不可发现的钥匙签名后，Chrome 的事件里不带 userHandle（挂载时给了也不带）：按挂上去的那把补回来，
    // 不然写回时会当成另一把钥匙，计数存不下来，网站下次看到计数没涨就拒绝登录
    const signed = original && !credential.isResidentCredential && !credential.userHandle
      ? { ...credential, userHandle: toCdpCredential(original).userHandle }
      : credential;
    this.finish({ kind: "asserted", credential: signed, ...(original ? { original } : {}), check });
  }

  private finish(outcome: PasskeyOutcome): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.resolveDone(outcome);
  }

  /** 挂载所在的云桌面屏幕 id。 */
  get screenId(): string { return this.session.screenId; }
  /** 关联任务 id（任务发起的通行密钥挂载）。 */
  get ownerJobId(): string | undefined { return this.session.ownerJobId; }

  /**
   * 连上当前页面，核对网址（用户批准期间页面可能跳走，对不上按仿冒页处理），挂上认证器，装上这个网站的钥匙。
   * 坏的私钥不装；出示时一把都装不上报错，注册（purpose 是 create）时挂的就是空的认证器。
   */
  static async mount(
    runtime: HobRuntime,
    assistantId: string,
    options: {
      uris: CredentialUri[];
      expectedUrl?: string;
      host: string;
      passkeys: PasskeyCredential[];
      /** 可选延迟取凭据回调：先完成授权等待后的页面/文档/表单/账号核对，再取私钥，取完后二次核对无漂移再挂认证器。 */
      loadPasskeys?: () => Promise<{ passkeys: PasskeyCredential[]; username?: string }>;
      purpose: "present" | "create";
      screenId?: string;
      ownerJobId?: string;
      place?: Place;
      assertScreenUnchanged?: () => void;
      expectedUsername?: string;
      targetBinding?: LoginTargetBinding;
      readPageInfo?: (page: Page) => Promise<LoginPageInfoLike>;
    },
  ): Promise<PasskeySession> {
    const screenId = options.screenId ?? runtime.desktopScreens?.primaryScreenId(assistantId) ?? desktopProfile(assistantId);
    const meta = runtime.desktopScreens?.resolve(screenId);
    if (runtime.desktopScreens && (!meta || meta.assistantId !== assistantId)) {
      throw new Error("目标云桌面屏幕不存在或不属于当前助手。");
    }
    options.assertScreenUnchanged?.();
    const user = options.ownerJobId || options.place
      ? { ...(options.ownerJobId ? { jobId: options.ownerJobId } : {}), ...(options.place ? { place: options.place } : {}) }
      : undefined;
    const session = new DesktopToolSession(
      runtime,
      assistantId,
      false,
      undefined,
      false,
      undefined,
      user,
      { screenId, ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}) },
    );
    const sameHostOrigins = [
      options.expectedUrl,
      options.host,
      options.targetBinding?.pageOrigin,
      options.targetBinding?.frameOrigin,
    ].filter((item): item is string => Boolean(item));
    const expectedParsed = parseUrl(options.expectedUrl ?? options.host);
    const expectedHost = (expectedParsed?.hostname ?? options.host).toLowerCase().replace(/\.$/, "");
    const expectedPort = options.expectedUrl && expectedParsed ? portOfUrl(expectedParsed) : (expectedParsed?.port || undefined);

    const checkHostMatches = (rawUrl: string): string => {
      const parsed = parseUrl(rawUrl);
      const currentHost = parsed ? parsed.hostname.toLowerCase().replace(/\.$/, "") : "";
      const samePage = currentHost === expectedHost && (expectedPort === undefined || (parsed ? portOfUrl(parsed) : "") === expectedPort) && matchCandidateUris(options.uris, rawUrl) !== null;
      if (!samePage) throw new Error(`当前页面是 ${displayHostOf(rawUrl) ?? currentHost}，和保存的网址对不上，可能是仿冒的页面。`);
      return currentHost;
    };

    const minimalInfoFor = (targetPage: Page, currentHost: string): LoginPageInfoLike => {
      const url = targetPage.url();
      const parsed = parseUrl(url);
      return {
        url,
        pageUrl: url,
        host: currentHost,
        port: parsed ? portOfUrl(parsed) : "",
        frameUrl: url,
        frameOrdinal: 0,
        inputs: [],
      };
    };

    let handle: Awaited<ReturnType<DesktopToolSession["openCurrentPage"]>> | undefined;
    let cdp: CDPSession | undefined;
    let authenticatorId: string | undefined;
    try {
      handle = await session.openCurrentPage(options.expectedUrl ?? options.host, {
        ...(options.targetBinding?.targetId ? { targetId: options.targetBinding.targetId } : {}),
        rejectSameHostAmbiguity: true,
        sameHostOrigins,
        ...(options.targetBinding?.inSubframe !== undefined ? { inSubframe: options.targetBinding.inSubframe } : {}),
      });
      options.assertScreenUnchanged?.();
      const page = handle.page;
      let currentHost = checkHostMatches(page.url());
      const canInspectTarget = Boolean(options.targetBinding || (options.readPageInfo && typeof page.mainFrame === "function"));
      let beforeSecretBinding: LoginTargetBinding | undefined = options.targetBinding;
      if (canInspectTarget) {
        const infoBefore = options.readPageInfo ? await options.readPageInfo(page) : minimalInfoFor(page, currentHost);
        const liveBefore = await captureTargetBinding(page, infoBefore, {
          ...(options.targetBinding?.expectedKind ? { expectedKind: options.targetBinding.expectedKind } : {}),
          ...(options.targetBinding?.inSubframe !== undefined ? { expectSubframe: options.targetBinding.inSubframe } : {}),
        });
        verifyTargetConsistency({
          expectedBinding: options.targetBinding,
          live: liveBefore,
          expectedUsername: options.expectedUsername,
          allowForwardStep: false,
        });
        beforeSecretBinding = { ...(options.targetBinding ?? {}), ...liveBefore.binding };
      }

      let resolvedPasskeys = options.passkeys;
      let resolvedUsername = options.expectedUsername;
      if (options.loadPasskeys) {
        const loaded = await options.loadPasskeys();
        options.assertScreenUnchanged?.();
        assertCredentialAccountMatches(options.expectedUsername, loaded.username);
        resolvedPasskeys = loaded.passkeys;
        resolvedUsername = loaded.username || options.expectedUsername;

        // 取凭据等待后二次核对：目标标签页、文档、原 frame、表单与页面账号必须未漂移
        await assertBoundPageExclusive(page, {
          targetId: beforeSecretBinding?.targetId,
          site: options.expectedUrl ?? options.host,
          sameHostOrigins,
          ...(beforeSecretBinding?.inSubframe !== undefined ? { inSubframe: beforeSecretBinding.inSubframe } : {}),
        });
        currentHost = checkHostMatches(page.url());
        if (canInspectTarget) {
          const infoAfter = options.readPageInfo ? await options.readPageInfo(page) : minimalInfoFor(page, currentHost);
          const liveAfter = await captureTargetBinding(page, infoAfter, {
            ...(beforeSecretBinding?.inSubframe !== undefined ? { expectSubframe: beforeSecretBinding.inSubframe } : {}),
          });
          verifyTargetConsistency({
            expectedBinding: beforeSecretBinding,
            live: liveAfter,
            expectedUsername: resolvedUsername,
            allowForwardStep: false,
          });
        }
      }

      const hostPasskeys = passkeysForHost(resolvedPasskeys, currentHost);
      // 条目账号已在取密后核对。WebAuthn 的 userName 是站内名称，可以不同。
      const { ok, broken, issues } = usablePasskeys(hostPasskeys);
      // 规范化后按原始 credentialId 字节与可发现 (rpId, userHandle) 双重去重（Chrome 遇到重复 ID 或同用户双可发现钥匙都会报错）
      const seenCredentialIds = new Set<string>();
      const seenResident = new Set<string>();
      const loadable: Array<{ original: PasskeyCredential; cdp: CdpCredential }> = [];
      for (const passkey of ok) {
        const cdpCred = toCdpCredential(passkey);
        if (seenCredentialIds.has(cdpCred.credentialId)) continue;
        if (cdpCred.isResidentCredential !== false) {
          const residentKey = `${cdpCred.rpId}:${cdpCred.userHandle}`;
          if (seenResident.has(residentKey)) continue;
          seenResident.add(residentKey);
        }
        seenCredentialIds.add(cdpCred.credentialId);
        loadable.push({ original: passkey, cdp: cdpCred });
      }
      if (!loadable.length && options.purpose !== "create") {
        if (broken) {
          const onlyBadKey = issues.every((issue) => issue === "invalid_private_key");
          throw new Error(
            onlyBadKey
              ? "密码管理器里这条登录的通行密钥不是能用的 P-256 私钥，挂不上。"
              : "密码管理器里这条登录的通行密钥格式不受支持（凭据编号、用户标识或私钥格式异常），无法挂到浏览器。",
          );
        }
        throw new Error(`密码管理器里这条登录没有存 ${currentHost} 的通行密钥。`);
      }
      cdp = await page.context().newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      const added = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      authenticatorId = added.authenticatorId;
      const mountedOriginals = new Map<string, PasskeyCredential>();
      for (const item of loadable) {
        try {
          await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: item.cdp });
          mountedOriginals.set(item.cdp.credentialId, item.original);
        } catch {
          throw new Error("浏览器虚拟认证器拒绝加载这条通行密钥（参数格式或密钥类型不受支持），已停止出示。");
        }
      }
      const mounted = new PasskeySession(session, handle.close, page, cdp, handle.browser, authenticatorId, passkeyWaitMs(), {
        expectedHost: currentHost,
        uris: options.uris,
        beforeUrl: page.url(),
        expectedUsername: resolvedUsername,
        ...(options.readPageInfo ? { readPageInfo: options.readPageInfo } : {}),
        mountedOriginals,
      });
      void mounted.done.then(() => { void mounted.dispose(); });
      return mounted;
    } catch (error) {
      if (cdp && authenticatorId) {
        await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => {});
      }
      if (cdp) await cdp.detach().catch(() => {});
      await handle?.close();
      await session.dispose();
      if (error instanceof Error && (error as { code?: unknown }).code === "LOGIN_TARGET_CHANGED") {
        throw new LoginTargetMismatchError("target_changed", error.message);
      }
      throw error;
    }
  }

  /** 挂上的是哪几把钥匙（调试协议里的凭据）。 */
  async credentials(): Promise<CdpCredential[]> {
    if (this.closed) return [];
    try { return ((await this.cdp.send("WebAuthn.getCredentials", { authenticatorId: this.authenticatorId })) as { credentials: CdpCredential[] }).credentials; }
    catch { return []; }
  }

  /** 摘掉认证器、断开连接；怎么调都不报错。显式取消时传 "cancelled"，避免误报超时。 */
  async dispose(mode: "timeout" | "cancelled" = "cancelled"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finish(mode === "timeout" ? { kind: "timeout" } : { kind: "cancelled" });
    if (this.onResponse && typeof this.page.off === "function") this.page.off("response", this.onResponse);
    this.cdp.off("WebAuthn.credentialAsserted", this.onAsserted);
    this.cdp.off("WebAuthn.credentialAdded", this.onAdded);
    this.cdp.off("close", this.onSessionClosed);
    this.browser.off("disconnected", this.onBrowserGone);
    await this.removeAuthenticatorOnce();
    try { await this.cdp.detach().catch(() => {}); } catch { /* 已经断开 */ }
    await this.close();
    await this.session.dispose();
  }
}

/** 所有挂着的认证器（按审批 id），测试收尾和进程退出时摘掉。 */
const mounted = new WeakMap<HobRuntime, Map<string, PasskeySession>>();

/** 挂着认证器的那一次登记在这里，stopPasskeySessions 能一起摘掉；可选等收尾落盘完成再移除，避免并发读取旧结果。 */
export function trackPasskeySession(runtime: HobRuntime, key: string, passkey: PasskeySession, settled?: Promise<unknown>): void {
  let map = mounted.get(runtime);
  if (!map) mounted.set(runtime, map = new Map());
  const previous = map.get(key);
  if (previous && previous !== passkey) void previous.dispose("cancelled").catch(() => {});
  map.set(key, passkey);
  const done = settled ?? passkey.done;
  void done.finally(() => {
    const currentMap = mounted.get(runtime);
    if (currentMap?.get(key) === passkey) currentMap.delete(key);
  });
}

/** 现在挂着哪几次（测试看「没一直挂着」）。 */
export function passkeySessions(runtime: HobRuntime): PasskeySession[] {
  return [...(mounted.get(runtime)?.values() ?? [])];
}

/** 这个助手能不能用通行密钥：云桌面开着，助手有一个声明了能存取通行密钥的凭据插件（list / secret / save 都在）。开关开不开都算：关着时调了会说明开关在哪。 */
export function passkeysAvailable(runtime: HobRuntime, assistantId: string): boolean {
  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) return false;
  return runtime.plugins.credentialProviders(assistantId, "list").some((provider) => {
    const roles = runtime.plugins.credentialRolesForPlugin(provider.pluginId);
    return roles.includes("secret") && roles.includes("save") && runtime.plugins.supportsPasskeys(provider.pluginId);
  });
}

/** 摘掉指定审批/键对应的通行密钥认证器。 */
export async function disposePasskeySessionByKey(runtime: HobRuntime, key: string): Promise<void> {
  const map = mounted.get(runtime);
  const session = map?.get(key);
  if (!session) return;
  map?.delete(key);
  await session.dispose("cancelled").catch(() => {});
}

/** 摘掉属于指定任务的全部挂载通行密钥认证器。 */
export async function disposePasskeySessionsForJob(runtime: HobRuntime, jobId: string): Promise<void> {
  const map = mounted.get(runtime);
  if (!map) return;
  const targets: Array<[string, PasskeySession]> = [];
  for (const [key, session] of map) {
    if (session.ownerJobId === jobId) targets.push([key, session]);
  }
  for (const [key] of targets) map.delete(key);
  await Promise.all(targets.map(([, session]) => session.dispose("cancelled").catch(() => {})));
}

/** 摘掉所有认证器（测试收尾、进程退出）；不等它们摘完。 */
export function stopPasskeySessions(runtime: HobRuntime): void {
  const sessions = [...(mounted.get(runtime)?.values() ?? [])];
  mounted.get(runtime)?.clear();
  for (const session of sessions) void session.dispose("cancelled").catch(() => {});
}
