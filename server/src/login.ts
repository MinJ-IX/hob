import type { Frame, Page } from "playwright-core";
import { t } from "../../shared/i18n.ts";
import type { Approval, ApprovalOption, CredentialUri, FillLoginApproval, FillLoginCandidate, LoginApprovalScope, LoginAuthorizedMethod, LoginAutoEntry, LoginEntryApproval, LoginFlowState, LoginTargetBinding, PasskeyCredential, Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { Type } from "typebox";
import { desktopProfile, DesktopToolSession, openDesktopBrowserScreen, assertBoundPageExclusive } from "./desktop-tools.ts";
import { origin as sanitizeLoginUrl, pageInfo, windows, describePage, type PageInfo, type Selection } from "./desktop-browser-observe.ts";
import { readCachedScreenNativeUi } from "./desktop-browser-ui.ts";
export { pageInfo, sanitizeLoginUrl, type PageInfo };
import { readLoginAuto, saveLoginAuto, savedLoginScope, restrictLoginScope } from "./login-auto.ts";
import {
  canUseForPasskeyLogin,
  canUseForPasswordLogin,
  canUseForTotpLogin,
  formatUnavailableNote,
  groupFillCandidates,
  queryCredentialCandidates,
  resolveEntryProvider,
  secretDisabledQueriedProviders,
  selectEntryProviders,
  summarizeQueryFailure,
  summarizeRequestedProviderFailure,
  type CredentialQueryIntent,
  type CredentialQueryOptions,
  type CredentialQueryResult,
} from "./login-credentials.ts";
import {
  buildPasskeySettlement,
  cancelLoginFlowsForScreen,
  captureTargetBinding,
  requireFrameOf,
  runLoginStep,
  type LoginExecutionAuthorization,
} from "./login-flow.ts";
import {
  PasskeySession,
  decodePasskeyCredentialId,
  decodePasskeyPrivateKey,
  decodePasskeyUserHandle,
  fromCdpCredential,
  normalizePasskeyRpId,
  passkeyWaitMs,
  samePasskeyCredentialId,
  trackPasskeySession,
  type CdpCredential,
  type PasskeyOutcome,
} from "./passkey.ts";
import {
  URI_MATCH_NEVER,
  URI_MATCH_REGEX,
  credentialUriText,
  displayHostOf,
  effectiveMatchMode,
  hostnameOf,
  hostsMatch,
  matchCandidateUris,
  normalizeCredentialUris,
  parseUrl,
  portOfUrl,
  urisMatchUrl,
} from "./uri-match.ts";

export {
  canUseForPasskeyLogin,
  canUseForPasswordLogin,
  canUseForTotpLogin,
  groupFillCandidates,
  hostsMatch,
  queryCredentialCandidates,
  resolveEntryProvider,
  selectEntryProviders,
  type CredentialQueryIntent,
  type CredentialQueryOptions,
  type CredentialQueryResult,
};

export function loginParameters(credentials: boolean) {
  const ref = Type.Optional(Type.String());
  return Type.Object({ site: Type.String(), reason: Type.String(), ...(credentials ? {
    account: Type.Optional(Type.String()), action: Type.Optional(Type.Union([Type.Literal("inspect"), Type.Literal("password"), Type.Literal("totp"), Type.Literal("password_totp"), Type.Literal("passkey"), Type.Literal("self")])),
    form: ref, usernameField: ref, codeField: ref, submitter: ref, submit: Type.Optional(Type.Boolean()),
  } : {}) });
}
export const LOGIN_DESCRIPTION = "登录已打开的云桌面网站。site 填目标网址，reason 写用途，account 可指定账号。action 默认 inspect 只看脱敏结构，password 填账号或密码，totp 填验证器码，password_totp 同页填两者，passkey 挂通行密钥，self 请本人操作。多表单填 form，多按钮填 submitter，无标记账号或验证码框填 usernameField 或 codeField，均用本次快照中的 ref。submit 默认对原生安全 POST 表单按批准范围提交，现代 SPA / 无 <form> 等非原生提交表单仅安全填写（由你点击登录按钮），false 仅填写。详见 Hob 使用手册。";
/** 没有凭据插件时的说明：只请用户自己登录。 */
export const LOGIN_DESCRIPTION_PLAIN = "请用户在云桌面里登录一个网站：会出一张卡，用户登录完会告诉你；共享登录屏幕之间共用登录态，独立登录屏幕各自单独保存。site 写哪个网站，reason 一句话写为什么要登录。";

export type LoginPreparation =
  | { kind: "message"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "mismatch"; text: string; approval: FillLoginApproval }
  | { kind: "approval"; approval: FillLoginApproval; title: string; detail: string; totp?: boolean; passkey?: boolean; isolated?: boolean }
  | { kind: "entry"; approval: LoginEntryApproval; title: string; detail: string }
  | { kind: "self"; title: string; note?: string; detail?: string };

export type LoginCredentials = { username: string; password: string; totp?: string };
export type FillLoginResult = {
  kind: "filled" | "username" | "totp";
  host: string;
  scope: string;
  username: string;
  text: string;
  flow?: LoginFlowState;
  steps?: string[];
};
export interface LoginDesktopTarget {
  screenId?: string;
  ownerJobId?: string;
  place?: Place;
  /** 审批触发的执行用于绑定与失效清理。 */
  approvalId?: string;
  /** 审批出卡或已有授权检查起点采集的脱敏目标上下文（页签、文档、frame、表单与账号），执行期严格核对。 */
  targetBinding?: LoginTargetBinding;
  /** 本次批准/预期的目标账号（用于前后页面与凭据库返回账号一致性核对）。 */
  expectedUsername?: string;
  /** 本次调用获准的纯代码推进范围；缺省时沿用当前能力做自动推进（旧版无 scope 审批卡在 actions.ts 显式传 autoSubmit: false）。 */
  authorization?: LoginExecutionAuthorization;
  /** 可选：调用方在异步步骤后复核会话是否已切屏或屏幕已失效，避免对旧屏继续操作或出卡。 */
  assertScreenUnchanged?: () => void;
}
export interface LoginDecisionOptions extends Selection {
  action?: "inspect" | "password" | "totp" | "password_totp" | "passkey" | "self";
  submit?: boolean;
  place?: Place;
  screenId?: string;
  ownerJobId?: string;
  assertScreenUnchanged?: () => void;
  /** 显式限定只从指定凭据提供者查询（不可用时绝不擅自换库） */
  providerId?: string;
  /** 本流程中用户已明确选过的候选（仅同授权边界内用于排序，不扩大授权） */
  preferredCandidate?: { provider: string; id: string };
  /** 单个凭据提供者的独立查询超时（毫秒） */
  timeoutMs?: number;
}

/** 登录备注的长度上限（录入卡、抓到的登录、插件详情页共用）。 */
export const MAX_LOGIN_NOTES = 2000;

const RECENT_MS = 10 * 60 * 1000;
const recentAllowed = new WeakMap<HobRuntime, Map<string, { until: number; grant: LoginApprovalScope; binding: LoginTargetBinding }>>();

function resolveScreenId(runtime: HobRuntime, assistantId: string, screenId?: string): string {
  return screenId ?? runtime.desktopScreens?.primaryScreenId(assistantId) ?? desktopProfile(assistantId);
}

/** 当前屏幕是否启用独立登录隔离：独立屏跳过跨屏「以后都允许」（autoFor），防止误填主账号。 */
export function isIsolatedScreen(runtime: HobRuntime, screenId: string): boolean {
  return runtime.desktopScreens?.resolve(screenId)?.loginIsolation === "isolated";
}

/** 校验目标屏幕仍存在且归属当前助手（测试里的轻量 mock 无 desktopScreens 时跳过）。 */
export function assertScreenBelongsToAssistant(runtime: HobRuntime, assistantId: string, screenId: string): void {
  const screens = runtime.desktopScreens;
  if (!screens) return;
  const meta = screens.resolve(screenId);
  if (!meta || meta.assistantId !== assistantId) {
    throw new Error("目标云桌面屏幕不存在或不属于当前助手。");
  }
}

/** 清理屏幕授权和窗口缓存，并中止在途登录。 */
export function clearLoginScreenCache(runtime: HobRuntime, screenId: string): void {
  cancelLoginFlowsForScreen(runtime, screenId, "screen_changed");
  const prefix = `${screenId}:`;
  const entries = recentAllowed.get(runtime);
  if (entries) for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
}

function desktopSessionOptions(screenId: string, ownerJobId?: string): { screenId: string; ownerJobId?: string } {
  return ownerJobId ? { screenId, ownerJobId } : { screenId };
}

function candidateKey(candidate: Pick<FillLoginCandidate, "provider" | "id">): string {
  return `${candidate.provider}:${candidate.id}`;
}

function recentKey(screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username = ""): string {
  return `${screenId}:${JSON.stringify([candidate.provider, candidate.id, username, scope])}`;
}

function autoFor(home: string, candidate: FillLoginCandidate, scope: string): LoginAutoEntry | undefined {
  return readLoginAuto(home).find((entry) => entry.provider === candidate.provider && entry.itemId === candidate.id && entry.host === scope && entry.username === candidate.username);
}

function markRecent(runtime: HobRuntime, screenId: string, candidate: FillLoginCandidate, scope: string, grant: LoginApprovalScope, binding: LoginTargetBinding, place?: Place, jobId?: string) {
  let entries = recentAllowed.get(runtime);
  if (!entries) recentAllowed.set(runtime, entries = new Map());
  entries.set(recentKey(screenId,candidate,scope,JSON.stringify([candidate.username,candidate.service,place?.groupId,place?.topicId,jobId])), {until:Date.now()+RECENT_MS,grant,binding});
}

function continuation(runtime: HobRuntime, screenId:string, candidate: FillLoginCandidate, scope:string, info:PageInfo, target:LoginDesktopTarget) {
  const key = recentKey(screenId,candidate,scope,JSON.stringify([candidate.username,candidate.service,target.place?.groupId,target.place?.topicId,target.ownerJobId]));
  const prior = recentAllowed.get(runtime)?.get(key);
  if (!prior || prior.until < Date.now() || !info.targetBinding) return;
  if (Object.entries(prior.binding).every(([k,v]) => info.targetBinding![k as keyof LoginTargetBinding] === v)) return prior.grant;
}

/** 只复用同一条目的一次完整批准。近期单次批准优先，不能拼接永久授权补齐缺少的方式。 */
function executionForGrant(grant: LoginApprovalScope): LoginExecutionAuthorization {
  return { autoSubmit: grant.autoSubmit === true, allowTotp: grant.methods.includes("totp"), allowPassword: grant.methods.includes("password") };
}

function approvedCandidates(runtime: HobRuntime, screenId: string, candidates: FillLoginCandidate[], info: PageInfo, method: LoginAuthorizedMethod, target: LoginDesktopTarget) {
  const isolated = isIsolatedScreen(runtime, screenId);
  return candidates.flatMap((candidate) => {
    const hit = matchCandidateUris(candidate.uris, info.url);
    if (!hit) return [];
    let scope = continuation(runtime, screenId, candidate, hit.scope, info, target);
    if (!scope && !isolated) {
      const prior = autoFor(runtime.home, candidate, hit.scope);
      if (prior) scope = savedLoginScope(prior, method);
    }
    if (!scope) return [];
    const grant = restrictLoginScope(scope, candidate);
    if (!grant.methods.includes(method)) return [];
    if (method === "totp" && (info.usernameIndex !== undefined || info.passwordIndex !== undefined) && !grant.methods.includes("password")) return [];
    return [{ candidate, grant }];
  });
}

/** 按 PageInfo 记下的 frameUrl + frameOrdinal 严格找回原 frame；原 frame 消失时直接抛错停止，绝不回退主页面或其它 frame。 */
export function frameOf(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }): Frame {
  return requireFrameOf(page, info);
}

