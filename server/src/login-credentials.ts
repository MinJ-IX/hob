import { t } from "../../shared/i18n.ts";
import type {
  CredentialProviderCapabilities,
  CredentialProviderReport,
  CredentialProviderStatus,
  CredentialQueryCompleteness,
  FillLoginCandidate,
  FillLoginCandidateCapabilities,
  FillLoginCandidateGroup,
  LoginEntryProvider,
  UriMatchMode,
} from "../../shared/types.ts";
import { readLoginAuto } from "./login-auto.ts";
import {
  CREDENTIAL_QUERY_TIMEOUT_MS,
  classifyCredentialError,
  sanitizeCredentialError,
  type CredentialProvider,
  type CredentialProviderInspection,
  type ReadyCredentialProvider,
} from "./plugin-host.ts";
import type { HobRuntime } from "./runtime.ts";
import {
  URI_MATCH_BASE_DOMAIN,
  URI_MATCH_NEVER,
  credentialUriText,
  effectiveMatchMode,
  hasActiveUri,
  hostPortOf,
  hostnameOf,
  hostsMatch,
  matchCandidateUris,
  normalizeCredentialUris,
  parseUrl,
  portOfUrl,
  urisMatchUrl,
} from "./uri-match.ts";

export type CredentialQueryIntent = "password" | "totp" | "passkey" | "any";

export interface CredentialQueryOptions {
  /** 显式限定只从指定提供者查询（不可用时绝不擅自换库） */
  providerId?: string;
  /** 解析此屏的授权隔离范围。 */
  screenId?: string;
  /** 当前屏幕是否独立登录（不传时从 runtime.desktopScreens 判定） */
  isolated?: boolean;
  /** 本次登录意图：用于能力过滤与候选排序 */
  intent?: CredentialQueryIntent;
  /** 单个提供者的独立查询超时（毫秒），默认 CREDENTIAL_QUERY_TIMEOUT_MS */
  timeoutMs?: number;
  /** 本次登录中用户已明确选过的候选（仅在同授权边界内优先排序，不授予新授权） */
  preferredCandidate?: { provider: string; id: string };
  /** 取消信号 */
  signal?: AbortSignal;
}

export interface CredentialQueryResult {
  /** 按站点/账号过滤并排序后的候选（未按真实页面做最终收窄前） */
  candidates: FillLoginCandidate[];
  /** 按真实 pageUrl 严格过滤、附带 matchScope/matchMode 并按能力与偏好排序后的候选 */
  matched: FillLoginCandidate[];
  /** 按用户名分组的 matched 候选（绝不合并跨库条目） */
  groups: FillLoginCandidateGroup[];
  /** 每个当前助手有权访问的提供者独立状态报告（绝不含无权访问的库） */
  providerReports: CredentialProviderReport[];
  /** 查询完整性：complete=全部已启用库确定返回，partial=部分成功部分未就绪/失败，unknown=无确定结果 */
  completeness: CredentialQueryCompleteness;
  /** 是否存在至少一个已启用但未就绪/失败/锁定/超时的提供者 */
  hasUnavailableProviders: boolean;
  /** 显式指定 providerId 且该来源不可用/无权访问时的单项报告 */
  requestedProviderFailure?: CredentialProviderReport;
  /** 显式指定 providerId 不可用时，当前助手有权访问的其他可用提供者（仅告知，绝不自动切换） */
  alternativeProviders: LoginEntryProvider[];
}

const MODE_SPECIFICITY: Record<UriMatchMode, number> = {
  3: 5, // 精确
  2: 4, // 开始于
  1: 3, // 主机
  4: 2, // 正则
  0: 1, // 基础域名
  5: 0, // 从不
};

export function isBlockingUnavailableStatus(status: CredentialProviderStatus): boolean {
  return status === "unconfigured"
    || status === "unauthorized"
    || status === "needs_login"
    || status === "locked"
    || status === "timeout"
    || status === "failed"
    || status === "unavailable";
}

