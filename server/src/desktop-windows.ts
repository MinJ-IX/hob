import { Type } from "typebox";
import { t } from "../../shared/i18n.ts";
import { DesktopHttpError } from "./desktop.ts";
import { DesktopScreenError } from "./desktop-screens.ts";
import { desktopActionPoint, desktopAgentSnapshot, desktopPointerMoved, emitDesktopAgentActivity, parkDesktopPointer, type DesktopAgentAction, type DesktopAgentPoint } from "./desktop-agent-glow.ts";
import type { HobRuntime } from "./runtime.ts";

export const DESKTOP_WINDOWS_CAPABILITY = "windows";
export const UPGRADE_DESKTOP_WINDOWS_ERROR =
  "当前云桌面镜像版本较旧，不支持窗口控制、窗口/区域裁剪缩放截图或窗口定向输入（缺少 windows 能力）。请升级并重建 hob-desktop 容器镜像后再试；当前仍可调用不带参数的 desktop_screenshot({}) 整屏截图，以及不带 window_id、coord_scale、paste 的屏幕绝对坐标 desktop_action。";
export const UPGRADE_DESKTOP_SCREENSHOT_ERROR =
  "这台云桌面镜像较旧（缺少 windows 能力），只能整屏截图，不支持按窗口、区域裁剪或缩放。下次调用 desktop_screenshot 不要带 window_id、region、max_width、focus（直接传空对象 {} 即可整屏截图）；如需这些功能，请升级并重建 hob-desktop 容器镜像。";

const HEX_WINDOW_ID_RE = /^0[xX][0-9a-fA-F]{1,16}$/;
const MIN_MAX_WIDTH = 64;
const MAX_MAX_WIDTH = 7680;
const DEFAULT_WINDOW_TIMEOUT_MS = 15_000;
const DEFAULT_INPUT_TIMEOUT_MS = 60_000;

export interface DesktopWindowInfo {
  id: string;
  title: string;
  wmClass: string;
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
  active: boolean;
  focused?: boolean;
  minimized: boolean;
  maximized: boolean;
}

export interface DesktopWindowListResult {
  screenRunning: boolean;
  display: { width: number; height: number };
  activeWindowId: string | null;
  windows: DesktopWindowInfo[];
}

export interface DesktopWindowFocusResult {
  ok: boolean;
  window: DesktopWindowInfo;
}

export interface DesktopWindowGeometryResult {
  ok: boolean;
  window: DesktopWindowInfo;
}

export interface DesktopWindowCloseResult {
  ok: boolean;
  windowId: string;
  closed: boolean;
  stillOpen: boolean;
}

export interface DesktopScreenshotRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DesktopScreenshotMeta {
  mode: "screen" | "window" | "region";
  screen: { width: number; height: number };
  origin: { x: number; y: number };
  source: { width: number; height: number };
  output: { width: number; height: number };
  scale: number;
  scaleX: number;
  scaleY: number;
  window?: {
    id: string;
    title: string;
    wmClass: string;
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface DesktopScreenshotParamsInput {
  window_id?: string;
  region?: DesktopScreenshotRegion;
  max_width?: number;
  focus?: boolean;
}

export interface DesktopActionPoint {
  x: number;
  y: number;
}

export interface DesktopActionItem {
  type: "click" | "move" | "drag" | "type" | "paste" | "key" | "scroll" | "wait";
  x?: number;
  y?: number;
  from?: DesktopActionPoint;
  to?: DesktopActionPoint;
  button?: "left" | "right" | "middle";
  count?: number;
  text?: string;
  keys?: string;
  dy?: number;
  dx?: number;
  ms?: number;
}

export interface DesktopActionParamsInput {
  actions: DesktopActionItem[];
  window_id?: string;
  coord_space?: "screen" | "window";
  coord_scale?: number;
}

export interface DesktopWindowParamsInput {
  action: "list" | "focus" | "geometry" | "close";
  window_id?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  state?: "normal" | "maximized" | "minimized";
}

// ---------- TypeBox 参数定义 ----------

export const desktopWindowParams = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("focus"),
    Type.Literal("geometry"),
    Type.Literal("close"),
  ], {
    description: "操作类型：list 列出当前屏幕可见的普通应用窗口；focus 取消最小化并聚焦置前；geometry 移动/调整窗口尺寸或切换 normal/maximized/minimized 状态；close 请求正常关闭窗口。",
  }),
  window_id: Type.Optional(Type.String({
    description: "目标窗口 ID（如 0x01c00004，由 action=list 返回）；focus、geometry、close 必填。",
  })),
  x: Type.Optional(Type.Integer({ description: "窗口左上角 X 坐标（像素，仅 geometry 使用）。" })),
  y: Type.Optional(Type.Integer({ description: "窗口左上角 Y 坐标（像素，仅 geometry 使用）。" })),
  width: Type.Optional(Type.Integer({ description: "窗口宽度（像素，仅 geometry 使用）。" })),
  height: Type.Optional(Type.Integer({ description: "窗口高度（像素，仅 geometry 使用）。" })),
  state: Type.Optional(Type.Union([
    Type.Literal("normal"),
    Type.Literal("maximized"),
    Type.Literal("minimized"),
  ], { description: "窗口状态（仅 geometry 使用）：normal 还原普通窗口、maximized 最大化、minimized 最小化。" })),
});

