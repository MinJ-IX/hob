import { useEffect, useState } from "react";
import type { DesktopAgentActivity, DesktopScreen, DesktopScreenKeepRunningResult, DesktopScreenMeta, DesktopScreenUser } from "../../shared/types.ts";
import { desktopMockKeepDelayMs, desktopMockKeepError, desktopMockScene, initialMockDesktopScreens } from "./mock.ts";
import { realApi as api, type PromoteDesktopScreenBody, type PromoteDesktopScreenResult } from "./api.ts";
import { MOCK, liveConnected, subscribeConnection, subscribeEvents } from "./store.ts";
import { appUrl } from "./base-url.ts";
import { t } from "../../shared/i18n.ts";

export interface DesktopScreensSnapshot {
  agentActivity?: Record<string, DesktopAgentActivity>;
  screens: DesktopScreen[];
  profiles: Record<string, string>;
  catalog?: DesktopScreenMeta[];
  users: Record<string, DesktopScreenUser[]>;
  /** Hob 当刻连着 desktopd 没有；不知道时留空，右栏不据此判断休眠 */
  connected?: boolean;
  maxScreens?: number;
  capabilities?: string[];
  error?: string;
}

const EMPTY: DesktopScreensSnapshot = { screens: [], profiles: {}, users: {} };

// 演示模式不走这里的订阅，shared 一直是 EMPTY
let shared: DesktopScreensSnapshot = EMPTY;
let mockState: DesktopScreensSnapshot | null = null;
// 推送来的屏幕版本：拉快照期间收到推送，就留着推送的屏幕
let version = 0;
let activityVersion = 0;
const activityVersions = new Map<string, number>();
// 最近一次拉快照的序号：先发的请求晚回来，不覆盖后发的
let latest = 0;
// 实时连接断一次加一：断开前发出的请求晚回来，不把断线时清掉的屏幕又填回去
let epoch = 0;
const listeners = new Set<() => void>();
let stopSubscriptions: (() => void) | null = null;

function setShared(update: DesktopScreensSnapshot | ((old: DesktopScreensSnapshot) => DesktopScreensSnapshot)) {
  shared = typeof update === "function" ? update(shared) : update;
  for (const listener of listeners) listener();
}

async function refreshShared() {
  const seq = ++latest;
  const pushed = version;
  const activityPushed = activityVersion;
  const at = epoch;
  const stale = () => seq !== latest || at !== epoch;
  try {
    const result = await api.desktopScreens();
    if (stale()) return;
    setShared((old) => {
      const agentActivity = { ...result.agentActivity };
      // Preserve only screens updated during this request; other screens still need their snapshot.
      for (const [screen, changed] of activityVersions) {
        if (changed <= activityPushed) continue;
        if (old.agentActivity?.[screen]) agentActivity[screen] = old.agentActivity[screen];
        else delete agentActivity[screen];
      }
      return {
        agentActivity,
        profiles: result.profiles,
        screens: version === pushed ? result.screens : old.screens,
        catalog: version === pushed ? result.catalog : old.catalog,
        users: version === pushed ? (result.users ?? {}) : old.users,
        connected: result.connected,
        maxScreens: version === pushed ? result.maxScreens : old.maxScreens,
        capabilities: version === pushed ? result.capabilities : old.capabilities,
      };
    });
  } catch (error) {
    if (stale()) return;
    setShared((old) => ({ ...old, error: error instanceof Error ? error.message : String(error) }));
  }
}

