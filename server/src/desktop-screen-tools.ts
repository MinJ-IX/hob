import { Type } from "typebox";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type {
  Approval,
  DesktopLoginIsolation,
  DesktopScreenMeta,
  DesktopScreenProxyInfo,
  DesktopScreenProxySource,
  Job,
  JobDesktopConfig,
  Place,
} from "../../shared/types.ts";
import {
  formatDesktopProxyEndpoint,
  formatDesktopProxySummary,
  hasForbiddenProxyCredentialKey,
  hasProxyCredentials,
  INLINE_PROXY_CREDENTIALS_ERROR,
  normalizeDesktopLang,
  normalizeDesktopTimezone,
  normalizeProxyPresetId,
  parseDesktopProxyUrl,
  proxyPresetSecretKey,
  sanitizeDesktopScreenProxyInfo,
  UPGRADE_DESKTOP_LOCALE_ERROR,
  UPGRADE_DESKTOP_PROXY_ERROR,
} from "./desktop-proxy.ts";
import {
  DesktopScreenError,
  DESKTOP_DEFAULT_PROXY_CAPABILITY,
  DESKTOP_PROMOTE_CAPABILITY,
  PROXY_REQUIRES_ISOLATION_ERROR,
  UPGRADE_DESKTOP_IMAGE_ERROR,
  UPGRADE_DESKTOP_PROMOTE_ERROR,
  type UpdateDesktopScreenPatch,
} from "./desktop-screens.ts";
import { activeDesktopScreenConnections, type DesktopToolSession } from "./desktop-tools.ts";
import { newId } from "./ids.ts";
import { placeFields, sessionKey } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";

type Tool = ToolDefinition<any, any>;

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function endTurn(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, terminate: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Per-session serialization queue so concurrent desktop_screen calls in one session stay consistent. */
const sessionLocks = new WeakMap<HobRuntime, Map<string, Promise<void>>>();

async function withSessionLock<T>(runtime: HobRuntime, key: string, run: () => Promise<T>): Promise<T> {
  let map = sessionLocks.get(runtime);
  if (!map) {
    map = new Map();
    sessionLocks.set(runtime, map);
  }
  const previous = map.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  map.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (map.get(key) === tail) map.delete(key);
  }
}

export function isDesktopEnabled(runtime: HobRuntime): boolean {
  const view = runtime.desktop.view();
  return Boolean(view.enabled && view.url && view.tokenConfigured);
}

export interface StartJobDesktopInput extends JobDesktopConfig {
  /** start_job 工具解析出的命名出口代理预设 ID；经 validateStartJobDesktopConfig 归一进 JobDesktopConfig.proxy，不直接落盘 */
  proxyPresetId?: string;
}

export const START_JOB_DESKTOP_SCHEMA = Type.Optional(Type.Object({
  mode: Type.Optional(Type.Union([
    Type.Literal("primary"),
    Type.Literal("ephemeral"),
    Type.Literal("named"),
  ], {
    description: "primary：复用执行成员主屏（默认）；ephemeral：为本任务新建临时屏，任务结束自动销毁；named：使用执行成员名下已有长期屏。",
  })),
  screen_id: Type.Optional(Type.String({
    description: "mode=\"named\" 时填执行成员名下已有长期屏的 id；仅传 screen_id 时自动视为 mode=\"named\"。",
  })),
  isolated: Type.Optional(Type.Boolean({
    default: false,
    description: "仅 mode=\"ephemeral\" 有效：false（默认）共享登录，true 独立登录（跳过双向 Cookie 同步）；配置代理时自动启用独立登录且不能设 false；仅传 isolated: true 时自动视为 mode=\"ephemeral\"。",
  })),
  proxy_preset: Type.Optional(Type.String({
    description: "仅 mode=\"ephemeral\" 有效：引用「设置 → 云桌面」中已配置的命名出口代理预设 ID；配置代理时自动启用独立登录，不可与 proxy 同时传入。",
  })),
  proxy: Type.Optional(Type.String({
    description: "仅 mode=\"ephemeral\" 有效：无认证的出口代理地址（http://、https://、socks5://、socks5h://）；严禁传用户名或密码（带认证代理请用 proxy_preset）；配置代理时自动启用独立登录。",
  })),
  proxy_source: Type.Optional(Type.Union([Type.Literal("default"), Type.Literal("direct")], {
    description: "create 时可选：不传代理参数时默认跟随「设置 → 云桌面」的默认出口；填 direct 明确直连。配置 proxy 或 proxy_preset 时来源固定为本屏代理。",
  })),
  timezone: Type.Optional(Type.String({
    description: "仅 mode=\"ephemeral\" 有效：单屏 IANA 时区覆盖，如 Asia/Tokyo、America/New_York。",
  })),
  lang: Type.Optional(Type.String({
    description: "仅 mode=\"ephemeral\" 有效：单屏 BCP 47 语言覆盖，如 ja-JP、en-US。",
  })),
}, {
  description: "可选。为本任务分配云桌面屏幕；省略时沿用执行成员默认主屏。",
}));

function isolationText(isolation: DesktopLoginIsolation): string {
  return isolation === "isolated" ? "独立登录" : "共享登录";
}

function formatEnvParts(
  meta: Pick<DesktopScreenMeta, "proxy" | "proxySource" | "timezone" | "lang">,
  runtime?: HobRuntime,
): string[] {
  const parts: string[] = [];
  const source = meta.proxySource ?? (meta.proxy ? "screen" : "direct");
  if (source === "direct") {
    parts.push("出口代理：直连");
  } else if (source === "default") {
    const defaultId = runtime?.desktop.defaultProxyPresetId();
    const defaultPreset = defaultId ? runtime?.desktop.proxyPreset(defaultId) : undefined;
    parts.push(`出口代理：跟随默认${defaultPreset ? `「${defaultPreset.name}」` : defaultId ? `「${defaultId}」（预设缺失）` : "（未配置）"}`);
  } else if (meta.proxy) {
    const missing = Boolean(meta.proxy.presetId && runtime && !runtime.desktop.proxyPreset(meta.proxy.presetId));
    parts.push(`出口代理：本屏 ${formatDesktopProxySummary(meta.proxy)}${missing ? " [预设已缺失]" : ""}`);
  }
  if (meta.timezone) parts.push(`时区：${meta.timezone}`);
  if (meta.lang) parts.push(`语言：${meta.lang}`);
  return parts;
}

function describeMeta(meta: DesktopScreenMeta, runtime?: HobRuntime): string {
  const primaryEnvSuffix = formatEnvParts(meta, runtime).join("，");
  if (meta.kind === "primary") return `主屏（${meta.id}，共享登录${primaryEnvSuffix ? `，${primaryEnvSuffix}` : ""}）`;
  const kindLabel = meta.kind === "named" ? "长期屏幕" : "临时屏幕";
  const namePart = meta.name ? `「${meta.name}」` : "";
  const envParts = formatEnvParts(meta, runtime);
  const envSuffix = envParts.length ? `，${envParts.join("，")}` : "";
  return `${kindLabel}${namePart}（${meta.id}，${isolationText(meta.loginIsolation)}${envSuffix}）`;
}

export function formatAssistantNamedScreensHint(runtime: HobRuntime, assistantId: string): string {
  const assistantName = runtime.store.assistant(assistantId)?.name ?? assistantId;
  const named = runtime.desktopScreens.listForAssistant(assistantId).filter((meta) => meta.kind === "named");
  if (!named.length) {
    return `「${assistantName}」目前还没有可用的长期屏幕；可先用 desktop_screen(action="create", kind="named", name="...") 创建，或改用 mode="ephemeral" / 默认主屏。`;
  }
  const items = named.map((meta) => `${meta.name ? `「${meta.name}」` : "长期屏幕"}（${meta.id}，${isolationText(meta.loginIsolation)}）`);
  return `「${assistantName}」可用的长期屏幕：${items.join("、")}。`;
}

function formatAssistantSwitchableScreensHint(
  runtime: HobRuntime,
  assistantId: string,
  role: "router" | "worker",
  ownerId: string,
): string {
  const all = runtime.desktopScreens.listForAssistant(assistantId).filter((meta) => {
    if (meta.kind === "primary" || meta.kind === "named") return true;
    return role === "worker"
      ? meta.owner?.kind === "job" && meta.owner.jobId === ownerId
      : meta.owner?.kind === "session" && meta.owner.sessionKey === ownerId;
  });
  if (!all.length) return "";
  return `可切换的屏幕：${all.map((meta) => describeMeta(meta)).join("、")}。`;
}

/**
 * proxy、proxy_preset、timezone、lang 为了 update 时能传 null 清除而允许 null，所以 null 会穿过通用的空参数清理；
 * 新建屏时 null 没有「清除」的意思，当作没传。
 */