const desktopScreenshotRegionSchema = Type.Object({
  x: Type.Integer({ minimum: 0 }),
  y: Type.Integer({ minimum: 0 }),
  w: Type.Integer({ minimum: 1 }),
  h: Type.Integer({ minimum: 1 }),
}, { description: "裁剪区域（屏幕绝对像素坐标 x/y/w/h）；与 window_id 互斥。" });

export const desktopScreenshotParams = Type.Object({
  window_id: Type.Optional(Type.String({
    description: "只截取指定窗口（ID 由 desktop_window list 获取）；与 region 互斥。",
  })),
  region: Type.Optional(desktopScreenshotRegionSchema),
  max_width: Type.Optional(Type.Integer({
    minimum: MIN_MAX_WIDTH,
    maximum: MAX_MAX_WIDTH,
    description: "输出图片最大宽度（像素），超出时按比例缩小并在返回文本中给出缩放比与坐标换算。",
  })),
  focus: Type.Optional(Type.Boolean({
    description: "指定 window_id 时截图前是否先聚焦置前，默认 true。",
  })),
});

const desktopActionPointSchema = Type.Object({ x: Type.Integer(), y: Type.Integer() });

const desktopActionItemSchema = Type.Object({
  type: Type.Union([
    Type.Literal("click"),
    Type.Literal("move"),
    Type.Literal("drag"),
    Type.Literal("type"),
    Type.Literal("paste"),
    Type.Literal("key"),
    Type.Literal("scroll"),
    Type.Literal("wait"),
  ]),
  x: Type.Optional(Type.Integer()),
  y: Type.Optional(Type.Integer()),
  from: Type.Optional(desktopActionPointSchema),
  to: Type.Optional(desktopActionPointSchema),
  button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
  count: Type.Optional(Type.Integer()),
  text: Type.Optional(Type.String()),
  keys: Type.Optional(Type.String()),
  dy: Type.Optional(Type.Integer()),
  dx: Type.Optional(Type.Integer()),
  ms: Type.Optional(Type.Integer()),
});

export const desktopActionParams = Type.Object({
  actions: Type.Array(desktopActionItemSchema, { minItems: 1, maxItems: 100 }),
  window_id: Type.Optional(Type.String({
    description: "执行前先聚焦的目标窗口 ID（由 desktop_window list 获取）；窗口不存在或已关闭时报错，不误点其他窗口。",
  })),
  coord_space: Type.Optional(Type.Union([
    Type.Literal("screen"),
    Type.Literal("window"),
  ], { description: "坐标系：screen 为屏幕绝对坐标（默认），window 为相对 window_id 窗口左上角的坐标（须同时提供 window_id）。" })),
  coord_scale: Type.Optional(Type.Number({
    exclusiveMinimum: 0,
    maximum: 1,
    description: "坐标缩放比：若坐标来自 max_width 缩小后的截图，填截图返回的 scale（如 0.5），系统自动换算回真实像素坐标；默认 1。",
  })),
});

// ---------- 校验与辅助 ----------

function boundedSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function normalizeWindowIdInput(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new DesktopScreenError(400, "invalid_window_id", "window_id 须为 0x 开头的十六进制窗口 ID。");
  }
  const trimmed = raw.trim();
  if (!HEX_WINDOW_ID_RE.test(trimmed)) {
    throw new DesktopScreenError(400, "invalid_window_id", `无效的窗口 ID：${trimmed || "(空)"}（需为 0x 开头的十六进制 ID）。`);
  }
  const num = Number.parseInt(trimmed.slice(2), 16);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new DesktopScreenError(400, "invalid_window_id", `无效的窗口 ID：${trimmed}。`);
  }
  return `0x${num.toString(16).padStart(8, "0")}`;
}

export function usesWindowScreenshotParams(params: DesktopScreenshotParamsInput | undefined): boolean {
  if (!params) return false;
  return Boolean(
    (typeof params.window_id === "string" && params.window_id.trim()) ||
    params.region !== undefined ||
    params.max_width !== undefined,
  );
}

export function usesWindowActionParams(params: DesktopActionParamsInput | undefined): boolean {
  if (!params) return false;
  const hasWindowId = typeof params.window_id === "string" && params.window_id.trim().length > 0;
  const hasWindowCoordSpace = params.coord_space === "window";
  const hasCoordScale = params.coord_scale !== undefined && params.coord_scale !== 1;
  const hasPasteAction = Array.isArray(params.actions) && params.actions.some((item) => item?.type === "paste");
  return hasWindowId || hasWindowCoordSpace || hasCoordScale || hasPasteAction;
}

export function applyCoordScale(actions: DesktopActionItem[], coordScale: number | undefined): DesktopActionItem[] {
  if (coordScale === undefined || coordScale === 1) return actions;
  if (typeof coordScale !== "number" || !Number.isFinite(coordScale) || coordScale <= 0 || coordScale > 1) {
    throw new DesktopScreenError(400, "invalid_coord_scale", "coord_scale 须为 (0, 1] 之间的数字（例如 0.5）。");
  }
  const scaleCoord = (value: number) => Math.round(value / coordScale);
  return actions.map((item) => {
    if (item.type === "click" || item.type === "move" || item.type === "scroll") {
      return {
        ...item,
        ...(typeof item.x === "number" ? { x: scaleCoord(item.x) } : {}),
        ...(typeof item.y === "number" ? { y: scaleCoord(item.y) } : {}),
      };
    }
    if (item.type === "drag") {
      return {
        ...item,
        ...(item.from ? { from: { x: scaleCoord(item.from.x), y: scaleCoord(item.from.y) } } : {}),
        ...(item.to ? { to: { x: scaleCoord(item.to.x), y: scaleCoord(item.to.y) } } : {}),
      };
    }
    return item;
  });
}

function isValidDims(value: unknown): value is { width: number; height: number } {
  if (!value || typeof value !== "object") return false;
  const v = value as { width?: unknown; height?: unknown };
  return typeof v.width === "number" && Number.isFinite(v.width) && typeof v.height === "number" && Number.isFinite(v.height);
}

function isValidPoint(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== "object") return false;
  const v = value as { x?: unknown; y?: unknown };
  return typeof v.x === "number" && Number.isFinite(v.x) && typeof v.y === "number" && Number.isFinite(v.y);
}

export function parseScreenshotMetaHeader(raw: string | null): DesktopScreenshotMeta | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
    const mode = data.mode;
    if (mode !== "screen" && mode !== "window" && mode !== "region") return undefined;
    if (!isValidDims(data.screen) || !isValidPoint(data.origin) || !isValidDims(data.source) || !isValidDims(data.output)) {
      return undefined;
    }
    if (typeof data.scale !== "number" || !Number.isFinite(data.scale) || data.scale <= 0) return undefined;
    const scaleX = typeof data.scaleX === "number" && Number.isFinite(data.scaleX) && data.scaleX > 0 ? data.scaleX : data.scale;
    const scaleY = typeof data.scaleY === "number" && Number.isFinite(data.scaleY) && data.scaleY > 0 ? data.scaleY : data.scale;
    let windowInfo: DesktopScreenshotMeta["window"];
    if (data.window && typeof data.window === "object" && !Array.isArray(data.window)) {
      const w = data.window as Record<string, unknown>;
      if (
        typeof w.id === "string" &&
        typeof w.x === "number" &&
        typeof w.y === "number" &&
        typeof w.width === "number" &&
        typeof w.height === "number"
      ) {
        windowInfo = {
          id: w.id,
          title: typeof w.title === "string" ? w.title : "",
          wmClass: typeof w.wmClass === "string" ? w.wmClass : "",
          x: w.x,
          y: w.y,
          width: w.width,
          height: w.height,
        };
      }
    }
    return {
      mode,
      screen: data.screen,
      origin: data.origin,
      source: data.source,
      output: data.output,
      scale: data.scale,
      scaleX,
      scaleY,
      ...(windowInfo ? { window: windowInfo } : {}),
    };
  } catch {
    return undefined;
  }
}

