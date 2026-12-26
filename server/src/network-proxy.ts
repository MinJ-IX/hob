import { isIP } from "node:net";
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { isOwnPort, isPublicAddress, PrivateAddressError, publicLookup } from "./sandbox/public-address.ts";
import { metered } from "./bounds.ts";
import { currentUserContext } from "./user-context.ts";

export const DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1";

export interface ProxyEnvironmentSettings {
  proxy: string;
  noProxy: string;
}

/** Add the configured proxy variables to a child process without changing inherited values when disabled. */
export function proxyEnvironment(env: NodeJS.ProcessEnv, settings: ProxyEnvironmentSettings): Record<string, string> {
  const inherited = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)) as Record<string, string>;
  if (!settings.proxy) return inherited;
  return {
    ...inherited,
    HTTP_PROXY: settings.proxy,
    HTTPS_PROXY: settings.proxy,
    ALL_PROXY: settings.proxy,
    NO_PROXY: settings.noProxy,
    http_proxy: settings.proxy,
    https_proxy: settings.proxy,
    all_proxy: settings.proxy,
    no_proxy: settings.noProxy,
  };
}

/** Validate and normalize the proxy URL stored in GeneralSettings. */
export function checkProxy(value: unknown): string {
  if (typeof value !== "string") throw new Error("代理地址要以 http:// 或 https:// 开头");
  const proxy = value.trim();
  if (!proxy) return "";
  try {
    const parsed = new URL(proxy);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || !parsed.hostname) throw new Error();
  } catch {
    throw new Error("代理地址要以 http:// 或 https:// 开头");
  }
  return proxy;
}

export function normalizeProxy(value: unknown, fallback: string): string {
  try { return checkProxy(value); } catch { return fallback; }
}

export function normalizeNoProxy(value: unknown, fallback = DEFAULT_NO_PROXY): string {
  return typeof value === "string" ? value.trim() : fallback;
}

/** 替普通用户发请求用的，打开多用户时才有。 */
let guestAgent: Agent | undefined;

/**
 * 打开多用户时叫一次。替普通用户发的请求只连公网和他自己的端口：地址多半是他填的（模型、插件、订阅、网页），
 * 不拦就能借 Hob 连到服务器的内网。连接池和主人分开，也不走主人的代理：主人连内网留着的连接他不能接着用。
 */
export function guardGuestRequests(): void {
  if (guestAgent) return;
  guestAgent = new Agent({ connect: { lookup: publicLookup } });
  install(getGlobalDispatcher());
  const plain = globalThis.fetch;
  relay = plain;
  globalThis.fetch = async (input, init) => forGuest(await plain(input, init));
}

/** 不走全局 fetch 的，回应自己过一下这里 */
export function forGuest(response: Response): Response {
  const { guestHome } = currentUserContext();
  return guestHome ? bounded(guestHome, response) : response;
}

/** 只是流过去、不在这里攒着的用它（转发应用的回应），多大都行。 */
let relay: typeof fetch | undefined;
export const relayFetch: typeof fetch = (input, init) => (relay ?? fetch)(input, init);

/**
 * 对方是他填的地址，能一直回、也能回一个解开以后极大的压缩包，所以边读边数。
 * 开始读了才接上：没人读的回应由 fetch 自己收走，先接上的话它就不管了，连接会一直开着。
 */
function bounded(guestHome: string, response: Response): Response {
  const { body } = response;
  if (!body) return response;
  let inner: Response | undefined;
  const read = () => inner ??= new Response(metered(guestHome, body), { status: response.status, statusText: response.statusText, headers: response.headers });
  return Object.defineProperties(response, {
    body: { get: () => read().body },
    bodyUsed: { get: () => inner?.bodyUsed ?? false },
    ...Object.fromEntries((["text", "json", "arrayBuffer", "bytes", "blob", "formData", "clone"] as const).map((name) => [name, { value: () => (read() as unknown as Record<string, () => unknown>)[name]!() }])),
  });
}

function install(machine: Dispatcher): void {
  const guest = guestAgent;
  setGlobalDispatcher(guest ? machine.compose((dispatch) => (options, handler) => {
    if (!currentUserContext().guestHome) return dispatch(options, handler);
    refuseInside(new URL(String(options.origin)));
    return guest.dispatch(options, handler);
  }) : machine);
}

/** 正在替普通用户做事时，地址里直接写着内网或本机 IP 的不连，他自己的端口除外。写域名的要等解析，在 publicLookup 里判断。 */
export function refuseInside({ hostname, port }: URL): void {
  const { guestHome } = currentUserContext();
  if (!guestHome) return;
  const address = hostname.replace(/^\[|\]$/g, "");
  if (address !== "localhost" && (!isIP(address) || isPublicAddress(address))) return;
  if (address !== "127.0.0.1" || !isOwnPort(guestHome, Number(port))) throw new PrivateAddressError(address);
}

let previousDispatcher: Dispatcher | undefined;
let proxyAgent: EnvHttpProxyAgent | undefined;

function closeAgent(agent: EnvHttpProxyAgent): void {
  const closing = (agent as unknown as { close?: () => Promise<void> }).close?.();
  void closing?.catch(() => {});
}

/** Apply Hob's proxy to Node's undici-backed global fetch immediately. The proxy belongs to the machine, so other users on a shared server cannot change it. */
export function applyNetworkProxy(proxy: string, noProxy: string): void {
  if (!currentUserContext().host) return;
  if (!proxy) {
    if (!proxyAgent) return;
    install(previousDispatcher ?? getGlobalDispatcher());
    closeAgent(proxyAgent);
    proxyAgent = undefined;
    previousDispatcher = undefined;
    return;
  }
  if (!proxyAgent) previousDispatcher = getGlobalDispatcher();
  const old = proxyAgent;
  proxyAgent = new EnvHttpProxyAgent({ httpProxy: proxy, httpsProxy: proxy, noProxy });
  install(proxyAgent);
  if (old) closeAgent(old);
}