/** 在一个 frame 里按 PageInfo 的下标填一个框。 */
export async function fillInputAt(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }, index: number, value: string): Promise<void> {
  await frameOf(page, info).locator("input").nth(index).fill(value);
}

function assertDesktopNotTaken(runtime: HobRuntime, screenId: string): void {
  if (runtime.desktopControl?.state("", screenId).taken) {
    throw new Error("用户正在操作云桌面，等用户操作完再试；着急的话，用 ask_user 问一声。");
  }
}

export async function inspectCurrentPage(
  runtime: HobRuntime,
  assistantId: string,
  target: LoginDesktopTarget = {},
  site?: string,
  options?: { purpose?: "login" | "new-password" },
): Promise<PageInfo> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  assertDesktopNotTaken(runtime,screenId);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId,target.ownerJobId));
  try {
    return await session.withCurrentPage(async page => {
      const selection = target.targetBinding;
      const info = await pageInfo(page, selection, options);
      info.windows = await windows(page);
      info.fedcm = readCachedScreenNativeUi(runtime,screenId).fedcm?.dialogType;
      const live = await captureTargetBinding(page,info);
      const binding = live.binding;
      info.targetBinding = { ...binding, ...selection, form:info.selected?.ref };
      if (!binding.targetId || !binding.pageDocId || !binding.frameDocId) info.blocked = "target_unavailable";
      else {
        try { await assertBoundPageExclusive(page,{site:info.url, targetId:binding.targetId,inSubframe:binding.inSubframe}); }
        catch { info.blocked = "ambiguous"; }
      }
      target.assertScreenUnchanged?.();
      return info;
    }, site);
  } finally { await session.dispose(); }
}

function withTargetKind(binding: LoginTargetBinding | undefined, expectedKind: NonNullable<LoginTargetBinding["expectedKind"]>): LoginTargetBinding | undefined {
  return binding ? { ...binding, expectedKind } : undefined;
}

const inspect = inspectCurrentPage;

export async function credentialCandidates(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account?: string,
  pageUrl?: string,
  options?: CredentialQueryOptions,
): Promise<FillLoginCandidate[]> {
  const result = await queryCredentialCandidates(runtime, assistantId, site, account, pageUrl, options);
  return result.candidates;
}

async function querySiteCredentials(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  options: CredentialQueryOptions,
): Promise<CredentialQueryResult> {
  const first = await queryCredentialCandidates(runtime, assistantId, site, account, info.url, options);
  // 登录框在别的网站的 iframe 里（统一登录这类）：用户说的网站名对不上 frame 的网址时，按 frame 的网址再找一次
  if (!first.candidates.length && !first.requestedProviderFailure && info.frameUrl !== info.pageUrl) {
    const byHost = await queryCredentialCandidates(runtime, assistantId, info.host, account, info.url, options);
    if (byHost.candidates.length || !first.providerReports.length) return byHost;
  }
  return first;
}

function approvalQueryMeta(candidates: FillLoginCandidate[], query?: CredentialQueryResult): Pick<FillLoginApproval, "providerReports" | "queryCompleteness" | "groups"> {
  if (!query) return {};
  return {
    ...(query.providerReports.length ? { providerReports: query.providerReports } : {}),
    queryCompleteness: query.completeness,
    ...(candidates.length ? { groups: groupFillCandidates(candidates) } : {}),
  };
}