export function ensureDesktopScreenKnown(runtime: HobRuntime, screenId: string): void {
  const meta = runtime.desktopScreens.resolve(screenId);
  if (!meta) {
    throw new DesktopScreenError(404, "screen_not_found", "当前云桌面屏幕不存在或已销毁。");
  }
}

export async function ensureDesktopWindowsCapability(
  runtime: HobRuntime,
  signal?: AbortSignal,
  message = UPGRADE_DESKTOP_WINDOWS_ERROR,
): Promise<void> {
  runtime.desktop.connection();
  if (runtime.desktopScreens.capabilities() === undefined) {
    await runtime.desktopScreens.refreshHealth(boundedSignal(signal, 10_000));
  }
  if (!runtime.desktopScreens.hasCapability(DESKTOP_WINDOWS_CAPABILITY)) {
    throw new DesktopScreenError(409, "desktop_upgrade_required", message);
  }
}

function rethrowWindowError(error: unknown): never {
  if (error instanceof DesktopHttpError && error.status === 404 && error.code === "not_found") {
    throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_WINDOWS_ERROR);
  }
  throw error;
}

// ---------- desktopd 客户端调用 ----------

export interface DesktopWindowCallOptions {
  signal?: AbortSignal;
  verifyCurrent?: () => void;
}

function isAbortSignal(value: AbortSignal | DesktopWindowCallOptions): value is AbortSignal {
  return "aborted" in value && typeof value.aborted === "boolean";
}

function normalizeWindowCallOptions(options?: AbortSignal | DesktopWindowCallOptions): DesktopWindowCallOptions {
  if (!options) return {};
  if (isAbortSignal(options)) return { signal: options };
  return options;
}