/**
 * 判断候选是否可用于密码登录：
 * - `hasPassword === true`：明确有密码 → 可用；
 * - `hasPassword === undefined`：老插件未声明 → 视为未知，兼容允许；
 * - `hasPassword === false`：明确无密码（仅通行密钥/仅动态口令等）→ 不可当成密码登录。
 * 同时检查提供者是否具备 secret 角色（若元数据已知）。
 */
export function canUseForPasswordLogin(candidate: Pick<FillLoginCandidate, "hasPassword" | "capabilities">): boolean {
  if (candidate.hasPassword === false) return false;
  if (candidate.capabilities?.canSecret === false) return false;
  return true;
}

export function canUseForTotpLogin(
  candidate: Pick<FillLoginCandidate, "provider" | "hasTotp" | "capabilities">,
  runtime: HobRuntime,
): boolean {
  if (candidate.hasTotp !== true) return false;
  if (candidate.capabilities?.canSecret === false) return false;
  return runtime.plugins?.fillsTotp?.(candidate.provider) ?? false;
}

export function canUseForPasskeyLogin(
  candidate: Pick<FillLoginCandidate, "provider" | "hasPasskey" | "capabilities">,
  runtime: HobRuntime,
): boolean {
  if (candidate.hasPasskey !== true) return false;
  if (candidate.capabilities?.canSecret === false) return false;
  return runtime.plugins?.usesPasskeys?.(candidate.provider) ?? false;
}

/**
 * 按账号标识（用户名）对候选做展示分组，同时严格保留各来源的 provider、id、uris 与能力元数据：
 * 同名账号绝不跨库合并密码、验证码或通行密钥。
 */