function appendUnavailableNote(text: string, query?: CredentialQueryResult): string {
  const note = query ? formatUnavailableNote(query.providerReports) : undefined;
  return note ? `${text} ${note}` : text;
}

export function matchingCandidates(candidates: FillLoginCandidate[], pageUrl: string): FillLoginCandidate[] {
  return candidates.filter((candidate) => urisMatchUrl(candidate.uris, pageUrl));
}

function providerNamesOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.map((candidate) => candidate.providerName))].join("、");
}

/** 存了几条登录却说不清填哪条时回给模型的几种原因（验证码页用）。 */
function savedHostsOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.flatMap((candidate) => candidate.uris.map((entry) => displayHostOf(credentialUriText(entry)) ?? credentialUriText(entry)).filter(Boolean)))].join("、");
}

export function loginSiteLabel(site: string): string {
  return /^https?:\/\//i.test(site) ? sanitizeLoginUrl(site) : site;
}

function selfTitle(site: string): string {
  return t("需要登录：{site}", { site: loginSiteLabel(site) });
}

export function entryProviders(runtime: HobRuntime, assistantId: string, preferredProvider?: string): LoginEntryApproval["providers"] {
  return selectEntryProviders(runtime, assistantId, preferredProvider ? { preferredProvider } : {});
}

/** 两个主机是不是同一个网站：一个是另一个的子域名，或者最后两段相同（accounts.example.com 和 docs.example.com）。 */
function sameSite(a: string, b: string): boolean {
  // ponytail: 只比最后两段，co.uk 这类公共后缀下的不同网站会被当成同一个（只是少开一个标签页），要准再接公共后缀表
  return hostsMatch(a, b) || hostsMatch(b, a) || a.split(".").slice(-2).join(".") === b.split(".").slice(-2).join(".");
}

/**
 * 自己登录卡出卡前，把要登录的网站在助手的浏览器里打开并提到最前，用户点「去登录」看到的就是这个页面。
 * 当前页面已经在这个网站上（助手先打开了登录页）就不动；空白页直接用，否则开一个新标签页，不冲掉助手正在看的页面。
 * 打不开时返回原因，卡照出，原因交给模型转告用户。
 */
async function openSiteForLogin(runtime: HobRuntime, assistantId: string, site: string, target: LoginDesktopTarget = {}): Promise<string | undefined> {
  const parsed = parseUrl(site);
  const host = parsed && /^https?:$/.test(parsed.protocol) && parsed.hostname.includes(".") ? parsed.hostname.toLowerCase() : undefined;
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId, target.ownerJobId));
  try {
    await session.withCurrentPage(async (page) => {
      target.assertScreenUnchanged?.();
      if (!host) return;
      const current = parseUrl(page.url());
      const web = current !== undefined && /^https?:$/.test(current.protocol);
      if (web && sameSite(current.hostname.toLowerCase(), host)) {
        if (typeof page.bringToFront === "function") await page.bringToFront().catch(() => {});
        return;
      }
      const tab = web ? await page.context().newPage() : page;
      await tab.goto(parsed!.href, { waitUntil: "commit", timeout: 20_000 });
      await tab.bringToFront();
    }, site);
    target.assertScreenUnchanged?.();
    await openDesktopBrowserScreen(runtime, screenId);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally { await session.dispose(); }
}

export async function prepareLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account?: string,
  options: LoginDecisionOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, options.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  options.assertScreenUnchanged?.();
  const target: LoginDesktopTarget = {
    screenId,
    ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}),
    ...(options.place ? { place: options.place } : {}),
    ...(options.assertScreenUnchanged ? { assertScreenUnchanged: options.assertScreenUnchanged } : {}),
  };
  if (options.action === "self" || (!options.providerId?.trim() && !runtime.plugins.hasCredentialProvider(assistantId))) {
    const failed = await openSiteForLogin(runtime, assistantId, site, target);
    assertScreenBelongsToAssistant(runtime, assistantId, screenId);
    options.assertScreenUnchanged?.();
    return { kind: "self", title: selfTitle(site), note: failed ? `但没能在云桌面里打开它：${failed}。把这个情况告诉用户` : "页面已在云桌面的浏览器里打开" };
  }
  assertDesktopNotTaken(runtime, screenId);
  const {form,usernameField,codeField,submitter,submit} = options;
  target.targetBinding = {form,usernameField,codeField,submitter,fillOnly:submit===false};
  const info = await inspectCurrentPage(runtime,assistantId,target,site);
  if (!options.action || options.action === "inspect") return {kind:"message", text:describePage(info)+"。读页面确认用途后指定 action，引用上面的表单和字段。"};
  return decideLogin(runtime, assistantId, site, account, info, { ...options, screenId });
}