const OPTIONAL_CREATE_KEYS = ["proxy_preset", "proxy", "timezone", "lang"];
function withoutEmptyOptions(obj: Record<string, unknown>): Record<string, unknown> {
  const out = { ...obj };
  for (const key of OPTIONAL_CREATE_KEYS) if (out[key] === null || out[key] === "") delete out[key];
  return out;
}

/** 值真的填了（不是 undefined、null 或 ""）。 */
const filled = (value: unknown) => value !== undefined && value !== null && value !== "";

/**
 * 解析并校验 start_job 工具的 desktop 参数（仅做形状与组合校验；归属与镜像能力由 validateStartJobDesktopConfig 校验）。
 */
export function parseStartJobDesktopOption(raw: unknown): { config?: StartJobDesktopInput } | { error: string } {
  if (raw === undefined) return { config: undefined };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "desktop 必须是对象，可包含 mode、screen_id、isolated、proxy_preset、proxy、timezone、lang。" };
  }
  const obj = raw as Record<string, unknown>;
  if (hasForbiddenProxyCredentialKey(obj)) {
    return { error: INLINE_PROXY_CREDENTIALS_ERROR };
  }
  if (obj.screenId !== undefined && obj.screen_id === undefined) {
    return { error: "desktop.screen_id 参数名应为 screen_id（不是 screenId）。" };
  }
  if (obj.proxyPreset !== undefined && obj.proxy_preset === undefined) {
    return { error: "desktop.proxy_preset 参数名应为 proxy_preset（不是 proxyPreset）。" };
  }

  let mode: JobDesktopConfig["mode"] | undefined;
  if (obj.mode !== undefined) {
    if (obj.mode !== "primary" && obj.mode !== "ephemeral" && obj.mode !== "named") {
      return { error: "desktop.mode 只能是 \"primary\"、\"ephemeral\" 或 \"named\"。" };
    }
    mode = obj.mode;
  }

  let screenId: string | undefined;
  if (obj.screen_id !== undefined) {
    if (typeof obj.screen_id !== "string" || !obj.screen_id.trim()) {
      return { error: "desktop.screen_id 必须是非空字符串。" };
    }
    screenId = obj.screen_id.trim();
  }

  let isolated: boolean | undefined;
  if (obj.isolated !== undefined) {
    if (typeof obj.isolated !== "boolean") {
      return { error: "desktop.isolated 必须是布尔值。" };
    }
    isolated = obj.isolated;
  }

  if (obj.proxy_preset !== undefined && obj.proxy !== undefined) {
    return { error: "desktop.proxy_preset 与 desktop.proxy 不能同时传入，请二选一。" };
  }

  let proxyPresetId: string | undefined;
  if (obj.proxy_preset !== undefined) {
    try {
      proxyPresetId = normalizeProxyPresetId(obj.proxy_preset);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  let proxy: DesktopScreenProxyInfo | undefined;
  if (obj.proxy !== undefined) {
    try {
      proxy = parseDesktopProxyUrl(obj.proxy, { allowCredentials: false }).info;
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  let timezone: string | undefined;
  if (obj.timezone !== undefined) {
    try {
      timezone = normalizeDesktopTimezone(obj.timezone);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  let lang: string | undefined;
  if (obj.lang !== undefined) {
    try {
      lang = normalizeDesktopLang(obj.lang);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  const hasProxy = proxyPresetId !== undefined || proxy !== undefined;
  const hasEnv = hasProxy || timezone !== undefined || lang !== undefined;

  if (mode === undefined) {
    if (screenId !== undefined && isolated !== undefined) {
      return { error: "长期屏幕的登录隔离方式在创建时已固定，无需传 isolated。" };
    }
    if (screenId !== undefined && hasEnv) {
      return { error: "长期屏幕的代理、时区和语言归屏幕本身所有，不能在 start_job 中覆盖；如需调整请先用 desktop_screen(action=\"update\") 修改长期屏。" };
    }
    if (screenId !== undefined) {
      mode = "named";
    } else if (hasProxy) {
      if (isolated === false) {
        return { error: PROXY_REQUIRES_ISOLATION_ERROR };
      }
      mode = "ephemeral";
    } else if (timezone !== undefined || lang !== undefined) {
      mode = "ephemeral";
    } else if (isolated === true) {
      mode = "ephemeral";
    } else if (isolated === false) {
      return { error: "未指定 mode 且 isolated 为 false；使用主屏请省略 desktop 或设 mode: \"primary\"，新建共享临时屏请设 mode: \"ephemeral\"。" };
    } else {
      mode = "primary";
    }
  }

  if (mode === "primary") {
    if (screenId !== undefined) {
      return { error: "使用主屏（mode=\"primary\"）时不能传 screen_id；要使用已有长期屏幕请设 mode: \"named\"。" };
    }
    if (isolated === true) {
      return { error: "主屏始终参与共享登录，需要独立登录请使用 mode: \"ephemeral\" 并设 isolated: true，或先创建独立登录的长期屏幕。" };
    }
    if (hasEnv) {
      return { error: "主屏沿用云桌面默认网络、时区与语言，不支持配置 proxy_preset、proxy、timezone 或 lang；请改用 mode: \"ephemeral\" 或先创建独立长期屏幕。" };
    }
    return { config: { mode: "primary" } };
  }

  if (mode === "named") {
    if (isolated !== undefined) {
      return { error: "长期屏幕的登录隔离方式在创建时已固定，无需传 isolated。" };
    }
    if (hasEnv) {
      return { error: "长期屏幕的代理、时区和语言归屏幕本身所有，不能在 start_job 中覆盖；如需调整请先用 desktop_screen(action=\"update\") 修改长期屏。" };
    }
    return { config: { mode: "named", ...(screenId ? { screenId } : {}) } };
  }

  // mode === "ephemeral"
  if (screenId !== undefined) {
    return { error: "临时屏幕（mode=\"ephemeral\"）会自动新建，不能传 screen_id；要复用已有长期屏幕请设 mode: \"named\"。" };
  }
  if (hasProxy && isolated === false) {
    return { error: PROXY_REQUIRES_ISOLATION_ERROR };
  }
  const loginIsolation: DesktopLoginIsolation = hasProxy
    ? "isolated"
    : (isolated === true ? "isolated" : "shared");
  return {
    config: {
      mode: "ephemeral",
      loginIsolation,
      ...(proxyPresetId !== undefined ? { proxyPresetId } : {}),
      ...(proxy !== undefined ? { proxy } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(lang !== undefined ? { lang } : {}),
    },
  };
}

/**
 * 按实际执行成员校验并归一化 JobDesktopConfig（start_job 与直接调用 jobs.start 共用）。
 * - mode="primary"：不要求多屏/代理/语言能力，旧镜像照常可用；
 * - mode="named"：校验云桌面开启、所需能力、屏幕存在且为 active named 且归属 assistantId，若该屏配置了代理则 fail-closed 核验预设与凭据；
 * - mode="ephemeral"：拒绝外部传任意 screenId，校验云桌面开启、代理/时区/语言及对应能力，代理强制 isolated: true。
 */
export async function validateStartJobDesktopConfig(
  runtime: HobRuntime,
  assistantId: string,
  config: StartJobDesktopInput | undefined,
  options: { checkCapability?: boolean; signal?: AbortSignal } = {},
): Promise<JobDesktopConfig | undefined> {
  if (!config) return undefined;
  const mode = config.mode;
  if (mode !== "primary" && mode !== "ephemeral" && mode !== "named") {
    throw new DesktopScreenError(400, "invalid_desktop_mode", "desktop.mode 只能是 \"primary\"、\"ephemeral\" 或 \"named\"。");
  }

  const hasRawEnv = Boolean(config.proxyPresetId || config.proxy || config.timezone !== undefined || config.lang !== undefined);

  if (mode === "primary") {
    if (config.screenId !== undefined) {
      throw new DesktopScreenError(400, "invalid_desktop_combo", "使用主屏（mode=\"primary\"）时不能指定 screen_id。");
    }
    if (config.loginIsolation === "isolated") {
      throw new DesktopScreenError(
        400,
        "invalid_desktop_combo",
        "主屏始终参与共享登录，需要独立登录请使用 mode: \"ephemeral\" 并设 isolated: true，或先创建独立登录的长期屏幕。",
      );
    }
    if (config.loginIsolation !== undefined && config.loginIsolation !== "shared") {
      throw new DesktopScreenError(400, "invalid_isolation", "登录隔离方式只能是 shared 或 isolated。");
    }
    if (hasRawEnv) {
      throw new DesktopScreenError(
        400,
        "invalid_desktop_combo",
        "主屏沿用云桌面默认网络、时区与语言，不支持配置 proxy_preset、proxy、timezone 或 lang。",
      );
    }
    return { mode: "primary" };
  }

  if (!isDesktopEnabled(runtime)) {
    throw new DesktopScreenError(
      409,
      "desktop_disabled",
      mode === "ephemeral" ? "云桌面没有开启，无法分配临时屏幕。" : "云桌面没有开启，无法指定长期屏幕。",
    );
  }

  if (mode === "ephemeral") {
    if (config.screenId !== undefined) {
      throw new DesktopScreenError(400, "invalid_desktop_combo", "临时屏幕（mode=\"ephemeral\"）会自动新建，不能指定任意 screen_id。");
    }
    if (config.proxyPresetId !== undefined && config.proxy !== undefined) {
      throw new DesktopScreenError(400, "invalid_proxy_combo", "desktop.proxy_preset 与 desktop.proxy 不能同时传入，请二选一。");
    }

    let resolvedProxy: DesktopScreenProxyInfo | undefined;
    let presetDefaultTimezone: string | undefined;
    let presetDefaultLang: string | undefined;
    const requestedPresetId = config.proxyPresetId ?? config.proxy?.presetId;
    if (requestedPresetId !== undefined) {
      let presetId: string;
      try {
        presetId = normalizeProxyPresetId(requestedPresetId);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_proxy_preset", errorMessage(error));
      }
      const preset = runtime.desktop.proxyPreset(presetId);
      if (!preset) {
        throw new DesktopScreenError(
          404,
          "proxy_preset_not_found",
          `未找到出口代理预设「${presetId}」，已拒绝直连创建；请先在「设置 → 云桌面」添加该预设或选用已有预设。`,
        );
      }
      if (preset.hasAuth && !hasProxyCredentials(runtime.home, proxyPresetSecretKey(preset.id))) {
        throw new DesktopScreenError(
          409,
          "proxy_credentials_missing",
          `出口代理预设「${preset.name}」（${preset.id}）需要认证凭据，但尚未填写；请先在「设置 → 云桌面」或使用 request_secret(area="desktop", field="proxy:${preset.id}", reason="...") 填写凭据后再试。`,
        );
      }
      resolvedProxy = {
        protocol: preset.protocol,
        host: preset.host,
        port: preset.port,
        hasAuth: preset.hasAuth,
        presetId: preset.id,
        presetName: preset.name,
      };
      presetDefaultTimezone = preset.defaultTimezone;
      presetDefaultLang = preset.defaultLang;
    } else if (config.proxy !== undefined) {
      try {
        resolvedProxy = sanitizeDesktopScreenProxyInfo(config.proxy);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_proxy", errorMessage(error));
      }
      if (resolvedProxy.hasAuth) {
        throw new DesktopScreenError(400, "proxy_auth_preset_required", INLINE_PROXY_CREDENTIALS_ERROR);
      }
    }

    let timezone: string | undefined;
    if (config.timezone !== undefined) {
      try {
        timezone = normalizeDesktopTimezone(config.timezone);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_timezone", errorMessage(error));
      }
    } else if (presetDefaultTimezone) {
      timezone = presetDefaultTimezone;
    }

    let lang: string | undefined;
    if (config.lang !== undefined) {
      try {
        lang = normalizeDesktopLang(config.lang);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_lang", errorMessage(error));
      }
    } else if (presetDefaultLang) {
      lang = presetDefaultLang;
    }

    if (config.loginIsolation !== undefined && config.loginIsolation !== "shared" && config.loginIsolation !== "isolated") {
      throw new DesktopScreenError(400, "invalid_isolation", "登录隔离方式只能是 shared 或 isolated。");
    }
    if (resolvedProxy && config.loginIsolation === "shared") {
      throw new DesktopScreenError(400, "proxy_requires_isolation", PROXY_REQUIRES_ISOLATION_ERROR);
    }
    const loginIsolation: DesktopLoginIsolation = resolvedProxy
      ? "isolated"
      : (config.loginIsolation ?? "shared");

    if (options.checkCapability !== false) {
      await runtime.desktopScreens.ensureCapabilities(
        {
          multiScreen: true,
          proxy: Boolean(resolvedProxy),
          locale: Boolean(timezone || lang),
        },
        options.signal,
      );
    }
    return {
      mode: "ephemeral",
      loginIsolation,
      ...(resolvedProxy ? { proxy: resolvedProxy } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(lang !== undefined ? { lang } : {}),
    };
  }

  // mode === "named"
  const screenId = typeof config.screenId === "string" ? config.screenId.trim() : "";
  const hint = formatAssistantNamedScreensHint(runtime, assistantId);
  const assistantName = runtime.store.assistant(assistantId)?.name ?? assistantId;
  if (hasRawEnv) {
    throw new DesktopScreenError(
      400,
      "invalid_desktop_combo",
      "长期屏幕的代理、时区和语言归屏幕本身所有，不能在 start_job 中覆盖；如需调整请先用 desktop_screen(action=\"update\") 修改长期屏。",
    );
  }
  if (options.checkCapability !== false) {
    await runtime.desktopScreens.ensureMultiScreenSupported(options.signal);
  } else if (runtime.desktopScreens.isHealthLoaded() && !runtime.desktopScreens.supportsMultiScreen()) {
    throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
  }
  if (!screenId) {
    throw new DesktopScreenError(400, "missing_screen_id", `mode="named" 时必须提供 screen_id。${hint}`);
  }
  if (screenId === "primary" || screenId === runtime.desktopScreens.primaryScreenId(assistantId)) {
    throw new DesktopScreenError(400, "invalid_screen_kind", `主屏不是长期屏幕；要使用主屏请省略 desktop 或设 mode: "primary"。${hint}`);
  }
  const meta = runtime.desktopScreens.resolve(screenId);
  if (!meta) {
    throw new DesktopScreenError(404, "screen_not_found", `长期屏幕不存在或已删除（${screenId}）。${hint}`);
  }
  if (meta.assistantId !== assistantId) {
    throw new DesktopScreenError(
      403,
      "screen_owner_mismatch",
      `屏幕 ${screenId} 不属于「${assistantName}」（${assistantId}），不能跨助手分配。${hint}`,
    );
  }
  if (meta.kind !== "named") {
    throw new DesktopScreenError(
      400,
      "invalid_screen_kind",
      `屏幕 ${screenId} 是临时屏幕，不能通过 mode="named" 跨任务复用；请改用 mode: "ephemeral" 新建临时屏幕或选用长期屏幕。${hint}`,
    );
  }
  if (config.loginIsolation !== undefined && config.loginIsolation !== meta.loginIsolation) {
    throw new DesktopScreenError(400, "invalid_desktop_combo", "长期屏幕的登录隔离方式在创建时已固定，无需传 isolated。");
  }
  if (options.checkCapability !== false && (meta.proxy || meta.timezone || meta.lang)) {
    await runtime.desktopScreens.ensureCapabilities(
      {
        multiScreen: true,
        proxy: Boolean(meta.proxy),
        locale: Boolean(meta.timezone || meta.lang),
      },
      options.signal,
    );
  }
  if (meta.proxy) {
    // 提前 fail-closed 核验长期屏引用的代理预设与凭据是否完整，避免任务入队后才因缺密失败
    runtime.desktopScreens.resolveRuntimeProxyForMeta(meta);
  }
  return { mode: "named", screenId: meta.id, loginIsolation: meta.loginIsolation };
}

export function formatStartJobDesktopNote(runtime: HobRuntime, job: Job): string {
  if (!job.desktop || job.desktop.mode === "primary") return "";
  if (job.desktop.mode === "ephemeral") {
    const iso = isolationText(job.desktop.loginIsolation ?? "shared");
    const envParts = formatEnvParts(job.desktop, runtime);
    const envSuffix = envParts.length ? `，${envParts.join("，")}` : "";
    return job.desktop.screenId
      ? `云桌面：已分配临时屏幕（${job.desktop.screenId}，${iso}${envSuffix}，任务结束自动清理）。`
      : `云桌面：待启动后分配临时屏幕（${iso}${envSuffix}，任务结束自动清理）。`;
  }
  const meta = job.desktop.screenId ? runtime.desktopScreens.resolve(job.desktop.screenId) : undefined;
  const label = meta?.name ? `「${meta.name}」` : "";
  const iso = isolationText(meta?.loginIsolation ?? job.desktop.loginIsolation ?? "shared");
  const envParts = meta ? formatEnvParts(meta, runtime) : [];
  const envSuffix = envParts.length ? `，${envParts.join("，")}` : "";
  return `云桌面：使用长期屏幕${label}（${job.desktop.screenId}，${iso}${envSuffix}）。`;
}

/**
 * 按动作检查多余参数。参数到达这里前已经过 stripEmptyOptionalArgs（空字符串、不允许的 null、
 * 等于 schema 默认值的都已被去掉），所以：
 * - 对这个动作根本用不上的参数（create 的 screen_id，use/close 的 kind、switch 等）忽略，
 *   记进 ignored，结果里附一句「已忽略」；
 * - 表达与该动作冲突意图的值照旧报错：update/use 传 isolated 是想改创建后已固定的登录隔离方式，
 *   这个动作满足不了，报错并指明下一步（需要不同隔离方式请新建屏幕）。
 */
function checkExtraParams(
  action: "list" | "create" | "use" | "update" | "promote" | "close",
  params: Record<string, unknown>,
): { error?: string; ignored?: string[] } {
  if (hasForbiddenProxyCredentialKey(params)) {
    return { error: INLINE_PROXY_CREDENTIALS_ERROR };
  }
  if (params.proxyPreset !== undefined && params.proxy_preset === undefined) {
    return { error: "参数名应为 proxy_preset（不是 proxyPreset）。" };
  }
  const ignored: string[] = [];
  if (action === "create") {
    if (params.screen_id !== undefined) ignored.push("screen_id");
  } else if (action === "update") {
    if (params.isolated !== undefined) {
      return { error: "update 操作不能传 isolated（屏幕的登录隔离属性在创建后不可修改；需要不同隔离方式请新建屏幕）。" };
    }
    for (const key of ["kind", "switch"] as const) if (params[key] !== undefined) ignored.push(key);
  } else if (action === "promote") {
    if (params.isolated !== undefined) {
      return { error: "promote 操作不能传 isolated（屏幕的登录隔离属性在创建后不可修改；需要不同隔离方式请新建屏幕）。" };
    }
    for (const key of ["proxy", "proxy_preset", "proxy_source", "timezone", "lang"] as const) {
      if (params[key] !== undefined) {
        return { error: "promote 操作只将临时屏转为长期屏，不能同时修改代理、时区或语言；转正后可用 desktop_screen(action=\"update\") 修改。" };
      }
    }
    for (const key of ["kind", "switch"] as const) if (params[key] !== undefined) ignored.push(key);
  } else if (action === "use") {
    if (params.isolated !== undefined) {
      return { error: "use 操作只用于切换屏幕，不能传 isolated（屏幕的登录隔离属性在创建后不可修改；需要不同隔离方式请新建屏幕）。" };
    }
    for (const key of ["kind", "name", "purpose", "switch", "proxy", "proxy_preset", "proxy_source", "timezone", "lang"] as const) {
      if (params[key] !== undefined) ignored.push(key);
    }
  } else if (action === "close") {
    for (const key of ["kind", "name", "purpose", "isolated", "switch", "proxy", "proxy_preset", "proxy_source", "timezone", "lang"] as const) {
      if (params[key] !== undefined) ignored.push(key);
    }
  }
  return ignored.length ? { ignored } : {};
}

/** 成功结果末尾附一句「已忽略本操作用不上的参数」，让模型知道多余参数没生效。 */
function withIgnoredNote(result: AgentToolResult<any>, note: string): AgentToolResult<any> {
  if (result.isError) return result;
  const content = [...result.content];
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]!;
    if (block.type === "text") {
      content[i] = { ...block, text: `${block.text.trimEnd()}\n${note}` };
      break;
    }
  }
  return { ...result, content };
}

function formatScreenList(
  runtime: HobRuntime,
  assistantId: string,
  currentScreenId: string,
  role: "router" | "worker",
  ownId: string,
): string {
  const screens = runtime.desktopScreens.listForAssistant(assistantId);
  const remoteById = new Map(runtime.desktopEvents.screens.map((s) => [s.id, s]));
  const quotas = runtime.desktopScreens.screenQuotas();
  const namedCount = screens.filter((m) => m.kind === "named").length;
  const ephemeralCount = screens.filter((m) => m.kind === "ephemeral").length;

  const lines = screens.map((meta) => {
    const currentTag = meta.id === currentScreenId ? "[当前] " : "";
    const remote = remoteById.get(meta.id);
    const runState = remote?.running
      ? (remote.browserRunning ? "浏览器运行中" : "运行中")
      : "休眠中或尚未启动（用到时自动唤醒，已有标签页、登录态和文件保留）";
    const source = meta.proxySource ?? (meta.proxy ? "screen" : "direct");
    const proxySummary = source === "default"
      ? `跟随默认${runtime.desktop.defaultProxyPreset()?.name ? `：${runtime.desktop.defaultProxyPreset()!.name}` : ""}`
      : source === "screen" && meta.proxy
        ? `本屏：${formatDesktopProxySummary(meta.proxy)}`
        : "直连";
    const flags: string[] = [runState, `出口代理：${proxySummary}`];
    if (meta.owner?.kind === "job") {
      flags.push(role === "worker" && meta.owner.jobId === ownId ? "本任务临时屏（可切换/可关闭）" : `任务「${meta.owner.title ?? meta.owner.jobId}」临时屏`);
    } else if (meta.owner?.kind === "session") {
      flags.push(role === "router" && meta.owner.sessionKey === ownId ? "本会话临时屏（可切换/可关闭）" : "其他会话临时屏");
    }
    if (runtime.desktopControl.state("", meta.id).taken) flags.push("用户接管中");
    if (runtime.desktopScreens.hasPendingLoginApproval(meta.id)) flags.push("有待答登录卡");
    const activeJob = runtime.desktopScreens.activeJobOnScreen(meta.id, role === "worker" ? ownId : undefined);
    if (activeJob) flags.push(`任务「${activeJob.title}」使用中`);
    else if (activeDesktopScreenConnections(runtime, meta.id).length > 0) flags.push("浏览器连接中");
    const purposePart = meta.purpose ? ` · 用途：${meta.purpose}` : "";
    return `- ${currentTag}${describeMeta(meta, runtime)} · ${flags.join("，")}${purposePart}`;
  });

  const footer: string[] = [
    `当前绑定：${currentScreenId}。配额：长期屏幕 ${namedCount}/${quotas.namedPerAssistant}，并发临时屏幕 ${ephemeralCount}/${quotas.ephemeralPerAssistant}。`,
  ];
  const presets = runtime.desktop.proxyPresetViews();
  if (presets.length) {
    const summary = presets.map((p) => {
      const auth = p.hasAuth ? (p.credentialsConfigured ? "需认证/凭据已配" : "需认证/未配凭据") : "无认证";
      const defaults = [p.defaultTimezone ? `默认时区=${p.defaultTimezone}` : "", p.defaultLang ? `默认语言=${p.defaultLang}` : ""].filter(Boolean).join("，");
      return `${p.id}「${p.name}」（${formatDesktopProxyEndpoint(p)}，${auth}${defaults ? `，${defaults}` : ""}）`;
    }).join("；");
    footer.push(`可用出口代理预设：${summary}。`);
  }
  if (runtime.desktopScreens.isHealthLoaded()) {
    if (!runtime.desktopScreens.supportsMultiScreen()) {
      footer.push(`提示：${UPGRADE_DESKTOP_IMAGE_ERROR}当前仅默认主屏可用。`);
    } else {
      if (!runtime.desktopScreens.supportsScreenProxy()) footer.push(`提示：${UPGRADE_DESKTOP_PROXY_ERROR}`);
      if (runtime.desktop.defaultProxyPresetId() && !runtime.desktopScreens.hasCapability(DESKTOP_DEFAULT_PROXY_CAPABILITY)) {
        footer.push("提示：当前云桌面镜像不支持默认出口代理，请升级云桌面镜像后再使用。");
      }
      if (!runtime.desktopScreens.supportsScreenLocale()) footer.push(`提示：${UPGRADE_DESKTOP_LOCALE_ERROR}`);
      if (!runtime.desktopScreens.hasCapability(DESKTOP_PROMOTE_CAPABILITY)) footer.push(`提示：${UPGRADE_DESKTOP_PROMOTE_ERROR}`);
    }
  }
  return [`云桌面屏幕列表（共 ${screens.length} 块）：`, ...lines, ...footer].join("\n");
}

export const ROUTER_DESKTOP_SCREEN_PARAMS = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("create"),
    Type.Literal("use"),
    Type.Literal("update"),
    Type.Literal("promote"),
    Type.Literal("close"),
  ], {
    description: "操作类型：list 查看当前助手的云桌面屏幕列表与绑定状态；create 新建临时屏或长期屏；use 切换当前会话使用的屏幕（不删除数据）；update 修改长期屏幕的名称、用途、代理、时区或语言（临时屏与主屏不可修改）；promote 将本助手名下正在使用的临时屏原地转为长期屏（保留浏览器登录态、标签页与文件，解除自动销毁，需填 screen_id 与 name，可选 purpose）；close 关闭本会话临时屏或请用户确认删除长期屏。",
  }),
  kind: Type.Optional(Type.Union([
    Type.Literal("ephemeral"),
    Type.Literal("named"),
  ], {
    description: "create 时必填：ephemeral 临时屏幕（用完关闭或会话释放时自动清理）；named 长期屏幕（持久保留浏览器登录态与标签页）。",
  })),
  name: Type.Optional(Type.String({
    description: "create 时使用（长期屏幕必填 1–40 字，临时屏幕可选）；update 时可选更新长期屏幕名称；promote 时必填 1–40 字作为新长期屏幕名称。",
  })),
  purpose: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "create/update/promote 时可选，一句话说明屏幕用途（≤120 字）；update/promote 传 null 可清除。",
  })),
  isolated: Type.Optional(Type.Boolean({
    default: false,
    description: "create 时可选，默认 false（共享登录）；true 为独立登录（跳过双向 Cookie 同步）。配置代理时自动启用独立登录且不能设 false。登录隔离属性创建后不可修改。",
  })),
  proxy_preset: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "create/update 时可选：引用「设置 → 云桌面」中已配置的命名出口代理预设 ID（仅独立登录屏可用）；update 传 null 可清除代理改回直连。不可与 proxy 同时传入。",
  })),
  proxy: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "create/update 时可选：无认证出口代理地址（http://、https://、socks5://、socks5h://，仅独立登录屏可用）；严禁在参数中传用户名或密码（带认证代理请用 proxy_preset）；update 传 null 可清除代理改回直连。",
  })),
  proxy_source: Type.Optional(Type.Union([Type.Literal("default"), Type.Literal("direct")], {
    description: "create/update 时可选：不传代理参数时跟随默认出口；填 direct 明确直连；list 返回 default、screen 或 direct 三种来源。",
  })),
  timezone: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "create/update 时可选：单屏 IANA 时区覆盖（如 Asia/Tokyo、America/New_York）；update 传 null 可清除回退全局时区。",
  })),
  lang: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "create/update 时可选：单屏 BCP 47 语言覆盖（如 ja-JP、en-US）；update 传 null 可清除回退默认语言。",
  })),
  switch: Type.Optional(Type.Boolean({
    default: true,
    description: "create 时可选，默认 true（创建后立即切换到该屏）；传 false 仅创建不切换。",
  })),
  screen_id: Type.Optional(Type.String({
    description: "use / update / promote / close 时必填：目标屏幕 ID；use 支持填 \"primary\" 切回主屏。主屏不可修改、转正或删除。",
  })),
});