function attachShared() {
  if (stopSubscriptions || typeof subscribeEvents !== "function" || typeof subscribeConnection !== "function") return;
  const unsubEvents = subscribeEvents((value) => {
    if (value.type === "desktop-agent-activity") {
      activityVersions.set(value.screen, ++activityVersion);
      setShared((old) => {
        const agentActivity = { ...old.agentActivity };
        if (value.active) agentActivity[value.screen] = value;
        else delete agentActivity[value.screen];
        return { ...old, agentActivity };
      });
    } else if (value.type === "desktop-screens" && Array.isArray(value.screens)) {
      version++;
      setShared((old) => ({
        agentActivity: old.agentActivity,
        profiles: old.profiles,
        screens: value.screens,
        catalog: Array.isArray(value.catalog) ? value.catalog : old.catalog,
        users: value.users && typeof value.users === "object" ? value.users : old.users,
        ...(typeof value.connected === "boolean" ? { connected: value.connected } : {}),
        ...(typeof value.maxScreens === "number" ? { maxScreens: value.maxScreens } : old.maxScreens !== undefined ? { maxScreens: old.maxScreens } : {}),
        ...(Array.isArray(value.capabilities) ? { capabilities: value.capabilities } : old.capabilities !== undefined ? { capabilities: old.capabilities } : {}),
      }));
    } else if (value.type === "assistant" || value.type === "assistant_removed") {
      void refreshShared();
    }
  });
  const unsubConn = subscribeConnection((status) => {
    if (status === "down") {
      // 断线时跟不上屏幕变化，先当都没在跑、也当不知道云桌面通不通；助手到屏幕的对应不变，留着
      epoch++;
      setShared((old) => ({ ...old, agentActivity: {}, screens: [], users: {}, connected: false }));
    } else void refreshShared();
  });
  stopSubscriptions = () => {
    unsubEvents();
    unsubConn();
    stopSubscriptions = null;
  };
  // 第一个订阅者来时已经连着：之前没人跟推送，先拉一次；还没连上就等 open 再拉
  if (liveConnected()) void refreshShared();
}

/** 测试用：重置共享快照状态。 */
export function resetDesktopScreensForTest(): void {
  stopSubscriptions?.();
  shared = EMPTY;
  mockState = null;
  version = 0;
  activityVersion = 0;
  activityVersions.clear();
  latest = 0;
  epoch = 0;
  listeners.clear();
}

function resolveInitialMockSnapshot(): DesktopScreensSnapshot {
  const scene = desktopMockScene();
  if (scene !== "ready" && scene !== "deployed") return EMPTY;
  const view = initialMockDesktopScreens();
  return {
    screens: view.screens,
    profiles: view.profiles,
    catalog: view.catalog,
    users: view.users ?? {},
    connected: view.connected,
    ...(view.maxScreens !== undefined ? { maxScreens: view.maxScreens } : {}),
    ...(view.capabilities !== undefined ? { capabilities: view.capabilities } : {}),
  };
}

/** 订阅共享的云桌面快照：多处订阅只共用全局唯一实时连接与同一份快照。 */
export function subscribeDesktopScreens(listener: (snapshot: DesktopScreensSnapshot) => void): () => void {
  const sync = () => listener(shared);
  listeners.add(sync);
  attachShared();
  sync();
  return () => {
    listeners.delete(sync);
    if (listeners.size === 0) stopSubscriptions?.();
  };
}

