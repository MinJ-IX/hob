import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { WebSocket, type RawData } from "ws";
import { t } from "../../shared/i18n.ts";
import type { DesktopProxyPreset, DesktopProxyPresetView, DesktopView } from "../../shared/types.ts";
import { readText } from "./bounds.ts";
import {
  collectStoredDesktopProxySecrets,
  hasProxyCredentialsFromMap,
  proxyPresetSecretKey,
  redactDesktopProxySecrets,
  type ProxyRedactInput,
} from "./desktop-proxy.ts";
import { failureReason } from "./failure-reason.ts";
import { relayFetch } from "./network-proxy.ts";
import { limitsOf } from "./quota.ts";
import { DesktopLink, listDesktops, type DesktopState } from "./sandbox/desktop-link.ts";
import { sandboxSocket } from "./sandbox/workspace.ts";
import { readSecrets } from "./secrets.ts";
import type { SettingsStore } from "./settings.ts";

const PACE = 8 * 1024 * 1024;

/** 两条连接之间转发：对面收得慢就先不读，不在 Hob 里攒着。桌面那头发多快由用户说了算 */
export function relay(from: WebSocket, to: WebSocket, data: RawData, binary: boolean): void {
  if (to.readyState !== WebSocket.OPEN) return;
  to.send(data, { binary }, (error) => { if (error || to.bufferedAmount < PACE / 2) from.resume(); });
  if (to.bufferedAmount > PACE) from.pause();
}

export interface DesktopRequestInit extends RequestInit {
  /**
   * 本次请求携带的敏感值（如运行时 proxyUrl 与代理凭据），用于擦除任何报错或上游返回文本。
   */
  redactSecrets?: readonly ProxyRedactInput[];
  /** 回来的内容直接流给别人，不在这里攒着（下载文件）：多大都行 */
  passThrough?: boolean;
}

export class DesktopHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    public readonly detail: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopHttpError";
  }
}

export class DesktopService {
  /** 服务器给每个人开的云桌面；没有就只能连自己填的 */
  private link?: DesktopLink;
  /** 桌面刚被叫起来 */
  onWake?: () => void;

  constructor(private home: string, private settings: SettingsStore, private env: NodeJS.ProcessEnv = process.env) {}

  /** 服务器版：看沙箱服务给不给云桌面，给就接上。接不上不影响别的，只是没有云桌面 */
  async start(): Promise<void> {
    const socketPath = sandboxSocket();
    if (!socketPath || this.link || this.deployed) return;
    try {
      if (!(await listDesktops(socketPath)).max) return;
      const link = new DesktopLink(resolve(this.home), socketPath, () => {
        const { timezone, locale } = this.settings.settings.general;
        return { timezone, ...(locale ? { lang: locale === "en" ? "en-US" : locale } : {}) };
      });
      await link.listen();
      this.link = link;
    } catch (error) { console.error("云桌面没有接上：", error instanceof Error ? error.message : String(error)); }
  }

  close(): void { this.link?.close(); this.link = undefined; }

  /** 现在用的是不是服务器给他开的那个：主人自己填了地址的照旧用自己的 */
  private get own(): DesktopLink | undefined {
    return this.link && !this.deployed && !this.settings.settings.desktop?.url ? this.link : undefined;
  }
  /** 他能不能用；没有这项功能时是 undefined */
  get managed(): { allowed: boolean } | undefined {
    return this.own && { allowed: limitsOf(this.home).desktop !== false };
  }
  /** 服务器给每个人开的那种，开关开着：闲置停了也不算断开，点开或者助手要用时自动启动 */
  get wakes(): boolean { const { managed, enabled } = this.configuration(); return Boolean(managed) && enabled; }
  async state(): Promise<DesktopState | undefined> { return this.own?.state(); }
  /** 他自己关掉了，或者管理员不给用了 */
  async stop(): Promise<void> { await this.own?.stop(); }

  get deployed(): boolean {
    return !!(this.env.HOB_DESKTOP_URL && this.deploymentToken());
  }

  token(): string {
    return this.configuration().token;
  }

  private deploymentToken(): string {
    const token = this.env.HOB_DESKTOP_TOKEN;
    if (token) return token;
    const file = this.env.HOB_DESKTOP_TOKEN_FILE;
    if (!file) return "";
    try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
  }

  private configuration() {
    const saved = this.settings.settings.desktop ?? { url: "", enabled: false };
    const { own, managed } = this;
    if (own && managed) {
      return { revision: this.settings.get().revision, url: own.url, enabled: managed.allowed && !saved.off, deployed: false, managed, tokenConfigured: true, token: own.token };
    }
    const deploymentToken = this.env.HOB_DESKTOP_URL ? this.deploymentToken() : "";
    const deployed = !!deploymentToken;
    const token = deployed ? deploymentToken : readSecrets(this.home)["desktop:token"] ?? "";
    return {
      revision: this.settings.get().revision,
      url: deployed ? this.env.HOB_DESKTOP_URL! : saved.url,
      enabled: deployed ? true : saved.enabled,
      deployed,
      tokenConfigured: !!token,
      token,
    };
  }