export async function listDesktopWindows(
  runtime: HobRuntime,
  screenId: string,
  options?: AbortSignal | DesktopWindowCallOptions,
): Promise<DesktopWindowListResult> {
  const { signal, verifyCurrent } = normalizeWindowCallOptions(options);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  await ensureDesktopWindowsCapability(runtime, signal);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();
  try {
    const response = await runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/windows`, {
      signal: boundedSignal(signal, DEFAULT_WINDOW_TIMEOUT_MS),
    });
    return await response.json() as DesktopWindowListResult;
  } catch (error) {
    rethrowWindowError(error);
  }
}

export async function focusDesktopWindow(
  runtime: HobRuntime,
  screenId: string,
  windowId: string,
  options?: AbortSignal | DesktopWindowCallOptions,
): Promise<DesktopWindowFocusResult> {
  const { signal, verifyCurrent } = normalizeWindowCallOptions(options);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  await ensureDesktopWindowsCapability(runtime, signal);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();
  const wid = normalizeWindowIdInput(windowId);
  try {
    const response = await runtime.desktop.request(
      `/api/screens/${encodeURIComponent(screenId)}/windows/${encodeURIComponent(wid)}/focus`,
      { method: "POST", signal: boundedSignal(signal, DEFAULT_WINDOW_TIMEOUT_MS) },
    );
    return await response.json() as DesktopWindowFocusResult;
  } catch (error) {
    rethrowWindowError(error);
  }
}

export async function setDesktopWindowGeometry(
  runtime: HobRuntime,
  screenId: string,
  windowId: string,
  geometry: { x?: number; y?: number; width?: number; height?: number; state?: "normal" | "maximized" | "minimized" },
  options?: AbortSignal | DesktopWindowCallOptions,
): Promise<DesktopWindowGeometryResult> {
  const { signal, verifyCurrent } = normalizeWindowCallOptions(options);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  await ensureDesktopWindowsCapability(runtime, signal);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();
  const wid = normalizeWindowIdInput(windowId);
  const hasCoord = geometry.x !== undefined || geometry.y !== undefined || geometry.width !== undefined || geometry.height !== undefined;
  const hasState = geometry.state !== undefined;
  if (!hasCoord && !hasState) {
    throw new DesktopScreenError(400, "bad_request", "geometry 操作至少需提供 x、y、width、height 或 state 之一。");
  }
  if ((geometry.state === "minimized" || geometry.state === "maximized") && hasCoord) {
    throw new DesktopScreenError(
      400,
      "bad_request",
      `${geometry.state === "minimized" ? "最小化" : "最大化"}窗口时不能同时指定 x/y/width/height。`,
    );
  }
  const body: Record<string, unknown> = {};
  if (geometry.x !== undefined) body.x = geometry.x;
  if (geometry.y !== undefined) body.y = geometry.y;
  if (geometry.width !== undefined) body.width = geometry.width;
  if (geometry.height !== undefined) body.height = geometry.height;
  if (geometry.state !== undefined) body.state = geometry.state;

  try {
    const response = await runtime.desktop.request(
      `/api/screens/${encodeURIComponent(screenId)}/windows/${encodeURIComponent(wid)}/geometry`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: boundedSignal(signal, DEFAULT_WINDOW_TIMEOUT_MS),
      },
    );
    return await response.json() as DesktopWindowGeometryResult;
  } catch (error) {
    rethrowWindowError(error);
  }
}

export async function closeDesktopWindow(
  runtime: HobRuntime,
  screenId: string,
  windowId: string,
  options?: AbortSignal | DesktopWindowCallOptions,
): Promise<DesktopWindowCloseResult> {
  const { signal, verifyCurrent } = normalizeWindowCallOptions(options);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  await ensureDesktopWindowsCapability(runtime, signal);
  verifyCurrent?.();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();
  const wid = normalizeWindowIdInput(windowId);
  try {
    const response = await runtime.desktop.request(
      `/api/screens/${encodeURIComponent(screenId)}/windows/${encodeURIComponent(wid)}/close`,
      { method: "POST", signal: boundedSignal(signal, DEFAULT_WINDOW_TIMEOUT_MS) },
    );
    return await response.json() as DesktopWindowCloseResult;
  } catch (error) {
    rethrowWindowError(error);
  }
}

export async function captureDesktopScreenshot(
  runtime: HobRuntime,
  screenId: string,
  params: DesktopScreenshotParamsInput,
  hooks: {
    ensureScreen: () => Promise<void>;
    verifyCurrent: () => void;
    signal?: AbortSignal;
  },
): Promise<{ png: Buffer; meta?: DesktopScreenshotMeta; windowNote?: string }> {
  const { ensureScreen, verifyCurrent, signal } = hooks;
  verifyCurrent();
  const hasNewParams = usesWindowScreenshotParams(params);
  const query = new URLSearchParams();
  let hasWindowId = false;

  if (hasNewParams) {
    const rawWindowId = typeof params.window_id === "string" && params.window_id.trim() ? params.window_id : undefined;
    if (rawWindowId && params.region !== undefined) {
      throw new DesktopScreenError(400, "bad_request", "不能同时指定 window_id 和 region。");
    }
    if (rawWindowId) {
      query.set("windowId", normalizeWindowIdInput(rawWindowId));
      hasWindowId = true;
    }
    if (params.region !== undefined) {
      const { x, y, w, h } = params.region;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) || x < 0 || y < 0 || w < 1 || h < 1) {
        throw new DesktopScreenError(400, "bad_request", "region 的 x/y 须为非负整数，w/h 须为正整数。");
      }
      query.set("x", String(x));
      query.set("y", String(y));
      query.set("w", String(w));
      query.set("h", String(h));
    }
    if (params.max_width !== undefined) {
      if (!Number.isInteger(params.max_width) || params.max_width < MIN_MAX_WIDTH || params.max_width > MAX_MAX_WIDTH) {
        throw new DesktopScreenError(400, "bad_request", `max_width 须为 ${MIN_MAX_WIDTH}..${MAX_MAX_WIDTH} 的整数。`);
      }
      query.set("maxWidth", String(params.max_width));
    }
    if (hasWindowId && params.focus !== undefined) {
      query.set("focus", params.focus ? "1" : "0");
    }

    await ensureDesktopWindowsCapability(runtime, signal, UPGRADE_DESKTOP_SCREENSHOT_ERROR);
    verifyCurrent();
  }

  if (hasWindowId) {
    ensureDesktopScreenKnown(runtime, screenId);
  } else {
    await ensureScreen();
  }
  verifyCurrent();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();

  const qs = query.toString();
  const path = `/api/screens/${encodeURIComponent(screenId)}/screenshot${qs ? `?${qs}` : ""}`;
  const response = await runtime.desktop.request(path, {
    signal: boundedSignal(signal, DEFAULT_WINDOW_TIMEOUT_MS),
  });
  const meta = parseScreenshotMetaHeader(response.headers.get("x-hob-screenshot-meta"));
  const png = Buffer.from(await response.arrayBuffer());
  verifyCurrent();
  let windowNote: string | undefined;
  if (!hasWindowId && runtime.desktopScreens.hasCapability(DESKTOP_WINDOWS_CAPABILITY)) {
    try {
      const listed = await listDesktopWindows(runtime, screenId, {
        signal: boundedSignal(signal, 1_000), verifyCurrent,
      });
      if (listed.screenRunning && Array.isArray(listed.windows) && listed.windows.length === 0) {
        windowNote = "当前屏上没有可见的普通应用窗口，例如浏览器还没打开；网页操作用 browser 工具，它会打开浏览器。";
      }
    } catch {
      windowNote = "本次未能查询窗口列表，无法判断屏上是否有打开的窗口。";
    }
    verifyCurrent();
    signal?.throwIfAborted();
  }
  return { png, ...(meta ? { meta } : {}), ...(windowNote ? { windowNote } : {}) };
}

export async function executeDesktopAction(
  runtime: HobRuntime,
  screenId: string,
  params: DesktopActionParamsInput,
  hooks: {
    onActivity?: (action: DesktopAgentAction, point?: DesktopAgentPoint) => void;
    ensureScreen: () => Promise<void>;
    verifyCurrent: () => void;
    signal?: AbortSignal;
  },
): Promise<string> {
  const { ensureScreen, verifyCurrent, signal } = hooks;
  verifyCurrent();
  const actions = params.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new DesktopScreenError(400, "bad_request", "actions 必须为非空数组。");
  }

  const rawWindowId = typeof params.window_id === "string" && params.window_id.trim() ? params.window_id : undefined;
  const windowId = rawWindowId ? normalizeWindowIdInput(rawWindowId) : undefined;
  const coordSpace = params.coord_space;
  if (coordSpace !== undefined && coordSpace !== "screen" && coordSpace !== "window") {
    throw new DesktopScreenError(400, "bad_request", "coord_space 只能是 screen 或 window。");
  }
  if (coordSpace === "window" && !windowId) {
    throw new DesktopScreenError(400, "bad_request", "coord_space 为 window 时必须提供 window_id。");
  }

  const mappedActions = applyCoordScale(actions, params.coord_scale);
  const needsWindowsCap = usesWindowActionParams(params);
  if (needsWindowsCap) {
    await ensureDesktopWindowsCapability(runtime, signal);
    verifyCurrent();
  }

  if (windowId) {
    ensureDesktopScreenKnown(runtime, screenId);
  } else {
    await ensureScreen();
  }
  verifyCurrent();
  ensureDesktopScreenKnown(runtime, screenId);
  signal?.throwIfAborted();
  if (!desktopAgentSnapshot(runtime)[screenId]?.active) {
    if (hooks.onActivity) hooks.onActivity("other");
    else emitDesktopAgentActivity(runtime, screenId, "other");
    await parkDesktopPointer(runtime, screenId, undefined, verifyCurrent);
    verifyCurrent();
    signal?.throwIfAborted();
  }
  for (const action of mappedActions) {
    if (action.type === "wait") continue;
    const activity = desktopActionPoint(action);
    const point = coordSpace === "window" ? undefined : activity.point;
    if (hooks.onActivity) hooks.onActivity(activity.action, point);
    else emitDesktopAgentActivity(runtime, screenId, activity.action, point);
  }

  const body: Record<string, unknown> = { actions: mappedActions };
  if (windowId) body.windowId = windowId;
  if (coordSpace === "window" || (coordSpace === "screen" && windowId)) body.coordSpace = coordSpace;

  // The next browser command must park again; never move the pointer away after a native action.
  desktopPointerMoved(runtime, screenId);
  await runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: boundedSignal(signal, DEFAULT_INPUT_TIMEOUT_MS),
  });
  return windowId ? `桌面操作已完成（目标窗口 ${windowId}）。` : "桌面操作已完成。";
}

// ---------- 文本格式化 ----------

export function formatWindowLine(win: DesktopWindowInfo): string {
  const tags: string[] = [];
  if (win.active || win.focused) tags.push("聚焦");
  if (win.minimized) tags.push("最小化");
  if (win.maximized) tags.push("最大化");
  const flagText = tags.length ? ` [${tags.join("、")}]` : "";
  const cls = win.wmClass ? `（${win.wmClass}）` : "";
  const title = win.title || "（无标题）";
  return `- ${win.id} · ${title}${cls} · 位置 (${win.x}, ${win.y}) · 尺寸 ${win.width}x${win.height} · PID ${win.pid}${flagText}`;
}

export function formatWindowList(screenId: string, result: DesktopWindowListResult): string {
  if (!result.screenRunning) {
    return `当前云桌面屏幕（${screenId}）休眠中或尚未启动，用到时自动唤醒，已有标签页、登录态和文件保留；当前没有打开的窗口。`;
  }
  if (!result.windows.length) {
    return `当前云桌面屏幕（${screenId}，${result.display.width}x${result.display.height}）没有可见的普通应用窗口。`;
  }
  const header = `当前云桌面屏幕（${screenId}，${result.display.width}x${result.display.height}）共 ${result.windows.length} 个可见窗口：`;
  return `${header}\n${result.windows.map(formatWindowLine).join("\n")}`;
}

export function formatScreenshotResultText(options: {
  path: string;
  meta?: DesktopScreenshotMeta;
  windowNote?: string;
  canSeeImages: boolean;
  isRouter: boolean;
}): string {
  const { path, meta, canSeeImages, isRouter } = options;
  const send = isRouter ? "使用 send_file 发送" : "在 report 时放进 files";
  const base = canSeeImages
    ? `截图已保存到 ${path}。要发送给用户，${send}。`
    : `当前模型无法查看图片。截图已保存到 ${path}：要发送给用户，${send}。`;
  const lines = [base];
  if (options.windowNote) lines.push(options.windowNote);
  if (!meta) return lines.join("\n");

  const scaleLabel = meta.scale === 1 ? "1" : String(meta.scale);
  if (meta.mode === "window" && meta.window) {
    const titlePart = meta.window.title ? `「${meta.window.title}」` : "";
    const clippedX = meta.origin.x - meta.window.x;
    const clippedY = meta.origin.y - meta.window.y;
    lines.push(
      `窗口 ${meta.window.id}${titlePart}：窗口位置 (${meta.window.x}, ${meta.window.y})，窗口尺寸 ${meta.window.width}x${meta.window.height}；截图区域原点 (${meta.origin.x}, ${meta.origin.y})，原始尺寸 ${meta.source.width}x${meta.source.height}，输出图片 ${meta.output.width}x${meta.output.height}，缩放比 ${scaleLabel}（屏幕 ${meta.screen.width}x${meta.screen.height}）。`,
    );
    if (clippedX === 0 && clippedY === 0) {
      if (meta.scale === 1) {
        lines.push(
          `坐标换算：图片坐标即窗口相对坐标，调用 desktop_action 时传 window_id="${meta.window.id}"、coord_space="window" 可直接使用；屏幕绝对坐标 = (${meta.origin.x} + img_x, ${meta.origin.y} + img_y)。`,
        );
      } else {
        lines.push(
          `坐标换算：调用 desktop_action 时传 window_id="${meta.window.id}"、coord_space="window"、coord_scale=${meta.scale} 可直接使用本图坐标；屏幕绝对坐标 = (${meta.origin.x} + round(img_x / ${meta.scaleX}), ${meta.origin.y} + round(img_y / ${meta.scaleY}))。`,
        );
      }
    } else {
      const imgXExpr = meta.scale === 1 ? "img_x" : `round(img_x / ${meta.scaleX})`;
      const imgYExpr = meta.scale === 1 ? "img_y" : `round(img_y / ${meta.scaleY})`;
      lines.push(
        `坐标换算（窗口部分超出屏幕，截图相对窗口偏移 (${clippedX}, ${clippedY})）：屏幕绝对坐标 = (${meta.origin.x} + ${imgXExpr}, ${meta.origin.y} + ${imgYExpr})；窗口相对坐标 = (${clippedX} + ${imgXExpr}, ${clippedY} + ${imgYExpr})。`,
      );
    }
  } else if (meta.mode === "region") {
    const imgXExpr = meta.scale === 1 ? "img_x" : `round(img_x / ${meta.scaleX})`;
    const imgYExpr = meta.scale === 1 ? "img_y" : `round(img_y / ${meta.scaleY})`;
    lines.push(
      `裁剪区域：原点 (${meta.origin.x}, ${meta.origin.y})，原始尺寸 ${meta.source.width}x${meta.source.height}，输出图片 ${meta.output.width}x${meta.output.height}，缩放比 ${scaleLabel}（屏幕 ${meta.screen.width}x${meta.screen.height}）。`,
    );
    lines.push(
      `坐标换算：屏幕绝对坐标 = (${meta.origin.x} + ${imgXExpr}, ${meta.origin.y} + ${imgYExpr})（coord_space="screen"）。`,
    );
  } else {
    lines.push(
      `全屏截图：屏幕 ${meta.screen.width}x${meta.screen.height}，区域原点 (${meta.origin.x}, ${meta.origin.y})，原始尺寸 ${meta.source.width}x${meta.source.height}，输出图片 ${meta.output.width}x${meta.output.height}，缩放比 ${scaleLabel}。`,
    );
    if (meta.scale === 1) {
      lines.push(`坐标换算：图片坐标即屏幕绝对坐标（coord_space="screen"）。`);
    } else {
      lines.push(
        `坐标换算：调用 desktop_action 时传 coord_scale=${meta.scale} 可直接使用本图坐标；屏幕绝对坐标 = (round(img_x / ${meta.scaleX}), round(img_y / ${meta.scaleY}))。`,
      );
    }
  }
  return lines.join("\n");
}

// ---------- 活动文案 ----------

export function desktopWindowLabel(args: Record<string, unknown>): string {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  switch (action) {
    case "list":
      return t("桌面 · 列出窗口");
    case "focus":
      return t("桌面 · 聚焦窗口");
    case "geometry": {
      const state = typeof args.state === "string" ? args.state.trim() : "";
      if (state === "minimized") return t("桌面 · 最小化窗口");
      if (state === "maximized") return t("桌面 · 最大化窗口");
      return t("桌面 · 调整窗口");
    }
    case "close":
      return t("桌面 · 关闭窗口");
    default:
      return t("桌面 · 窗口操作");
  }
}

export function desktopScreenshotLabel(args: Record<string, unknown>): string {
  if (typeof args.window_id === "string" && args.window_id.trim()) return t("桌面 · 截取窗口");
  if (args.region && typeof args.region === "object") return t("桌面 · 区域截图");
  return t("桌面 · 截图");
}

export function desktopActionLabel(args: Record<string, unknown>): string {
  const first = Array.isArray(args.actions) ? args.actions[0] as { type?: string } | undefined : undefined;
  switch (first?.type) {
    case "click": return t("桌面 · 点击");
    case "move": return t("桌面 · 移动");
    case "drag": return t("桌面 · 拖动");
    case "type": return t("桌面 · 输入");
    case "paste": return t("桌面 · 粘贴");
    case "key": return t("桌面 · 按键");
    case "scroll": return t("桌面 · 滚动");
    case "wait": return t("桌面 · 等待");
    default: return t("桌面 · 操作");
  }
}