/** 复用全局实时连接共享云桌面快照：首次和重连拉一次，其余由服务端推送。 */
export function useDesktopScreens(): DesktopScreensSnapshot {
  const [snapshot, setSnapshot] = useState<DesktopScreensSnapshot>(() => mockState ?? shared);
  useEffect(() => {
    if (MOCK) {
      if (!mockState) {
        const initial = resolveInitialMockSnapshot();
        if (initial !== EMPTY) {
          mockState = initial;
          setSnapshot(initial);
        }
      } else {
        setSnapshot(mockState);
      }
      // 演示和验收用：页面里发 hob-mock-desktop 事件（detail 是在不在运行，或完整快照），模拟云桌面状态变化
      const onMock = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail && typeof detail === "object" && "screens" in detail) {
          const next = detail as Partial<DesktopScreensSnapshot>;
          setSnapshot((old) => {
            const merged: DesktopScreensSnapshot = {
              screens: next.screens ?? old.screens,
              profiles: next.profiles ?? old.profiles,
              catalog: next.catalog !== undefined ? next.catalog : old.catalog,
              users: next.users ?? {},
              connected: next.connected ?? old.connected,
              ...(next.maxScreens !== undefined ? { maxScreens: next.maxScreens } : old.maxScreens !== undefined ? { maxScreens: old.maxScreens } : {}),
              ...(next.capabilities !== undefined ? { capabilities: next.capabilities } : old.capabilities !== undefined ? { capabilities: old.capabilities } : {}),
            };
            mockState = merged;
            return merged;
          });
          return;
        }
        const running = Boolean(detail);
        const merged: DesktopScreensSnapshot = {
          screens: [{ id: "hob", running, browserRunning: running, viewers: 0, lastActiveAt: null }],
          profiles: { hob: "hob" },
          catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
          users: running ? { hob: [{ assistantId: "hob", place: {} }] } : {},
          connected: true,
        };
        mockState = merged;
        setSnapshot(merged);
      };
      window.addEventListener("hob-mock-desktop", onMock);
      return () => window.removeEventListener("hob-mock-desktop", onMock);
    }
    return subscribeDesktopScreens(setSnapshot);
  }, []);
  return snapshot;
}

export async function startDesktopScreen(id: string): Promise<void> {
  const response = await fetch(appUrl(`api/desktop/screens/${encodeURIComponent(id)}/start`), { method: "POST" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? t("无法启动屏幕。"));
  }
}

/** 立即将服务端返回的最新屏幕元数据合入本地快照（无需等待下一次推送）。 */
export function applyDesktopScreenMeta(updated: DesktopScreenMeta): void {
  if (MOCK) {
    const current = mockState ?? resolveInitialMockSnapshot();
    const next: DesktopScreensSnapshot = {
      ...current,
      catalog: (current.catalog ?? []).map((item) => (item.id === updated.id ? updated : item)),
    };
    mockState = next;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: next }));
    }
    return;
  }
  setShared((old) => ({
    ...old,
    catalog: old.catalog?.map((item) => (item.id === updated.id ? updated : item)),
  }));
}

/** 主动重新拉取一次桌面屏幕快照（用于 409/删除等冲突后核对实时状态）。 */
export async function refreshDesktopScreensNow(): Promise<void> {
  if (MOCK) return;
  await refreshShared();
}

export async function promoteDesktopScreen(
  screenId: string,
  body: PromoteDesktopScreenBody,
): Promise<PromoteDesktopScreenResult> {
  if (MOCK) {
    const current = mockState ?? resolveInitialMockSnapshot();
    if (current.connected === false) {
      throw new Error(t("云桌面当前未连接，请稍后重试。"));
    }
    if (!current.capabilities?.includes("screen-promote")) {
      throw new Error(t("当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。"));
    }
    const target = current.catalog?.find((item) => item.id === screenId);
    if (!target) throw new Error(t("屏幕不存在。"));
    if (target.kind !== "ephemeral") throw new Error(t("该屏幕已是长期屏幕，无需转换。"));
    const nextName = body.name.trim();
    if (!nextName || [...nextName].length > 40) {
      throw new Error(t("长期屏幕名称须为 1–40 字。"));
    }
    const nextPurpose = body.purpose === null ? undefined : (body.purpose?.trim() || undefined);
    if (nextPurpose && [...nextPurpose].length > 120) {
      throw new Error(t("屏幕用途说明不能超过 120 字。"));
    }
    const { owner: _owner, purpose: _prevPurpose, ...rest } = target;
    const promoted: DesktopScreenMeta = {
      ...rest,
      kind: "named",
      name: nextName,
      ...(nextPurpose !== undefined ? { purpose: nextPurpose } : body.purpose === undefined && _prevPurpose !== undefined ? { purpose: _prevPurpose } : {}),
    };
    const next: DesktopScreensSnapshot = {
      ...current,
      catalog: current.catalog?.map((item) => (item.id === screenId ? promoted : item)),
      screens: current.screens.map((item) =>
        item.id === screenId ? { ...item, ephemeral: false } : item,
      ),
    };
    mockState = next;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: next }));
    }
    return { ok: true, screen: promoted };
  }
  const result = await api.promoteDesktopScreen(screenId, body);
  setShared((old) => ({
    ...old,
    catalog: old.catalog?.map((item) => (item.id === result.screen.id ? result.screen : item)),
    screens: old.screens.map((item) =>
      item.id === result.screen.id ? { ...item, ephemeral: false } : item,
    ),
  }));
  return result;
}

