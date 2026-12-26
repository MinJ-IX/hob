import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type {
  DesktopProxyPresetView,
  DesktopProxyProtocol,
  DesktopScreen,
  DesktopScreenMeta,
  DesktopView,
  Job,
} from "../../../shared/types.ts";
import { ApiError, type SaveDesktopProxyPresetBody, type UpdateDesktopScreenBody } from "../api.ts";
import { applyDesktopScreenMeta, refreshDesktopScreensNow, useDesktopScreens } from "../desktop-screens.ts";
import {
  deleteDesktopProxyPreset,
  loadDesktopProxyPresets,
  saveDesktopProxyPreset,
  saveDesktop,
  updateDesktopScreen,
  useApp,
} from "../store.ts";
import { Disclosure } from "./Disclosure.tsx";
import { PromoteScreenDialog } from "./PromoteScreenDialog.tsx";
import { Select } from "./Select.tsx";
import { Group } from "./SettingsParts.tsx";

const PRESET_ID_RE = /^[a-z0-9-]{1,32}$/;
const LANG_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-[A-Za-z]{2}|[0-9]{3})?$/;
const FORBIDDEN_HOST_RE = /[:/\s@?#]|[\x00-\x1f\x7f]/;
const PROTOCOL_OPTIONS: { value: DesktopProxyProtocol; label: string }[] = [
  { value: "socks5", label: "SOCKS5" },
  { value: "http", label: "HTTP" },
  { value: "https", label: "HTTPS" },
];
function commonLangs(): { value: string; label: string }[] {
  return [
    { value: "zh-CN", label: `zh-CN · ${t("简体中文")}` },
    { value: "zh-TW", label: `zh-TW · ${t("繁体中文")}` },
    { value: "en-US", label: "en-US · English (US)" },
    { value: "en-GB", label: "en-GB · English (UK)" },
    { value: "ja-JP", label: `ja-JP · ${t("日语")}` },
    { value: "ko-KR", label: "ko-KR · 한국어" },
    { value: "de-DE", label: "de-DE · Deutsch" },
    { value: "fr-FR", label: "fr-FR · Français" },
  ];
}
const LIVE_JOB_STATUSES = new Set<Job["status"]>(["queued", "running", "waiting"]);
const MULTI_SCREEN_CAPS = ["screen-delete", "screen-isolation", "screen-ephemeral"] as const;

type CapState = "supported" | "unsupported" | "unknown";

function supportedTimezones(): string[] {
  const list = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
  return list ?? [];
}

function isValidTimezone(zone: string): boolean {
  const all = supportedTimezones();
  if (all.length > 0 && all.includes(zone)) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function slugPresetId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

export function formatProxyEndpoint(proxy: { protocol: DesktopProxyProtocol; host: string; port: number }): string {
  const bare = proxy.host.replace(/^\[|\]$/g, "");
  const formattedHost = bare.includes(":") ? `[${bare}]` : bare;
  return `${proxy.protocol}://${formattedHost}:${proxy.port}`;
}

function validateHostInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return t("请填写代理主机地址。");
  if (trimmed.includes("://") || trimmed.includes("@")) {
    return t("主机只需填写域名或 IP，请勿粘贴完整地址或用户名密码。");
  }
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!bare) return t("请填写代理主机地址。");
  if (bare.includes(":")) {
    if (!/^[0-9a-fA-F:.]+$/.test(bare)) {
      return t("主机地址格式无效，请勿包含协议、端口或空白字符。");
    }
    return null;
  }
  if (FORBIDDEN_HOST_RE.test(bare)) {
    return t("主机地址格式无效，请勿包含协议、端口或空白字符。");
  }
  return null;
}

function formatApiFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return t("登录状态已失效，请重新登录后再试。");
    if (error.status === 403) return t("请求被拒绝：{error}", { error: error.message });
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface ComboOption {
  value: string;
  label: string;
}

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let cur = node?.parentElement ?? null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function OptionalComboInput({
  value,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
  clearLabel,
  options,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder: string;
  ariaLabel: string;
  clearLabel: string;
  options: ComboOption[];
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<"up" | "inline">("up");
  const [maxHeight, setMaxHeight] = useState(220);
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const placementRef = useRef<"up" | "inline">("up");
  const wasVisibleRef = useRef(false);
  const composingRef = useRef(false);
  const pointerInListRef = useRef(false);
  const pendingOutsideCloseRef = useRef(false);
  const outsideCloseCleanupRef = useRef<(() => void) | undefined>(undefined);
  const lastPointerTypeRef = useRef<string>("mouse");
  const pointerResetTimerRef = useRef<number | undefined>(undefined);
  const suppressNextFocusOpenRef = useRef(false);

  placementRef.current = placement;
  const visible = open && !disabled && options.length > 0;

  const cancelPendingOutsideClose = () => {
    if (outsideCloseCleanupRef.current) {
      outsideCloseCleanupRef.current();
      outsideCloseCleanupRef.current = undefined;
    }
    pendingOutsideCloseRef.current = false;
  };

  useEffect(() => {
    return () => {
      cancelPendingOutsideClose();
      if (pointerResetTimerRef.current !== undefined) {
        window.clearTimeout(pointerResetTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (disabled && open) {
      cancelPendingOutsideClose();
      setOpen(false);
      setActiveIndex(-1);
    }
  }, [disabled, open]);

  useEffect(() => {
    setActiveIndex((cur) => (cur >= options.length ? -1 : cur));
  }, [options.length]);

  // 上方空间充足时向上悬浮；空间不足（近顶滚动/矮屏/软键盘）时在文档流内留位展开，确保下方保存与取消永不被遮挡
  useLayoutEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      return;
    }
    const isInitialOpen = !wasVisibleRef.current;
    wasVisibleRef.current = true;

    const measure = (initial: boolean) => {
      if (pendingOutsideCloseRef.current || !wrapRef.current || !fieldRef.current) return;
      const fieldRect = fieldRef.current.getBoundingClientRect();
      const scrollEl = findScrollContainer(wrapRef.current);
      const scrollRect = scrollEl?.getBoundingClientRect();
      const vv = window.visualViewport;
      const vpTop = vv ? vv.offsetTop : 0;
      const vpBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const visibleTop = Math.max(vpTop, scrollRect ? scrollRect.top : 0);
      const visibleBottom = Math.min(vpBottom, scrollRect ? scrollRect.bottom : window.innerHeight);
      const spaceAbove = Math.max(0, fieldRect.top - visibleTop - 8);
      const spaceBelow = Math.max(0, visibleBottom - fieldRect.bottom - 8);

      const nextPlacement: "up" | "inline" = initial
        ? (spaceAbove >= 132 ? "up" : "inline")
        : placementRef.current === "up"
          ? (spaceAbove < 116 ? "inline" : "up")
          : (spaceAbove >= 160 ? "up" : "inline");

      let nextMaxHeight: number;
      if (nextPlacement === "up") {
        nextMaxHeight = Math.min(220, Math.max(88, Math.floor(spaceAbove - 4)));
      } else {
        const editor = wrapRef.current.closest(".desk-editor");
        const footer = editor?.querySelector<HTMLElement>(".sfoot");
        const currentInlineHeight = listRef.current && placementRef.current === "inline"
          ? listRef.current.offsetHeight + 4
          : 0;
        const footerReserve = footer
          ? Math.max(56, footer.getBoundingClientRect().bottom - fieldRect.bottom - currentInlineHeight)
          : 88;
        nextMaxHeight = Math.min(180, Math.max(72, Math.floor(spaceBelow - footerReserve - 12)));
      }

      placementRef.current = nextPlacement;
      setPlacement(nextPlacement);
      setMaxHeight(nextMaxHeight);
    };

    measure(isInitialOpen);

    let rafId = 0;
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measure(false);
      });
    };

    const scrollEl = findScrollContainer(wrapRef.current);
    scrollEl?.addEventListener("scroll", scheduleMeasure, { passive: true });
    window.addEventListener("scroll", scheduleMeasure, { passive: true });
    window.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("scroll", scheduleMeasure);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      scrollEl?.removeEventListener("scroll", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure);
      window.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("scroll", scheduleMeasure);
    };
  }, [visible, options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || !wrapRef.current?.contains(target)) {
        pointerInListRef.current = false;
        if (placementRef.current === "inline") {
          // 流内模式点击外部按钮（如保存/取消）时，等 click 冒泡结束后再收起，避免提前回流让按钮位移吞掉点击
          cancelPendingOutsideClose();
          pendingOutsideCloseRef.current = true;
          let fallbackTimer: number | undefined;
          const finish = () => {
            if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
            window.removeEventListener("click", onAfterClick, false);
            window.removeEventListener("pointerup", onPointerDone, true);
            window.removeEventListener("pointercancel", onPointerDone, true);
            outsideCloseCleanupRef.current = undefined;
            pendingOutsideCloseRef.current = false;
            setOpen(false);
            setActiveIndex(-1);
          };
          const onAfterClick = () => {
            window.setTimeout(finish, 0);
          };
          const onPointerDone = () => {
            if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
            fallbackTimer = window.setTimeout(finish, 120);
          };
          fallbackTimer = window.setTimeout(finish, 600);
          window.addEventListener("click", onAfterClick, false);
          window.addEventListener("pointerup", onPointerDone, true);
          window.addEventListener("pointercancel", onPointerDone, true);
          outsideCloseCleanupRef.current = () => {
            if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
            window.removeEventListener("click", onAfterClick, false);
            window.removeEventListener("pointerup", onPointerDone, true);
            window.removeEventListener("pointercancel", onPointerDone, true);
          };
        } else {
          setOpen(false);
          setActiveIndex(-1);
        }
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (pendingOutsideCloseRef.current) return;
      const target = event.target as Node | null;
      const insideInput = Boolean(target && inputRef.current?.contains(target));
      const insideList = Boolean(target && listRef.current?.contains(target));
      if (!insideInput && !insideList) {
        pointerInListRef.current = false;
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [open]);

  useEffect(() => {
    if (!visible || activeIndex < 0) return;
    const optionEl = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[activeIndex];
    optionEl?.scrollIntoView?.({ block: "nearest" });
  }, [visible, activeIndex]);

  const closeList = () => {
    cancelPendingOutsideClose();
    pointerInListRef.current = false;
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
      pointerResetTimerRef.current = undefined;
    }
    setOpen(false);
    setActiveIndex(-1);
  };

  const focusInputSilently = () => {
    const el = inputRef.current;
    if (!el || document.activeElement === el) return;
    suppressNextFocusOpenRef.current = true;
    el.focus({ preventScroll: true });
    window.requestAnimationFrame(() => {
      suppressNextFocusOpenRef.current = false;
    });
  };

  const selectOption = (nextValue: string, returnFocus: boolean) => {
    onChange(nextValue);
    closeList();
    if (returnFocus) {
      focusInputSilently();
    }
  };

  const schedulePointerReset = () => {
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
    }
    pointerResetTimerRef.current = window.setTimeout(() => {
      pointerInListRef.current = false;
      pointerResetTimerRef.current = undefined;
    }, 300);
  };

  const handleContainerBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (pointerInListRef.current || pendingOutsideCloseRef.current) return;
    const next = event.relatedTarget as Node | null;
    const staysInInput = Boolean(next && inputRef.current?.contains(next));
    const staysInList = Boolean(next && listRef.current?.contains(next));
    if (!staysInInput && !staysInList) {
      closeList();
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    lastPointerTypeRef.current = "keyboard";
    if (event.key === "ArrowDown") {
      if (options.length === 0) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
      } else {
        setActiveIndex((cur) => (cur + 1) % options.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      if (options.length === 0) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(options.length - 1);
      } else {
        setActiveIndex((cur) => (cur <= 0 ? options.length - 1 : cur - 1));
      }
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        closeList();
      }
      return;
    }
    if (event.key === "Tab") {
      if (open) closeList();
      return;
    }
    if (event.key === "Enter" && visible) {
      event.preventDefault();
      event.stopPropagation();
      const trimmedLower = value.trim().toLowerCase();
      const picked = activeIndex >= 0 && options[activeIndex]
        ? options[activeIndex]!
        : options.find((item) => item.value.toLowerCase() === trimmedLower)
          ?? (options.length === 1 ? options[0]! : null);
      if (picked) {
        selectOption(picked.value, true);
      } else {
        closeList();
      }
    }
  };

  const handleOptionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number, item: ComboOption) => {
    lastPointerTypeRef.current = "keyboard";
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      selectOption(item.value, true);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeList();
      focusInputSilently();
      return;
    }
    if (event.key === "Tab") {
      closeList();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = (index + delta + options.length) % options.length;
      setActiveIndex(next);
      listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus({ preventScroll: true });
    }
  };

  const normalizedValue = value.trim().toLowerCase();

  return (
    <div className="tz desk-combo" ref={wrapRef} onBlur={handleContainerBlur}>
      <div className="field desk-combo-field" ref={fieldRef}>
        <input
          ref={inputRef}
          value={value}
          disabled={disabled}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={visible}
          aria-controls={visible ? listId : undefined}
          aria-activedescendant={visible && activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
          aria-label={ariaLabel}
          placeholder={placeholder}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onFocus={() => {
            if (suppressNextFocusOpenRef.current) {
              suppressNextFocusOpenRef.current = false;
              return;
            }
            cancelPendingOutsideClose();
            setOpen(true);
          }}
          onClick={() => {
            if (!disabled && !open) {
              cancelPendingOutsideClose();
              setOpen(true);
            }
          }}
          onChange={(event) => {
            onChange(event.target.value);
            setActiveIndex(-1);
            setOpen(true);
          }}
          onKeyDown={handleInputKeyDown}
        />
        {value && !disabled ? (
          <button
            type="button"
            className="desk-clear-btn"
            aria-label={clearLabel}
            onClick={(event) => {
              event.stopPropagation();
              onChange("");
              closeList();
              focusInputSilently();
            }}
          >
            {t("清空")}
          </button>
        ) : null}
      </div>
      {visible ? (
        <div
          id={listId}
          ref={listRef}
          tabIndex={-1}
          className={`tzlist ${placement}`}
          style={{ maxHeight }}
          role="listbox"
          aria-label={ariaLabel}
          onPointerDown={(event) => {
            pointerInListRef.current = true;
            lastPointerTypeRef.current = event.pointerType || "mouse";
            if (pointerResetTimerRef.current !== undefined) {
              window.clearTimeout(pointerResetTimerRef.current);
              pointerResetTimerRef.current = undefined;
            }
          }}
          onPointerUp={schedulePointerReset}
          onPointerCancel={schedulePointerReset}
        >
          {options.map((item, index) => {
            const isSelected = item.value.toLowerCase() === normalizedValue;
            const isActive = index === activeIndex;
            const cls = [isSelected ? "sel" : "", isActive ? "active" : ""].filter(Boolean).join(" ");
            return (
              <button
                key={item.value}
                id={`${listId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                className={cls || undefined}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={(event) => {
                  event.stopPropagation();
                  selectOption(item.value, lastPointerTypeRef.current !== "touch");
                }}
                onKeyDown={(event) => handleOptionKeyDown(event, index, item)}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function OptionalTimezoneInput({
  value,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder: string;
  ariaLabel: string;
}) {
  const all = useMemo(() => supportedTimezones(), []);
  const q = value.trim().toLowerCase();
  const options = useMemo(
    () => all.filter((zone) => !q || zone.toLowerCase().includes(q)).slice(0, 36).map((zone) => ({ value: zone, label: zone })),
    [all, q],
  );
  return (
    <OptionalComboInput
      value={value}
      onChange={onChange}
      disabled={disabled}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      clearLabel={t("清空时区")}
      options={options}
    />
  );
}

function OptionalLangInput({
  value,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder: string;
  ariaLabel: string;
}) {
  const q = value.trim().toLowerCase();
  const options = commonLangs().filter(
    (item) => !q || item.value.toLowerCase().includes(q) || item.label.toLowerCase().includes(q),
  );
  return (
    <OptionalComboInput
      value={value}
      onChange={onChange}
      disabled={disabled}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      clearLabel={t("清空语言")}
      options={options}
    />
  );
}

interface PresetDraft {
  mode: "create" | "edit";
  id: string;
  idTouched: boolean;
  name: string;
  protocol: DesktopProxyProtocol;
  host: string;
  port: string;
  hasAuth: boolean;
  hadCredentials: boolean;
  username: string;
  password: string;
  defaultTimezone: string;
  defaultLang: string;
}

interface ScreenDraft {
  screenId: string;
  /** "direct" | "custom" | `preset:${id}` | `missing:${id}` */
  proxyChoice: string;
  timezone: string;
  lang: string;
}

function emptyPresetDraft(): PresetDraft {
  return {
    mode: "create",
    id: "",
    idTouched: false,
    name: "",
    protocol: "socks5",
    host: "",
    port: "1080",
    hasAuth: false,
    hadCredentials: false,
    username: "",
    password: "",
    defaultTimezone: "",
    defaultLang: "",
  };
}

function draftFromPreset(preset: DesktopProxyPresetView): PresetDraft {
  return {
    mode: "edit",
    id: preset.id,
    idTouched: true,
    name: preset.name,
    protocol: preset.protocol,
    host: preset.host,
    port: String(preset.port),
    hasAuth: preset.hasAuth,
    hadCredentials: preset.credentialsConfigured,
    username: "",
    password: "",
    defaultTimezone: preset.defaultTimezone ?? "",
    defaultLang: preset.defaultLang ?? "",
  };
}

function screenBusyReason(
  meta: DesktopScreenMeta,
  live: DesktopScreen | undefined,
  users: { assistantId: string; jobId?: string }[],
  jobs: Record<string, Job>,
): string | null {
  if ((live?.managedAppsRunning ?? 0) > 0) {
    return t("有 {n} 个运行中的应用", { n: live!.managedAppsRunning! });
  }
  if ((live?.viewers ?? 0) > 0) {
    return t("正在被观看或接管");
  }
  const activeJob = Object.values(jobs).find(
    (job) => LIVE_JOB_STATUSES.has(job.status) && job.desktop?.screenId === meta.id,
  );
  if (activeJob) {
    return t("任务「{title}」正在使用", { title: activeJob.title });
  }
  if (users.length > 0) {
    const jobUser = users.find((entry) => entry.jobId && jobs[entry.jobId]);
    if (jobUser?.jobId && jobs[jobUser.jobId]) {
      return t("任务「{title}」正在使用", { title: jobs[jobUser.jobId]!.title });
    }
    return t("有活跃会话或待处理登录");
  }
  return null;
}

export function DesktopEnvSettings({
  view,
  testCapabilities,
  onViewRevision,
}: {
  view: DesktopView | null;
  testCapabilities?: string[];
  onViewRevision?: (revision: number, presets: DesktopProxyPresetView[], defaultProxyPresetId?: string) => void;
}) {
  const s = useApp();
  const desktop = useDesktopScreens();

  const [presets, setPresets] = useState<DesktopProxyPresetView[]>(() => view?.proxyPresets ?? []);
  const [revision, setRevision] = useState<number>(() => view?.revision ?? 0);
  const [defaultProxyPresetId, setDefaultProxyPresetId] = useState<string>(() => view?.defaultProxyPresetId ?? "");
  const [proxiesOpen, setProxiesOpen] = useState(false);
  const [screensOpen, setScreensOpen] = useState(false);

  const [presetDraft, setPresetDraft] = useState<PresetDraft | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [presetNotice, setPresetNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [deletingPreset, setDeletingPreset] = useState<{ id: string; name: string; conflict?: string } | null>(null);

  const [screenDraft, setScreenDraft] = useState<ScreenDraft | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<DesktopScreenMeta | null>(null);
  const [screenBusy, setScreenBusy] = useState(false);
  const [screenError, setScreenError] = useState<string | null>(null);
  const [screenNotice, setScreenNotice] = useState<{ screenId: string; ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!view) return;
    setRevision(view.revision);
    setDefaultProxyPresetId(view.defaultProxyPresetId ?? "");
    if (Array.isArray(view.proxyPresets)) {
      setPresets(view.proxyPresets);
    }
  }, [view]);

  // 卸载时主动清空任何内存中的表单凭据草稿
  useEffect(() => () => { setPresetDraft(null); }, []);

  // 能力探测：云桌面未启用时忽略残留的测试能力；已启用时优先实时已连接快照，其次最近一次「测试连接」结果
  const effectiveTestCaps = view?.enabled ? testCapabilities : undefined;
  const effectiveCaps = view?.enabled === false
    ? undefined
    : desktop.connected && desktop.capabilities !== undefined
      ? desktop.capabilities
      : effectiveTestCaps;
  const defaultProxyCap: CapState = effectiveCaps === undefined
    ? "unknown"
    : effectiveCaps.includes("screen-default-proxy") ? "supported" : "unsupported";
  const proxyCap: CapState = effectiveCaps === undefined
    ? "unknown"
    : effectiveCaps.includes("screen-proxy") ? "supported" : "unsupported";
  const localeCap: CapState = effectiveCaps === undefined
    ? "unknown"
    : effectiveCaps.includes("screen-locale") ? "supported" : "unsupported";
  const multiCap: CapState = effectiveCaps === undefined
    ? "unknown"
    : MULTI_SCREEN_CAPS.every((cap) => effectiveCaps.includes(cap)) ? "supported" : "unsupported";
  const promoteCap: CapState = effectiveCaps === undefined
    ? "unknown"
    : effectiveCaps.includes("screen-promote") ? "supported" : "unsupported";

  const bothUnsupported = proxyCap === "unsupported" && localeCap === "unsupported";
  const showDisconnected = view?.enabled === false || (desktop.connected === false && effectiveTestCaps === undefined);

  useEffect(() => {
    if (showDisconnected) {
      setScreenDraft(null);
      setPromoteTarget(null);
      setScreenError(null);
    }
  }, [showDisconnected]);

  const assistantNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of s.assistants) map.set(a.id, a.name);
    return map;
  }, [s.assistants]);

  const orderedScreens = useMemo(() => {
    const catalog = desktop.catalog ?? [];
    const kindOrder: Record<DesktopScreenMeta["kind"], number> = { primary: 0, named: 1, ephemeral: 2 };
    const assistantRank = new Map<string, number>();
    s.assistants.forEach((a, idx) => assistantRank.set(a.id, idx));
    return [...catalog].sort((a, b) => {
      const ra = assistantRank.get(a.assistantId) ?? 999;
      const rb = assistantRank.get(b.assistantId) ?? 999;
      if (ra !== rb) return ra - rb;
      if (a.assistantId !== b.assistantId) return a.assistantId.localeCompare(b.assistantId);
      if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
      return (a.name ?? a.id).localeCompare(b.name ?? b.id);
    });
  }, [desktop.catalog, s.assistants]);

  const namedCount = orderedScreens.filter((item) => item.kind === "named").length;
  const presetMap = useMemo(() => new Map(presets.map((item) => [item.id, item])), [presets]);
  const defaultProxyPreset = defaultProxyPresetId ? presetMap.get(defaultProxyPresetId) : undefined;
  const globalTimezone = s.settings.settings.general.timezone;
  const globalLocale = s.settings.settings.general.locale;
  const defaultProxyLocaleMismatch = Boolean(
    defaultProxyPreset
    && ((defaultProxyPreset.defaultTimezone && globalTimezone && defaultProxyPreset.defaultTimezone !== globalTimezone)
      || (defaultProxyPreset.defaultLang && globalLocale && defaultProxyPreset.defaultLang.toLowerCase().split("-")[0] !== globalLocale.toLowerCase().split("-")[0])),
  );

  async function saveDefaultProxy(nextId: string) {
    if (!view || defaultProxyCap === "unsupported") return;
    setDefaultProxyPresetId(nextId);
    try {
      const saved = await saveDesktop({
        revision,
        url: view.url,
        enabled: view.enabled,
        defaultProxyPresetId: nextId || null,
      });
      setRevision(saved.revision);
      setDefaultProxyPresetId(saved.defaultProxyPresetId ?? "");
      onViewRevision?.(saved.revision, presets, saved.defaultProxyPresetId);
      setPresetNotice({ ok: true, text: t("默认出口代理已保存；空闲屏幕会按新设置重启，使用中的屏幕将在下次启动时生效。") });
    } catch (error) {
      setDefaultProxyPresetId(view.defaultProxyPresetId ?? "");
      setPresetNotice({ ok: false, text: formatApiFailure(error) });
    }
  }

  function closePresetForm() {
    setPresetDraft(null);
    setPresetError(null);
  }

  async function refreshPresetsFromServer() {
    const fresh = await loadDesktopProxyPresets();
    setPresets(fresh.presets);
    setRevision(fresh.revision);
    onViewRevision?.(fresh.revision, fresh.presets);
    return fresh;
  }

  async function submitPreset(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!presetDraft || presetBusy) return;
    setPresetError(null);
    setPresetNotice(null);

    const name = presetDraft.name.trim();
    const id = presetDraft.id.trim().toLowerCase();
    if (!name || [...name].length > 40) {
      setPresetError(t("预设名称须为 1–40 字。"));
      return;
    }
    if (!PRESET_ID_RE.test(id)) {
      setPresetError(t("标识仅支持小写字母、数字和短横线（1–32 字符）。"));
      return;
    }
    if (presetDraft.mode === "create" && presetMap.has(id)) {
      setPresetError(t("标识「{id}」已存在，请更换标识或直接编辑该预设。", { id }));
      return;
    }
    const hostErr = validateHostInput(presetDraft.host);
    if (hostErr) {
      setPresetError(hostErr);
      return;
    }
    const portStr = presetDraft.port.trim();
    const portNum = /^\d+$/.test(portStr) ? Number(portStr) : Number.NaN;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setPresetError(t("端口须为 1–65535 的整数。"));
      return;
    }
    const tz = localeCap !== "unsupported" ? presetDraft.defaultTimezone.trim() : "";
    if (tz && !isValidTimezone(tz)) {
      setPresetError(t("默认时区无效，请从列表中选择或留空。"));
      return;
    }
    const lang = localeCap !== "unsupported" ? presetDraft.defaultLang.trim() : "";
    if (lang && !LANG_TAG_RE.test(lang)) {
      setPresetError(t("默认语言标签格式无效，请使用如 zh-CN、en-US、ja-JP 的格式。"));
      return;
    }

    const body: SaveDesktopProxyPresetBody = {
      revision,
      name,
      protocol: presetDraft.protocol,
      host: presetDraft.host.trim().replace(/^\[|\]$/g, ""),
      port: portNum,
      hasAuth: presetDraft.hasAuth,
      ...(tz ? { defaultTimezone: tz } : {}),
      ...(lang ? { defaultLang: lang } : {}),
    };
    if (!presetDraft.hasAuth && presetDraft.hadCredentials) {
      body.clearCredentials = true;
    } else if (presetDraft.hasAuth && (presetDraft.username.trim() || presetDraft.password)) {
      body.username = presetDraft.username.trim();
      body.password = presetDraft.password;
    }

    setPresetBusy(true);
    try {
      const saved = await saveDesktopProxyPreset(id, body);
      setPresets(saved.proxyPresets);
      setRevision(saved.revision);
      onViewRevision?.(saved.revision, saved.proxyPresets);
      setPresetDraft(null);
      if (saved.affectedRunningScreens.length > 0) {
        const names = saved.affectedRunningScreens
          .map((sid) => {
            const meta = orderedScreens.find((item) => item.id === sid);
            return meta?.name || sid;
          })
          .join(t("、"));
        setPresetNotice({
          ok: true,
          text: t("已保存。正在运行的屏幕（{screens}）需重启后生效。", { screens: names }),
        });
      } else if (saved.preset.hasAuth && !saved.preset.credentialsConfigured) {
        setPresetNotice({
          ok: true,
          text: t("已保存预设，尚未填写认证凭据；补充凭据前引用该预设的屏幕无法启动。"),
        });
      } else {
        setPresetNotice({ ok: true, text: t("出口代理预设已保存。") });
      }
    } catch (error) {
      setPresetDraft((cur) => (cur ? { ...cur, password: "" } : null));
      if (error instanceof ApiError && error.status === 409) {
        try {
          await refreshPresetsFromServer();
        } catch {
          /* 刷新失败仍保留冲突提示 */
        }
        setPresetError(t("配置已被其他窗口修改，已刷新最新列表，请核对后再保存。"));
      } else {
        setPresetError(formatApiFailure(error));
      }
    } finally {
      setPresetBusy(false);
    }
  }

  async function confirmDeletePreset(id: string, force: boolean) {
    if (presetBusy) return;
    setPresetBusy(true);
    setPresetNotice(null);
    try {
      const res = await deleteDesktopProxyPreset(id, { force });
      setPresets(res.proxyPresets);
      setRevision(res.revision);
      onViewRevision?.(res.revision, res.proxyPresets);
      setDeletingPreset(null);
      if (presetDraft?.mode === "edit" && presetDraft.id === id) setPresetDraft(null);
      setPresetNotice({
        ok: true,
        text: force
          ? t("已强制删除出口代理预设并清除已存凭据；原引用屏幕不会回退直连，下次启动将拒绝。")
          : t("已删除出口代理预设。"),
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && !force) {
        setDeletingPreset((cur) => (cur && cur.id === id ? { ...cur, conflict: error.message } : cur));
      } else {
        setDeletingPreset(null);
        setPresetNotice({ ok: false, text: formatApiFailure(error) });
      }
    } finally {
      setPresetBusy(false);
    }
  }

  function openScreenEditor(meta: DesktopScreenMeta) {
    const source = meta.proxySource ?? (meta.proxy ? "screen" : "direct");
    const choice = source === "default"
      ? "default"
      : !meta.proxy
        ? "direct"
        : meta.proxy.presetId && presetMap.has(meta.proxy.presetId)
          ? `preset:${meta.proxy.presetId}`
          : meta.proxy.presetId
            ? `missing:${meta.proxy.presetId}`
            : "custom";
    setScreenError(null);
    setScreenNotice(null);
    setScreenDraft({
      screenId: meta.id,
      proxyChoice: choice,
      timezone: meta.timezone ?? "",
      lang: meta.lang ?? "",
    });
  }

  async function submitScreenUpdate(meta: DesktopScreenMeta) {
    if (!screenDraft || screenDraft.screenId !== meta.id || screenBusy) return;
    setScreenError(null);
    setScreenNotice(null);

    const patch: UpdateDesktopScreenBody = {};
    let hasChange = false;

    if (proxyCap !== "unsupported" && meta.loginIsolation === "isolated") {
      const source = meta.proxySource ?? (meta.proxy ? "screen" : "direct");
      const prevChoice = source === "default"
        ? "default"
        : !meta.proxy
          ? "direct"
          : meta.proxy.presetId && presetMap.has(meta.proxy.presetId)
            ? `preset:${meta.proxy.presetId}`
            : meta.proxy.presetId
              ? `missing:${meta.proxy.presetId}`
              : "custom";

      if (screenDraft.proxyChoice !== prevChoice) {
        if (screenDraft.proxyChoice === "direct") {
          patch.proxy = null;
          patch.proxySource = "direct";
          hasChange = true;
        } else if (screenDraft.proxyChoice === "default") {
          patch.proxySource = "default";
          hasChange = true;
        } else if (screenDraft.proxyChoice.startsWith("preset:")) {
          const presetId = screenDraft.proxyChoice.slice("preset:".length);
          const chosenPreset = presetMap.get(presetId);
          if (chosenPreset?.hasAuth && !chosenPreset.credentialsConfigured) {
            setScreenError(
              t("出口代理预设「{name}」尚未填写认证凭据，请先在上方预设中补充凭据后再选用。", { name: chosenPreset.name }),
            );
            return;
          }
          patch.proxyPresetId = presetId;
          hasChange = true;
        }
      }
    }

    if (localeCap !== "unsupported") {
      const nextTz = screenDraft.timezone.trim();
      const prevTz = meta.timezone ?? "";
      if (nextTz && !isValidTimezone(nextTz)) {
        setScreenError(t("时区无效，请从列表中选择或留空。"));
        return;
      }
      if (nextTz !== prevTz) {
        patch.timezone = nextTz || null;
        hasChange = true;
      }

      const nextLang = screenDraft.lang.trim();
      const prevLang = meta.lang ?? "";
      if (nextLang && !LANG_TAG_RE.test(nextLang)) {
        setScreenError(t("语言标签格式无效，请使用如 zh-CN、en-US、ja-JP 的格式。"));
        return;
      }
      if (nextLang !== prevLang) {
        patch.lang = nextLang || null;
        hasChange = true;
      }
    }

    if (!hasChange) {
      setScreenDraft(null);
      return;
    }

    setScreenBusy(true);
    try {
      const result = await updateDesktopScreen(meta.id, patch);
      applyDesktopScreenMeta(result.screen);
      setScreenDraft(null);
      const okText = result.effectiveTiming === "immediate_restarted"
        ? t("已保存并自动重启屏幕，新环境已生效。")
        : result.restartError
          ? t("配置已保存，但自动重启失败（{error}），将在下次启动时生效。", { error: result.restartError })
          : result.effectiveTiming === "next_start"
            ? t("已保存，将在下次启动该屏幕时生效。")
            : t("已保存。");
      setScreenNotice({ screenId: meta.id, ok: !result.restartError, text: okText });
    } catch (error) {
      setScreenError(formatApiFailure(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        void refreshDesktopScreensNow();
      }
    } finally {
      setScreenBusy(false);
    }
  }

  if (!view) return null;

  if (bothUnsupported) {
    return (
      <Group>
        <div className="lbl">{t("区域、时区与出口代理")}</div>
        <div className="formcard desk-cap-notice" data-desktop-legacy-notice="1">
          <div className="sline">{t("当前云桌面镜像不支持每屏出口代理与区域时区设置，主屏仍照常使用。请升级云桌面镜像后配置。")}</div>
          {presets.length > 0 ? (
            <div className="note">{t("本机已保存 {n} 个出口代理预设，升级云桌面镜像后可启用。", { n: presets.length })}</div>
          ) : null}
        </div>
      </Group>
    );
  }

  return (
    <>
      <Group>
        <div className="formcard desk-env-card" data-desktop-proxies-section="1">
          {proxyCap === "unsupported" ? (
            <div className="desk-cap-inline" data-desktop-proxy-unsupported="1">
              <div className="desk-cap-title">{t("出口代理预设")}</div>
              <div className="note">{t("当前云桌面镜像不支持每屏出口代理（缺少 screen-proxy 能力），请升级云桌面镜像；主屏不受影响。")}</div>
              <div className="desk-default-proxy" data-desktop-default-proxy="1">
                <div className="desk-cap-title">{t("默认出口代理")}</div>
                <div className="note">{t("当前云桌面镜像不支持默认出口代理，请升级云桌面镜像后可用。")}</div>
              </div>
            </div>
          ) : (
            <Disclosure
              className="desk-disclosure"
              label={t("出口代理预设")}
              count={presets.length > 0 ? t("{n} 个预设", { n: presets.length }) : t("未配置")}
              open={proxiesOpen}
              onToggle={() => setProxiesOpen((open) => !open)}
            >
              <div className="desk-env-body">
                <div className="desk-default-proxy" data-desktop-default-proxy="1">
          <div className="desk-cap-title">{t("默认出口代理")}</div>
          {defaultProxyCap === "unsupported" ? (
            <div className="note">{t("当前云桌面镜像不支持默认出口代理，请升级云桌面镜像后可用。")}</div>
          ) : (
            <>
              <Select
                value={defaultProxyPresetId}
                disabled={presetBusy || defaultProxyCap === "unknown"}
                aria-label={t("默认出口代理")}
                options={[
                  { value: "", label: t("不用代理（直连）") },
                  ...presets.map((preset) => ({ value: preset.id, label: `${preset.name}${preset.hasAuth && !preset.credentialsConfigured ? `（${t("缺少凭据")}）` : ""}` })),
                ]}
                onChange={(next) => void saveDefaultProxy(next)}
              />
              <div className="note">{t("主屏和共享登录屏使用；独立登录屏未选本屏代理时也跟随。")}</div>
              {defaultProxyLocaleMismatch ? (
                <div className="note desk-proxy-locale-warning">{t("默认出口代理的地区与全局时区或语言不一致，请核对网站看到的出口、时区和语言。")}</div>
              ) : null}
            </>
          )}
        </div>

                {presetNotice ? (
                  <div className={presetNotice.ok ? "okline desk-feedback" : "badline desk-feedback"} role={presetNotice.ok ? "status" : "alert"}>
                    {presetNotice.text}
                  </div>
                ) : null}

                {presets.length === 0 ? (
                  <div className="desk-empty">{t("尚未配置出口代理预设。添加后可在独立登录屏幕或后台任务中选用。")}</div>
                ) : (
                  <div className="desk-list">
                    {presets.map((preset) => {
                      const isDeleting = deletingPreset?.id === preset.id;
                      const authText = !preset.hasAuth
                        ? t("无认证")
                        : preset.credentialsConfigured
                          ? t("已设凭据")
                          : t("缺少凭据");
                      const envHint = localeCap !== "unsupported"
                        ? [preset.defaultTimezone, preset.defaultLang].filter(Boolean).join(" · ")
                        : "";
                      return (
                        <div className="desk-item" key={preset.id} data-proxy-preset={preset.id}>
                          <div className="desk-item-row">
                            <div className="desk-item-main">
                              <div className="desk-item-head">
                                <span className="desk-item-name" title={preset.name}>{preset.name}</span>
                                <span className="desk-item-id mono">{preset.id}</span>
                              </div>
                              <div className="desk-item-meta">
                                <span className="mono desk-endpoint" title={formatProxyEndpoint(preset)}>{formatProxyEndpoint(preset)}</span>
                                <span className={`desk-auth-state${preset.hasAuth && !preset.credentialsConfigured ? " warn" : ""}`}>
                                  {authText}
                                </span>
                                {envHint ? <span className="desk-meta-muted">{envHint}</span> : null}
                              </div>
                            </div>
                            <div className="desk-item-acts">
                              <button
                                type="button"
                                className="hob-btn hob-btn-sm"
                                disabled={presetBusy}
                                onClick={() => {
                                  setDeletingPreset(null);
                                  setPresetError(null);
                                  setPresetNotice(null);
                                  setPresetDraft(draftFromPreset(preset));
                                }}
                              >
                                {t("编辑")}
                              </button>
                              <button
                                type="button"
                                className="hob-btn hob-btn-sm"
                                disabled={presetBusy}
                                onClick={() => {
                                  setPresetError(null);
                                  setPresetNotice(null);
                                  setDeletingPreset({ id: preset.id, name: preset.name });
                                }}
                              >
                                {t("删除")}
                              </button>
                            </div>
                          </div>

                          {isDeleting ? (
                            <div className="desk-inline-confirm" role="alert">
                              <div className="desk-confirm-text">
                                {deletingPreset.conflict
                                  ? deletingPreset.conflict
                                  : t("确认删除出口代理预设「{name}」？", { name: preset.name })}
                              </div>
                              {deletingPreset.conflict ? (
                                <div className="note">
                                  {t("强制删除后，引用该预设的屏幕不会回退直连，下次启动将直接拒绝。")}
                                </div>
                              ) : null}
                              <div className="desk-confirm-acts">
                                <button
                                  type="button"
                                  className="hob-btn hob-btn-sm"
                                  disabled={presetBusy}
                                  onClick={() => setDeletingPreset(null)}
                                >
                                  {t("取消")}
                                </button>
                                <button
                                  type="button"
                                  className="hob-btn hob-btn-sm hob-btn-danger"
                                  disabled={presetBusy}
                                  onClick={() => void confirmDeletePreset(preset.id, Boolean(deletingPreset.conflict))}
                                >
                                  {deletingPreset.conflict ? t("仍要强制删除") : t("确认删除")}
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}

                {presetDraft ? (
                  <form className="desk-editor" noValidate onSubmit={(event) => void submitPreset(event)}>
                    <div className="desk-editor-title">
                      {presetDraft.mode === "create"
                        ? t("新增出口代理预设")
                        : t("编辑出口代理预设「{id}」", { id: presetDraft.id })}
                    </div>
                    <div className="desk-grid">
                      <div className="desk-field">
                        <div className="lbl">{t("名称")}</div>
                        <div className="field">
                          <input
                            value={presetDraft.name}
                            maxLength={40}
                            disabled={presetBusy}
                            aria-label={t("预设名称")}
                            placeholder={t("如「东京办公出口」")}
                            onChange={(event) => {
                              const nextName = event.target.value;
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? {
                                ...cur,
                                name: nextName,
                                id: cur.mode === "create" && !cur.idTouched ? slugPresetId(nextName) : cur.id,
                              } : null);
                            }}
                          />
                        </div>
                      </div>
                      <div className="desk-field">
                        <div className="lbl">{t("标识")}</div>
                        <div className="field">
                          <input
                            value={presetDraft.id}
                            maxLength={32}
                            disabled={presetBusy || presetDraft.mode === "edit"}
                            aria-label={t("预设标识")}
                            placeholder={t("如 jp-tokyo")}
                            onChange={(event) => {
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? { ...cur, id: event.target.value, idTouched: true } : null);
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="desk-grid desk-grid-endpoint">
                      <div className="desk-field">
                        <div className="lbl">{t("协议")}</div>
                        <Select
                          value={presetDraft.protocol}
                          disabled={presetBusy}
                          aria-label={t("代理协议")}
                          options={PROTOCOL_OPTIONS}
                          onChange={(next) => {
                            const proto = next as DesktopProxyProtocol;
                            setPresetError(null);
                            setPresetDraft((cur) => cur ? { ...cur, protocol: proto } : null);
                          }}
                        />
                      </div>
                      <div className="desk-field">
                        <div className="lbl">{t("主机")}</div>
                        <div className="field">
                          <input
                            value={presetDraft.host}
                            disabled={presetBusy}
                            aria-label={t("代理主机")}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={t("如 proxy.example.test")}
                            onChange={(event) => {
                              const nextHost = event.target.value;
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? { ...cur, host: nextHost } : null);
                            }}
                          />
                        </div>
                      </div>
                      <div className="desk-field">
                        <div className="lbl">{t("端口")}</div>
                        <div className="field">
                          <input
                            type="text"
                            inputMode="numeric"
                            autoComplete="off"
                            spellCheck={false}
                            value={presetDraft.port}
                            disabled={presetBusy}
                            aria-label={t("代理端口")}
                            placeholder="1080"
                            onChange={(event) => {
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? { ...cur, port: event.target.value } : null);
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <label className="desk-check">
                      <input
                        type="checkbox"
                        checked={presetDraft.hasAuth}
                        disabled={presetBusy}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setPresetError(null);
                          setPresetDraft((cur) => cur ? {
                            ...cur,
                            hasAuth: checked,
                            ...(checked ? {} : { username: "", password: "" }),
                          } : null);
                        }}
                      />
                      <span>{t("此代理需要用户名和密码")}</span>
                    </label>

                    {presetDraft.hasAuth ? (
                      <div className="desk-auth-box">
                        <div className="desk-grid">
                          <div className="desk-field">
                            <div className="lbl">{t("用户名")}</div>
                            <div className="field">
                              <input
                                type="text"
                                value={presetDraft.username}
                                disabled={presetBusy}
                                aria-label={t("代理用户名")}
                                autoComplete="off"
                                spellCheck={false}
                                placeholder={presetDraft.hadCredentials ? t("已保存，留空不变") : t("代理用户名")}
                                onChange={(event) => {
                                  setPresetError(null);
                                  setPresetDraft((cur) => cur ? { ...cur, username: event.target.value } : null);
                                }}
                              />
                            </div>
                          </div>
                          <div className="desk-field">
                            <div className="lbl">{t("密码")}</div>
                            <div className="field">
                              <input
                                type="password"
                                value={presetDraft.password}
                                disabled={presetBusy}
                                aria-label={t("代理密码")}
                                autoComplete="new-password"
                                placeholder={presetDraft.hadCredentials ? t("已保存，留空不变") : t("代理密码")}
                                onChange={(event) => {
                                  setPresetError(null);
                                  setPresetDraft((cur) => cur ? { ...cur, password: event.target.value } : null);
                                }}
                              />
                            </div>
                          </div>
                        </div>
                        <div className="note">
                          {presetDraft.hadCredentials
                            ? t("凭据仅存于本机密钥库，不会回显；取消勾选认证并保存会同步清除已存凭据。")
                            : t("凭据仅存于本机密钥库，保存后不会回显；留空保存后需先补充凭据才可启动屏幕。")}
                        </div>
                      </div>
                    ) : presetDraft.hadCredentials ? (
                      <div className="note">{t("保存后将同步清除已存代理凭据，改为无认证连接。")}</div>
                    ) : null}

                    {localeCap !== "unsupported" ? (
                      <div className="desk-grid">
                        <div className="desk-field">
                          <div className="lbl">{t("默认时区（可选）")}</div>
                          <OptionalTimezoneInput
                            value={presetDraft.defaultTimezone}
                            disabled={presetBusy}
                            ariaLabel={t("预设默认时区")}
                            placeholder={t("留空则不预设，如 Asia/Tokyo")}
                            onChange={(next) => {
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? { ...cur, defaultTimezone: next } : null);
                            }}
                          />
                        </div>
                        <div className="desk-field">
                          <div className="lbl">{t("默认语言（可选）")}</div>
                          <OptionalLangInput
                            value={presetDraft.defaultLang}
                            disabled={presetBusy}
                            ariaLabel={t("预设默认语言")}
                            placeholder={t("留空则不预设，如 ja-JP")}
                            onChange={(next) => {
                              setPresetError(null);
                              setPresetDraft((cur) => cur ? { ...cur, defaultLang: next } : null);
                            }}
                          />
                        </div>
                      </div>
                    ) : null}

                    {presetError ? <div className="badline" role="alert">{presetError}</div> : null}
                    <div className="sfoot">
                      <button type="button" className="hob-btn" disabled={presetBusy} onClick={closePresetForm}>
                        {t("取消")}
                      </button>
                      <span className="sp" />
                      <button type="submit" className="hob-btn hob-btn-primary" disabled={presetBusy}>
                        {presetBusy ? t("正在保存…") : t("保存预设")}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="desk-env-foot">
                    <button
                      type="button"
                      className="hob-btn"
                      disabled={presetBusy}
                      onClick={() => {
                        setDeletingPreset(null);
                        setPresetError(null);
                        setPresetNotice(null);
                        setPresetDraft(emptyPresetDraft());
                      }}
                    >
                      {t("新增代理预设")}
                    </button>
                  </div>
                )}
              </div>
            </Disclosure>
          )}
        </div>
      </Group>

      <Group>
        <div className="formcard desk-env-card" data-desktop-screens-section="1">
          {multiCap === "unsupported" ? (
            <div className="desk-cap-inline" data-desktop-multi-unsupported="1">
              <div className="desk-cap-title">{t("屏幕区域与网络")}</div>
              <div className="note">{t("当前云桌面镜像不支持多屏幕，主屏保持默认网络与系统区域设置。请升级云桌面镜像后使用。")}</div>
            </div>
          ) : (
            <Disclosure
              className="desk-disclosure"
              label={t("屏幕区域与网络")}
              count={namedCount > 0 ? t("{n} 块长期屏", { n: namedCount }) : t("仅主屏")}
              open={screensOpen}
              onToggle={() => setScreensOpen((open) => !open)}
            >
              <div className="desk-env-body">
                <div className="note">
                  {t("主屏保持默认配置；仅空闲状态的长期屏可修改区域、时区或出口代理，临时屏可转为长期屏幕，使用中屏幕只读展示。")}
                </div>
                {showDisconnected ? (
                  <div className="note desk-warn-note" role="status">
                    {t("当前未连接云桌面，仅可查看已保存配置；连接后才能修改屏幕环境。")}
                  </div>
                ) : null}
                {localeCap === "unsupported" ? (
                  <div className="note desk-warn-note" data-desktop-locale-unsupported="1">
                    {t("当前云桌面镜像缺少每屏时区与语言能力（screen-locale），升级镜像后可配置。")}
                  </div>
                ) : null}
                {proxyCap === "unsupported" ? (
                  <div className="note desk-warn-note">
                    {t("当前云桌面镜像缺少每屏出口代理能力（screen-proxy），仅支持修改时区与语言。")}
                  </div>
                ) : null}

                {orderedScreens.length === 0 ? (
                  <div className="desk-empty">{t("暂无可展示的屏幕。")}</div>
                ) : (
                  <div className="desk-list">
                    {orderedScreens.map((meta) => {
                      const live = desktop.screens.find((item) => item.id === meta.id);
                      const users = desktop.users[meta.id] ?? [];
                      const running = Boolean(live?.running);
                      const busyReason = screenBusyReason(meta, live, users, s.jobs);
                      const assistantName = assistantNames.get(meta.assistantId) ?? meta.assistantId;
                      const displayTitle = meta.kind === "primary"
                        ? `${assistantName} · ${t("主屏")}`
                        : meta.kind === "named"
                          ? `${assistantName} · ${meta.name || meta.id}`
                          : `${assistantName} · ${meta.name ? t("临时（{name}）", { name: meta.name }) : t("临时")}`;
                      const kindText = meta.kind === "primary"
                        ? t("主屏")
                        : meta.kind === "ephemeral"
                          ? t("临时屏")
                          : meta.loginIsolation === "isolated"
                            ? t("长期 · 独立登录")
                            : t("长期 · 共享登录");
                      const stateText = busyReason
                        ? t("使用中")
                        : running
                          ? t("运行中 · 空闲")
                          : t("未启动");
                      const isEditable = meta.kind === "named" && !busyReason && !showDisconnected;
                      const isEditing = screenDraft?.screenId === meta.id;

                      const referencedPreset = meta.proxy?.presetId ? presetMap.get(meta.proxy.presetId) : undefined;
                      const presetMissing = Boolean(meta.proxy?.presetId && !referencedPreset);
                      const presetNeedsCreds = Boolean(referencedPreset?.hasAuth && !referencedPreset.credentialsConfigured);

                      const proxyOptions = (() => {
                        const opts: { value: string; label: string; meta?: string }[] = [
                          { value: "direct", label: t("不使用出口代理（直连）") },
                          { value: "default", label: t("跟随默认出口代理") },
                        ];
                        if (meta.proxy && !meta.proxy.presetId) {
                          opts.push({
                            value: "custom",
                            label: t("当前自定义代理（{endpoint}）", { endpoint: formatProxyEndpoint(meta.proxy) }),
                          });
                        }
                        if (presetMissing && meta.proxy?.presetId) {
                          opts.push({
                            value: `missing:${meta.proxy.presetId}`,
                            label: t("已删除预设（{id}）", { id: meta.proxy.presetId }),
                            meta: t("无法启动"),
                          });
                        }
                        for (const preset of presets) {
                          opts.push({
                            value: `preset:${preset.id}`,
                            label: `${preset.name}（${formatProxyEndpoint(preset)}）`,
                            ...(preset.hasAuth && !preset.credentialsConfigured ? { meta: t("缺少凭据") } : {}),
                          });
                        }
                        return opts;
                      })();

                      const selectedPresetInDraft = screenDraft?.proxyChoice.startsWith("preset:")
                        ? presetMap.get(screenDraft.proxyChoice.slice("preset:".length))
                        : undefined;
                      const canApplyPresetDefaults = Boolean(
                        localeCap !== "unsupported"
                        && selectedPresetInDraft
                        && (selectedPresetInDraft.defaultTimezone || selectedPresetInDraft.defaultLang),
                      );

                      const proxyLabel = (meta.proxySource ?? (meta.proxy ? "screen" : "direct")) === "default"
                        ? t("默认：{name}", { name: meta.proxy?.presetName ?? t("预设缺失") })
                        : (meta.proxySource ?? (meta.proxy ? "screen" : "direct")) === "screen" && meta.proxy
                          ? t("本屏：{name}", { name: meta.proxy.presetName ?? formatProxyEndpoint(meta.proxy) })
                          : t("直连");

                      return (
                        <div className="desk-item" key={meta.id} data-desktop-screen-row={meta.id}>
                          <div className="desk-item-row">
                            <div className="desk-item-main">
                              <div className="desk-item-head">
                                <span className="desk-item-name" title={displayTitle}>{displayTitle}</span>
                                <span className="desk-screen-kind">{kindText}</span>
                                <span className={`desk-screen-state${busyReason ? " busy" : ""}`}>{stateText}</span>
                              </div>
                              <div className="desk-item-meta">
                                <span className="desk-endpoint" title={meta.proxy ? formatProxyEndpoint(meta.proxy) : proxyLabel}>{proxyLabel}</span>
                                <span className="desk-meta-muted">
                                  {meta.timezone ? t("时区：{tz}", { tz: meta.timezone }) : t("时区：跟随全局")}
                                </span>
                                <span className="desk-meta-muted">
                                  {meta.lang ? t("语言：{lang}", { lang: meta.lang }) : t("语言：跟随默认")}
                                </span>
                              </div>
                              {presetMissing ? (
                                <div className="badline desk-row-note">{t("引用的代理预设已删除，下次启动将拒绝；请更换预设或改为直连。")}</div>
                              ) : presetNeedsCreds ? (
                                <div className="badline desk-row-note">{t("引用的代理预设缺少认证凭据，请先在上方预设中填写凭据。")}</div>
                              ) : null}
                              {meta.kind === "ephemeral" ? (
                                <div className="note desk-row-note">{t("临时屏幕在任务或会话结束后自动清理；可转为长期屏幕保留登录态与文件。")}</div>
                              ) : busyReason ? (
                                <div className="note desk-row-note">
                                  {t("当前正在使用中（{reason}），空闲后可修改。", { reason: busyReason })}
                                </div>
                              ) : null}
                              {screenNotice && screenNotice.screenId === meta.id ? (
                                <div className={screenNotice.ok ? "okline desk-row-note" : "badline desk-row-note"} role={screenNotice.ok ? "status" : "alert"}>
                                  {screenNotice.text}
                                </div>
                              ) : null}
                            </div>

                            <div className="desk-item-acts">
                              {meta.kind === "primary" ? (
                                <span className="desk-readonly-tag">{t("默认")}</span>
                              ) : meta.kind === "ephemeral" ? (
                                <button
                                  type="button"
                                  className="hob-btn hob-btn-sm"
                                  disabled={showDisconnected || promoteCap === "unsupported" || screenBusy}
                                  title={promoteCap === "unsupported"
                                    ? t("当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。")
                                    : showDisconnected
                                      ? t("未连接云桌面，暂不可操作。")
                                      : undefined}
                                  onClick={() => {
                                    setScreenNotice(null);
                                    setPromoteTarget(meta);
                                  }}
                                >
                                  {t("转为长期")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="hob-btn hob-btn-sm"
                                  disabled={!isEditable || screenBusy}
                                  title={!isEditable
                                    ? (busyReason
                                      ? t("当前正在使用中（{reason}），空闲后可修改。", { reason: busyReason })
                                      : t("未连接云桌面，暂不可修改。"))
                                    : undefined}
                                  onClick={() => {
                                    if (isEditing) {
                                      setScreenDraft(null);
                                      setScreenError(null);
                                    } else {
                                      openScreenEditor(meta);
                                    }
                                  }}
                                >
                                  {isEditing ? t("收起") : t("修改")}
                                </button>
                              )}
                            </div>
                          </div>

                          {isEditing && screenDraft ? (
                            <div className="desk-editor desk-screen-editor" data-screen-editor={meta.id}>
                              {proxyCap !== "unsupported" ? (
                                <div className="desk-field">
                                  <div className="lbl">{t("出口代理")}</div>
                                  {meta.loginIsolation !== "isolated" ? (
                                    <div className="note">{t("该屏幕使用共享登录，仅独立登录屏幕可配置出口代理。")}</div>
                                  ) : (
                                    <>
                                      <Select
                                        value={screenDraft.proxyChoice}
                                        disabled={screenBusy}
                                        aria-label={t("屏幕出口代理")}
                                        options={proxyOptions}
                                        onChange={(next) => {
                                          setScreenError(null);
                                          setScreenDraft((cur) => cur ? { ...cur, proxyChoice: next } : null);
                                        }}
                                      />
                                      {canApplyPresetDefaults ? (
                                        <div className="desk-preset-apply">
                                          <button
                                            type="button"
                                            className="link"
                                            disabled={screenBusy}
                                            onClick={() => {
                                              if (!selectedPresetInDraft) return;
                                              setScreenError(null);
                                              setScreenDraft((cur) => cur ? {
                                                ...cur,
                                                timezone: selectedPresetInDraft.defaultTimezone ?? cur.timezone,
                                                lang: selectedPresetInDraft.defaultLang ?? cur.lang,
                                              } : null);
                                            }}
                                          >
                                            {t("套用预设默认时区与语言")}
                                          </button>
                                        </div>
                                      ) : null}
                                    </>
                                  )}
                                </div>
                              ) : null}

                              {localeCap !== "unsupported" ? (
                                <div className="desk-grid">
                                  <div className="desk-field">
                                    <div className="lbl">{t("时区")}</div>
                                    <OptionalTimezoneInput
                                      value={screenDraft.timezone}
                                      disabled={screenBusy}
                                      ariaLabel={t("屏幕时区")}
                                      placeholder={t("留空则沿用全局时区")}
                                      onChange={(next) => {
                                        setScreenError(null);
                                        setScreenDraft((cur) => cur ? { ...cur, timezone: next } : null);
                                      }}
                                    />
                                  </div>
                                  <div className="desk-field">
                                    <div className="lbl">{t("语言")}</div>
                                    <OptionalLangInput
                                      value={screenDraft.lang}
                                      disabled={screenBusy}
                                      ariaLabel={t("屏幕语言")}
                                      placeholder={t("留空则沿用默认语言")}
                                      onChange={(next) => {
                                        setScreenError(null);
                                        setScreenDraft((cur) => cur ? { ...cur, lang: next } : null);
                                      }}
                                    />
                                  </div>
                                </div>
                              ) : null}

                              <div className="note">
                                {running
                                  ? t("屏幕当前处于空闲运行态，保存后将自动重启使新环境生效（保留浏览器登录态）。")
                                  : t("屏幕当前未启动，保存后将在下次启动时生效。")}
                              </div>

                              {screenError ? <div className="badline" role="alert">{screenError}</div> : null}

                              <div className="sfoot">
                                <button
                                  type="button"
                                  className="hob-btn"
                                  disabled={screenBusy}
                                  onClick={() => { setScreenDraft(null); setScreenError(null); }}
                                >
                                  {t("取消")}
                                </button>
                                <span className="sp" />
                                <button
                                  type="button"
                                  className="hob-btn hob-btn-primary"
                                  disabled={screenBusy}
                                  onClick={() => void submitScreenUpdate(meta)}
                                >
                                  {screenBusy ? t("正在保存…") : t("保存")}
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </Disclosure>
          )}
        </div>
      </Group>
      {promoteTarget ? (
        <PromoteScreenDialog
          screen={promoteTarget}
          onClose={() => setPromoteTarget(null)}
          onPromoted={(updated) => {
            setPromoteTarget(null);
            setScreenNotice({ screenId: updated.id, ok: true, text: t("已转为长期屏幕") });
          }}
        />
      ) : null}
    </>
  );
}