/** 看过页面以后的决定。读页面那一步在 prepareLogin 里，这里直接给页面信息，测试不用真浏览器。 */
export async function decideLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  options: LoginDecisionOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, options.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  options.assertScreenUnchanged?.();
  const target: LoginDesktopTarget = {
    screenId,
    ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}),
    ...(options.place ? { place: options.place } : {}),
    ...(options.assertScreenUnchanged ? { assertScreenUnchanged: options.assertScreenUnchanged } : {}),
  };
  const isolated = isIsolatedScreen(runtime, screenId);
  const queryBase: CredentialQueryOptions = {
    screenId,
    isolated,
    ...(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.preferredCandidate ? { preferredCandidate: options.preferredCandidate } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  const action = options.action ?? "password";
  const passkey = action === "passkey";
  const totp = action === "totp" || action === "password_totp";
  const withPassword = info.usernameIndex !== undefined || info.passwordIndex !== undefined;
  const blocked = (why: string): LoginPreparation => ({kind:"message", text:describePage(info,why)+"。检查当前页面和登录方式，引用本次快照的字段或提交按钮。"});
  if (!info.host || info.fedcm || info.blocked === "ambiguous" || info.blocked === "target_unavailable") return blocked(info.fedcm ? "desktop_browser_ui" : info.blocked ?? "no_origin");
  if (!passkey) {
    if (info.blocked) return blocked(info.blocked);
    if (totp !== (info.otpIndex !== undefined) || withPassword !== (action === "password" || action === "password_totp")) return blocked("check_action");
  }
  const siteHost = displayHostOf(info.url) ?? info.host;
  const query = await querySiteCredentials(runtime,assistantId,site,account,info,{...queryBase,intent:passkey?"passkey":totp?"totp":"password"});
  target.assertScreenUnchanged?.();
  if (query.requestedProviderFailure) return {kind:"failed",text:summarizeRequestedProviderFailure(query.requestedProviderFailure,query.alternativeProviders)};
  const handoff = (detail: string): LoginPreparation => ({ kind: "self", title: selfTitle(siteHost), detail });
  const {candidates,matched} = query;
  if (!matched.length) {
    if (candidates.length) return { kind:"mismatch",text:"没有填写：当前页面和保存的网址对不上，可能是仿冒的页面。",
      approval:{host:siteHost,pageUrl:sanitizeLoginUrl(info.url),currentHost:siteHost,candidates,...approvalQueryMeta(candidates,query),state:"mismatch"} };
    if (query.hasUnavailableProviders || query.completeness === "unknown") return {kind:"failed",text:summarizeQueryFailure(siteHost,query)};
    const disabled = secretDisabledQueriedProviders(query);
    if (disabled.length) return {kind:"failed",text:disabled.join("、")+" 的凭据读取工具已关闭。"};
    if (passkey || totp) return handoff(t("密码管理器里没有保存这个网站的登录，请在云桌面里完成验证。"));
  const providers = entryProviders(runtime, assistantId, options.providerId);
  const canAutoSubmit = !passkey && options.submit !== false && info.submitMode === "native";
  if (providers.length) {
    const entryTarget = withTargetKind(info.targetBinding, "password");
    return { kind: "entry", approval: { host: siteHost, pageUrl: sanitizeLoginUrl(info.url), ...(account ? { account } : {}), providers, state: "pending", scope: { methods: ["password"], autoSubmit: canAutoSubmit }, ...(entryTarget ? { target: entryTarget } : {}) }, title: t("在 {site} 登录", { site: siteHost }), detail: entryDetail(providers[0]!.providerName, canAutoSubmit) };
  }
    return {kind:"failed",text:"没有可保存登录的密码库。"};
  }
  const ready = matched.filter(c => passkey ? canUseForPasskeyLogin(c,runtime) :
    (!withPassword || canUseForPasswordLogin(c)) && (!totp || canUseForTotpLogin(c,runtime)));
  if (!ready.length) {
    const disabled = matched.filter(c=>c.capabilities?.canSecret === false);
    const names = providerNamesOf(matched);
    if (!disabled.length && (passkey || totp)) {
      const detail = matched.map(c => {
        const provider = c.providerName;
        if (passkey) return c.hasPasskey
          ? t("{provider} 存有通行密钥，但未开启「插件 → {provider} → 使用通行密钥」。", { provider })
          : t("{provider} 没有存通行密钥。", { provider });
        if (!c.hasTotp) return t("{provider} 没有存两步验证密钥。", { provider });
        if (!runtime.plugins.fillsTotp(c.provider)) return t("{provider} 存有两步验证密钥，但未开启「插件 → {provider} → 代填两步验证码」。", { provider });
        return t("{provider} 的这条登录没有可用的密码。", { provider });
      });
      return handoff(appendUnavailableNote([...new Set(detail)].join("") + t("请在云桌面里完成验证。"), query));
    }
    const why = disabled.length ? "凭据读取工具已关闭" : "没有可用的密码";
    return {kind:"message",text:appendUnavailableNote(names+"："+why+"。检查插件设置和其他登录方式。",query)};
  }
  const binding = withTargetKind(info.targetBinding,passkey?"passkey":totp?withPassword?"password_totp":"totp":"password");
  const auto = approvedCandidates(runtime,screenId,ready,info,passkey?"passkey":totp?"totp":"password",target);
  if (auto.length === 1) {
    const {candidate,grant} = auto[0]!;
    target.targetBinding = binding;
    if (passkey) {
      const key = "auto:"+screenId+":"+candidateKey(candidate)+":"+siteHost;
      await presentPasskeyLogin(runtime,assistantId,candidate,siteHost,info.url,key,outcome=>autoPasskeyOutcome(runtime,assistantId,candidate,siteHost,options.place,outcome,{ownerJobId:options.ownerJobId,key:key+Date.now()}),target);
      return {kind:"message",text:passkeyAutoText(candidate.username,siteHost)};
    }
    target.authorization = executionForGrant(grant);
    const filled = await fillCandidate(runtime,assistantId,candidate,siteHost,info.url,target);
    return {kind:"message",text:filled.text};
  }
  const canAutoSubmit = !passkey && options.submit !== false && info.submitMode === "native";
  const methods: LoginAuthorizedMethod[] = passkey ? ["passkey"] : !withPassword ? ["totp"] : ready.some(c=>canUseForTotpLogin(c,runtime)) ? ["password","totp"] : ["password"];
  return {kind:"approval", isolated, passkey, totp,
    approval:{ host:siteHost,pageUrl:sanitizeLoginUrl(info.url),candidates:ready,...approvalQueryMeta(ready,query),state:"pending",target:binding,
      scope:{methods,autoSubmit:canAutoSubmit},...(passkey?{passkey:{rpIds:[...new Set(ready.flatMap(c=>c.rpIds??[]))]}}:{}) },
    title: passkey ? t("用通行密钥登录 {site}", { site: siteHost }) : totp
      ? t("在 {site} 填两步验证码", { site: siteHost }) : t("在 {site} 登录", { site: siteHost }),
    detail:appendUnavailableNote(passkey ? t("助手看不到通行密钥。") : !canAutoSubmit
      ? t("仅填写，助手看不到密码或验证码。") : t("Hob 只用所选账号填写并提交登录。助手看不到密码或验证码。"), query) };
}
/** 凭据插件 secret 返回的 passkeys 里形状对的那些（字段名对齐 Bitwarden 的 fido2Credentials）。 */
export function readPasskeys(value: unknown): PasskeyCredential[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.credentialId !== "string" || !item.credentialId || typeof item.rpId !== "string" || !item.rpId || typeof item.keyValue !== "string" || !item.keyValue) return [];
    const userHandle = item.userHandle === undefined || item.userHandle === null ? "" : item.userHandle;
    if (typeof userHandle !== "string" || !Number.isInteger(item.counter) || Number(item.counter) < 0) return [];
    return [{ credentialId: item.credentialId, rpId: item.rpId, userHandle, keyValue: item.keyValue, counter: Number(item.counter), discoverable: item.discoverable !== false, ...(typeof item.userName === "string" && item.userName ? { userName: item.userName } : {}) }];
  });
}

/** 挂上通行密钥以后回给模型的那句（批准卡和直接出示共用）。 */
export function passkeyMountedText(username: string, host: string): string {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `用户允许了用 ${username} 的通行密钥登录 ${host}，Hob 已把通行密钥挂到这个页面上（${minutes} 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 ${minutes} 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。`;
}

/** 直接出示（「以后都允许」或 10 分钟内批准过）时回给模型的那句。 */
function passkeyAutoText(username: string, host: string): string {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `已按你之前的允许，用 ${username} 的通行密钥登录 ${host}：Hob 把通行密钥挂到了这个页面上（${minutes} 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 ${minutes} 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。`;
}

/**
 * 用这条登录的通行密钥登录：取出通行密钥、核对页面、挂上认证器（只装这个网站的钥匙），网站发起验证时由认证器回应。
 * 私钥只在这次调用的内存里经过。网站回应或超时以后调 onOutcome（存计数、改卡、告诉模型），key 用来登记这一轮（按审批 id）。
 */