export async function deleteDesktopScreen(id: string, client?: string): Promise<{ ok: true; remoteDeleted: boolean }> {
  if (MOCK) {
    const current = mockState ?? resolveInitialMockSnapshot();
    const target = current.catalog?.find((item) => item.id === id);
    if (!target) throw new Error(t("无法删除屏幕。"));
    if (target.kind === "primary") throw new Error(t("无法删除屏幕。"));
    const next: DesktopScreensSnapshot = {
      ...current,
      screens: current.screens.filter((item) => item.id !== id),
      catalog: current.catalog?.filter((item) => item.id !== id),
      users: Object.fromEntries(Object.entries(current.users).filter(([key]) => key !== id)),
    };
    mockState = next;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: next }));
    }
    return { ok: true, remoteDeleted: true };
  }
  const result = await api.deleteDesktopScreen(id, client);
  setShared((old) => ({
    ...old,
    screens: old.screens.filter((item) => item.id !== id),
    catalog: old.catalog?.filter((item) => item.id !== id),
    users: Object.fromEntries(Object.entries(old.users).filter(([key]) => key !== id)),
  }));
  return result;
}

export async function setDesktopScreenKeepRunning(
  screenId: string,
  keepRunning: boolean,
): Promise<DesktopScreenKeepRunningResult> {
  if (MOCK) {
    const delay = desktopMockKeepDelayMs();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (desktopMockKeepError()) {
      throw new Error(t("云桌面服务暂时无响应，未更改保持运行状态。"));
    }
    const current = mockState ?? resolveInitialMockSnapshot();
    if (current.connected === false) {
      throw new Error(t("云桌面当前未连接，请稍后重试。"));
    }
    if (!current.capabilities?.includes("screen-keep-running")) {
      throw new Error(t("当前云桌面镜像版本不支持屏幕保持运行，请升级 hob-desktop 镜像。"));
    }
    const target = current.catalog?.find((item) => item.id === screenId);
    if (!target) throw new Error(t("屏幕不存在。"));
    if (target.kind === "ephemeral") {
      throw new Error(t("临时屏幕不允许开启保持运行。"));
    }
    const next: DesktopScreensSnapshot = {
      ...current,
      catalog: current.catalog?.map((item) => {
        if (item.id !== screenId) return item;
        if (keepRunning) return { ...item, keepRunning: true };
        const { keepRunning: _removed, ...rest } = item;
        return rest;
      }),
      screens: current.screens.map((item) =>
        item.id === screenId ? { ...item, keepRunning } : item,
      ),
    };
    mockState = next;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: next }));
    }
    return { screenId, keepRunning };
  }
  const result = await api.setDesktopScreenKeepRunning(screenId, keepRunning);
  setShared((old) => ({
    ...old,
    catalog: old.catalog?.map((item) => {
      if (item.id !== result.screenId) return item;
      if (result.keepRunning) return { ...item, keepRunning: true };
      const { keepRunning: _removed, ...rest } = item;
      return rest;
    }),
    screens: old.screens.map((item) =>
      item.id === result.screenId ? { ...item, keepRunning: result.keepRunning } : item,
    ),
  }));
  return result;
}