  defaultProxyPresetId(): string | undefined {
    return this.settings.settings.desktop?.defaultProxyPresetId;
  }

  defaultProxyPreset(): DesktopProxyPreset | undefined {
    const id = this.defaultProxyPresetId();
    return id ? this.proxyPreset(id) : undefined;
  }

  proxyPresets(): DesktopProxyPreset[] {
    return (this.settings.settings.desktop?.proxyPresets ?? []).map((preset) => ({ ...preset }));
  }

  proxyPreset(id: string): DesktopProxyPreset | undefined {
    const found = this.settings.settings.desktop?.proxyPresets?.find((preset) => preset.id === id);
    return found ? { ...found } : undefined;
  }

  proxyPresetViews(): DesktopProxyPresetView[] {
    const secrets = readSecrets(this.home);
    return this.proxyPresets().map((preset) => ({
      ...preset,
      credentialsConfigured: hasProxyCredentialsFromMap(secrets, proxyPresetSecretKey(preset.id)),
    }));
  }

  view(): DesktopView {
    const { token: _token, ...view } = this.configuration();
    return {
      ...view,
      proxyPresets: this.proxyPresetViews(),
      ...(this.defaultProxyPresetId() ? { defaultProxyPresetId: this.defaultProxyPresetId() } : {}),
    };
  }

  /** 给界面和助手看的：服务器给开的那个，地址是 Hob 自己用的，不说出去 */
  clientView(): DesktopView {
    const view = this.view();
    return view.managed ? { ...view, url: "" } : view;
  }

  /** watch 是只盯着屏幕状态：不为它把桌面叫起来 */
  connection({ watch = false } = {}) {
    const { enabled, url, token, managed } = this.configuration();
    if (managed && !managed.allowed) throw new Error(t("当前账号无法使用云桌面。"));
    if (managed && !enabled) throw new Error(t("云桌面已关闭，请在「设置 → 云桌面」中开启。"));
    if (managed && watch) return { url: this.own!.watchUrl, token };
    if (!enabled || !url || !token) throw new Error("云桌面未配置或尚未启用。");
    return { url: checkDesktopUrl(url), token };
  }

  private redactText(text: string, token: string, extra?: readonly ProxyRedactInput[]): string {
    const secrets: ProxyRedactInput[] = [token, ...collectStoredDesktopProxySecrets(this.home)];
    if (extra?.length) secrets.push(...extra);
    return redactDesktopProxySecrets(text, secrets);
  }

  async request(path: string, init: DesktopRequestInit = {}): Promise<Response> {
    const { url, token } = this.connection();
    // 等它启动的时间不算在下面的时限里
    if (this.own) { await this.own.wake(); this.onWake?.(); }
    const { redactSecrets, passThrough, ...requestInit } = init;
    const target = new URL(path, url);
    const mergedHeaders = new Headers(requestInit.headers);
    if (!mergedHeaders.has("x-hob-timezone")) {
      mergedHeaders.set("x-hob-timezone", this.settings.settings.general.timezone);
    }
    mergedHeaders.delete("authorization");
    const headers: Record<string, string> = {
      ...Object.fromEntries(mergedHeaders.entries()),
      Authorization: `Bearer ${token}`,
    };
    const signal = requestInit.signal ?? AbortSignal.timeout(10_000);
    let response: Response;
    try {
      response = await (passThrough ? relayFetch : fetch)(target, {
        ...requestInit,
        headers,
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (error instanceof Error) {
        const scrubbed = this.redactText(error.message, token, redactSecrets);
        if (scrubbed !== error.message) {
          const safe = new Error(scrubbed);
          safe.name = error.name;
          throw safe;
        }
        if (this.own && error.message === "fetch failed") throw new Error(t("无法连接云桌面：{reason}", { reason: failureReason(error) }), { cause: error });
      }
      throw error;
    }
    if (!response.ok) {
      const body = await readText(response, 64 * 1024).then((text) => JSON.parse(text)).catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
      const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
      const detail = typeof body?.error?.message === "string"
        ? this.redactText(body.error.message, token, redactSecrets)
        : "";
      throw new DesktopHttpError(
        response.status,
        code,
        detail,
        `云桌面请求失败（HTTP ${response.status}）${detail ? `：${detail}` : "。"}`,
      );
    }
    return response;
  }
}

export function checkDesktopUrl(value: string): string {
  if (!value.trim()) return "";
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("云桌面地址无效。"); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error("云桌面地址须为不含凭据或路径的 HTTP(S) 地址。");
  }
  return url.origin;
}
