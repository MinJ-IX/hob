import { Select } from "./Select.tsx";
import { formatProxyEndpoint } from "./DesktopEnvSettings.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { PromoteScreenDialog } from "./PromoteScreenDialog.tsx";
import { useMenu } from "./use-menu.ts";
import { useModal } from "./use-modal.ts";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import RFB from "@novnc/novnc";
import { Icon, type IconName } from "../icons.tsx";
import { appUrl } from "../base-url.ts";
import { copyText } from "../clipboard.ts";
import { droppedFiles, isFileDrag } from "../dropped-files.ts";
import { desktopMockScene } from "../mock.ts";
import {
  MOCK,
  deleteDesktopScreenFile,
  desktopScreenFileDownloadUrl,
  getState,
  isLoginDesktopPending,
  loadDesktopScreenFiles,
  subscribeConnection,
  subscribeEvents,
  uploadDesktopScreenFile,
  useApp,
  type LoginDesktopFinishResult,
} from "../store.ts";
import { characterKeysym, compositionInput, isPasteShortcut, keyboardKeysym, textInputMethod } from "../desktop-input.ts";
import { deleteDesktopScreen, setDesktopScreenKeepRunning, startDesktopScreen, useDesktopScreens } from "../desktop-screens.ts";
import { desktopCatalogOf, desktopUserWhere } from "../panel-stack.ts";
import { DesktopMockScreen } from "./DesktopMockScreen.tsx";
import { DesktopAgentGlow } from "./DesktopAgentGlow.tsx";
import { desktopVncUrl } from "../desktop-vnc.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import type { DesktopScreenFileEntry, DesktopScreenFileList, DesktopScreenFileUploadResult } from "../api.ts";
import type { DesktopScreenMeta } from "../../../shared/types.ts";
import { t, tIn } from "../../../shared/i18n.ts";

type Control = { taken: boolean; mine: boolean };
/** 连接状态：连接中 / 已连上 / 断开或失败（可以重试） */
type Phase = "connecting" | "ready" | "lost";
type FileTab = "downloads" | "inbox";
type FileBanner =
  | { kind: "uploading"; done: number; total: number; name: string }
  | { kind: "done"; count: number; name: string; desktopPath: string; copyValue: string }
  | { kind: "error"; message: string; uploadedCount?: number; desktopPath?: string; copyValue?: string };

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const DRAG_IDLE_MS = 1500;
const BANNER_DISMISS_MS = 14_000;

function fileEntryIcon(entry: DesktopScreenFileEntry): IconName {
  if (entry.type === "dir") return "folder";
  const lower = entry.name.toLowerCase();
  if (/\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/.test(lower)) return "image";
  if (/\.(?:csv|tsv|xlsx?|ods)$/.test(lower)) return "table";
  if (/\.(?:js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|html?|css|py|sh|sql|xml)$/.test(lower)) return "code";
  if (/\.(?:pdf|docx?|md|txt|rtf|odt)$/.test(lower)) return "doc";
  return "file";
}

function clientId() {
  const key = "hob-desktop-client";
  const stored = sessionStorage.getItem(key);
  if (stored) return stored;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  sessionStorage.setItem(key, id);
  return id;
}

/** 右栏里的桌面小屏：只看，画质调低；断线后自动重连，越等越久。preview 连接不算在看，不阻止回收。 */
export function DesktopMini({ screen, preview = false }: { screen: string; preview?: boolean }) {
  const target = useRef<HTMLDivElement>(null);
  const [id] = useState(clientId);
  const [phase, setPhase] = useState<Phase>(MOCK ? "ready" : "connecting");
  const [attempt, setAttempt] = useState(0);
  const tries = useRef(0);
  const opened = useRef(false);

  useEffect(() => {
    if (MOCK) return;
    const client = new RFB(target.current!, desktopVncUrl(id, screen, preview));
    client.viewOnly = true;
    client.scaleViewport = true;
    client.resizeSession = false;
    client.qualityLevel = 3;
    client.compressionLevel = 9;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    client.addEventListener("connect", () => {
      if (!active) return;
      tries.current = 0;
      opened.current = true;
      setPhase("ready");
    });
    client.addEventListener("disconnect", () => {
      if (!active) return;
      const n = tries.current++;
      // 桌面还没起来时头几次连不上是正常的，不说成断开
      if (opened.current || n >= 4) setPhase("lost");
      timer = setTimeout(() => setAttempt((v) => v + 1), Math.min(1000 * 2 ** n, 15_000));
    });
    return () => {
      active = false;
      clearTimeout(timer);
      client.disconnect();
    };
  }, [id, screen, preview, attempt]);

  return (
    <>
      <div className="desktop-canvas" ref={target} />
      {MOCK ? <DesktopMockScreen /> : null}
      <DesktopAgentGlow screen={screen} taken={false} />
      {phase === "ready" ? null : <div className="now-msg">{phase === "connecting" ? t("正在连接云桌面…") : t("云桌面连接已断开，正在重连…")}</div>}
    </>
  );
}

/**
 * onDone：登录卡打开时传，仅在原屏、原待答卡且本人持有时把主按钮变成「完成」（等交还与浏览器同步成功后才答卡）；右上角关闭只是关掉，不算登完。
 * embedded：放进右栏展开里，不盖满整页。
 */
