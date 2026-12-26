// 列出从别的设备能打开 Hob 的候选地址（供接入电脑命令和卡片选用）。
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { HobAddress, HobAddressKind } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import { checkAddress } from "./computers/cli-connect.ts";
import type { HobRuntime } from "./runtime.ts";
import { isPublicAddress } from "./sandbox/public-address.ts";
import { isRunningInContainer } from "./tailscale.ts";

const VIRTUAL_IFACE_RE = /^(?:docker|br-|veth|virbr)/;

export interface HobAddressOptions {
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  inContainer?: () => boolean;
}

function isTailscaleIp(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // 100.64.0.0/10（CGNAT / Tailscale 内网段）
  return nums[0] === 100 && nums[1]! >= 64 && nums[1]! <= 127;
}

/** 按主机名判断地址的可见范围：local / tailscale / lan / public */
export function classifyHobAddress(url: string, runtime: HobRuntime): HobAddressKind {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host.startsWith("127.")) return "local";
  if (isTailscaleIp(host)) return "tailscale";
  if (host.endsWith(".ts.net")) {
    const funnelUrl = runtime.tailscale.funnelUrl;
    if (funnelUrl && url.replace(/\/+$/, "").toLowerCase() === funnelUrl.replace(/\/+$/, "").toLowerCase()) {
      return "public";
    }
    return "tailscale";
  }
  if (host.endsWith(".local")) return "lan";
  if (isIP(host) > 0 && !isPublicAddress(host)) return "lan";
  return "public";
}

function normalizeCandidate(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return checkAddress(raw.trim());
  } catch {
    return undefined;
  }
}

function rankOf(item: HobAddress): number {
  if (item.kind === "local") return 2;
  if (item.url.startsWith("https://")) return 0;
  return 1;
}

/**
 * 列出当前 Hob 可用于「接入电脑」的地址，按 https 优先、local 排最后、其余保持候选顺序去重返回。
 */
export function hobAddresses(runtime: HobRuntime, current?: string, options: HobAddressOptions = {}): HobAddress[] {
  const fixed = runtime.webhooks.fixedBaseUrl();
  if (runtime.config.multiUser || fixed) {
    const raw = fixed ?? runtime.config.multiUser?.url ?? runtime.webhooks.baseUrl(current);
    const normalized = normalizeCandidate(raw);
    return normalized ? [{ url: normalized, kind: classifyHobAddress(normalized, runtime) }] : [];
  }

  const rawCandidates: Array<string | undefined> = [
    current ?? runtime.apps.hobBase(),
    runtime.channels.store.urls().publicUrl,
    runtime.tailscale.url,
  ];

  // 仅当 Hob 监听在 0.0.0.0 或 :: 且不在容器里时，补充宿主机非虚拟网卡的 IPv4 地址
  const listenHost = runtime.config.host.trim();
  const inContainer = (options.inContainer ?? isRunningInContainer)();
  if ((listenHost === "0.0.0.0" || listenHost === "::") && !inContainer) {
    const port = runtime.apps.hobPort || runtime.config.port;
    const ifaces = (options.interfaces ?? networkInterfaces)();
    for (const [name, list] of Object.entries(ifaces)) {
      if (!list || VIRTUAL_IFACE_RE.test(name)) continue;
      for (const info of list) {
        if (info.internal || info.family !== "IPv4") continue;
        rawCandidates.push(`http://${info.address}:${port}`);
      }
    }
  }

  const seen = new Set<string>();
  const items: HobAddress[] = [];
  for (const raw of rawCandidates) {
    const normalized = normalizeCandidate(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    items.push({ url: normalized, kind: classifyHobAddress(normalized, runtime) });
  }

  // https 排前面，local 排最后，其余保持上面的候选顺序（JS Array.sort 稳定）
  return items.sort((a, b) => rankOf(a) - rankOf(b));
}

/** 挑出接入电脑用的地址；requested 不在候选里或没有可用地址时抛错。 */
export function pickHobAddress(
  runtime: HobRuntime,
  current?: string,
  requested?: string,
  options?: HobAddressOptions,
): { address: string; addresses: HobAddress[] } {
  const addresses = hobAddresses(runtime, current, options);
  if (addresses.length === 0) {
    throw new Error(t("当前打开 Hob 的地址不能用于接入电脑，请改用 https 地址或 IP 地址打开 Hob 后重试。"));
  }
  if (requested !== undefined) {
    const trimmed = requested.trim().replace(/\/+$/, "");
    const match = addresses.find((item) => item.url === trimmed);
    if (!match) {
      throw new Error(t("所选地址不在可用地址列表中。"));
    }
    return { address: match.url, addresses };
  }
  return { address: addresses[0]!.url, addresses };
}