export function groupFillCandidates(candidates: readonly FillLoginCandidate[]): FillLoginCandidateGroup[] {
  const groups: FillLoginCandidateGroup[] = [];
  const byKey = new Map<string, FillLoginCandidateGroup>();
  for (const candidate of candidates) {
    const cleanUser = candidate.username.trim();
    const key = cleanUser ? cleanUser.toLowerCase() : `${candidate.provider}:${candidate.id}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        label: cleanUser || candidate.name.trim() || candidate.id,
        candidates: [],
        multiProvider: false,
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.candidates.push(candidate);
    if (!group.multiProvider && new Set(group.candidates.map((item) => item.provider)).size > 1) {
      group.multiProvider = true;
    }
  }
  return groups;
}

function siteRefersToPage(site: string, pageUrl: string): boolean {
  const parsedSite = parseUrl(site);
  const parsedPage = parseUrl(pageUrl);
  if (!parsedSite || !parsedPage) return false;
  const siteHost = parsedSite.hostname.toLowerCase().replace(/\.$/, "");
  const pageHost = parsedPage.hostname.toLowerCase().replace(/\.$/, "");
  if (!siteHost || !pageHost) return false;
  if (!hostsMatch(pageHost, siteHost) && !hostsMatch(siteHost, pageHost)) return false;
  if (parsedSite.port && parsedSite.port !== portOfUrl(parsedPage)) return false;
  return true;
}

function candidateUniqueKey(candidate: Pick<FillLoginCandidate, "provider" | "id">): string {
  return `${candidate.provider}:${candidate.id}`;
}

function toCandidateCapabilities(cap?: CredentialProviderCapabilities): FillLoginCandidateCapabilities | undefined {
  if (!cap) return undefined;
  return {
    canSecret: cap.canSecret,
    canSave: cap.canSave,
    fillTotp: cap.fillTotp,
    usePasskeys: cap.usePasskeys,
    supportsPasskeys: cap.supportsPasskeys,
  };
}

function inspectProvidersWithFallback(
  runtime: HobRuntime,
  assistantId: string,
  providerId?: string,
): { inspection: CredentialProviderInspection; alternatives: LoginEntryProvider[] } {
  const plugins = runtime.plugins;
  const requestedId = providerId?.trim() || undefined;
  if (typeof plugins?.inspectCredentialProviders === "function") {
    const inspection = plugins.inspectCredentialProviders(assistantId, requestedId ? { providerId: requestedId } : {});
    let alternatives: LoginEntryProvider[] = [];
    if (requestedId && inspection.requestedFailure) {
      const all = plugins.inspectCredentialProviders(assistantId);
      const seen = new Set<string>();
      for (const provider of all.ready) {
        if (provider.pluginId === requestedId || seen.has(provider.pluginId)) continue;
        seen.add(provider.pluginId);
        alternatives.push({ provider: provider.pluginId, providerName: provider.providerName });
      }
    }
    return { inspection, alternatives };
  }
  // 兼容轻量测试 mock（未实现 inspectCredentialProviders 时回退到 credentialProviders）
  const listProviders = plugins?.credentialProviders?.(assistantId, "list") ?? [];
  const secretSet = new Set((plugins?.credentialProviders?.(assistantId, "secret") ?? []).map((p) => p.pluginId));
  const saveSet = new Set((plugins?.credentialProviders?.(assistantId, "save") ?? []).map((p) => p.pluginId));
  const wrap = (provider: CredentialProvider): ReadyCredentialProvider => ({
    ...provider,
    capabilities: {
      canList: true,
      canSecret: secretSet.has(provider.pluginId),
      canSave: saveSet.has(provider.pluginId),
      fillTotp: plugins?.fillsTotp?.(provider.pluginId) ?? false,
      usePasskeys: plugins?.usesPasskeys?.(provider.pluginId) ?? false,
      supportsPasskeys: plugins?.supportsPasskeys?.(provider.pluginId) ?? false,
    },
  });
  if (requestedId) {
    const filtered = listProviders.filter((p) => p.pluginId === requestedId);
    if (!filtered.length) {
      const seen = new Set<string>();
      const alternatives: LoginEntryProvider[] = [];
      for (const p of listProviders) {
        if (p.pluginId === requestedId || seen.has(p.pluginId)) continue;
        seen.add(p.pluginId);
        alternatives.push({ provider: p.pluginId, providerName: p.providerName });
      }
      return {
        inspection: {
          ready: [],
          unavailable: [],
          requestedFailure: { provider: requestedId, providerName: requestedId, status: "unavailable", reason: "指定的凭据来源当前不可用。" },
        },
        alternatives,
      };
    }
    return { inspection: { ready: filtered.map(wrap), unavailable: [] }, alternatives: [] };
  }
  return { inspection: { ready: listProviders.map(wrap), unavailable: [] }, alternatives: [] };
}

class CredentialTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`查询超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒内未响应）`);
    this.name = "CredentialTimeoutError";
  }
}

async function callProviderListWithTimeout(
  runtime: HobRuntime,
  provider: ReadyCredentialProvider,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const callOptions = { signal: controller.signal, timeoutMs };
    // 兼容只接受 2 个参数或第 3 参数为 AbortSignal 的轻量 mock，同时对真实 PluginHost 传入 timeoutMs
    const rawCall = Promise.resolve().then(() =>
      (runtime.plugins.callCredential as (
        p: CredentialProvider,
        args: Record<string, unknown>,
        opt?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<Record<string, unknown>>)(provider, {}, callOptions),
    );
    if (timeoutMs > 0) {
      rawCall.catch(() => {});
      return await Promise.race([
        rawCall,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort("Credential query timed out");
            reject(new CredentialTimeoutError(timeoutMs));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
    }
    return await rawCall;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

function capabilityScore(candidate: FillLoginCandidate, intent: CredentialQueryIntent): number {
  if (intent === "password") {
    if (candidate.capabilities?.canSecret === false) return 0;
    if (candidate.hasPassword === true) return 2;
    if (candidate.hasPassword === undefined) return 1;
    return 0;
  }
  if (intent === "totp") {
    if (candidate.capabilities?.canSecret === false) return 0;
    if (candidate.hasTotp === true && candidate.capabilities?.fillTotp) return 2;
    if (candidate.hasTotp === true) return 1;
    return 0;
  }
  if (intent === "passkey") {
    if (candidate.capabilities?.canSecret === false) return 0;
    if (candidate.hasPasskey === true && candidate.capabilities?.usePasskeys) return 2;
    if (candidate.hasPasskey === true) return 1;
    return 0;
  }
  return 0;
}

function hostPrecisionRank(candidate: FillLoginCandidate, rankTarget: string | undefined): number {
  if (!rankTarget) return 0;
  const targetHost = hostnameOf(rankTarget);
  const targetHostPort = hostPortOf(rankTarget);
  let rank = 0;
  for (const entry of candidate.uris) {
    if (effectiveMatchMode(entry) === URI_MATCH_NEVER) continue;
    const uri = credentialUriText(entry);
    if (targetHostPort !== undefined && hostPortOf(uri) === targetHostPort) rank = Math.max(rank, 2);
    else if (targetHost !== undefined && hostnameOf(uri) === targetHost) rank = Math.max(rank, 1);
  }
  return rank;
}

function matchSpecificityRank(candidate: FillLoginCandidate, rankTarget: string | undefined): number {
  if (candidate.matchMode !== undefined) return MODE_SPECIFICITY[candidate.matchMode] ?? 0;
  if (!rankTarget) return 0;
  const hit = matchCandidateUris(candidate.uris, rankTarget);
  return hit ? (MODE_SPECIFICITY[hit.mode] ?? 0) : 0;
}

function rankCandidateList(
  candidates: FillLoginCandidate[],
  context: {
    runtime: HobRuntime;
    assistantId: string;
    account?: string;
    rankTarget?: string;
    screenId?: string;
    isolated: boolean;
    intent: CredentialQueryIntent;
    preferredCandidate?: { provider: string; id: string };
  },
): FillLoginCandidate[] {
  const cleanAccount = context.account?.trim().toLowerCase() ?? "";
  // 独立屏绝不读取跨屏 login-auto.json（连排序提示都不读，防止泄露主屏使用习惯）
  const autoEntries = !context.isolated && typeof context.runtime?.home === "string" && context.runtime.home
    ? (() => { try { return readLoginAuto(context.runtime.home); } catch { return []; } })()
    : [];

  type Scored = {
    candidate: FillLoginCandidate;
    index: number;
    accountScore: number;
    preferenceScore: number;
    preferenceAt: number;
    capScore: number;
    specScore: number;
    hostScore: number;
  };

  const scored: Scored[] = candidates.map((candidate, index) => {
    const cleanUser = candidate.username.trim().toLowerCase();
    const accountScore = !cleanAccount ? 0 : cleanUser === cleanAccount ? 2 : cleanUser.includes(cleanAccount) ? 1 : 0;
    const scope = candidate.matchScope
      ?? (context.rankTarget ? matchCandidateUris(candidate.uris, context.rankTarget)?.scope : undefined);
    let preferenceScore = 0;
    let preferenceAt = 0;
    if (
      context.preferredCandidate
      && candidate.provider === context.preferredCandidate.provider
      && candidate.id === context.preferredCandidate.id
    ) {
      preferenceScore = 3;
      preferenceAt = Number.MAX_SAFE_INTEGER;
    } else if (scope && autoEntries.length) {
        const auto = autoEntries.find(
          (entry) => entry.provider === candidate.provider && entry.itemId === candidate.id && entry.host === scope && entry.username === candidate.username,
        );
        if (auto) {
          preferenceScore = 1;
          preferenceAt = Date.parse(auto.at) || 0;
        }
    }
    return {
      candidate,
      index,
      accountScore,
      preferenceScore,
      preferenceAt,
      capScore: capabilityScore(candidate, context.intent),
      specScore: matchSpecificityRank(candidate, context.rankTarget),
      hostScore: hostPrecisionRank(candidate, context.rankTarget),
    };
  });

  scored.sort((a, b) =>
    (b.accountScore - a.accountScore)
    || (b.preferenceScore - a.preferenceScore)
    || (b.preferenceAt - a.preferenceAt)
    || (b.capScore - a.capScore)
    || (b.specScore - a.specScore)
    || (b.hostScore - a.hostScore)
    || (a.index - b.index),
  );
  return scored.map((entry) => entry.candidate);
}

/**
 * 统一并行查询当前助手有权访问的凭据提供者（内置密码库、Bitwarden 等）：
 * - 各提供者独立超时与独立故障隔离，一个库失败不影响其他库；
 * - 严格区分「无记录（empty）」与「未知（failed/timeout/locked/needs_login/unconfigured）」；
 * - 显式指定 providerId 且不可用时绝不擅自切到其他库；
 * - 仅提取白名单公开元数据，保留 hasPassword（未声明为 undefined）/hasTotp/hasPasskey/rpIds/folder/purpose；
 * - 绝不合并不同来源的同名条目。
 */
export async function queryCredentialCandidates(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account?: string,
  pageUrl?: string,
  options: CredentialQueryOptions = {},
): Promise<CredentialQueryResult> {
  const timeoutMs = options.timeoutMs ?? CREDENTIAL_QUERY_TIMEOUT_MS;
  const intent = options.intent ?? "any";
  const isolated = options.isolated ?? Boolean(
    options.screenId && runtime.desktopScreens?.resolve?.(options.screenId)?.loginIsolation === "isolated",
  );
  const { inspection, alternatives } = inspectProvidersWithFallback(runtime, assistantId, options.providerId);
  if (inspection.requestedFailure) {
    return {
      candidates: [],
      matched: [],
      groups: [],
      providerReports: [inspection.requestedFailure],
      completeness: "unknown",
      hasUnavailableProviders: true,
      requestedProviderFailure: inspection.requestedFailure,
      alternativeProviders: alternatives,
    };
  }

  const query = site.trim().toLowerCase();
  const siteUrl = query ? parseUrl(site.trim())?.href : undefined;
  const queryHost = siteUrl ? hostnameOf(siteUrl) : undefined;
  const matchPageUrl = pageUrl && siteRefersToPage(site.trim(), pageUrl) ? pageUrl : undefined;
  const rankTarget = matchPageUrl ?? siteUrl ?? pageUrl;
  const cleanAccount = account?.trim().toLowerCase() ?? "";

  type ProviderOutcome = {
    candidates: FillLoginCandidate[];
    report: CredentialProviderReport;
  };

  const queried = await Promise.all(
    inspection.ready.map(async (provider): Promise<ProviderOutcome> => {
      const started = Date.now();
      try {
        const value = await callProviderListWithTimeout(runtime, provider, timeoutMs, options.signal);
        const durationMs = Date.now() - started;
        if (!value || typeof value !== "object" || !Array.isArray(value.logins)) {
          return {
            candidates: [],
            report: {
              provider: provider.pluginId,
              providerName: provider.providerName,
              ...(provider.service ? { service: provider.service } : {}),
              status: "failed",
              capabilities: provider.capabilities,
              reason: `${provider.providerName} 返回了格式无效的凭据列表。`,
              durationMs,
            },
          };
        }
        const providerCandidates: FillLoginCandidate[] = [];
        let pageMatchedCount = 0;
        let inapplicableCount = 0;
        for (const item of value.logins) {
          if (!item || typeof item !== "object") continue;
          const login = item as Record<string, unknown>;
          const id = typeof login.id === "string" ? login.id : String(login.id ?? "");
          if (!id) continue;
          const name = typeof login.name === "string" ? login.name : "";
          const username = typeof login.username === "string" ? login.username : "";
          const uris = normalizeCredentialUris(login.uris);
          if (query !== "") {
            if (!hasActiveUri(uris)) continue;
            const nameMatch = name.toLowerCase().includes(query);
            const pageMatch = matchPageUrl !== undefined && urisMatchUrl(uris, matchPageUrl);
            const siteMatch = siteUrl !== undefined && (
              urisMatchUrl(uris, siteUrl)
              || (queryHost !== undefined && uris.some((entry) => {
                if (effectiveMatchMode(entry) !== URI_MATCH_BASE_DOMAIN) return false;
                const savedHost = hostnameOf(credentialUriText(entry));
                return savedHost !== undefined && hostsMatch(savedHost, queryHost);
              }))
            );
            if (!nameMatch && !pageMatch && !siteMatch) continue;
          }
          if (cleanAccount && !username.toLowerCase().includes(cleanAccount)) continue;

          // 只提取白名单公开元数据：绝不读取 notes / password / totp / passkeys 私钥
          const folder = typeof login.folder === "string" && login.folder.trim() ? login.folder.trim() : undefined;
          const purpose = typeof login.purpose === "string" && login.purpose.trim() ? login.purpose.trim().slice(0, 120) : undefined;
          const hasPassword = typeof login.hasPassword === "boolean" ? login.hasPassword : undefined;
          const hasTotp = typeof login.hasTotp === "boolean" ? login.hasTotp : undefined;
          const hasPasskey = typeof login.hasPasskey === "boolean" ? login.hasPasskey : undefined;
          const rpIds = hasPasskey === true && Array.isArray(login.rpIds)
            ? [...new Set(login.rpIds.filter((rpId): rpId is string => typeof rpId === "string" && rpId.trim().length > 0))]
            : undefined;
          const candidateCaps = toCandidateCapabilities(provider.capabilities);
          const candidate: FillLoginCandidate = {
            provider: provider.pluginId,
            providerName: provider.providerName,
            ...(provider.service ? { service: provider.service } : {}),
            id,
            name,
            username,
            ...(folder ? { folder } : {}),
            ...(purpose ? { purpose } : {}),
            uris,
            ...(hasPassword !== undefined ? { hasPassword } : {}),
            ...(hasTotp !== undefined ? { hasTotp } : {}),
            ...(hasPasskey !== undefined ? { hasPasskey } : {}),
            ...(rpIds ? { rpIds } : {}),
            ...(candidateCaps ? { capabilities: candidateCaps } : {}),
          };
          providerCandidates.push(candidate);
          if (pageUrl) {
            const hit = matchCandidateUris(uris, pageUrl);
            if (!hit) {
              inapplicableCount += 1;
            } else if (intent === "password" && !canUseForPasswordLogin(candidate)) {
              inapplicableCount += 1;
            } else if (intent === "totp" && !canUseForTotpLogin(candidate, runtime)) {
              inapplicableCount += 1;
            } else if (intent === "passkey" && !canUseForPasskeyLogin(candidate, runtime)) {
              inapplicableCount += 1;
            } else {
              pageMatchedCount += 1;
            }
          } else {
            pageMatchedCount += 1;
          }
        }
        return {
          candidates: providerCandidates,
          report: {
            provider: provider.pluginId,
            providerName: provider.providerName,
            ...(provider.service ? { service: provider.service } : {}),
            status: pageMatchedCount > 0 ? "ok" : "empty",
            matchedCount: pageMatchedCount,
            ...(inapplicableCount > 0 ? { inapplicableCount } : {}),
            capabilities: provider.capabilities,
            durationMs,
          },
        };
      } catch (error) {
        const durationMs = Date.now() - started;
        const redact = typeof runtime.plugins?.redact === "function"
          ? (text: string) => runtime.plugins.redact(provider.pluginId, text)
          : undefined;
        const classified = classifyCredentialError(error, redact);
        const reason = classified.status === "timeout"
          ? `${provider.providerName} 查询超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒内未响应）。`
          : classified.status === "locked"
            ? `${provider.providerName} 已锁定，请先解锁后再重试。`
            : classified.status === "needs_login"
              ? `${provider.providerName} 尚未登录或登录已失效，请到「插件 → ${provider.providerName}」完成登录。`
              : classified.status === "unauthorized"
                ? `${provider.providerName} 拒绝访问，请检查插件授权设置。`
                : `${provider.providerName} 查询失败：${sanitizeCredentialError(classified.reason)}`;
        return {
          candidates: [],
          report: {
            provider: provider.pluginId,
            providerName: provider.providerName,
            ...(provider.service ? { service: provider.service } : {}),
            status: classified.status,
            capabilities: provider.capabilities,
            reason,
            durationMs,
          },
        };
      }
    }),
  );

  // 去重只按 provider:id，不同提供者即便 id / 用户名 / 条目名完全相同也绝不串库合并
  const seen = new Set<string>();
  const rawCandidates: FillLoginCandidate[] = [];
  for (const entry of queried) {
    for (const candidate of entry.candidates) {
      const key = candidateUniqueKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      rawCandidates.push(candidate);
    }
  }

  const rankContext = {
    runtime,
    assistantId,
    account,
    rankTarget,
    screenId: options.screenId,
    isolated,
    intent,
    preferredCandidate: options.preferredCandidate,
  };
  const candidates = rankCandidateList(rawCandidates, rankContext);

  const rawMatched: FillLoginCandidate[] = [];
  if (pageUrl) {
    for (const candidate of candidates) {
      const hit = matchCandidateUris(candidate.uris, pageUrl);
      if (!hit) continue;
      rawMatched.push({ ...candidate, matchScope: hit.scope, matchMode: hit.mode });
    }
  }
  const matched = pageUrl
    ? rankCandidateList(rawMatched, { ...rankContext, rankTarget: pageUrl })
    : [];
  const groups = groupFillCandidates(matched);

  const providerReports: CredentialProviderReport[] = [
    ...queried.map((entry) => entry.report),
    ...inspection.unavailable,
  ];
  const succeededCount = providerReports.filter((r) => r.status === "ok" || r.status === "empty").length;
  const blockingUnavailable = providerReports.filter((r) => isBlockingUnavailableStatus(r.status));
  const hasUnavailableProviders = blockingUnavailable.length > 0;

  let completeness: CredentialQueryCompleteness;
  if (succeededCount === 0) {
    completeness = "unknown";
  } else if (hasUnavailableProviders) {
    completeness = "partial";
  } else {
    completeness = "complete";
  }

  // 若显式指定了 providerId 且查询过程全部失败，也填充 requestedProviderFailure 与其他可用来源列表（不自动切换）
  let requestedProviderFailure: CredentialProviderReport | undefined;
  let alternativeProviders = alternatives;
  if (options.providerId?.trim() && succeededCount === 0 && providerReports.length > 0) {
    requestedProviderFailure = providerReports[0];
    if (!alternativeProviders.length) {
      const requestedId = options.providerId.trim();
      const all = inspectProvidersWithFallback(runtime, assistantId).inspection.ready;
      const seenAlt = new Set<string>();
      alternativeProviders = [];
      for (const provider of all) {
        if (provider.pluginId === requestedId || seenAlt.has(provider.pluginId)) continue;
        seenAlt.add(provider.pluginId);
        alternativeProviders.push({ provider: provider.pluginId, providerName: provider.providerName });
      }
    }
  }

  return {
    candidates,
    matched,
    groups,
    providerReports,
    completeness,
    hasUnavailableProviders,
    ...(requestedProviderFailure ? { requestedProviderFailure } : {}),
    alternativeProviders,
  };
}

/** 录入/保存提供者顺序：显式指定优先；未指定时先看 general.passwordsSaveTo，没写或不可用时用自带密码库（vault）。 */
export function selectEntryProviders(
  runtime: HobRuntime,
  assistantId: string,
  options: { preferredProvider?: string } = {},
): LoginEntryProvider[] {
  const explicit = options.preferredProvider?.trim();
  const configured = !explicit ? runtime.settings?.settings?.general?.passwordsSaveTo?.trim() : undefined;
  const preferred = explicit || configured || undefined;
  const seen = new Set<string>();
  return (runtime.plugins?.credentialProviders?.(assistantId, "save") ?? [])
    .sort((a, b) => {
      if (preferred) {
        const prefDiff = Number(b.pluginId === preferred) - Number(a.pluginId === preferred);
        if (prefDiff !== 0) return prefDiff;
      }
      return Number(b.pluginId === "vault") - Number(a.pluginId === "vault");
    })
    .flatMap(({ pluginId, providerName }) =>
      seen.has(pluginId) ? [] : (seen.add(pluginId), [{ provider: pluginId, providerName }]),
    );
}

/** 校验显式指定的保存目标库是否可用：不可用时如实返回失败报告与其他可选库，绝不擅自换库保存。 */
export function resolveEntryProvider(
  runtime: HobRuntime,
  assistantId: string,
  preferredProvider: string,
): { ok: true; provider: LoginEntryProvider } | { ok: false; failure: CredentialProviderReport; alternatives: LoginEntryProvider[] } {
  const requestedId = preferredProvider.trim();
  const saveProviders = selectEntryProviders(runtime, assistantId);
  const found = saveProviders.find((item) => item.provider === requestedId);
  if (found) return { ok: true, provider: found };
  const { inspection } = inspectProvidersWithFallback(runtime, assistantId, requestedId);
  const failure: CredentialProviderReport = inspection.requestedFailure
    ?? { provider: requestedId, providerName: requestedId, status: "unavailable", reason: "指定的凭据来源不支持保存或当前不可用。" };
  return {
    ok: false,
    failure,
    alternatives: saveProviders.filter((item) => item.provider !== requestedId),
  };
}

export function formatProviderIssueText(report: CredentialProviderReport): string {
  if (report.reason) return report.reason;
  switch (report.status) {
    case "unconfigured": return `${report.providerName} 尚未完成配置`;
    case "unauthorized": return `当前助手无权访问 ${report.providerName}`;
    case "needs_login": return `${report.providerName} 尚未登录或登录已失效`;
    case "locked": return `${report.providerName} 已锁定`;
    case "disabled": return `${report.providerName} 已关闭`;
    case "timeout": return `${report.providerName} 查询超时`;
    case "failed": return `${report.providerName} 查询失败`;
    case "unavailable": return `${report.providerName} 当前不可用`;
    default: return "";
  }
}

export function summarizeProviderIssues(reports: readonly CredentialProviderReport[]): string {
  const blocking = reports.filter((r) => isBlockingUnavailableStatus(r.status));
  const selected = blocking.length > 0 ? blocking : reports.filter((r) => r.status === "disabled");
  return selected
    .map(formatProviderIssueText)
    .filter(Boolean)
    .join("；");
}

/** 当所有成功执行过列表查询的提供者均关闭了凭据读取工具（canSecret === false）时，返回这些提供者名称列表。 */
export function secretDisabledQueriedProviders(query: Pick<CredentialQueryResult, "providerReports">): string[] {
  const queried = query.providerReports.filter((r) => r.status === "ok" || r.status === "empty");
  if (!queried.length) return [];
  const disabled = queried.filter((r) => r.capabilities?.canSecret === false);
  if (disabled.length !== queried.length) return [];
  return [...new Set(disabled.map((r) => r.providerName))];
}

/** 批准卡或提示附带的简短部分失败说明（仅在存在不可用提供者时返回）。 */
export function formatUnavailableNote(reports: readonly CredentialProviderReport[]): string | undefined {
  const issues = reports.filter((r) => isBlockingUnavailableStatus(r.status));
  if (!issues.length) return undefined;
  const labels = issues.map((report) => {
    const tag = report.status === "locked" ? "已锁定"
      : report.status === "timeout" ? "查询超时"
      : report.status === "needs_login" ? "未登录"
      : report.status === "unconfigured" ? "未配置"
      : report.status === "unauthorized" ? "未授权"
      : "查询失败";
    return `${report.providerName}（${tag}）`;
  });
  return t("另外，{issues} 未纳入本次查询。", { issues: labels.join("、") });
}

export function summarizeRequestedProviderFailure(
  failure: CredentialProviderReport,
  alternatives: readonly LoginEntryProvider[],
): string {
  const base = formatProviderIssueText(failure);
  if (!alternatives.length) return `指定的凭据来源不可用，未自动切换其他库：${base}`;
  const altNames = alternatives.map((item) => item.providerName).join("、");
  return `指定的凭据来源不可用，未自动切换其他库：${base} 如需改用其他可用来源（${altNames}），请明确指定或由用户选择。`;
}

export function summarizeQueryFailure(siteHost: string, query: CredentialQueryResult): string {
  const emptyProviders = query.providerReports.filter((r) => r.status === "empty").map((r) => r.providerName);
  const issueText = summarizeProviderIssues(query.providerReports);
  if (emptyProviders.length > 0 && issueText) {
    return `${emptyProviders.join("、")} 里没有找到 ${siteHost} 的登录，但其他凭据来源未就绪（${issueText}），暂时无法确认是否已保存账号，也没有引导重新录入。请先恢复或解锁对应凭据库后再试，或让用户选择自己登录。`;
  }
  if (issueText) {
    return `暂时无法查询 ${siteHost} 的凭据（${issueText}），无法确认是否已保存账号。请先处理对应凭据库状态后再试，或让用户自己登录。`;
  }
  return `暂时无法查询 ${siteHost} 的凭据，请检查密码库状态。`;
}