const WORKER_DESKTOP_SCREEN_PARAMS = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("create"),
    Type.Literal("use"),
    Type.Literal("close"),
  ], {
    description: "操作类型：list 查看当前助手的云桌面屏幕列表；create 新建本任务专属临时屏（任务结束自动销毁）；use 切换到主屏、已有长期屏或本任务临时屏（不删除数据）；close 关闭本任务自己创建的临时屏。",
  }),
  kind: Type.Optional(Type.Literal("ephemeral", {
    description: "create 时必填：后台任务只能创建 ephemeral 临时屏幕，不能创建长期屏幕。",
  })),
  name: Type.Optional(Type.String({
    description: "create 时可选，临时屏幕简短标签（≤40 字）。",
  })),
  purpose: Type.Optional(Type.String({
    description: "create 时可选，一句话说明屏幕用途（≤120 字）。",
  })),
  isolated: Type.Optional(Type.Boolean({
    default: false,
    description: "create 时可选，默认 false（共享登录）；true 为独立登录（跳过双向 Cookie 同步）。配置代理时自动启用独立登录且不能设 false。登录隔离属性创建后不可修改。",
  })),
  proxy_preset: Type.Optional(Type.String({
    description: "create 时可选：引用「设置 → 云桌面」中已配置的命名出口代理预设 ID；配置代理时自动启用独立登录，不可与 proxy 同时传入。",
  })),
  proxy: Type.Optional(Type.String({
    description: "create 时可选：无认证出口代理地址（http://、https://、socks5://、socks5h://）；严禁在参数中传用户名或密码（带认证代理请用 proxy_preset）；配置代理时自动启用独立登录。",
  })),
  proxy_source: Type.Optional(Type.Union([Type.Literal("default"), Type.Literal("direct")], {
    description: "create 时可选：不传代理参数时跟随默认出口；填 direct 明确直连；配置 proxy 或 proxy_preset 时使用本屏代理。",
  })),
  timezone: Type.Optional(Type.String({
    description: "create 时可选：单屏 IANA 时区覆盖（如 Asia/Tokyo、America/New_York）。",
  })),
  lang: Type.Optional(Type.String({
    description: "create 时可选：单屏 BCP 47 语言覆盖（如 ja-JP、en-US）。",
  })),
  switch: Type.Optional(Type.Boolean({
    default: true,
    description: "create 时可选，默认 true（创建后立即切换到该屏）；传 false 仅创建不切换。",
  })),
  screen_id: Type.Optional(Type.String({
    description: "use / close 时必填：目标屏幕 ID；use 支持填 \"primary\" 切回主屏。只能关闭本任务自己创建的临时屏，不可删除或修改长期屏、主屏或其他任务的屏幕。",
  })),
});