export function DesktopView({
  onClose,
  takeOver = false,
  initialScreen = "hob",
  onDone,
  loginApprovalId,
  usedBy,
  embedded = false,
}: {
  onClose: () => void;
  takeOver?: boolean;
  initialScreen?: string;
  onDone?: () => void | boolean | LoginDesktopFinishResult | Promise<void | boolean | LoginDesktopFinishResult>;
  loginApprovalId?: string;
  usedBy?: string;
  embedded?: boolean;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const mine = useRef(false);
  const composing = useRef(false);
  const committed = useRef("");
  const pressed = useRef(new Map<string, { keysym: number; code: string }>());
  const sentPressed = useRef(new Map<string, { keysym: number; code: string | null }>());
  const inputQueue = useRef(Promise.resolve());
  const keyGeneration = useRef(0);
  const clipboardSequence = useRef(0);
  /** 自己刚提交的文字：远端剪贴板会把它原样发回来，不再写进本机剪贴板 */
  const sentText = useRef("");
  const [clipboard, setClipboard] = useState("");
  const [id] = useState(clientId);
  const [control, setControl] = useState<Control>(MOCK && takeOver ? { taken: true, mine: true } : { taken: false, mine: false });
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [controlBusy, setControlBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [tip, setTip] = useState(false);
  const s = useApp();
  const assistants = s.assistants;
  const desktop = useDesktopScreens();
  const catalog = desktopCatalogOf(desktop);
  const [screen, setScreen] = useState(initialScreen);
  const [vanished, setVanished] = useState<{ kind: "ephemeral" | "named"; assistantId: string; name?: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DesktopScreenMeta | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<DesktopScreenMeta | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [keepBusy, setKeepBusy] = useState(false);
  const [keepError, setKeepError] = useState("");
  const moreMenu = useMenu("right");
  const moreOpen = Boolean(moreMenu.menu);
  const closeMoreMenu = moreMenu.close;
  const moreOpenRef = useRef(false);
  const closeMoreMenuRef = useRef(closeMoreMenu);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const downloadsTabRef = useRef<HTMLButtonElement>(null);
  const inboxTabRef = useRef<HTMLButtonElement>(null);
  moreOpenRef.current = moreOpen;
  closeMoreMenuRef.current = closeMoreMenu;
  const [filesOpen, setFilesOpen] = useState(false);
  const [fileTab, setFileTab] = useState<FileTab>("downloads");
  const [fileList, setFileList] = useState<DesktopScreenFileList | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [fileBanner, setFileBanner] = useState<FileBanner | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState<{ screenId: string; path: string } | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const currentScreen = useRef(screen);
  const viewActive = useRef(false);
  const mountedRef = useRef(true);
  const closedRef = useRef(false);
  const phaseRef = useRef<Phase>("connecting");
  const vanishedRef = useRef(false);
  const desktopConnectedRef = useRef(desktop.connected);
  const autoTaken = useRef(false);
  const sessionGen = useRef(0);
  const connDownGen = useRef(0);
  const controlReqGen = useRef(0);
  const ownedScreenRef = useRef<string | null>(null);
  const releasingScreensRef = useRef(new Set<string>());
  const controlBusyRef = useRef(false);
  const finishingRef = useRef<{ screen: string; interruptedByOther: boolean } | null>(null);
  desktopConnectedRef.current = desktop.connected;
  vanishedRef.current = Boolean(vanished);
  const lastKnownMeta = useRef<DesktopScreenMeta | null>(null);
  const handledVanishedScreen = useRef<string | null>(null);
  const deletingScreen = useRef<string | null>(null);
  const keepGen = useRef(0);
  const filesOpenRef = useRef(false);
  const dragDepth = useRef(0);
  const dragIdle = useRef(0);
  const filesGen = useRef(0);
  const filesAbort = useRef<AbortController | null>(null);
  const uploadGen = useRef(0);
  const uploadingRef = useRef(false);
  const bannerTimer = useRef(0);
  const copiedTimer = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  currentScreen.current = screen;
  filesOpenRef.current = filesOpen;
  const currentMeta = catalog.find((item) => item.id === screen);
  const liveScreen = desktop.screens.find((item) => item.id === screen);
  const hasScreenFiles = Boolean(desktop.capabilities?.includes("screen-files"));
  const hasScreenDelete = desktop.connected === false || desktop.capabilities === undefined || desktop.capabilities.includes("screen-delete");
  const hasKeepRunningCap = Boolean(desktop.capabilities?.includes("screen-keep-running"));
  const hasPromoteCap = Boolean(desktop.capabilities?.includes("screen-promote"));
  const filesEnabled = hasScreenFiles && desktop.connected !== false && !vanished && Boolean(currentMeta);
  const isEphemeralActive = Boolean(currentMeta && currentMeta.kind === "ephemeral" && !vanished);
  const canPromoteScreen = isEphemeralActive && desktop.connected !== false && hasPromoteCap;
  const canKeepRunning = Boolean(
    hasKeepRunningCap
    && desktop.connected !== false
    && !vanished
    && currentMeta
    && currentMeta.kind !== "ephemeral",
  );
  const isKeepRunning = Boolean(canKeepRunning && (liveScreen?.keepRunning ?? currentMeta?.keepRunning));
  const canDeleteScreen = Boolean(currentMeta && currentMeta.kind !== "primary" && !vanished && hasScreenDelete);
  const hasMoreActions = canKeepRunning || isEphemeralActive || canDeleteScreen;
  // 触摸屏在接管时提示一次手势；鼠标操作不需要
  const [touch] = useState(() => window.matchMedia("(hover: none)").matches);

  const clearDrag = useCallback(() => {
    dragDepth.current = 0;
    clearTimeout(dragIdle.current);
    setDragOver(false);
  }, []);

  const wakeDrag = useCallback(() => {
    setDragOver(true);
    clearTimeout(dragIdle.current);
    dragIdle.current = window.setTimeout(() => {
      dragDepth.current = 0;
      setDragOver(false);
    }, DRAG_IDLE_MS);
  }, []);

  const refreshFiles = useCallback(async (targetScreen = currentScreen.current) => {
    if (!targetScreen) return;
    filesAbort.current?.abort();
    const controller = new AbortController();
    filesAbort.current = controller;
    const seq = ++filesGen.current;
    setFilesLoading(true);
    setFilesError("");
    try {
      const next = await loadDesktopScreenFiles(targetScreen, { signal: controller.signal });
      if (seq !== filesGen.current || controller.signal.aborted || currentScreen.current !== targetScreen) return;
      setFileList(next);
      setConfirmDeleteFile((cur) =>
        cur && cur.screenId === targetScreen && next.entries.some((item) => item.path === cur.path) ? cur : null,
      );
    } catch (err) {
      if (seq !== filesGen.current || controller.signal.aborted || currentScreen.current !== targetScreen) return;
      setFilesError(t("无法读取文件列表：{error}", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      if (seq === filesGen.current) setFilesLoading(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      filesGen.current += 1;
      uploadGen.current += 1;
      filesAbort.current?.abort();
      clearTimeout(dragIdle.current);
      clearTimeout(bannerTimer.current);
      clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    if (filesEnabled) return;
    filesGen.current += 1;
    uploadGen.current += 1;
    filesAbort.current?.abort();
    clearTimeout(bannerTimer.current);
    clearDrag();
    uploadingRef.current = false;
    setUploading(false);
    setFilesOpen(false);
    setFilesLoading(false);
    setFilesError("");
    setFileBanner(null);
    setConfirmDeleteFile(null);
    setDeletingPath(null);
  }, [filesEnabled, clearDrag]);

  useEffect(() => {
    if (handledVanishedScreen.current !== screen) {
      handledVanishedScreen.current = null;
    }
    closeMoreMenu();
    setConfirmDelete(null);
    setPromoteTarget(null);
    setDeleteError("");
    keepGen.current += 1;
    setKeepBusy(false);
    setKeepError("");
    filesGen.current += 1;
    uploadGen.current += 1;
    filesAbort.current?.abort();
    clearTimeout(bannerTimer.current);
    clearDrag();
    uploadingRef.current = false;
    setUploading(false);
    setFileList(null);
    setFilesError("");
    setFileBanner(null);
    setConfirmDeleteFile(null);
    setDeletingPath(null);
    setCopiedPath(null);
  }, [screen, clearDrag]);

  useEffect(() => {
    if (!canKeepRunning) {
      keepGen.current += 1;
      setKeepBusy(false);
      setKeepError("");
    }
  }, [canKeepRunning]);

  useEffect(() => {
    if (!hasMoreActions) {
      closeMoreMenu();
    }
  }, [hasMoreActions]);

  // 挂载期即注册捕获阶段 Escape：早于 useMenu 打开时才绑定的 window 监听器，确保按 Escape 关闭菜单后焦点稳妥回到「更多」按钮
  useEffect(() => {
    const onMoreEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !moreOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      moreBtnRef.current?.focus({ preventScroll: true });
      closeMoreMenuRef.current();
      window.requestAnimationFrame(() => {
        if (!moreOpenRef.current && document.activeElement === document.body) {
          moreBtnRef.current?.focus({ preventScroll: true });
        }
      });
    };
    window.addEventListener("keydown", onMoreEscape, true);
    return () => window.removeEventListener("keydown", onMoreEscape, true);
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    const frame = window.requestAnimationFrame(() => {
      moreMenu.box.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)')
        ?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [moreOpen, moreMenu.box]);

  useEffect(() => {
    if (!filesOpen) {
      setConfirmDeleteFile(null);
      return;
    }
    if (!filesEnabled) return;
    void refreshFiles(screen);
  }, [filesOpen, filesEnabled, screen, refreshFiles]);

  useEffect(() => {
    if (currentMeta) {
      lastKnownMeta.current = currentMeta;
      handledVanishedScreen.current = null;
      setVanished((cur) => (cur ? null : cur));
      return;
    }
    if (
      handledVanishedScreen.current !== screen &&
      desktop.catalog &&
      desktop.catalog.length > 0 &&
      lastKnownMeta.current?.id === screen &&
      lastKnownMeta.current.kind !== "primary" &&
      deletingScreen.current !== screen
    ) {
      handledVanishedScreen.current = screen;
      closeMoreMenuRef.current();
      keepGen.current += 1;
      setKeepBusy(false);
      setKeepError("");
      setConfirmDelete(null);
      setPromoteTarget(null);
      setDeleteError("");
      setVanished({
        kind: lastKnownMeta.current.kind,
        assistantId: lastKnownMeta.current.assistantId,
        name: lastKnownMeta.current.name,
      });
      setControl({ taken: false, mine: false });
      mine.current = false;
      rfb.current?.disconnect();
      rfb.current = null;
    }
  }, [currentMeta, desktop.catalog, screen]);

  useEffect(() => {
    if (!control.mine || !touch) return;
    setTip(true);
    const timer = setTimeout(() => setTip(false), 6000);
    return () => clearTimeout(timer);
  }, [control.mine, touch]);

  useEffect(() => {
    if (!control.mine) releaseKeys();
    mine.current = control.mine;
    if (rfb.current) rfb.current.viewOnly = !control.mine;
    if (!control.mine) {
      clipboardSequence.current++;
      setClipboard("");
      input.current?.blur();
    }
  }, [control.mine]);

  useEffect(() => {
    const onVisibility = () => { if (document.hidden) releaseKeys(); };
    window.addEventListener("blur", releaseKeys);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", releaseKeys);
      document.removeEventListener("visibilitychange", onVisibility);
      releaseKeys();
    };
  }, []);

  useEffect(() => {
    if (!clipboard) return;
    const timer = setTimeout(() => setClipboard(""), 8000);
    return () => clearTimeout(timer);
  }, [clipboard]);

  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const beforeInput = (event: InputEvent) => {
      if (!mine.current || composing.current || event.isComposing) return;
      const key = event.inputType === "deleteContentBackward" ? [0xff08, "Backspace"] as const
        : event.inputType === "insertLineBreak" || event.inputType === "insertParagraph" ? [0xff0d, "Enter"] as const : null;
      if (!key) return;
      event.preventDefault();
      sendKey(key[0], key[1], true);
      sendKey(key[0], key[1], false);
    };
    element.addEventListener("beforeinput", beforeInput);
    return () => element.removeEventListener("beforeinput", beforeInput);
  }, [control.mine]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updatePhase = (next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  };

  const handleClose = () => {
    closedRef.current = true;
    onClose();
  };

  async function refreshControlState(targetScreen: string, expectedGen: number): Promise<Control | null> {
    const res = await fetch(appUrl(`api/desktop/control?client=${encodeURIComponent(id)}&screen=${encodeURIComponent(targetScreen)}`));
    if (!res.ok) throw new Error(t("无法读取接管状态。"));
    const next = (await res.json()) as Control;
    if (finishingRef.current?.screen === targetScreen && next.taken && !next.mine) {
      finishingRef.current.interruptedByOther = true;
    }
    if (mountedRef.current && viewActive.current && sessionGen.current === expectedGen && currentScreen.current === targetScreen) {
      mine.current = next.mine;
      ownedScreenRef.current = next.mine ? targetScreen : (ownedScreenRef.current === targetScreen ? null : ownedScreenRef.current);
      setControl(next);
      return next;
    }
    return null;
  }

  useEffect(() => {
    if (vanished) return;
    let active = true;
    viewActive.current = true;
    const gen = ++sessionGen.current;
    let client: RFB | undefined;
    updatePhase("connecting");
    setError("");
    setControl({ taken: false, mine: false });
    mine.current = false;
    if (MOCK) {
      if (desktopMockScene() === "failed") {
        updatePhase("lost");
        setError(t("无法连接云桌面，请确认云桌面已部署并启动。"));
      } else {
        updatePhase("ready");
        if (takeOver && !autoTaken.current && screen === initialScreen) {
          autoTaken.current = true;
          mine.current = true;
          setControl({ taken: true, mine: true });
        }
      }
      return () => {
        active = false;
        viewActive.current = false;
        sessionGen.current += 1;
        mine.current = false;
      };
    }
    const release = () => fetch(appUrl("api/desktop/control"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: id, screen, action: "release" }) }).catch(() => undefined);
    const refresh = () => refreshControlState(screen, gen);
    const unsubEvents = subscribeEvents((value) => {
      if (value.type === "desktop-control" && value.screen === screen) {
        void refresh().catch((e: Error) => { if (active) setError(e.message); });
      }
    });
    const unsubConn = subscribeConnection((status) => {
      if (status === "down") {
        connDownGen.current += 1;
      } else if (status === "reconnect" && active) {
        void refresh().catch((e: Error) => { if (active) setError(e.message); });
      }
    });
    void (async () => {
      try {
        await startDesktopScreen(screen);
        if (!active) return;
        client = new RFB(target.current!, desktopVncUrl(id, screen));
        rfb.current = client;
        client.viewOnly = true;
        client.scaleViewport = true;
        client.resizeSession = false;
        client.addEventListener("connect", () => {
          if (!active) return;
          updatePhase("ready");
          setError("");
          void refresh().then(async (next) => {
            if (!active || !next) return;
            if (takeOver && !autoTaken.current && screen === initialScreen) {
              autoTaken.current = true;
              if (!next.taken) {
                await send("take", screen, gen);
              }
            }
          }).catch((e: Error) => { if (active) setError(e.message); });
        });
        client.addEventListener("disconnect", () => {
          if (!active) return;
          updatePhase("lost");
          setError(getState().desktop?.managed ? t("云桌面连接已断开，请点击「重试」重新连接。") : t("云桌面连接已断开，请重试；仍无法连接时请确认云桌面已启动。"));
        });
        client.addEventListener("clipboard", (event: Event) => {
          if (!mine.current) return;
          const text = (event as CustomEvent<{ text: string }>).detail.text;
          if (text === sentText.current) return;
          const sequence = ++clipboardSequence.current;
          setClipboard("");
          void navigator.clipboard?.writeText(text).then(() => {
            if (clipboardSequence.current === sequence) setClipboard("");
          }).catch(() => {
            if (mine.current && clipboardSequence.current === sequence) setClipboard(text);
          });
          if (!navigator.clipboard) setClipboard(text);
        });
      } catch (error) {
        if (active) { updatePhase("lost"); setError(error instanceof Error ? error.message : String(error)); }
      }
    })();
    return () => {
      active = false;
      viewActive.current = false;
      sessionGen.current += 1;
      unsubEvents();
      unsubConn();
      const shouldRelease = (ownedScreenRef.current === screen || mine.current) && !releasingScreensRef.current.has(screen);
      if (ownedScreenRef.current === screen) ownedScreenRef.current = null;
      mine.current = false;
      if (shouldRelease) void release();
      if (rfb.current === client) rfb.current = null;
      client?.disconnect();
    };
  }, [id, screen, attempt, takeOver, vanished, initialScreen]);

  async function send(action: "take" | "release", targetScreen = screen, expectedGen = sessionGen.current): Promise<Control> {
    if (action === "release") releasingScreensRef.current.add(targetScreen);
    try {
      const res = await fetch(appUrl("api/desktop/control"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client: id, screen: targetScreen, action }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<Control> & { error?: string };
      if (!res.ok) throw new Error(data.error ?? t("操作失败。"));
      const next: Control = { taken: Boolean(data.taken), mine: Boolean(data.mine) };
      if (action === "release" && !next.mine && ownedScreenRef.current === targetScreen) {
        ownedScreenRef.current = null;
      }
      if (mountedRef.current && viewActive.current && sessionGen.current === expectedGen && currentScreen.current === targetScreen) {
        mine.current = next.mine;
        ownedScreenRef.current = next.mine ? targetScreen : (ownedScreenRef.current === targetScreen ? null : ownedScreenRef.current);
        setControl(next);
      } else if (action === "take" && next.mine) {
        void fetch(appUrl("api/desktop/control"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: id, screen: targetScreen, action: "release" }) }).catch(() => undefined);
      }
      return next;
    } finally {
      if (action === "release") releasingScreensRef.current.delete(targetScreen);
    }
  }

  function validateLoginFinishState(
    targetScreen: string,
    startGen: number,
    startConnDown: number,
  ): { ok: true } | { ok: false; reason: "silent" | "other" | "disconnected" } {
    if (!mountedRef.current || closedRef.current) return { ok: false, reason: "silent" };
    if (sessionGen.current !== startGen || !viewActive.current) return { ok: false, reason: "silent" };
    if (currentScreen.current !== targetScreen || targetScreen !== initialScreen) return { ok: false, reason: "silent" };
    if (vanishedRef.current) return { ok: false, reason: "silent" };
    if (loginApprovalId && !isLoginDesktopPending(getState(), loginApprovalId, initialScreen)) return { ok: false, reason: "silent" };
    if (finishingRef.current?.interruptedByOther) return { ok: false, reason: "other" };
    if (phaseRef.current !== "ready") return { ok: false, reason: "disconnected" };
    if (!MOCK && (connDownGen.current !== startConnDown || desktopConnectedRef.current === false || getState().offline !== null)) {
      return { ok: false, reason: "disconnected" };
    }
    return { ok: true };
  }

  async function finishLogin() {
    if (!onDone || controlBusyRef.current) return;
    if (!mountedRef.current || closedRef.current || vanishedRef.current) return;
    if (currentScreen.current !== initialScreen || screen !== initialScreen) return;
    if (!mine.current || !control.mine || phaseRef.current !== "ready") return;
    if (loginApprovalId && !isLoginDesktopPending(getState(), loginApprovalId, initialScreen)) return;

    const targetScreen = initialScreen;
    const startGen = sessionGen.current;
    const startConnDown = connDownGen.current;
    const reqGen = ++controlReqGen.current;
    controlBusyRef.current = true;
    finishingRef.current = { screen: targetScreen, interruptedByOther: false };
    setControlBusy(true);
    setFinishing(true);
    setError("");

    try {
      if (MOCK) {
        const valid = validateLoginFinishState(targetScreen, startGen, startConnDown);
        if (!valid.ok) return;
        mine.current = false;
        setControl({ taken: false, mine: false });
        const result = await onDone();
        if (result && typeof result === "object" && !result.ok && result.error && mountedRef.current && sessionGen.current === startGen) {
          setError(result.error);
        }
        return;
      }

      const data = await send("release", targetScreen, startGen);
      if (data.taken && !data.mine) {
        if (mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
          setError(t("其他人正在接管云桌面，未完成交还。"));
        }
        return;
      }
      if (data.mine) {
        if (mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
          setError(t("交还云桌面失败，请重试。"));
        }
        return;
      }
      const valid = validateLoginFinishState(targetScreen, startGen, startConnDown);
      if (!valid.ok) {
        if (mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
          if (valid.reason === "other") setError(t("其他人正在接管云桌面，未完成交还。"));
          else if (valid.reason === "disconnected" && phaseRef.current === "ready") {
            setError(t("云桌面连接已断开，未完成交还，请确认后重试。"));
          }
        }
        return;
      }

      const result = await onDone();
      if (result && typeof result === "object" && !result.ok && result.error && mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
        setError(result.error);
      }
    } catch (e) {
      if (mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
        setError(e instanceof Error ? e.message : String(e));
        void refreshControlState(targetScreen, startGen).catch(() => undefined);
      }
    } finally {
      if (controlReqGen.current === reqGen) {
        controlBusyRef.current = false;
        finishingRef.current = null;
        if (mountedRef.current) {
          setControlBusy(false);
          setFinishing(false);
        }
      }
    }
  }

  async function toggle() {
    if (controlBusyRef.current) return;
    if (MOCK) {
      const nextMine = !control.mine;
      mine.current = nextMine;
      setControl(nextMine ? { taken: true, mine: true } : { taken: false, mine: false });
      return;
    }
    const targetScreen = currentScreen.current;
    const startGen = sessionGen.current;
    const reqGen = ++controlReqGen.current;
    controlBusyRef.current = true;
    setControlBusy(true);
    setError("");
    try {
      await send(control.mine ? "release" : "take", targetScreen, startGen);
    } catch (e) {
      if (mountedRef.current && sessionGen.current === startGen && currentScreen.current === targetScreen) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (controlReqGen.current === reqGen) {
        controlBusyRef.current = false;
        if (mountedRef.current) setControlBusy(false);
      }
    }
  }

  function releaseKeys() {
    keyGeneration.current++;
    for (const { keysym, code } of sentPressed.current.values()) rfb.current?.sendKey(keysym, code, false);
    sentPressed.current.clear();
    pressed.current.clear();
  }

  function enqueueInput(action: () => void | Promise<void>) {
    const client = rfb.current;
    const targetScreen = currentScreen.current;
    inputQueue.current = inputQueue.current.then(async () => {
      if (mine.current && rfb.current === client && currentScreen.current === targetScreen) await action();
    }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }

  function sendKey(keysym: number, code: string | null, down: boolean) {
    const generation = keyGeneration.current;
    enqueueInput(() => {
      if (generation !== keyGeneration.current) return;
      rfb.current?.sendKey(keysym, code, down);
      const key = code ?? String(keysym);
      if (down) sentPressed.current.set(key, { keysym, code });
      else sentPressed.current.delete(key);
    });
  }

  function pasteText(text: string) {
    if (!text || !rfb.current || !mine.current) return;
    sentText.current = text;
    for (const { keysym, code } of pressed.current.values()) sendKey(keysym, code, false);
    pressed.current.clear();
    const targetScreen = currentScreen.current;
    enqueueInput(async () => {
      const res = await fetch(appUrl("api/desktop/paste"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client: id, screen: targetScreen, text }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? t("云桌面粘贴失败。"));
      }
    });
  }

  function sendText(text: string) {
    if (!text || !mine.current) return;
    if (/[^\x20-\x7e]/.test(text) || textInputMethod(text) === "paste") return pasteText(text);
    for (const character of text) {
      const keysym = characterKeysym(character);
      sendKey(keysym, null, true);
      sendKey(keysym, null, false);
    }
  }

  function keyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!mine.current || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    committed.current = "";
    if (MAC && event.metaKey && ["KeyW", "KeyT", "KeyN", "KeyQ"].includes(event.code)) { releaseKeys(); return; }
    if (isPasteShortcut(event.nativeEvent)) return;
    const isText = Array.from(event.key).length === 1;
    if (isText && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    const keysym = keyboardKeysym(event.nativeEvent, MAC);
    if (keysym === null) return;
    event.preventDefault();
    const code = event.code || event.key;
    if (MAC && event.metaKey && event.key !== "Meta" && event.key !== "Shift" && event.key !== "Control" && event.key !== "Alt") {
      if (!event.repeat) {
        sendKey(keysym, code, true);
        sendKey(keysym, code, false);
      }
      return;
    }
    pressed.current.set(code, { keysym, code });
    sendKey(keysym, code, true);
  }

  function keyUp(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const code = event.code || event.key;
    const key = pressed.current.get(code);
    if (!key) return;
    event.preventDefault();
    sendKey(key.keysym, key.code, false);
    pressed.current.delete(code);
  }

  const takenByOther = control.taken && !control.mine;
  const onOriginalScreen = screen === initialScreen;
  const loginCardPending = Boolean(onDone) && (loginApprovalId ? isLoginDesktopPending(s, loginApprovalId, initialScreen) : true);
  const isLoginFinish = onOriginalScreen && loginCardPending && (control.mine || finishing);
  const canToggle = !vanished && !controlBusy && (
    isLoginFinish
      ? phase === "ready" && control.mine && !takenByOther
      : (control.mine || (MOCK ? !takenByOther : phase === "ready" && !takenByOther))
  );

  const primaryFor = (assistantId?: string): string => {
    if (assistantId) {
      const fromProfiles = desktop.profiles[assistantId];
      if (fromProfiles) return fromProfiles;
      const fromCatalog = catalog.find((item) => item.assistantId === assistantId && item.kind === "primary")?.id;
      if (fromCatalog) return fromCatalog;
    }
    return catalog.find((item) => item.kind === "primary")?.id ?? Object.values(desktop.profiles)[0] ?? "hob";
  };

  const selectScreen = (next: string) => {
    if (next === screen) return;
    currentScreen.current = next;
    controlReqGen.current += 1;
    controlBusyRef.current = false;
    finishingRef.current = null;
    setControlBusy(false);
    setFinishing(false);
    closeMoreMenu();
    handledVanishedScreen.current = null;
    keepGen.current += 1;
    setKeepBusy(false);
    setKeepError("");
    setVanished(null);
    setConfirmDelete(null);
    setDeleteError("");
    setConfirmDeleteFile(null);
    setFilesError("");
    setFileBanner(null);
    setScreen(next);
  };

  async function toggleKeepRunning() {
    if (!canKeepRunning || !currentMeta || keepBusy || deleting) return;
    const targetScreen = currentScreen.current;
    if (currentMeta.id !== targetScreen || currentMeta.kind === "ephemeral") return;
    const nextValue = !isKeepRunning;
    const seq = ++keepGen.current;
    setKeepBusy(true);
    setKeepError("");
    try {
      await setDesktopScreenKeepRunning(targetScreen, nextValue);
      if (seq !== keepGen.current || currentScreen.current !== targetScreen) return;
    } catch (err) {
      if (seq !== keepGen.current || currentScreen.current !== targetScreen) return;
      setKeepError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === keepGen.current && currentScreen.current === targetScreen) {
        setKeepBusy(false);
      }
    }
  }

  const onMoreBtnKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!hasMoreActions || deleting) return;
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !moreOpen) {
      event.preventDefault();
      moreMenu.toggle(screen, event.currentTarget);
    }
  };

  const onMoreMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      moreBtnRef.current?.focus({ preventScroll: true });
      moreMenu.close();
      return;
    }
    if (event.key === "Tab") {
      moreMenu.close();
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)'),
    );
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(current + 1) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(current - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    }
  };

  const onFileTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: FileTab) => {
    let next: FileTab | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      next = current === "downloads" ? "inbox" : "downloads";
    } else if (event.key === "Home") {
      next = "downloads";
    } else if (event.key === "End") {
      next = "inbox";
    }
    if (!next) return;
    event.preventDefault();
    setFileTab(next);
    setConfirmDeleteFile(null);
    (next === "downloads" ? downloadsTabRef : inboxTabRef).current?.focus({ preventScroll: true });
  };

  async function copyDesktopPath(desktopPath: string) {
    const ok = await copyText(desktopPath);
    if (ok) {
      setCopiedPath(desktopPath);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedPath((cur) => (cur === desktopPath ? null : cur)), 2000);
      return;
    }
    const msg = t("复制失败，请检查浏览器的剪贴板权限。");
    if (filesOpenRef.current) setFilesError(msg);
    else setFileBanner({ kind: "error", message: msg });
  }

  async function uploadFiles(files: File[], options?: { switchToInbox?: boolean }) {
    if (!filesEnabled) return;
    if (!files.length) {
      clearTimeout(bannerTimer.current);
      setFileBanner({ kind: "error", message: t("暂不支持直接拖入文件夹，请选择具体文件上传。") });
      return;
    }
    if (uploadingRef.current) return;
    const targetScreen = currentScreen.current;
    const gen = ++uploadGen.current;
    uploadingRef.current = true;
    setUploading(true);
    clearTimeout(bannerTimer.current);

    const succeeded: DesktopScreenFileUploadResult[] = [];
    const failed: Array<{ name: string; error: string }> = [];

    for (let i = 0; i < files.length; i++) {
      if (gen !== uploadGen.current || currentScreen.current !== targetScreen) return;
      const file = files[i]!;
      setFileBanner({ kind: "uploading", done: i + 1, total: files.length, name: file.name });
      try {
        const res = await uploadDesktopScreenFile(targetScreen, file, { dir: "inbox" });
        if (gen !== uploadGen.current || currentScreen.current !== targetScreen) return;
        succeeded.push(res);
      } catch (err) {
        if (gen !== uploadGen.current || currentScreen.current !== targetScreen) return;
        failed.push({ name: file.name, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (gen !== uploadGen.current || currentScreen.current !== targetScreen) return;
    uploadingRef.current = false;
    setUploading(false);

    if (succeeded.length > 0) {
      if (options?.switchToInbox) setFileTab("inbox");
      if (filesOpenRef.current || options?.switchToInbox) {
        void refreshFiles(targetScreen);
      }
    }

    if (failed.length === 0 && succeeded.length > 0) {
      const last = succeeded[succeeded.length - 1]!;
      const copyValue = succeeded.map((item) => item.desktopPath).join("\n");
      setFileBanner({
        kind: "done",
        count: succeeded.length,
        name: last.name,
        desktopPath: last.desktopPath,
        copyValue,
      });
      bannerTimer.current = window.setTimeout(() => {
        setFileBanner((cur) => (cur?.kind === "done" ? null : cur));
      }, BANNER_DISMISS_MS);
    } else if (succeeded.length > 0 && failed.length > 0) {
      const last = succeeded[succeeded.length - 1]!;
      const copyValue = succeeded.map((item) => item.desktopPath).join("\n");
      setFileBanner({
        kind: "error",
        message: t("已上传 {ok} 个，{failed} 个失败：{error}", {
          ok: succeeded.length,
          failed: failed.length,
          error: failed[0]!.error,
        }),
        uploadedCount: succeeded.length,
        desktopPath: last.desktopPath,
        copyValue,
      });
    } else if (failed.length > 0) {
      setFileBanner({
        kind: "error",
        message: t("上传失败：{error}", { error: failed[0]!.error }),
      });
    }
  }

  async function handleDeleteFile(entry: DesktopScreenFileEntry) {
    if (deletingPath) return;
    const targetScreen = currentScreen.current;
    if (!confirmDeleteFile || confirmDeleteFile.screenId !== targetScreen || confirmDeleteFile.path !== entry.path) return;
    setDeletingPath(entry.path);
    setFilesError("");
    try {
      await deleteDesktopScreenFile(targetScreen, entry.path);
      if (currentScreen.current !== targetScreen) return;
      setConfirmDeleteFile(null);
      setFileList((prev) => {
        if (!prev) return prev;
        const removedSize = entry.type === "file" ? entry.size : 0;
        return {
          ...prev,
          entries: prev.entries.filter((item) => item.path !== entry.path),
          totalBytes: Math.max(0, prev.totalBytes - removedSize),
        };
      });
      void refreshFiles(targetScreen);
    } catch (err) {
      if (currentScreen.current !== targetScreen) return;
      setFilesError(t("删除失败：{error}", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      if (currentScreen.current === targetScreen) setDeletingPath(null);
    }
  }

  const allEntries = fileList?.entries ?? [];
  const downloadEntries = allEntries.filter((entry) => entry.path.startsWith("downloads/") || entry.dir === "downloads" || entry.dir?.startsWith("downloads/"));
  const inboxEntries = allEntries.filter((entry) => entry.path.startsWith("inbox/") || entry.dir === "inbox" || entry.dir?.startsWith("inbox/"));
  const visibleEntries = fileTab === "downloads" ? downloadEntries : inboxEntries;

  const onDesktopDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!filesEnabled || !isFileDrag(event.dataTransfer)) return;
    event.stopPropagation();
    dragDepth.current += 1;
    wakeDrag();
  };

  const onDesktopDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!filesEnabled || !isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    wakeDrag();
  };

  const onDesktopDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!filesEnabled || !isFileDrag(event.dataTransfer)) return;
    event.stopPropagation();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) clearDrag();
  };

  const onDesktopDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!filesEnabled || !isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    clearDrag();
    const files = droppedFiles(event.dataTransfer);
    void uploadFiles(files);
  };

  async function confirmRemove(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirmDelete || confirmDelete.kind === "primary" || deleting) return;
    if (confirmDelete.id !== currentScreen.current || !currentMeta || currentMeta.id !== confirmDelete.id) {
      setConfirmDelete(null);
      setDeleteError("");
      return;
    }
    const targetId = confirmDelete.id;
    const fallback = primaryFor(confirmDelete.assistantId);
    setDeleting(true);
    setDeleteError("");
    deletingScreen.current = targetId;
    try {
      await deleteDesktopScreen(targetId, id);
      setConfirmDelete(null);
      handledVanishedScreen.current = null;
      setVanished(null);
      if (ownedScreenRef.current === targetId) ownedScreenRef.current = null;
      setControl({ taken: false, mine: false });
      mine.current = false;
      setScreen(fallback);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      deletingScreen.current = null;
      setDeleting(false);
    }
  }

  const activeUsers = desktop.users[screen] ?? [];
  const liveUsedBy = activeUsers.length > 0
    ? ((activeUsers[0]!.jobId && s.jobs[activeUsers[0]!.jobId]?.title) || desktopUserWhere(activeUsers[0]!, s.groups, s.assistants, s.gsel, s.assistantTopics))
    : (screen === initialScreen ? usedBy : undefined);

  const screenOptions = (() => {
    const list: { value: string; label: string; meta?: string }[] = [];
    const covered = new Set<string>();
    const byAssistant = new Map<string, DesktopScreenMeta[]>();
    for (const item of catalog) {
      const arr = byAssistant.get(item.assistantId) ?? [];
      arr.push(item);
      byAssistant.set(item.assistantId, arr);
    }
    const kindOrder: Record<DesktopScreenMeta["kind"], number> = { primary: 0, named: 1, ephemeral: 2 };
    const assistantOrder = [
      ...assistants,
      ...[...byAssistant.keys()]
        .filter((aid) => !assistants.some((a) => a.id === aid))
        .map((aid) => ({ id: aid, name: aid })),
    ];
    for (const assistant of assistantOrder) {
      const items = byAssistant.get(assistant.id);
      if (!items?.length) continue;
      const sorted = [...items].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind]);
      const singlePrimary = sorted.length === 1 && sorted[0]!.kind === "primary";
      for (const item of sorted) {
        covered.add(item.id);
        const live = desktop.screens.find((entry) => entry.id === item.id);
        const running = Boolean(live?.running);
        const keep = hasKeepRunningCap && item.kind !== "ephemeral" && Boolean(live?.keepRunning ?? item.keepRunning);
        const stateText = running
          ? (keep ? t("保持运行") : t("运行中"))
          : t("未启动");
        if (singlePrimary) {
          list.push({ value: item.id, label: `${assistant.name} · ${stateText}` });
        } else if (item.kind === "primary") {
          list.push({ value: item.id, label: `${assistant.name} · ${t("主屏")}`, meta: stateText });
        } else if (item.kind === "named") {
          const suffix = item.loginIsolation === "isolated" ? t("（独立）") : "";
          list.push({ value: item.id, label: `${assistant.name} · ${item.name || item.id}${suffix}`, meta: stateText });
        } else {
          const tag = item.name || (item.owner?.kind === "job" ? item.owner.title : undefined);
          const base = tag ? t("临时（{name}）", { name: tag }) : t("临时");
          const suffix = item.loginIsolation === "isolated" ? t("（独立）") : "";
          list.push({ value: item.id, label: `${assistant.name} · ${base}${suffix}`, meta: stateText });
        }
      }
    }
    if (screen && !covered.has(screen)) {
      const fallbackLabel = vanished?.kind === "ephemeral"
        ? (vanished.name ? t("临时（{name}）", { name: vanished.name }) : t("临时"))
        : (vanished?.name ?? screen);
      list.unshift({ value: screen, label: fallbackLabel });
    }
    return list;
  })();

  useModal({ ref: overlayRef, active: !embedded, onClose: handleClose });

  const view = (
    <div
      ref={overlayRef}
      className={`desktop-overlay${embedded ? " embedded" : ""}`}
      role={embedded ? "region" : "dialog"}
      aria-modal={embedded ? undefined : true}
      aria-label={t("云桌面")}
      data-desktop-drop-zone={filesEnabled ? "1" : undefined}
      onDragEnter={onDesktopDragEnter}
      onDragOver={onDesktopDragOver}
      onDragLeave={onDesktopDragLeave}
      onDrop={onDesktopDrop}
    >
      <div className="desktop-bar">
        <span className="desktop-title">{t("云桌面")}</span>
        <span className={`hob-tag${control.mine ? " live" : ""}`}>{control.mine ? t("你在操作") : t("只看")}</span>
        {currentMeta?.kind === "ephemeral" ? <span className="hob-tag desktop-screen-tag">{t("临时")}</span> : null}
        {currentMeta && currentMeta.kind !== "primary" && currentMeta.loginIsolation === "isolated" ? (
          <span className="hob-tag desktop-screen-tag desktop-iso-tag"><Icon name="lock" size={12} />{t("独立登录")}</span>
        ) : null}
        {isKeepRunning ? (
          <span className="hob-tag desktop-screen-tag desktop-keep-tag"><Icon name="pin" size={12} />{t("保持运行")}</span>
        ) : null}
        {takenByOther ? <span className="desktop-note">{t("其他人正在接管")}</span> : !control.mine && liveUsedBy && !vanished ? <span className="desktop-note">{t("正在被「{where}」使用，接管会打断那边", { where: liveUsedBy })}</span> : null}
        {control.mine && clipboard ? <span className="desktop-clipboard">{t("云桌面复制了文字")} <button className="hob-btn" onClick={() => {
          setError("");
          void copyText(clipboard).then((ok) => {
            if (ok) setClipboard("");
            else setError(t("复制失败，请检查浏览器的剪贴板权限。"));
          });
        }}>{t("复制到本机")}</button></span> : null}
        {phase === "ready" && error && !vanished ? <span className="desktop-note bad" role="alert">{error}</span> : null}
        <span className="sp" />
        <div className="desktop-bar-acts">
          <Select
            className="desktop-open"
            aria-label={t("屏幕")}
            value={screen}
            onChange={selectScreen}
            options={screenOptions}
            align="right"
            minPopupWidth={screenOptions.some((option) => Boolean(option.meta)) ? 320 : 0}
          />
          {filesEnabled ? (
            <button
              type="button"
              className={`hob-icon-btn desktop-bar-btn desktop-files-btn${filesOpen ? " on" : ""}`}
              aria-expanded={filesOpen}
              aria-pressed={filesOpen}
              aria-controls="desktop-files-drawer"
              title={t("桌面文件")}
              aria-label={t("桌面文件")}
              onClick={() => setFilesOpen((open) => !open)}
            >
              <Icon name="folder" size={16} />
            </button>
          ) : null}
          {hasMoreActions ? (
            <button
              ref={moreBtnRef}
              type="button"
              className={`hob-icon-btn desktop-bar-btn desktop-more-btn${moreOpen ? " on" : ""}`}
              disabled={deleting}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-controls={moreOpen ? "desktop-more-menu" : undefined}
              title={t("更多屏幕操作")}
              aria-label={t("更多屏幕操作")}
              onClick={(event) => moreMenu.toggle(screen, event.currentTarget)}
              onKeyDown={onMoreBtnKeyDown}
            >
              <Icon name="more" size={16} />
            </button>
          ) : null}
          {control.mine && touch ? <button type="button" className="hob-btn desktop-kbd-btn" onClick={() => input.current?.focus()}>{t("键盘")}</button> : null}
          <button
            type="button"
            className="hob-btn hob-btn-primary desktop-primary-btn"
            disabled={!canToggle}
            title={takenByOther ? t("其他人正在接管") : !control.mine && liveUsedBy ? t("接管会打断「{where}」的操作", { where: liveUsedBy }) : undefined}
            onClick={() => isLoginFinish ? void finishLogin() : void toggle()}
          >
            {isLoginFinish ? t("完成") : control.mine ? t("交还") : t("接管")}
          </button>
          <button type="button" className="hob-icon-btn desktop-bar-btn desktop-close-btn" title={t("关闭云桌面")} aria-label={t("关闭云桌面")} onClick={handleClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>
      <div className={`desktop-body${filesOpen && filesEnabled ? " files-open" : ""}`}>
        <div className="desktop-stage">
          <div className="desktop-frame">
            <div className="desktop-canvas" ref={target} onPointerDownCapture={(event) => {
              if (mine.current && !touch && input.current) {
                const bounds = event.currentTarget.getBoundingClientRect();
                input.current.style.left = `${Math.max(0, Math.min(bounds.width - 1, event.clientX - bounds.left))}px`;
                input.current.style.top = `${Math.max(0, Math.min(bounds.height - 1, event.clientY - bounds.top))}px`;
                input.current.focus({ preventScroll: true });
              }
            }} onFocus={() => {
              // noVNC 点击时会把焦点抢到它的画布上：画布唤不起输入法，按键也走它自己那套（⌘ 当 Alt）
              if (mine.current && !touch) input.current?.focus({ preventScroll: true });
            }} />
            {control.mine ? <textarea
              ref={input}
              className="desktop-input"
              aria-label={t("云桌面输入")}
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              onBlur={releaseKeys}
              onKeyDown={keyDown}
              onKeyUp={keyUp}
              onPaste={(event) => {
                event.preventDefault();
                pasteText(event.clipboardData.getData("text/plain"));
                event.currentTarget.value = "";
              }}
              onCompositionStart={() => { composing.current = true; committed.current = ""; }}
              onCompositionEnd={(event) => {
                composing.current = false;
                committed.current = event.data;
                if (event.data) pasteText(event.data);
                event.currentTarget.value = "";
              }}
              onInput={(event) => {
                const native = event.nativeEvent as InputEvent;
                if (composing.current || native.isComposing) return;
                if (native.inputType === "deleteContentBackward") {
                  sendKey(0xff08, "Backspace", true);
                  sendKey(0xff08, "Backspace", false);
                } else if (native.inputType === "insertLineBreak" || native.inputType === "insertParagraph") {
                  sendKey(0xff0d, "Enter", true);
                  sendKey(0xff0d, "Enter", false);
                } else if (native.inputType === "insertText" || native.inputType === "insertFromComposition") {
                  const text = native.data ?? event.currentTarget.value;
                  sendText(compositionInput(committed.current, text));
                }
                committed.current = "";
                event.currentTarget.value = "";
              }}
            /> : null}
            {MOCK && phase === "ready" && !vanished ? <DesktopMockScreen /> : null}
            <DesktopAgentGlow screen={screen} taken={control.taken} />
            {vanished ? (
              <div className="desktop-msg desktop-vanished" role="status">
                <Icon name="info" size={22} />
                <span>{vanished.kind === "ephemeral" ? t("该临时屏幕已随任务结束关闭") : t("该屏幕已被删除")}</span>
                <div className="desktop-msg-acts">
                  <button type="button" className="hob-btn hob-btn-primary" onClick={() => selectScreen(primaryFor(vanished.assistantId))}>{t("切回主屏")}</button>
                  <button type="button" className="hob-btn" onClick={handleClose}>{t("关闭")}</button>
                </div>
              </div>
            ) : phase === "ready" ? null : (
              <div className="desktop-msg">
                {phase === "connecting" ? (
                  <>
                    <Icon name="spin" size={20} className="spin" />
                    <span>{getState().desktop?.managed ? t("正在打开云桌面，未运行时需等待几秒…") : t("正在连接云桌面…")}</span>
                  </>
                ) : (
                  <>
                    <div className="badline" role="alert">{error}</div>
                    <button className="hob-btn" onClick={() => setAttempt((n) => n + 1)}>{t("重试")}</button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
        {filesOpen && filesEnabled ? (
          <aside id="desktop-files-drawer" className="desktop-files-drawer" aria-label={t("桌面文件")}>
            <div className="desktop-files-head">
              <strong>{t("桌面文件")}</strong>
              <span className="sp" />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const picked = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  if (picked.length) void uploadFiles(picked, { switchToInbox: true });
                }}
              />
              <div className="desktop-files-head-acts">
                <button
                  type="button"
                  className="hob-btn desktop-files-upload"
                  disabled={uploading}
                  title={t("上传文件")}
                  aria-label={t("上传文件")}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="upload" size={14} />
                  <span>{t("上传")}</span>
                </button>
                <button
                  type="button"
                  className="hob-icon-btn desktop-files-ic"
                  disabled={filesLoading}
                  title={t("刷新")}
                  aria-label={t("刷新文件列表")}
                  onClick={() => void refreshFiles(screen)}
                >
                  <Icon name="retry" size={15} className={filesLoading ? "spin" : undefined} />
                </button>
                <button
                  type="button"
                  className="hob-icon-btn desktop-files-ic"
                  title={t("收起文件抽屉")}
                  aria-label={t("收起文件抽屉")}
                  onClick={() => setFilesOpen(false)}
                >
                  <Icon name="panel" size={15} />
                </button>
              </div>
            </div>
            <div className="desktop-files-tabs">
              <div
                className="seg desktop-files-seg"
                role="tablist"
                aria-label={t("桌面文件")}
                style={{ "--seg-count": 2, "--seg-index": fileTab === "inbox" ? 1 : 0 } as CSSProperties}
              >
                <button
                  ref={downloadsTabRef}
                  type="button"
                  role="tab"
                  aria-selected={fileTab === "downloads"}
                  tabIndex={fileTab === "downloads" ? 0 : -1}
                  className={fileTab === "downloads" ? "on" : ""}
                  onClick={() => { setFileTab("downloads"); setConfirmDeleteFile(null); }}
                  onKeyDown={(event) => onFileTabKeyDown(event, "downloads")}
                >
                  <span>{tIn("desktop-files", "下载")}</span>
                  <small>{downloadEntries.length}</small>
                </button>
                <button
                  ref={inboxTabRef}
                  type="button"
                  role="tab"
                  aria-selected={fileTab === "inbox"}
                  tabIndex={fileTab === "inbox" ? 0 : -1}
                  className={fileTab === "inbox" ? "on" : ""}
                  onClick={() => { setFileTab("inbox"); setConfirmDeleteFile(null); }}
                  onKeyDown={(event) => onFileTabKeyDown(event, "inbox")}
                >
                  <span>{t("收件")}</span>
                  <small>{inboxEntries.length}</small>
                </button>
              </div>
            </div>
            {currentMeta?.kind === "ephemeral" ? (
              <div className="desktop-files-notice" role="note">
                <Icon name="info" size={14} />
                <span>{t("临时屏幕的文件会在任务结束后一并清理，需要保留的文件请先下载到本机。")}</span>
              </div>
            ) : null}
            {filesError ? (
              <div className="desktop-files-err" role="alert">
                <span>{filesError}</span>
                <button type="button" className="hob-btn hob-btn-sm" onClick={() => void refreshFiles(screen)}>{t("重试")}</button>
              </div>
            ) : null}
            <div className="desktop-files-list">
              {filesLoading && !fileList ? (
                <div className="desktop-files-empty">
                  <Icon name="spin" size={18} className="spin" />
                  <span>{t("正在读取文件列表…")}</span>
                </div>
              ) : visibleEntries.length === 0 ? (
                <div className="desktop-files-empty">
                  <Icon name={fileTab === "downloads" ? "dl" : "folder"} size={20} />
                  <strong>{fileTab === "downloads" ? t("暂无下载文件") : t("收件箱为空")}</strong>
                  <span>{fileTab === "downloads" ? t("云桌面浏览器下载的文件会显示在这里") : t("拖入本机文件或点击上方「上传」即可传到当前屏幕")}</span>
                </div>
              ) : (
                visibleEntries.map((entry) => {
                  const isConfirming = confirmDeleteFile?.screenId === screen && confirmDeleteFile.path === entry.path;
                  return (
                  <div className={`desktop-file-row${entry.incomplete ? " incomplete" : ""}${isConfirming ? " confirming" : ""}`} key={entry.path}>
                    <span className="desktop-file-ic">
                      <Icon name={fileEntryIcon(entry)} size={16} />
                    </span>
                    <div className="desktop-file-main">
                      <div className="desktop-file-name-row">
                        <span className="desktop-file-name" title={entry.desktopPath}>{entry.name}</span>
                        {entry.incomplete ? <span className="hob-tag desktop-file-badge">{t("下载中")}</span> : null}
                      </div>
                      <div className="desktop-file-meta">
                        {entry.type === "dir" ? t("文件夹") : fmtBytes(entry.size)}
                        {entry.modifiedAt ? ` · ${fmtWhen(entry.modifiedAt)}` : ""}
                      </div>
                    </div>
                    <div className="desktop-file-acts">
                      {isConfirming ? (
                        <>
                          <button
                            key="confirm-delete"
                            type="button"
                            className="hob-btn hob-btn-danger desktop-file-confirm"
                            disabled={deletingPath === entry.path}
                            onClick={() => void handleDeleteFile(entry)}
                          >
                            {deletingPath === entry.path ? t("删除中…") : tIn("desktop-files", "确认删除")}
                          </button>
                          <button
                            key="cancel-delete"
                            type="button"
                            className="hob-icon-btn desktop-file-act desktop-file-cancel"
                            disabled={deletingPath === entry.path}
                            title={t("取消")}
                            aria-label={t("取消删除")}
                            onClick={() => setConfirmDeleteFile(null)}
                          >
                            <Icon name="close" size={14} />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            key="copy-path"
                            type="button"
                            className={`hob-icon-btn desktop-file-act${copiedPath === entry.desktopPath ? " ok" : ""}`}
                            title={copiedPath === entry.desktopPath ? t("已复制桌面路径") : t("复制桌面路径")}
                            aria-label={copiedPath === entry.desktopPath ? t("已复制桌面路径") : t("复制桌面路径")}
                            onClick={() => void copyDesktopPath(entry.desktopPath)}
                          >
                            <Icon name={copiedPath === entry.desktopPath ? "check" : "copy"} size={14} />
                          </button>
                          {entry.type === "file" ? (
                            <a
                              key="download-file"
                              className="hob-icon-btn desktop-file-act"
                              href={desktopScreenFileDownloadUrl(screen, entry.path)}
                              download={entry.name}
                              title={t("下载到本机")}
                              aria-label={t("下载到本机")}
                            >
                              <Icon name="dl" size={14} />
                            </a>
                          ) : null}
                          <button
                            key="ask-delete"
                            type="button"
                            className="hob-icon-btn desktop-file-act danger"
                            title={t("删除文件")}
                            aria-label={t("删除文件")}
                            onClick={() => setConfirmDeleteFile({ screenId: screen, path: entry.path })}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  );
                })
              )}
            </div>
            <div className="desktop-files-foot">
              <span className="desktop-files-path mono" title={`${fileList?.root ?? `/data/files/${screen}`}/${fileTab}/`}>
                {`${fileList?.root ?? `/data/files/${screen}`}/${fileTab}/`}
              </span>
              {fileList ? (
                <span className="desktop-files-usage">
                  {fileList.truncated ? t("仅显示最近 {count} 项", { count: fileList.entries.length }) : t("共 {size}", { size: fmtBytes(fileList.totalBytes) })}
                </span>
              ) : (
                <span className="desktop-files-usage">{t("拖入本机文件可直接上传至 inbox/")}</span>
              )}
            </div>
          </aside>
        ) : null}
        {fileBanner && filesEnabled ? (
          <div className={`desktop-file-banner ${fileBanner.kind}`} role={fileBanner.kind === "error" ? "alert" : "status"}>
            <span className="desktop-file-banner-ic">
              <Icon
                name={fileBanner.kind === "uploading" ? "spin" : fileBanner.kind === "done" ? "check" : "alert"}
                size={15}
                className={fileBanner.kind === "uploading" ? "spin" : undefined}
              />
            </span>
            <div className="desktop-file-banner-main">
              <span className="desktop-file-banner-text">
                {fileBanner.kind === "uploading"
                  ? fileBanner.total > 1
                    ? t("正在上传（{done}/{total}）：{name}", { done: fileBanner.done, total: fileBanner.total, name: fileBanner.name })
                    : t("正在上传：{name}", { name: fileBanner.name })
                  : fileBanner.kind === "done"
                    ? fileBanner.count > 1
                      ? t("已上传 {count} 个文件", { count: fileBanner.count })
                      : t("已上传：{name}", { name: fileBanner.name })
                    : fileBanner.message}
              </span>
              {fileBanner.kind !== "uploading" && fileBanner.desktopPath ? (
                <span className="desktop-file-banner-path mono" title={fileBanner.desktopPath}>{fileBanner.desktopPath}</span>
              ) : null}
            </div>
            {fileBanner.kind !== "uploading" ? (
              <div className="desktop-file-banner-acts">
                {fileBanner.copyValue ? (
                  <button
                    type="button"
                    className="hob-btn hob-btn-sm"
                    onClick={() => void copyDesktopPath(fileBanner.copyValue!)}
                  >
                    <Icon name={copiedPath === fileBanner.copyValue ? "check" : "copy"} size={13} />
                    <span>{copiedPath === fileBanner.copyValue ? t("已复制") : t("复制桌面路径")}</span>
                  </button>
                ) : null}
                {!filesOpen && (fileBanner.kind === "done" || (fileBanner.uploadedCount ?? 0) > 0) ? (
                  <button
                    type="button"
                    className="hob-btn hob-btn-sm"
                    onClick={() => { setFileTab("inbox"); setFilesOpen(true); }}
                  >
                    {t("查看文件")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="hob-icon-btn desktop-file-banner-close"
                  title={t("关闭提示")}
                  aria-label={t("关闭提示")}
                  onClick={() => { clearTimeout(bannerTimer.current); setFileBanner(null); }}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {dragOver && filesEnabled ? (
          <div className="desktop-drop-mask" role="status">
            <div className="desktop-drop-card">
              <span className="desktop-drop-ic"><Icon name="upload" size={22} /></span>
              <div className="desktop-drop-title">{t("松开即可传到当前屏幕 inbox/")}</div>
              <div className="desktop-drop-sub mono">{t("文件将保存到 {path}", { path: `/data/files/${screen}/inbox/` })}</div>
            </div>
          </div>
        ) : null}
      </div>
      {tip ? <div className="desktop-tip">{t("双指缩放，单指拖动画面")}</div> : null}
      {moreMenu.menu && hasMoreActions && currentMeta ? createPortal(
        <div
          id="desktop-more-menu"
          className={`amenu desktop-more-menu${canKeepRunning || (isEphemeralActive && !hasPromoteCap) ? " has-keep" : ""}`}
          ref={moreMenu.box}
          role="menu"
          aria-label={t("更多屏幕操作")}
          onKeyDown={onMoreMenuKeyDown}
        >
          {currentMeta.kind !== "primary" && (currentMeta.proxy || currentMeta.timezone || currentMeta.lang) ? (
            <div className="desktop-more-env" data-desktop-more-env="1">
              {currentMeta.proxy ? (
                <div className="desktop-more-env-row" title={formatProxyEndpoint(currentMeta.proxy)}>
                  <span className="desktop-more-env-k">{t("代理")}</span>
                  <span className="desktop-more-env-v">
                    {currentMeta.proxy.presetName
                      ? `${currentMeta.proxy.presetName} (${formatProxyEndpoint(currentMeta.proxy)})`
                      : formatProxyEndpoint(currentMeta.proxy)}
                  </span>
                </div>
              ) : null}
              {currentMeta.timezone ? (
                <div className="desktop-more-env-row" title={currentMeta.timezone}>
                  <span className="desktop-more-env-k">{t("时区")}</span>
                  <span className="desktop-more-env-v mono">{currentMeta.timezone}</span>
                </div>
              ) : null}
              {currentMeta.lang ? (
                <div className="desktop-more-env-row" title={currentMeta.lang}>
                  <span className="desktop-more-env-k">{t("语言")}</span>
                  <span className="desktop-more-env-v mono">{currentMeta.lang}</span>
                </div>
              ) : null}
            </div>
          ) : null}
          {canKeepRunning ? (
            <>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isKeepRunning}
                className={`desktop-keep-item${isKeepRunning ? " on" : ""}`}
                disabled={keepBusy || deleting}
                onClick={() => void toggleKeepRunning()}
              >
                <Icon name="pin" size={14} />
                <span>{t("保持运行")}</span>
                {keepBusy ? (
                  <Icon name="spin" size={13} className="spin desktop-keep-spin" />
                ) : (
                  <span className={`desktop-keep-pill${isKeepRunning ? " on" : ""}`} aria-hidden="true">
                    {isKeepRunning ? tIn("desktop-keep", "已开启") : tIn("desktop-keep", "已关闭")}
                  </span>
                )}
              </button>
              <div className="amenu-note desktop-more-note">
                {isKeepRunning
                  ? t("已开启：离开桌面也不因空闲休眠，当前占用一个屏幕名额；关闭后恢复正常空闲回收，不立即停止进程。")
                  : t("开启后离开桌面也不因空闲休眠，会占用一个屏幕名额；关闭后恢复正常空闲回收，不立即停止进程。")}
              </div>
              {keepError ? <div className="desktop-more-err" role="alert">{keepError}</div> : null}
            </>
          ) : null}
          {isEphemeralActive && currentMeta ? (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={deleting || !canPromoteScreen}
                title={!hasPromoteCap
                  ? t("当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。")
                  : desktop.connected === false
                    ? t("云桌面当前未连接，请稍后重试。")
                    : undefined}
                onClick={() => {
                  const target = currentMeta;
                  moreMenu.close();
                  setPromoteTarget(target);
                }}
              >
                <Icon name="pin" size={14} />
                <span>{t("转为长期屏幕")}</span>
              </button>
              {!hasPromoteCap ? (
                <div className="amenu-note desktop-more-note">
                  {t("当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。")}
                </div>
              ) : null}
            </>
          ) : null}
          {(canKeepRunning || isEphemeralActive) && canDeleteScreen ? <div className="amenu-sep" role="separator" /> : null}
          {canDeleteScreen ? (
            <button
              type="button"
              role="menuitem"
              className="danger"
              disabled={deleting}
              onClick={() => {
                const target = currentMeta;
                moreMenu.close();
                setDeleteError("");
                setConfirmDelete(target);
              }}
            >
              <Icon name="trash" size={14} />
              <span>{currentMeta.kind === "named" ? t("删除屏幕") : t("关闭临时屏")}</span>
            </button>
          ) : null}
        </div>,
        document.body,
      ) : null}
      {promoteTarget && promoteTarget.kind === "ephemeral" && promoteTarget.id === screen ? (
        <PromoteScreenDialog
          screen={promoteTarget}
          onClose={() => setPromoteTarget(null)}
          onPromoted={() => setPromoteTarget(null)}
        />
      ) : null}
      {confirmDelete && confirmDelete.kind !== "primary" && confirmDelete.id === screen ? (
        <DialogShell
          className="desktop-delete-dialog"
          label={confirmDelete.kind === "named" ? t("删除屏幕") : t("关闭临时屏")}
          title={confirmDelete.kind === "named"
            ? t("删除屏幕「{name}」？", { name: confirmDelete.name || confirmDelete.id })
            : confirmDelete.name
              ? t("关闭临时屏幕「{name}」？", { name: confirmDelete.name })
              : t("关闭这个临时屏幕？")}
          onClose={() => { if (!deleting) { setConfirmDelete(null); setDeleteError(""); } }}
          onSubmit={(event) => void confirmRemove(event)}
          actions={
            <>
              <button type="button" className="hob-btn" disabled={deleting} onClick={() => { setConfirmDelete(null); setDeleteError(""); }}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-danger" disabled={deleting}>
                {deleting ? t("正在处理…") : confirmDelete.kind === "named" ? t("删除屏幕") : t("关闭临时屏")}
              </button>
            </>
          }
        >
          <div className="gcreate-note">
            {confirmDelete.kind === "named"
              ? hasScreenFiles
                ? t("删除后将清除该屏幕保存的浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复。")
                : t("删除后将清除该屏幕保存的浏览器登录态与标签页，无法恢复。")
              : hasScreenFiles
                ? t("将立即停止并销毁该临时环境，同时清除该屏幕收件箱和下载目录中的所有文件，无法恢复。")
                : t("将立即停止并销毁该临时环境。")}
          </div>
          {deleteError ? <div className="gcreate-error" role="alert">{deleteError}</div> : null}
        </DialogShell>
      ) : null}
    </div>
  );
  return embedded ? view : createPortal(view, document.body);
}