export async function presentPasskeyLogin(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl: string | undefined,
  key: string,
  onOutcome: (outcome: PasskeyOutcome) => Promise<void>,
  target: LoginDesktopTarget = {},
): Promise<{ scope: string; text: string }> {
  const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider && (!candidate.service || candidate.service === item.service));
  if (!reader) throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = await PasskeySession.mount(runtime, assistantId, {
    uris: candidate.uris,
    expectedUrl,
    host,
    passkeys: [],
    loadPasskeys: async () => {
      const secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
      const passkeys = readPasskeys(secret.passkeys);
      if (!passkeys.length) throw new Error(`${candidate.providerName} 里这条登录没有存通行密钥。`);
      return {
        passkeys,
        ...(typeof secret.username === "string" && secret.username.trim() ? { username: secret.username } : {}),
      };
    },
    purpose: "present",
    expectedUsername: target.expectedUsername ?? candidate.username,
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    screenId,
    readPageInfo: pageInfo,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  const scope = matchCandidateUris(candidate.uris, expectedUrl ?? host)?.scope ?? host;
  const settled = session.done
    .then(async (outcome) => {
      await session.dispose().catch(() => {});
      await onOutcome(outcome);
    })
    .catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
  trackPasskeySession(runtime, key, session, settled);
  return { scope, text: passkeyMountedText(candidate.username, host) };
}

/** 给网站添加通行密钥（add_passkey）：批准后挂上空的认证器，网站创建新钥匙时由它生成私钥，Hob 收到以后存进这条登录。 */
export async function registerPasskey(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl: string | undefined,
  key: string,
  onOutcome: (outcome: PasskeyOutcome) => Promise<void>,
  target: LoginDesktopTarget = {},
): Promise<string> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = await PasskeySession.mount(runtime, assistantId, {
    uris: candidate.uris,
    expectedUrl,
    host,
    passkeys: [],
    purpose: "create",
    expectedUsername: target.expectedUsername ?? candidate.username,
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    screenId,
    readPageInfo: pageInfo,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  const settled = session.done
    .then(async (outcome) => {
      await session.dispose().catch(() => {});
      await onOutcome(outcome);
    })
    .catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
  trackPasskeySession(runtime, key, session, settled);
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `用户允许了在 ${host} 给 ${candidate.username} 添加通行密钥，Hob 已在这个页面上挂好临时的认证器（${minutes} 分钟内有效）。现在去点页面上的「添加通行密钥」按钮，网站让给密钥起名时填「Hob」；网站要先验证身份（密码或已有的通行密钥）时用 login 完成那一步。网站创建好以后 Hob 会把新钥匙存进 ${candidate.providerName} 的这条登录并摘掉认证器，没等到会告诉你。`;
}

function credentialUriKey(entry: CredentialUri): string {
  return `${effectiveMatchMode(entry)}:${credentialUriText(entry).trim()}`;
}

function liveUrisMatchAssertedSite(
  liveUris: readonly CredentialUri[],
  candidateUris: readonly CredentialUri[],
  rawHost: string,
  pageHost: string,
  assertedRpId: string,
): boolean {
  const activeLive = liveUris.filter((entry) => effectiveMatchMode(entry) !== URI_MATCH_NEVER);
  if (!activeLive.length) return false;
  const trimmedHost = rawHost.trim().toLowerCase().replace(/\.$/, "");
  const probeHosts = [trimmedHost, pageHost].filter(Boolean);
  if (!probeHosts.length && assertedRpId) probeHosts.push(assertedRpId);
  const probeUrls = new Set<string>();
  for (const h of probeHosts) {
    probeUrls.add(`https://${h}/`);
    probeUrls.add(`http://${h}/`);
  }
  for (const url of probeUrls) {
    if (urisMatchUrl(activeLive, url)) return true;
  }
  // 兼容带路径、端口或精确/前缀/正则规则的未变更原网址：要求仍属于原候选且主机未漂移到其他站点
  const origKeys = new Set(
    candidateUris
      .filter((entry) => effectiveMatchMode(entry) !== URI_MATCH_NEVER)
      .map(credentialUriKey),
  );
  return activeLive.some((entry) => {
    if (!origKeys.has(credentialUriKey(entry))) return false;
    if (effectiveMatchMode(entry) === URI_MATCH_REGEX) return true;
    const uriHost = hostnameOf(credentialUriText(entry));
    if (!uriHost) return false;
    return pageHost ? hostsMatch(pageHost, uriHost) : hostsMatch(uriHost, assertedRpId);
  });
}

/**
 * 把通行密钥存回这条登录：
 * - asserted（计数写回）：先重查列表与私钥，基于原始挂载凭据与实际出示凭据双重核对（条目唯一存在、网址未换站、账号未变、
 *   RP/私钥/userHandle/discoverable 一致、精确 ID 无冲突且归属唯一），只更新原条目计数并保留原编码与实时元数据；任一项不符安全跳过。
 * - created（注册保存）：若撞上同原始字节 ID 则复用原 ID 合并，避免重复追加。
 * 密码与私钥只在这次调用的内存里经过，报错经脱敏不泄露敏感值。
 */
async function savePasskeys(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  update:
    | { mode: "created"; credential: CdpCredential }
    | { mode: "asserted"; credential: CdpCredential; original?: PasskeyCredential },
): Promise<void> {
  const writer = runtime.plugins.credentialProviders(assistantId, "save").find((item) => item.pluginId === candidate.provider && (!candidate.service || candidate.service === item.service));
  const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider && (!candidate.service || candidate.service === item.service));
  const lister = runtime.plugins.credentialProviders(assistantId, "list").find((item) => item.pluginId === candidate.provider && (!candidate.service || candidate.service === item.service));
  if (!writer || !reader || (update.mode === "asserted" && !lister)) {
    throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  }

  let liveMeta: { name: string; uris: CredentialUri[]; folder?: string } | undefined;
  const secretValues: string[] = [
    update.credential.privateKey,
    update.credential.credentialId,
    update.credential.userHandle,
    ...(update.mode === "asserted" && update.original
      ? [update.original.keyValue, update.original.credentialId, update.original.userHandle]
      : []),
  ];

  let secret: Record<string, unknown>;
  let toSave: PasskeyCredential;

  if (update.mode === "asserted") {
    const assertedCredId = decodePasskeyCredentialId(update.credential.credentialId);
    const assertedRpId = normalizePasskeyRpId(update.credential.rpId);
    const assertedKeyDer = decodePasskeyPrivateKey(update.credential.privateKey);
    const assertedUserHandle = decodePasskeyUserHandle(update.credential.userHandle);
    if (!assertedCredId || !assertedRpId || !assertedKeyDer || assertedUserHandle === undefined) {
      throw new Error("本次签名的通行密钥信息不完整，已跳过计数写回。");
    }
    const pageHost = hostnameOf(host) ?? normalizePasskeyRpId(host);
    if (pageHost && !hostsMatch(pageHost, assertedRpId)) {
      throw new Error("通行密钥域名与当前登录站点不一致，已跳过计数写回。");
    }
    const assertedResident = update.credential.isResidentCredential !== false;
    const assertedUserName = update.credential.userName?.trim().toLowerCase() ?? "";

    if (update.original) {
      const origCredId = decodePasskeyCredentialId(update.original.credentialId);
      const origRpId = normalizePasskeyRpId(update.original.rpId);
      const origKeyDer = decodePasskeyPrivateKey(update.original.keyValue);
      const origUserHandle = decodePasskeyUserHandle(update.original.userHandle);
      const origResident = update.original.discoverable !== false;
      if (
        !origCredId || !origCredId.equals(assertedCredId)
        || origRpId !== assertedRpId
        || !origKeyDer || !origKeyDer.equals(assertedKeyDer)
        || origUserHandle === undefined || !origUserHandle.equals(assertedUserHandle)
        || origResident !== assertedResident
      ) {
        throw new Error("本次签名的通行密钥与原挂载凭据不一致，已跳过计数写回。");
      }
    }

    const expectedAccount = candidate.username.trim().toLowerCase();
    const listResult = await runtime.plugins.callCredential(lister!, {});
    if (!listResult || typeof listResult !== "object" || !Array.isArray(listResult.logins)) {
      throw new Error(`${candidate.providerName} 返回了格式无效的凭据列表，已跳过计数写回。`);
    }
    const liveItems = listResult.logins.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object" && String((entry as Record<string, unknown>).id ?? "") === candidate.id,
    );
    if (liveItems.length === 0) {
      throw new Error("原登录条目已被删除或不存在，已跳过计数写回。");
    }
    if (liveItems.length > 1) {
      throw new Error("原登录条目编号不唯一，已跳过计数写回。");
    }
    const liveItem = liveItems[0]!;
    const liveListUsernameRaw = typeof liveItem.username === "string" ? liveItem.username.trim() : undefined;
    if (liveListUsernameRaw && liveListUsernameRaw.toLowerCase() !== expectedAccount) {
      secretValues.push(liveListUsernameRaw);
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    if (liveListUsernameRaw !== undefined && liveListUsernameRaw.toLowerCase() !== expectedAccount) {
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    const liveUris = normalizeCredentialUris(liveItem.uris);
    if (!liveUrisMatchAssertedSite(liveUris, candidate.uris, host, pageHost, assertedRpId)) {
      throw new Error("原登录条目的网址已变更为其他站点，已跳过计数写回。");
    }
    liveMeta = {
      name: typeof liveItem.name === "string" && liveItem.name ? liveItem.name : candidate.name,
      uris: liveUris,
      ...(typeof liveItem.folder === "string" && liveItem.folder.trim() ? { folder: liveItem.folder.trim() } : {}),
    };

    secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
    if (typeof secret.password === "string" && secret.password) secretValues.push(secret.password);
    if (typeof secret.totp === "string" && secret.totp) secretValues.push(secret.totp);
    const liveSecretUsernameRaw = typeof secret.username === "string" ? secret.username.trim() : undefined;
    if (liveSecretUsernameRaw && liveSecretUsernameRaw.toLowerCase() !== expectedAccount) {
      secretValues.push(liveSecretUsernameRaw);
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    if (liveSecretUsernameRaw !== undefined && liveSecretUsernameRaw.toLowerCase() !== expectedAccount) {
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }

    const rawPasskeyList = Array.isArray(secret.passkeys) ? secret.passkeys : [];
    const rawExactIdCounts = new Map<string, number>();
    for (const entry of rawPasskeyList) {
      if (!entry || typeof entry !== "object") continue;
      const rawId = (entry as Record<string, unknown>).credentialId;
      if (typeof rawId === "string" && rawId) {
        rawExactIdCounts.set(rawId, (rawExactIdCounts.get(rawId) ?? 0) + 1);
      }
    }

    const existing = readPasskeys(secret.passkeys);
    const origUserName = update.original?.userName?.trim().toLowerCase() ?? "";
    const matchesAssertedPasskey = (entry: PasskeyCredential): boolean => {
      const entryCredId = decodePasskeyCredentialId(entry.credentialId);
      if (!entryCredId || !entryCredId.equals(assertedCredId)) return false;
      if (normalizePasskeyRpId(entry.rpId) !== assertedRpId) return false;
      const entryKeyDer = decodePasskeyPrivateKey(entry.keyValue);
      if (!entryKeyDer || !entryKeyDer.equals(assertedKeyDer)) return false;
      const entryUserHandle = decodePasskeyUserHandle(entry.userHandle);
      if (entryUserHandle === undefined || !entryUserHandle.equals(assertedUserHandle)) return false;
      if ((entry.discoverable !== false) !== assertedResident) return false;
      const entryUserName = entry.userName?.trim().toLowerCase() ?? "";
      if (origUserName && entryUserName !== origUserName) return false;
      if (assertedUserName && entryUserName && entryUserName !== assertedUserName) return false;
      return true;
    };

    const verifiedMatches = existing.filter(matchesAssertedPasskey);
    const conflictingSameRawId = existing.some(
      (entry) => samePasskeyCredentialId(entry.credentialId, update.credential.credentialId)
        && normalizePasskeyRpId(entry.rpId) === assertedRpId
        && !matchesAssertedPasskey(entry),
    );

    let matched: PasskeyCredential | undefined;
    if (update.original) {
      const origId = update.original.credentialId;
      const rawExactCount = rawExactIdCounts.get(origId) ?? 0;
      if (rawExactCount > 1) {
        throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
      }
      if (rawExactCount === 1) {
        const exactEntry = existing.find((entry) => entry.credentialId === origId);
        if (!exactEntry || !matchesAssertedPasskey(exactEntry)) {
          throw new Error("原通行密钥的域名、密钥、用户标识或账号已发生变化，已跳过计数写回。");
        }
        if (conflictingSameRawId) {
          throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
        }
        matched = exactEntry;
      } else {
        if (conflictingSameRawId) {
          throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
        }
        if (verifiedMatches.length > 1) {
          throw new Error("原登录条目中存在多条匹配的通行密钥，归属不唯一，已跳过计数写回。");
        }
        if (verifiedMatches.length === 1) {
          const unique = verifiedMatches[0]!;
          if ((rawExactIdCounts.get(unique.credentialId) ?? 0) !== 1) {
            throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
          }
          matched = unique;
        }
      }
    } else {
      if (conflictingSameRawId) {
        throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
      }
      if (verifiedMatches.length > 1) {
        throw new Error("原登录条目中存在多条匹配的通行密钥，归属不唯一，已跳过计数写回。");
      }
      if (verifiedMatches.length === 1) {
        const unique = verifiedMatches[0]!;
        if ((rawExactIdCounts.get(unique.credentialId) ?? 0) !== 1) {
          throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
        }
        matched = unique;
      }
    }

    if (!matched) {
      throw new Error("原登录条目中已找不到对应的通行密钥，未写入重复记录。");
    }
    toSave = {
      ...matched,
      counter: Math.max(matched.counter, update.credential.signCount),
    };
  } else {
    secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
    if (typeof secret.password === "string" && secret.password) secretValues.push(secret.password);
    if (typeof secret.totp === "string" && secret.totp) secretValues.push(secret.totp);
    const existing = readPasskeys(secret.passkeys);
    const fresh = fromCdpCredential(update.credential);
    const targetRp = normalizePasskeyRpId(fresh.rpId);
    const duplicate = existing.find((entry) => samePasskeyCredentialId(entry.credentialId, fresh.credentialId) && normalizePasskeyRpId(entry.rpId) === targetRp);
    toSave = duplicate
      ? {
          ...duplicate,
          ...fresh,
          credentialId: duplicate.credentialId,
          counter: Math.max(duplicate.counter, fresh.counter),
        }
      : fresh;
  }

  secretValues.push(toSave.keyValue, toSave.credentialId, toSave.userHandle);
  const saveName = liveMeta ? liveMeta.name : candidate.name;
  const saveUris = (liveMeta ? liveMeta.uris : candidate.uris).map((entry) => credentialUriText(entry));
  const saveFolder = liveMeta ? liveMeta.folder : candidate.folder;
  try {
    await runtime.plugins.callCredential(writer, {
      id: candidate.id,
      name: saveName,
      uris: saveUris,
      username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username,
      password: typeof secret.password === "string" ? secret.password : "",
      ...(saveFolder ? { folder: saveFolder } : {}),
      ...(typeof secret.notes === "string" ? { notes: secret.notes } : {}),
      passkeys: [toSave],
    });
  } catch (error) {
    throw new Error(hideSecrets(error, secretValues));
  }
}

/**
 * 网站回应了或者超时以后：出示 → 把新的计数存回密码管理器并结合页面回查给出真实结论（绝不把浏览器签名等同于网站已登录）；
 * 注册 → 把网站刚创建的钥匙存进这条登录；超时、连接断了 → 摘掉并汇报；显式取消 → 仅摘掉不打扰。
 */
export async function settlePasskeyOutcome(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  outcome: PasskeyOutcome,
  purpose: "present" | "register" = "present",
): Promise<{ result: string; tell?: string; flow: LoginFlowState }> {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  const updatedAt = new Date().toISOString();
  if (outcome.kind === "cancelled") {
    return {
      result: "通行密钥已摘掉",
      flow: { phase: "cancelled", reason: "approval_expired", host, username: candidate.username, updatedAt },
    };
  }
  if (outcome.kind === "created") {
    try {
      await savePasskeys(runtime, assistantId, candidate, host, { mode: "created", credential: outcome.credential });
      if (purpose === "register") {
        return {
          result: `新的通行密钥已存进 ${candidate.providerName}`,
          tell: `Hob 已把 ${host} 新创建的通行密钥存进 ${candidate.providerName} 的这条登录（${candidate.name} · ${candidate.username}），认证器已摘掉。接下来按页面上的提示做完（有的网站要再验证一次）。`,
          flow: { phase: "completed", reason: "ok", host, username: candidate.username, updatedAt },
        };
      }
      return {
        result: `网站创建了一把新的通行密钥 · 已存进 ${candidate.providerName}`,
        tell: `${host} 没有发起验证，而是创建了一把新的通行密钥（点到的可能是「添加通行密钥」而不是登录），Hob 已把它存进 ${candidate.providerName} 的这条登录，认证器已摘掉。要登录的话回到登录页再调一次 login。`,
        flow: { phase: "needs_assistant", reason: "passkey_created_instead", host, username: candidate.username, updatedAt },
      };
    } catch (error) {
      const reason = hideSecrets(error, [outcome.credential.privateKey, outcome.credential.credentialId, outcome.credential.userHandle]);
      return {
        result: `网站创建了新的通行密钥，但没存进密码管理器：${reason}`,
        tell: `${host} 创建了一把新的通行密钥，但没存进 ${candidate.providerName}：${reason}。告诉用户在网站上删掉这把密钥，再试一次。`,
        flow: { phase: "failed", reason: "passkey_save_failed", host, username: candidate.username, siteError: reason, updatedAt },
      };
    }
  }
  if (outcome.kind === "asserted") {
    const { credential, original, check } = outcome;
    let counterSaved = false;
    let saveError: string | undefined;
    try {
      await savePasskeys(runtime, assistantId, candidate, host, { mode: "asserted", credential, ...(original ? { original } : {}) });
      counterSaved = true;
    } catch (error) {
      saveError = hideSecrets(error, [
        credential.privateKey,
        credential.credentialId,
        credential.userHandle,
        original?.keyValue ?? "",
        original?.credentialId ?? "",
        original?.userHandle ?? "",
      ]);
    }
    return buildPasskeySettlement({ candidate, host, check, counterSaved, saveError });
  }
  if (outcome.kind === "timeout") {
    return purpose === "register"
      ? {
          result: `${minutes} 分钟内网站没有创建通行密钥 · 已摘掉`,
          tell: `Hob 等了 ${minutes} 分钟，${host} 没有创建新的通行密钥，认证器已摘掉。网站要先验证身份（密码或已有的通行密钥）的话，先用 login 完成那一步，回到添加通行密钥的页面再调一次 add_passkey。`,
          flow: { phase: "failed", reason: "passkey_timeout", host, username: candidate.username, updatedAt },
        }
      : {
          result: `${minutes} 分钟内未观察到通行密钥签名 · 已摘掉`,
          tell: `Hob 等了 ${minutes} 分钟，${host} 未观察到签名，请求的凭据 ID 未知，通行密钥已摘掉。要再试一次就再调一次 login；网站用的是别的登录方式就照常继续。`,
          flow: { phase: "failed", reason: "passkey_timeout", host, username: candidate.username, updatedAt },
        };
  }
  return {
    result: "连接断了 · 通行密钥已摘掉",
    tell: `${outcome.reason}，${host} 的通行密钥已经摘掉。用户在接管云桌面的话等他登完；要 Hob 再出示就再调一次 login。`,
    flow: { phase: "cancelled", reason: "passkey_disconnected", host, username: candidate.username, siteError: outcome.reason, updatedAt },
  };
}

/** 直接出示那一路的收尾：需要告知调用方的结果（站点拒绝、仍需验证、超时、存不回去、断了）精准送回原任务或原会话，且按键去重不重复唤醒。 */
async function autoPasskeyOutcome(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  place: Place | undefined,
  outcome: PasskeyOutcome,
  meta: { ownerJobId?: string; key: string },
): Promise<void> {
  const { tell } = await settlePasskeyOutcome(runtime, assistantId, candidate, host, outcome);
  if (!tell) return;
  const deliveryKey = `auto-passkey:${meta.key}:${outcome.kind}`;
  if (meta.ownerJobId) {
    runtime.jobs?.deliverLoginOutcome?.(meta.ownerJobId, tell, { deliveryKey });
    return;
  }
  if (place) {
    void runtime.router.answerEvent(assistantId, tell, place, deliveryKey).catch((error) => {
      console.error("自动通行密钥结果回送失败：", error instanceof Error ? error.message : error);
    });
  }
}

export const ADD_PASSKEY_DESCRIPTION = "用户让你在网站上给他添加通行密钥（或安全密钥）时用：先打开网站的「添加通行密钥 / 安全密钥」页面再调用，Hob 请用户批准后给这个页面挂上临时的认证器，你去点页面上的添加按钮，网站让给密钥起名时填一个认得出来的名字（比如 Hob）。网站创建好以后 Hob 把新的通行密钥存进密码管理器里这个网站的登录并摘掉认证器，私钥不经过你。网站要先验证身份（密码或已有的通行密钥）时，先用 login 完成那一步。site 写网站网址或名称，不填就按当前页面的网址找；同一个网站存了几个账号时 account 写用户名。";

/**
 * add_passkey 的决定：要有能存通行密钥的密码管理插件，并且开了「使用通行密钥」；密码管理器里要有这个网站的登录（新钥匙存到它上面）。
 * 每次都要用户批准（不给「以后都允许」）：批准卡上写清在哪个网站、给哪个账号、存进哪。site 不给就按当前页面的网址找。
 */
export async function preparePasskeyAdd(
  runtime: HobRuntime,
  assistantId: string,
  site: string | undefined,
  account: string | undefined,
  target: LoginDesktopTarget = {},
  queryOptions: CredentialQueryOptions = {},
): Promise<LoginPreparation> {
  const providers = runtime.plugins.credentialProviders(assistantId, "list").filter((provider) => runtime.plugins.credentialRolesForPlugin(provider.pluginId).includes("save") && runtime.plugins.supportsPasskeys(provider.pluginId));
  if (!providers.length) return { kind: "message", text: "没有能存通行密钥的密码管理插件，Hob 存不了新的通行密钥。请用户在网站上自己添加，用手机或 USB 安全密钥。" };
  const ready = providers.filter((provider) => runtime.plugins.usesPasskeys(provider.pluginId));
  if (!ready.length) {
    const names = [...new Set(providers.map((provider) => provider.providerName))].join("、");
    return { kind: "message", text: `${names}没开「使用通行密钥」，Hob 不能替用户注册通行密钥。告诉用户：要 Hob 代办，到「插件 → ${names}」打开「使用通行密钥」；不打开就请用户自己在网站上添加，用手机或 USB 安全密钥。` };
  }
  const info = await inspect(runtime, assistantId, target, site);
  if (!info.host) return { kind: "message", text: `当前页面（${sanitizeLoginUrl(info.url)}）没有网站地址。先打开网站添加通行密钥的页面再调一次。` };
  const siteHost = displayHostOf(info.url) ?? info.host;
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  const query = await querySiteCredentials(runtime, assistantId, (site ?? "").trim() || info.host, account, info, {
    screenId,
    isolated: isIsolatedScreen(runtime, screenId),
    ...queryOptions,
    intent: "passkey",
  });
  if (query.requestedProviderFailure) {
    return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
  }
  const { candidates } = query;
  const matched = query.matched.filter((candidate) => ready.some((provider) => provider.pluginId === candidate.provider));
  if (!matched.length) {
    if (candidates.length) return { kind: "message", text: appendUnavailableNote(`密码管理器里有 ${site} 的登录，但保存的网址（${savedHostsOf(candidates)}）和当前页面 ${siteHost} 对不上，Hob 没有挂认证器。先把网站添加通行密钥的页面打开再调一次。`, query) };
    if (query.hasUnavailableProviders) return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
    return { kind: "message", text: `密码管理器里没有 ${siteHost} 的登录，不知道把新的通行密钥存到哪一条。先用 login 登录一次（没存账号时 Hob 会请用户在卡片上填，存进密码管理器），再回到添加通行密钥的页面调一次。` };
  }
  const registerTarget = withTargetKind(info.targetBinding, "passkey_register");
  return {
    kind: "approval",
    approval: {
      host: siteHost,
      pageUrl: sanitizeLoginUrl(info.url),
      candidates: matched,
      ...approvalQueryMeta(matched, query),
      state: "pending",
      ...(registerTarget ? { target: registerTarget } : {}),
      passkey: { rpIds: [], register: true },
    },
    title: t("在 {site} 添加通行密钥", { site: siteHost }),
    detail: appendUnavailableNote(t("Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 {providers} 里的这条登录，助手看不到私钥。", { providers: providerNamesOf(matched) }), query),
    passkey: true,
  };
}

export function entryDetail(providerName: string, autoSubmit = true): string {
  return autoSubmit
    ? t("密码管理器里还没有这个网站的账号。在这里填一次，Hob 会存进{provider}，并在当前登录页自动填写并提交登录，助手看不到密码。", { provider: providerName })
    : t("密码管理器里还没有这个网站的账号。在这里填一次，Hob 会存进{provider}，并仅填写当前登录页（不自动提交），助手看不到密码。", { provider: providerName });
}

/** 存进密码管理器的名称：助手写的网站名去掉「」这类引号；写的是网址时用主机名。 */
export function siteNameOf(site: string, fallback: string): string {
  const text = site.trim().replace(/^[「『"'“]+|[」』"'”]+$/g, "");
  const parsed = text ? parseUrl(text) : undefined;
  if (parsed && /^https?:$/.test(parsed.protocol) && parsed.hostname) return parsed.hostname.toLowerCase();
  return text || fallback;
}

/** 存进密码管理器的网址：有非标准端口时保留协议和端口，否则用 https://主机名。 */
export function savedUriFor(host: string, pageUrl?: string): string {
  const parsed = pageUrl ? parseUrl(pageUrl) : undefined;
  return parsed?.port ? parsed.origin : `https://${host}`;
}

/** 出卡的三种情况和回模型的那句（结束这一轮）。 */
export function loginCard(
  prepared: Exclude<LoginPreparation, { kind: "message" | "failed" | "mismatch" }>,
  site: string,
  reason: string,
  screenId?: string,
  isolated?: boolean,
): { title: string; detail?: string; options: ApprovalOption[]; login: NonNullable<Approval["login"]>; endTurn: string } {
  const screen = screenId ? { screenId } : {};
  if (prepared.kind === "approval") {
    const register = Boolean(prepared.approval.passkey?.register);
    const isIsolated = isolated ?? Boolean(prepared.isolated);
    const options: ApprovalOption[] = register
      ? [{ key: "A", label: "不允许" }, { key: "B", label: "允许" }]
      : isIsolated
        ? [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]
        : [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }];
    return {
      title: prepared.title,
      detail: prepared.detail,
      options,
      login: { site: loginSiteLabel(site), reason, ...screen, fillLogin: prepared.approval },
      endTurn: prepared.passkey
        ? register
          ? `已请用户批准在 ${prepared.approval.host} 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。`
          : `已请用户批准用通行密钥登录 ${prepared.approval.host}，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。`
        : prepared.totp
          ? `已请用户批准在 ${prepared.approval.host} 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。`
          : `已请用户批准在 ${prepared.approval.host} 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。`,
    };
  }
  if (prepared.kind === "entry") {
    return {
      title: prepared.title,
      detail: prepared.detail,
      options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
      login: { site: loginSiteLabel(site), reason, ...screen, entry: prepared.approval },
      endTurn: `密码管理器里没有 ${prepared.approval.host} 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。`,
    };
  }
  return {
    title: prepared.title,
    detail: prepared.detail ?? reason,
    options: [{ key: "A", label: "已登录" }],
    login: { site: loginSiteLabel(site), reason, ...screen },
    endTurn: prepared.detail ? `${prepared.detail}已出卡请用户本人处理，这一轮先到这里；用户完成后会告诉你。`
      : `已请用户在云桌面里自己登录 ${site}${prepared.note ? `（${prepared.note}）` : ""}，这一轮先到这里；用户登录完会告诉你。`,
  };
}

/** 错误原因里不能带出密码：取到的密码和页面上的值都可能出现在浏览器的报错里。 */
export function hideSecrets(error: unknown, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[已隐藏]"), error instanceof Error ? error.message : String(error));
}

export async function fillLoginPage(
  runtime: HobRuntime,
  assistantId: string,
  candidate: Pick<FillLoginCandidate, "provider" | "id" | "providerName" | "uris"> & { hasTotp?: boolean; username?: string },
  host: string,
  credentials: () => Promise<LoginCredentials>,
  expectedUrl?: string,
  target: LoginDesktopTarget = {},
): Promise<FillLoginResult> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const authorization: LoginExecutionAuthorization = target.authorization ?? { autoSubmit: false, allowTotp: false };
  return await runLoginStep({
    runtime,
    assistantId,
    screenId,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.approvalId ? { approvalId: target.approvalId } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    ...(target.expectedUsername ?? candidate.username ? { expectedUsername: target.expectedUsername ?? candidate.username } : {}),
    candidate,
    host,
    expectedUrl,
    authorization,
    credentials,
    onSubmit: (scope, username, binding) => markRecent(runtime,screenId,{ ...candidate,username,name:"" },scope,{
      methods: authorization.allowTotp ? authorization.allowPassword===false ? ["totp"] : ["password","totp"] : ["password"],autoSubmit:authorization.autoSubmit,
    },binding,target.place,target.ownerJobId),
  });
}

export async function fillCandidate(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl?: string,
  target: LoginDesktopTarget = {},
): Promise<FillLoginResult> {
  const provider = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider && (!candidate.service || candidate.service === item.service));
  if (!provider) throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  return fillLoginPage(runtime, assistantId, candidate, host, async () => {
    const secret = await runtime.plugins.callCredential(provider, { id: candidate.id });
    return { username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username, password: typeof secret.password === "string" ? secret.password : "", ...(typeof secret.totp === "string" && secret.totp ? { totp: secret.totp } : {}) };
  }, expectedUrl, {
    ...target,
    expectedUsername: target.expectedUsername ?? candidate.username,
  });
}

export function candidateId(candidate: FillLoginCandidate): string { return candidateKey(candidate); }
export function rememberAutoLogin(runtime: HobRuntime, candidate: FillLoginCandidate, scope: string, grant?: LoginApprovalScope): LoginAutoEntry {
  return saveLoginAuto(runtime.home, { provider: candidate.provider, itemId: candidate.id, host: scope, username: candidate.username, ...(grant ? { scope: grant } : {}) });
}

/** 在指定凭据插件里按当前网址匹配规则查找同网站、同用户名的已有条目（限定单库、带独立超时与故障隔离）。 */
export async function findMatchingCredential(
  runtime: HobRuntime,
  assistantId: string,
  pluginId: string,
  pageUrl: string | undefined,
  host: string,
  username: string,
): Promise<{ id: string; name: string; uris: import("../../shared/types.ts").CredentialUri[] } | undefined> {
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUser) return undefined;
  const targetUrl = pageUrl || savedUriFor(host);
  const query = await queryCredentialCandidates(runtime, assistantId, "", username, targetUrl, { providerId: pluginId });
  const hit = query.matched.find((candidate) => candidate.provider === pluginId && candidate.username.trim().toLowerCase() === cleanUser);
  return hit ? { id: hit.id, name: hit.name, uris: hit.uris } : undefined;
}