function parseCreateEnvOptions(input: Record<string, unknown>): {
  proxyPresetId?: string;
  proxy?: DesktopScreenProxyInfo;
  proxySource?: DesktopScreenProxySource;
  timezone?: string;
  lang?: string;
  autoIsolated: boolean;
  loginIsolation: DesktopLoginIsolation;
} | { error: string } {
  input = withoutEmptyOptions(input);
  if (input.proxy_preset !== undefined && input.proxy !== undefined) {
    return { error: "proxy_preset 与 proxy 不能同时传入，请二选一。" };
  }
  let proxyPresetId: string | undefined;
  if (input.proxy_preset !== undefined) {
    try {
      proxyPresetId = normalizeProxyPresetId(input.proxy_preset);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
  let proxy: DesktopScreenProxyInfo | undefined;
  if (input.proxy !== undefined) {
    try {
      proxy = parseDesktopProxyUrl(input.proxy, { allowCredentials: false }).info;
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
  let timezone: string | undefined;
  if (input.timezone !== undefined) {
    try {
      timezone = normalizeDesktopTimezone(input.timezone);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
  let lang: string | undefined;
  if (input.lang !== undefined) {
    try {
      lang = normalizeDesktopLang(input.lang);
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
  const hasProxy = proxyPresetId !== undefined || proxy !== undefined;
  let proxySource: DesktopScreenProxySource | undefined;
  if (input.proxy_source !== undefined) {
    if (input.proxy_source !== "default" && input.proxy_source !== "direct") {
      return { error: "proxy_source 只能是 default 或 direct。" };
    }
    if (hasProxy) return { error: "配置 proxy 或 proxy_preset 时不能再传 proxy_source；代理来源会记为本屏代理。" };
    proxySource = input.proxy_source;
  }
  if (hasProxy && input.isolated === false) {
    return { error: PROXY_REQUIRES_ISOLATION_ERROR };
  }
  const autoIsolated = hasProxy && input.isolated === undefined;
  const loginIsolation: DesktopLoginIsolation = hasProxy
    ? "isolated"
    : (input.isolated === true ? "isolated" : "shared");
  return {
    ...(proxyPresetId !== undefined ? { proxyPresetId } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(proxySource !== undefined ? { proxySource } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(lang !== undefined ? { lang } : {}),
    autoIsolated,
    loginIsolation,
  };
}

/**
 * 助手（Router）使用的云桌面屏幕管理工具（单聊、话题、群聊共用）。
 * - 支持 list / create(ephemeral|named) / use / close；
 * - 删除长期屏幕必须发出用户确认卡，确认前不删数据也不切换；
 * - 不可关闭主屏、不可跨助手/跨任务/跨会话关闭或占用他人临时屏，用户接管/占用/待答登录卡时绝不误关。
 */
export function buildRouterDesktopScreenTool(
  runtime: HobRuntime,
  assistantId: string,
  place: Place | undefined,
): Tool {
  const sKey = sessionKey(assistantId, place);
  const currentDesktop = () => runtime.router.sessionDesktop(assistantId, place);
  const currentScreenId = () => currentDesktop()?.screenId ?? runtime.desktopScreens.sessionScreen(sKey, assistantId);

  return {
    name: "desktop_screen",
    label: "云桌面屏幕",
    description: "管理当前助手的云桌面屏幕：list 列出屏幕与当前绑定；create 新建临时屏或长期屏（支持可选 proxy_preset/无认证 proxy、timezone、lang；配置代理自动启用独立登录，登录隔离创建后不可改）；use 切换当前会话屏幕（支持 \"primary\" 切回主屏，不删除数据）；update 修改长期屏的名称、用途、代理、时区或语言（须空闲无占用，临时屏与主屏不可修改）；promote 将本助手名下正在使用的临时屏原地转为长期屏（保留浏览器登录态、标签页与文件，解除自动销毁，需填 screen_id 与 name，可选 purpose）；close 关闭本会话临时屏，或对长期屏发出用户确认卡后再删除（主屏不可删）。",
    parameters: ROUTER_DESKTOP_SCREEN_PARAMS,
    execute: async (_id: string, params: any, signal?: AbortSignal) => {
      if (!isDesktopEnabled(runtime)) return fail("云桌面没有开启。");
      const input = (params ?? {}) as Record<string, unknown>;
      if (hasForbiddenProxyCredentialKey(input)) return fail(INLINE_PROXY_CREDENTIALS_ERROR);
      const action = input.action;
      if (action !== "list" && action !== "create" && action !== "use" && action !== "update" && action !== "promote" && action !== "close") {
        return fail("action 只能是 list、create、use、update、promote 或 close。");
      }

      if (action === "list") {
        if (!runtime.desktopScreens.isHealthLoaded()) {
          await runtime.desktopScreens.refreshHealth(signal).catch(() => undefined);
        }
        return ok(formatScreenList(runtime, assistantId, currentScreenId(), "router", sKey));
      }

      const extra = checkExtraParams(action, input);
      if (extra.error) return fail(extra.error);
      const ignoredNote = extra.ignored?.length ? `（已忽略本操作用不上的参数：${extra.ignored.join("、")}）` : "";

      const run = withSessionLock(runtime, `router:${sKey}`, async () => {
        try {
          if (action === "create") {
            const kind = input.kind;
            if (kind !== "ephemeral" && kind !== "named") {
              return fail("create 操作必须指定 kind（\"ephemeral\" 或 \"named\"）。");
            }
            if (input.isolated !== undefined && typeof input.isolated !== "boolean") {
              return fail("isolated 必须是布尔值。");
            }
            if (input.switch !== undefined && typeof input.switch !== "boolean") {
              return fail("switch 必须是布尔值。");
            }
            if (input.name !== undefined && typeof input.name !== "string") {
              return fail("name 必须是字符串。");
            }
            if (input.purpose !== undefined && typeof input.purpose !== "string") {
              return fail("purpose 必须是字符串。");
            }
            const envParsed = parseCreateEnvOptions(input);
            if ("error" in envParsed) return fail(envParsed.error);

            const shouldSwitch = input.switch !== false;
            const liveDesktop = currentDesktop();
            const created = await runtime.desktopScreens.createScreen({
              assistantId,
              kind,
              ...(typeof input.name === "string" ? { name: input.name } : {}),
              ...(typeof input.purpose === "string" ? { purpose: input.purpose } : {}),
              loginIsolation: envParsed.loginIsolation,
              ...(envParsed.proxySource !== undefined ? { proxySource: envParsed.proxySource } : {}),
              ...(envParsed.proxyPresetId !== undefined ? { proxyPresetId: envParsed.proxyPresetId } : {}),
              ...(envParsed.proxy !== undefined ? { proxy: envParsed.proxy } : {}),
              ...(envParsed.timezone !== undefined ? { timezone: envParsed.timezone } : {}),
              ...(envParsed.lang !== undefined ? { lang: envParsed.lang } : {}),
              ...(kind === "ephemeral"
                ? {
                    owner: {
                      kind: "session" as const,
                      sessionKey: sKey,
                      place: place ? { ...place } : {},
                    },
                  }
                : {}),
            }, signal);

            if (shouldSwitch) {
              const prevScreenId = currentScreenId();
              try {
                const desktop = currentDesktop();
                if (desktop) {
                  await desktop.switchScreen(created.id);
                }
                runtime.desktopScreens.setSessionScreen(sKey, created.id);
              } catch (switchError) {
                const desktop = currentDesktop();
                if (desktop && !desktop.isDisposed && desktop.screenId === created.id && runtime.desktopScreens.resolve(prevScreenId)) {
                  await desktop.switchScreen(prevScreenId).catch(() => undefined);
                }
                if (runtime.desktopScreens.resolve(prevScreenId)) {
                  try { runtime.desktopScreens.setSessionScreen(sKey, prevScreenId); } catch { /* ignore */ }
                }
                await runtime.desktopScreens.deleteScreen(
                  created.id,
                  kind === "ephemeral" ? { allowStopEphemeralApps: true } : {},
                ).catch(() => undefined);
                return fail(`新建屏幕后切换失败，已自动回滚删除该屏幕：${errorMessage(switchError)}`);
              }
            }

            const activeId = currentScreenId();
            const autoIsoNote = envParsed.autoIsolated ? "已配置独立出口代理，自动启用独立登录。" : "";
            const switchNote = shouldSwitch
              ? "已切换到该屏幕；后续浏览器操作、截图、桌面文件和登录都会指向该屏幕。"
              : `未切换当前会话（当前仍使用 ${activeId}）；需要时可用 desktop_screen(action="use", screen_id="${created.id}") 切换${kind === "named" ? `，或在 start_job 中传 desktop: { mode: "named", screen_id: "${created.id}" }` : ""}。`;
            return ok(`已创建${describeMeta(created, runtime)}。${autoIsoNote}${switchNote}`);
          }

          if (action === "update") {
            const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
            if (!rawId) return fail("update 操作必须提供 screen_id。");
            if (rawId === "primary") return fail("默认主屏沿用云桌面默认环境，不支持修改。");
            const meta = runtime.desktopScreens.resolve(rawId);
            if (!meta) return fail(`目标云桌面屏幕不存在或已关闭：${rawId}。`);
            if (meta.assistantId !== assistantId) return fail("不能修改其他助手的云桌面屏幕。");
            if (meta.kind === "primary") return fail("默认主屏沿用云桌面默认环境，不支持修改。");
            if (meta.kind === "ephemeral") {
              return fail("临时屏幕创建后环境与配置不可修改；如需不同代理、时区或语言，请新建临时屏幕。");
            }
            if (filled(input.proxy_preset) && filled(input.proxy)) {
              return fail("proxy_preset 与 proxy 不能同时传入，请二选一。");
            }

            const patch: UpdateDesktopScreenPatch = {};
            let hasAny = false;
            if (input.name !== undefined) {
              if (typeof input.name !== "string") return fail("name 必须是字符串。");
              patch.name = input.name;
              hasAny = true;
            }
            if (input.purpose !== undefined) {
              if (input.purpose !== null && typeof input.purpose !== "string") return fail("purpose 必须是字符串；要清除就传 null。");
              patch.purpose = input.purpose === null ? null : input.purpose;
              hasAny = true;
            }
            if (input.proxy_source !== undefined) {
              if (input.proxy_source !== "default" && input.proxy_source !== "direct") return fail("proxy_source 只能是 default 或 direct。");
              patch.proxySource = input.proxy_source;
              hasAny = true;
            }
            if (input.proxy_preset !== undefined) {
              hasAny = true;
              if (input.proxy_preset === null || input.proxy_preset === "") {
                patch.proxyPresetId = null;
              } else {
                patch.proxyPresetId = normalizeProxyPresetId(input.proxy_preset);
              }
            }
            if (input.proxy !== undefined) {
              hasAny = true;
              if (input.proxy === null || input.proxy === "") {
                patch.proxy = null;
              } else {
                patch.proxy = parseDesktopProxyUrl(input.proxy, { allowCredentials: false }).info;
              }
            }
            if (input.timezone !== undefined) {
              hasAny = true;
              if (input.timezone === null || input.timezone === "") {
                patch.timezone = null;
              } else {
                patch.timezone = normalizeDesktopTimezone(input.timezone);
              }
            }
            if (input.lang !== undefined) {
              hasAny = true;
              if (input.lang === null || input.lang === "") {
                patch.lang = null;
              } else {
                patch.lang = normalizeDesktopLang(input.lang);
              }
            }
            if (!hasAny) {
              return fail("update 操作至少要提供一个要修改的字段（name、purpose、proxy_preset、proxy、proxy_source、timezone 或 lang）。要清除某一项、改回默认，就给这一项传 null 或 proxy_source=default。");
            }

            const result = await runtime.desktopScreens.updateScreen(meta.id, patch, { signal });
            const effectNote = result.effectiveTiming === "immediate_restarted"
              ? "屏幕原为运行中且空闲，已自动重启使新配置立即生效（浏览器登录态已保留）。"
              : result.effectiveTiming === "immediate_metadata"
                ? "名称/用途信息已立即更新。"
                : result.restartError
                  ? `新配置已保存并已停止原屏幕，但自动重启失败（${result.restartError}）；新配置将在下次启动该屏幕时生效。`
                  : "当前屏幕处于休眠状态，用到时自动唤醒，已有标签页、登录态和文件保留；新配置将在下次唤醒时生效。";
            return ok(`已更新${describeMeta(result.meta, runtime)}。${effectNote}`);
          }

          if (action === "promote") {
            const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
            if (!rawId) return fail("promote 操作必须提供 screen_id。");
            if (typeof input.name !== "string" || !input.name.trim()) {
              return fail("promote 操作必须提供 1–40 字的长期屏幕名称（name）。");
            }
            if (input.purpose !== undefined && input.purpose !== null && typeof input.purpose !== "string") {
              return fail("purpose 必须是字符串；要清除就传 null。");
            }
            const promoted = await runtime.desktopScreens.promoteScreen(rawId, {
              assistantId,
              name: input.name,
              ...(input.purpose !== undefined ? { purpose: input.purpose as string | null } : {}),
            }, signal);
            const screens = runtime.desktopScreens.listForAssistant(assistantId);
            const quotas = runtime.desktopScreens.screenQuotas();
            const namedCount = screens.filter((m) => m.kind === "named").length;
            const ephemeralCount = screens.filter((m) => m.kind === "ephemeral").length;
            return ok(`已原地转为长期屏幕：${describeMeta(promoted, runtime)}。已保留当前浏览器登录态、标签页与文件，不再随任务或会话结束自动销毁。配额：长期屏幕 ${namedCount}/${quotas.namedPerAssistant}，并发临时屏幕 ${ephemeralCount}/${quotas.ephemeralPerAssistant}。`);
          }

          if (action === "use") {
            const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
            if (!rawId) return fail("use 操作必须提供 screen_id（屏幕 ID，或填 \"primary\" 切回主屏）。");
            const targetId = rawId === "primary" ? runtime.desktopScreens.primaryScreenId(assistantId) : rawId;
            const meta = runtime.desktopScreens.resolve(targetId);
            const hint = formatAssistantSwitchableScreensHint(runtime, assistantId, "router", sKey);
            if (!meta) return fail(`目标云桌面屏幕不存在或已关闭：${rawId}。${hint}`);
            if (meta.assistantId !== assistantId) return fail(`不能切换到其他助手的云桌面屏幕。${hint}`);
            if (meta.kind === "ephemeral") {
              if (meta.owner?.kind !== "session" || meta.owner.sessionKey !== sKey) {
                return fail(`不能切换到其他任务或其他会话的临时屏幕（${meta.id}）。${hint}`);
              }
            }
            if (meta.kind !== "primary") {
              await runtime.desktopScreens.ensureCapabilities(
                {
                  multiScreen: true,
                  proxy: Boolean(meta.proxy),
                  locale: Boolean(meta.timezone || meta.lang),
                },
                signal,
              );
            }

            const prevId = currentScreenId();
            if (prevId === meta.id) {
              runtime.desktopScreens.setSessionScreen(sKey, meta.id);
              return ok(`当前已经在使用${describeMeta(meta)}，无需切换。`);
            }
            const desktop = currentDesktop();
            if (desktop) {
              await desktop.switchScreen(meta.id);
            }
            runtime.desktopScreens.setSessionScreen(sKey, meta.id);
            return ok(`已切换到${describeMeta(meta)}。后续浏览器操作、截图、桌面文件和登录都会指向该屏幕；原屏幕数据保持不变。`);
          }

          // action === "close"
          const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
          if (!rawId) return fail("close 操作必须提供 screen_id。");
          if (rawId === "primary") return fail("默认主屏不能删除。");
          const meta = runtime.desktopScreens.resolve(rawId);
          if (!meta) return fail(`目标云桌面屏幕不存在或已关闭：${rawId}。`);
          if (meta.assistantId !== assistantId) return fail("不能关闭其他助手的云桌面屏幕。");
          if (meta.kind === "primary") return fail("默认主屏不能删除。");

          const desktop = currentDesktop();
          if (meta.kind === "ephemeral") {
            if (meta.owner?.kind === "job") {
              return fail(`临时屏幕 ${meta.id} 属于任务「${meta.owner.title ?? meta.owner.jobId}」，会随任务结束自动清理，不能手动关闭。`);
            }
            if (meta.owner?.kind === "session" && meta.owner.sessionKey !== sKey) {
              return fail(`临时屏幕 ${meta.id} 属于其他会话，不能在这里关闭。`);
            }
            await runtime.desktopScreens.assertDeletable(meta.id, {
              ignoreSession: desktop,
              allowStopEphemeralApps: true,
            });

            const primaryId = runtime.desktopScreens.primaryScreenId(assistantId);
            const wasCurrent = currentScreenId() === meta.id;
            if (wasCurrent) {
              if (desktop && desktop.screenId === meta.id) {
                await desktop.switchScreen(primaryId);
              }
              runtime.desktopScreens.setSessionScreen(sKey, primaryId);
            }
            try {
              await runtime.desktopScreens.deleteScreen(meta.id, { allowStopEphemeralApps: true });
            } catch (deleteError) {
              if (wasCurrent && runtime.desktopScreens.resolve(meta.id)) {
                if (desktop && !desktop.isDisposed) {
                  await desktop.switchScreen(meta.id).catch(() => undefined);
                }
                try { runtime.desktopScreens.setSessionScreen(sKey, meta.id); } catch { /* ignore */ }
              }
              throw deleteError;
            }
            return ok(`已关闭并清理${describeMeta(meta)}。${wasCurrent ? `当前会话已切回主屏（${primaryId}）。` : ""}`);
          }

          // meta.kind === "named"：必须先经用户明确确认，确认前绝不删除数据或切换屏幕
          await runtime.desktopScreens.assertDeletable(meta.id, { ignoreSession: desktop });
          const screenName = meta.name ?? meta.id;
          const existingCard = runtime.store.pendingApprovals().find(
            (approval) =>
              approval.status === "pending"
              && approval.assistantId === assistantId
              && approval.desktopScreenDelete?.screenId === meta.id,
          );
          if (existingCard) {
            return endTurn(`已有一张删除长期屏幕「${screenName}」（${meta.id}）的确认卡正在等待用户确认，请等用户选择。`);
          }
          const detail = meta.loginIsolation === "isolated"
            ? t("将永久删除长期屏幕「{name}」（{id}，独立登录），清除其中保存的浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复。你确认之前不会删除。", {
                name: screenName,
                id: meta.id,
              })
            : t("将永久删除长期屏幕「{name}」（{id}，共享登录），清除其中保存的浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复。你确认之前不会删除。", {
                name: screenName,
                id: meta.id,
              });
          const approval: Approval = {
            id: newId("q-"),
            assistantId,
            title: t("删除长期屏幕「{name}」吗？", { name: screenName }),
            detail,
            options: [
              { key: "A", label: t("确认删除") },
              { key: "B", label: t("先不删除") },
            ],
            status: "pending",
            source: "router",
            ...placeFields(place),
            desktopScreenDelete: {
              screenId: meta.id,
              name: screenName,
              loginIsolation: meta.loginIsolation,
            },
            createdAt: new Date().toISOString(),
          };
          await runtime.router.presentApproval(approval, signal);
          return endTurn(`已请用户确认是否删除长期屏幕「${screenName}」（${meta.id}），这一轮先到这里；用户确认后 Hob 会执行删除，取消则会保留。`);
        } catch (error) {
          return fail(errorMessage(error));
        }
      });
      return ignoredNote ? run.then((result) => withIgnoredNote(result, ignoredNote)) : run;
    },
  };
}

/**
 * 后台任务（Worker）使用的受限版云桌面屏幕管理工具：
 * - 允许 list、use（主屏 / 同助手长期屏 / 本任务自有临时屏）、create(kind="ephemeral")、close(本任务自有临时屏)；
 * - 代码硬拦截：禁止创建/删除/修改长期屏，禁止删除主屏，禁止动其他任务或会话的临时屏；
 * - 不会注册到回顾（sediment）或 check.script。
 */
export function buildWorkerDesktopScreenTool(
  runtime: HobRuntime,
  jobId: string,
  desktop: DesktopToolSession,
): Tool {
  return {
    name: "desktop_screen",
    label: "云桌面屏幕",
    description: "管理本任务的云桌面屏幕：list 查看可用屏幕；create 新建本任务专属临时屏（仅支持 kind=\"ephemeral\"，可选 proxy_preset/无认证 proxy、timezone、lang，配置代理自动启用独立登录，任务结束自动清理）；use 切换到主屏（\"primary\"）、同助手已有长期屏或本任务临时屏（不删除数据）；close 关闭本任务自己创建的临时屏。不能创建/删除/修改长期屏，不能修改已有临时屏环境，不能动主屏或其他任务的屏幕。",
    parameters: WORKER_DESKTOP_SCREEN_PARAMS,
    execute: async (_id: string, params: any, signal?: AbortSignal) => {
      if (!isDesktopEnabled(runtime)) return fail("云桌面没有开启。");
      const job = runtime.store.job(jobId);
      if (!job) return fail("任务不存在。");
      const assistantId = job.assistantId;

      const input = (params ?? {}) as Record<string, unknown>;
      if (hasForbiddenProxyCredentialKey(input)) return fail(INLINE_PROXY_CREDENTIALS_ERROR);
      const action = input.action;
      if (action === "update") {
        return fail("后台任务不能修改长期屏幕或临时屏幕的环境配置；如需不同代理、时区或语言，请新建本任务专属临时屏（action=\"create\", kind=\"ephemeral\"）。");
      }
      if (action === "promote") {
        return fail("后台任务不能将临时屏幕转为长期屏幕；如需保留登录态或文件，请在任务结束前提醒用户在云桌面「更多」或主对话中将其转为长期屏幕。");
      }
      if (action !== "list" && action !== "create" && action !== "use" && action !== "close") {
        return fail("action 只能是 list、create、use 或 close。");
      }

      if (action === "list") {
        if (!runtime.desktopScreens.isHealthLoaded()) {
          await runtime.desktopScreens.refreshHealth(signal).catch(() => undefined);
        }
        return ok(formatScreenList(runtime, assistantId, desktop.screenId, "worker", jobId));
      }

      const extra = checkExtraParams(action, input);
      if (extra.error) return fail(extra.error);
      const ignoredNote = extra.ignored?.length ? `（已忽略本操作用不上的参数：${extra.ignored.join("、")}）` : "";

      const run = withSessionLock(runtime, `worker:${jobId}`, async () => {
        try {
          if (action === "create") {
            if (input.kind !== "ephemeral") {
              return fail("后台任务只能创建临时屏幕（kind=\"ephemeral\"），不能创建或修改长期屏幕。");
            }
            if (input.isolated !== undefined && typeof input.isolated !== "boolean") {
              return fail("isolated 必须是布尔值。");
            }
            if (input.switch !== undefined && typeof input.switch !== "boolean") {
              return fail("switch 必须是布尔值。");
            }
            if (input.name !== undefined && typeof input.name !== "string") {
              return fail("name 必须是字符串。");
            }
            if (input.purpose !== undefined && typeof input.purpose !== "string") {
              return fail("purpose 必须是字符串。");
            }
            const envParsed = parseCreateEnvOptions(input);
            if ("error" in envParsed) return fail(envParsed.error);

            const shouldSwitch = input.switch !== false;
            const created = await runtime.desktopScreens.createScreen({
              assistantId,
              kind: "ephemeral",
              ...(typeof input.name === "string" && input.name.trim()
                ? { name: input.name }
                : job.title
                  ? { name: [...job.title.replace(/[\0\r\n]+/g, " ").trim()].slice(0, 40).join("") }
                  : {}),
              ...(typeof input.purpose === "string" ? { purpose: input.purpose } : {}),
              loginIsolation: envParsed.loginIsolation,
              ...(envParsed.proxySource !== undefined ? { proxySource: envParsed.proxySource } : {}),
              ...(envParsed.proxyPresetId !== undefined ? { proxyPresetId: envParsed.proxyPresetId } : {}),
              ...(envParsed.proxy !== undefined ? { proxy: envParsed.proxy } : {}),
              ...(envParsed.timezone !== undefined ? { timezone: envParsed.timezone } : {}),
              ...(envParsed.lang !== undefined ? { lang: envParsed.lang } : {}),
              owner: { kind: "job", jobId, ...(job.title ? { title: job.title } : {}) },
            }, signal);

            if (shouldSwitch) {
              const prevScreenId = desktop.screenId;
              try {
                await desktop.switchScreen(created.id);
              } catch (switchError) {
                if (!desktop.isDisposed && desktop.screenId === created.id && runtime.desktopScreens.resolve(prevScreenId)) {
                  await desktop.switchScreen(prevScreenId).catch(() => undefined);
                }
                await runtime.desktopScreens.deleteScreen(created.id, {
                  ignoreJobId: jobId,
                  allowStopEphemeralApps: true,
                }).catch(() => undefined);
                return fail(`新建临时屏幕后切换失败，已自动回滚删除该屏幕：${errorMessage(switchError)}`);
              }
            }

            const autoIsoNote = envParsed.autoIsolated ? "已配置独立出口代理，自动启用独立登录。" : "";
            const switchNote = shouldSwitch
              ? "已切换到该临时屏幕；后续浏览器操作、截图、桌面文件和登录都会指向该屏幕，任务结束会自动清理。"
              : `未切换当前屏幕（当前仍使用 ${desktop.screenId}）；需要时可用 desktop_screen(action="use", screen_id="${created.id}") 切换，任务结束会自动清理。`;
            return ok(`已创建${describeMeta(created, runtime)}。${autoIsoNote}${switchNote}`);
          }

          if (action === "use") {
            const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
            if (!rawId) return fail("use 操作必须提供 screen_id（屏幕 ID，或填 \"primary\" 切回主屏）。");
            const targetId = rawId === "primary" ? runtime.desktopScreens.primaryScreenId(assistantId) : rawId;
            const meta = runtime.desktopScreens.resolve(targetId);
            const hint = formatAssistantSwitchableScreensHint(runtime, assistantId, "worker", jobId);
            if (!meta) return fail(`目标云桌面屏幕不存在或已关闭：${rawId}。${hint}`);
            if (meta.assistantId !== assistantId) return fail(`不能切换到其他助手的云桌面屏幕。${hint}`);
            if (meta.kind === "ephemeral") {
              if (meta.owner?.kind !== "job" || meta.owner.jobId !== jobId) {
                return fail(`后台任务不能切换到其他任务或会话的临时屏幕（${meta.id}）。${hint}`);
              }
            }
            if (meta.kind !== "primary") {
              await runtime.desktopScreens.ensureCapabilities(
                {
                  multiScreen: true,
                  proxy: Boolean(meta.proxy),
                  locale: Boolean(meta.timezone || meta.lang),
                },
                signal,
              );
            }

            if (desktop.screenId === meta.id) {
              return ok(`当前已经在使用${describeMeta(meta)}，无需切换。`);
            }
            await desktop.switchScreen(meta.id);
            return ok(`已切换到${describeMeta(meta)}。后续浏览器操作、截图、桌面文件和登录都会指向该屏幕；原屏幕数据保持不变。`);
          }

          // action === "close"
          const rawId = typeof input.screen_id === "string" ? input.screen_id.trim() : "";
          if (!rawId) return fail("close 操作必须提供 screen_id。");
          if (rawId === "primary") return fail("默认主屏不能删除。");
          const meta = runtime.desktopScreens.resolve(rawId);
          if (!meta) return fail(`目标云桌面屏幕不存在或已关闭：${rawId}。`);
          if (meta.assistantId !== assistantId) return fail("不能关闭其他助手的云桌面屏幕。");
          if (meta.kind === "primary") return fail("默认主屏不能删除。");
          if (meta.kind === "named") {
            return fail("后台任务不能删除长期屏幕，只能关闭本任务自己创建的临时屏幕。");
          }
          if (meta.owner?.kind !== "job" || meta.owner.jobId !== jobId) {
            return fail("后台任务只能关闭自己名下的临时屏幕，不能动其他任务或会话的屏幕。");
          }

          await runtime.desktopScreens.assertDeletable(meta.id, {
            ignoreJobId: jobId,
            ignoreSession: desktop,
            allowStopEphemeralApps: true,
          });

          const latestJob = runtime.store.job(jobId) ?? job;
          const pickFallback = (): string => {
            if (
              latestJob.desktop?.mode === "named"
              && latestJob.desktop.screenId
              && runtime.desktopScreens.resolve(latestJob.desktop.screenId)?.assistantId === assistantId
            ) {
              return latestJob.desktop.screenId;
            }
            if (
              latestJob.desktop?.mode === "ephemeral"
              && latestJob.desktop.screenId
              && latestJob.desktop.screenId !== meta.id
              && runtime.desktopScreens.resolve(latestJob.desktop.screenId)?.assistantId === assistantId
            ) {
              return latestJob.desktop.screenId;
            }
            return runtime.desktopScreens.primaryScreenId(assistantId);
          };

          const wasCurrent = desktop.screenId === meta.id;
          const fallbackId = wasCurrent ? pickFallback() : desktop.screenId;
          if (wasCurrent) {
            await desktop.switchScreen(fallbackId);
          }
          try {
            await runtime.desktopScreens.deleteScreen(meta.id, {
              ignoreJobId: jobId,
              allowStopEphemeralApps: true,
            });
          } catch (deleteError) {
            if (wasCurrent && !desktop.isDisposed && runtime.desktopScreens.resolve(meta.id)) {
              await desktop.switchScreen(meta.id).catch(() => undefined);
            }
            throw deleteError;
          }

          const currentJob = runtime.store.job(jobId);
          if (currentJob?.desktop?.mode === "ephemeral" && currentJob.desktop.screenId === meta.id && !currentJob.desktop.destroyedAt) {
            const marked: Job = {
              ...currentJob,
              desktop: { ...currentJob.desktop, destroyedAt: new Date().toISOString() },
            };
            runtime.store.saveJob(marked);
            runtime.bus.emit({ type: "job", job: marked });
          }
          return ok(`已关闭并清理${describeMeta(meta)}。${wasCurrent ? `当前已切回 ${fallbackId}。` : ""}`);
        } catch (error) {
          return fail(errorMessage(error));
        }
      });
      return ignoredNote ? run.then((result) => withIgnoredNote(result, ignoredNote)) : run;
    },
  };
}
