// 头像详情页（设置 → 外观 → 头像里点进来）：一屏只有系列名、全家福（这一套里的每个头像）和主按钮。
// 网格列的是头像，不是助手：有助手在用的排前面（主助手的第一），格下写用它的助手名；没人用的排后面，不写字。
// 有助手在用、这一套里还没有图的：占位格，画它火苗里的样子，淡一些；这些算缺图，底部可以一次生成。
// 过程藏在头像后面：正在生成的呼吸，失败的红点；点开是一个小面板：大图 128，下面一个按钮（重画 / 生成）。
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  BUILTIN_AVATAR_SERIES,
  avatarName,
  canGenerateAvatars,
  characterForFace,
  facesWithPictures,
  getAvatarSeries,
  type AvatarSeries,
  type PixelAvatarSeries,
} from "../../../shared/avatar-series.ts";
import { allFaces, faceById, type Face } from "../../../shared/faces.ts";
import { t } from "../../../shared/i18n.ts";
import { parseSprite } from "../../../shared/sprites.ts";
import { faceSprite } from "../../../shared/faces.ts";
import { appUrl } from "../base-url.ts";
import type { AssistantSummary, AvatarGenAttempt, AvatarGenCheck, AvatarGenRun, PixelAvatarResult } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { canUseOwnKeys } from "../account.ts";
import { closeSub, designAvatarSeries, patchAssistant, exportAvatarSeries, retryAvatarGen, saveSettings, setSection, useApp } from "../store.ts";
import { PageHead, SubBack } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";
import { useModal } from "./use-modal.ts";

/** 一个头像在这套系列里最新的那次生成（按开始时间取最新，别依赖传入顺序）。 */
export function latestRun(runs: AvatarGenRun[], seriesId: string, face: string): AvatarGenRun | undefined {
  return runs
    .filter((run) => run.seriesId === seriesId && run.face === face)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

/** 还没画好的头像：虚线圆里写名字的第一个字，代替头像。 */
export function PendingAvatar({ name, size, title }: { name: string; size: number; title?: string }) {
  return <span className="series-pending" style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }} title={title ?? name} aria-label={name}>{[...name][0]}</span>;
}

/** 缺图的头像：画它火苗里的样子，淡一些。 */
export function FlamePlaceholder({ face, sprite, size }: { face: string; sprite: string; size: number }) {
  const color = parseSprite(sprite)?.color ?? "slate";
  return (
    <span className="series-flame-placeholder">
      <Avatar series={getAvatarSeries("flame")} sprite={`${face}:${color}`} size={size} />
    </span>
  );
}

/** 全家福里的一格：一个头像。 */
interface SeriesFace {
  face: string;
  /** 用这个头像的助手名（几个用顿号连起来）；没人用就是空 */
  users: string;
  /** 用这个头像的助手 */
  assistants: { id: string; name: string; sprite: string }[];
  /** 用这个头像的助手里第一个的 sprite（取颜色、画火苗里的样子） */
  sprite: string;
  /** 这一套里已经有图 */
  drawn: boolean;
  running: boolean;
  /** 失败的那次生成：头像角上一个红点，点开说一句原因 */
  failed?: AvatarGenRun;
  /** 正在给这个头像选角（还没开始出图） */
  casting: boolean;
}

/** 生成失败的一句话原因：run 自己记了原因就用它，没有就用最后那次没过的检查。 */
export function failReason(run: AvatarGenRun): string {
  if (run.error) return run.error;
  const checks = run.attempts[run.attempts.length - 1]?.checks ?? [];
  return checks.filter((check) => !check.ok).map((check) => check.text).join("；") || t("生成失败");
}

/**
 * 全家福的每一格：先排在用的头像（主助手的第一，其余按左栏顺序），再排没人用的头像。
 * 在用的头像里，这一套没有图的算缺图（画火苗里的样子）。
 */
export function buildFaces(series: AvatarSeries, assistants: AssistantSummary[], runs: AvatarGenRun[], casting: Record<string, boolean> = {}): SeriesFace[] {
  const ordered = [...assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const byFace = new Map<string, AssistantSummary[]>();
  for (const assistant of ordered) {
    const face = parseSprite(assistant.sprite)?.face;
    if (!face) continue;
    byFace.set(face, [...(byFace.get(face) ?? []), assistant]);
  }
  const drawn = facesWithPictures(series);
  const out: SeriesFace[] = [];
  for (const [face, users] of byFace) {
    const run = latestRun(runs, series.id, face);
    out.push({
      face,
      users: users.map((assistant) => assistant.name).join(t("、")),
      assistants: users.map((assistant) => ({ id: assistant.id, name: assistant.name, sprite: assistant.sprite })),
      sprite: users[0]!.sprite,
      drawn: drawn.has(face),
      running: run?.status === "running" || Boolean(casting[face]),
      failed: run?.status === "failed" ? run : undefined,
      casting: Boolean(casting[face]),
    });
  }
  const used = new Set(byFace.keys());
  for (const face of allFaces()) {
    if (used.has(face.id)) continue;
    const run = latestRun(runs, series.id, face.id);
    // 没人用、这一套里也没有图的头像不属于这一套，不列（正在画、画失败的留着看结果）
    if (!series.supportsProps && !drawn.has(face.id) && run?.status !== "running" && run?.status !== "failed" && !casting[face.id]) continue;
    out.push({
      face: face.id,
      users: "",
      assistants: [],
      sprite: faceSpriteFor(face),
      drawn: drawn.has(face.id),
      running: run?.status === "running" || Boolean(casting[face.id]),
      failed: run?.status === "failed" ? run : undefined,
      casting: Boolean(casting[face.id]),
    });
  }
  return out;
}

/** 没人用的头像：拿它的预设默认色画火苗里的样子。 */
function faceSpriteFor(face: Face): string {
  return face.preset && face.flame && typeof face.flame === "string" ? `${face.id}` : `${face.id}:orange`;
}

/**
 * 点开一格后的小面板：大头像 128；有图的「重画」，缺图的「生成」；失败时说一句原因。桌面是浮层，手机是底部抽屉。
 * 有助手在用的格子，下面再摆这一套里有图的头像，点一个就把助手换过去（几个助手共用时先选是谁）。
 */
export function SeriesFaceSheet({ entry, series, choices, busy, canGenerate, onRedraw, onPick, onClose }: {
  entry: SeriesFace;
  series: AvatarSeries;
  /** 这一套里有图的头像 */
  choices: string[];
  busy: boolean;
  /** 这一套能生成、图像生成也开着 */
  canGenerate: boolean;
  onRedraw: () => void;
  onPick: (assistantId: string, face: string) => void;
  onClose: () => void;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragStartY = useRef<number | null>(null);
  const dragDeltaY = useRef(0);
  const dragActive = useRef(false);
  const dragFromHandle = useRef(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  useModal({ ref: sheetRef, active: true, onClose });
  const picture = characterForFace(series, entry.face);
  const [who, setWho] = useState(entry.assistants[0]?.id);
  const target = entry.assistants.find((assistant) => assistant.id === who) ?? entry.assistants[0];

  const onDragStart = (event: ReactPointerEvent<HTMLElement>, fromHandle: boolean) => {
    if (event.button > 0) return;
    if (!fromHandle) {
      const scroller = scrollRef.current;
      if (!scroller || scroller.scrollTop > 0) return;
      if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
    }
    dragStartY.current = event.clientY;
    dragDeltaY.current = 0;
    dragFromHandle.current = fromHandle;
    dragActive.current = fromHandle;
    if (fromHandle) {
      setDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
  };
  const onDragMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (dragStartY.current === null) return;
    const rawDy = event.clientY - dragStartY.current;
    if (!dragActive.current) {
      const scroller = scrollRef.current;
      if (!scroller || scroller.scrollTop > 0 || rawDy < -6) {
        dragStartY.current = null;
        return;
      }
      if (rawDy <= 6) return;
      dragActive.current = true;
      setDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    const dy = Math.max(0, rawDy);
    dragDeltaY.current = dy;
    setDragY(dy);
  };
  const onDragEnd = () => {
    if (dragStartY.current === null) return;
    const wasActive = dragActive.current;
    const dy = dragDeltaY.current;
    dragStartY.current = null;
    dragDeltaY.current = 0;
    dragActive.current = false;
    dragFromHandle.current = false;
    setDragging(false);
    setDragY(0);
    if (wasActive && dy >= 80) onClose();
  };

  return (
    <div ref={sheetRef} className="series-sheet" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={cardRef}
        className="series-sheet-card"
        role="dialog"
        aria-modal="true"
        aria-label={faceNameOf(entry.face)}
        style={dragY > 0 || dragging ? { transform: `translateY(${dragY}px)`, transition: dragging ? "none" : undefined } : undefined}
        onPointerDown={(event) => onDragStart(event, false)}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
      >
        <div className="series-sheet-head">
          <div
            className="series-sheet-grab"
            aria-hidden="true"
            onPointerDown={(event) => { event.stopPropagation(); onDragStart(event, true); }}
            onPointerMove={(event) => { event.stopPropagation(); onDragMove(event); }}
            onPointerUp={(event) => { event.stopPropagation(); onDragEnd(); }}
            onPointerCancel={(event) => { event.stopPropagation(); onDragEnd(); }}
          >
            <span />
          </div>
        </div>
        <button type="button" className="hob-icon-btn series-sheet-close" aria-label={t("关闭")} title={t("关闭")} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
        <div ref={scrollRef} className="series-sheet-body">
          <div className={`series-sheet-face${entry.running ? " running" : ""}`}>
            {picture ? <Avatar series={series} character={picture.id} sprite={entry.sprite} size={128} /> : <FlamePlaceholder face={entry.face} sprite={entry.sprite} size={128} />}
            {entry.failed ? <span className="series-dot" aria-hidden="true" /> : null}
          </div>
          {entry.failed ? <div className="series-sheet-reason">{failReason(entry.failed)}</div> : null}
          {canGenerate ? (
            entry.drawn ? (
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy || entry.running} onClick={onRedraw}>{t("重画")}</button>
            ) : (
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy || entry.running} onClick={onRedraw}>{t("生成")}</button>
            )
          ) : null}
          {target && choices.length ? (
            <div className="series-choices-wrap">
              {entry.assistants.length > 1 ? (
                <div className="seg" style={{ "--seg-count": entry.assistants.length, "--seg-index": entry.assistants.indexOf(target) } as CSSProperties}>
                  {entry.assistants.map((assistant) => (
                    <button key={assistant.id} type="button" className={assistant.id === target.id ? "on" : undefined} onClick={() => setWho(assistant.id)}>{assistant.name}</button>
                  ))}
                </div>
              ) : null}
              <div className="series-choices" role="group" aria-label={t("换一个头像")}>
                {choices.map((face) => {
                  const pic = characterForFace(series, face);
                  const choiceName = pic ? avatarName(pic) : faceNameOf(face);
                  return (
                    <button key={face} type="button" className={`series-cell${face === entry.face ? " on" : ""}`} aria-pressed={face === entry.face} aria-label={choiceName} title={choiceName} disabled={busy} onClick={() => onPick(target.id, face)}>
                      <span className="series-cell-face">
                        <Avatar series={series} sprite={faceSprite(face, parseSprite(target.sprite)?.color ?? "slate")} size={64} />
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function faceNameOf(face: string): string {
  return faceById(face)?.name ?? face;
}

export function SeriesDetail({ id }: { id: string }) {
  const s = useApp();
  /** 点开的那一格：头像 id */
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 正在给哪些头像选角（还没开始出图） */
  const [casting, setCasting] = useState<Record<string, boolean>>({});
  const menu = useMenu();
  useEffect(() => { setOpen(null); setError(null); setCasting({}); }, [id]);
  // 新流程：这个头像的 run 出来了就不再算「正在选角」
  useEffect(() => {
    setCasting((current) => {
      const next = { ...current };
      for (const face of Object.keys(current)) {
        if (s.avatarGen.runs.some((run) => run.seriesId === id && run.face === face)) delete next[face];
      }
      return next;
    });
  }, [s.avatarGen.runs, id]);

  // 地址里的 id 不在登记表里（被删了、插件卸载了）：如实说找不到，不用火苗冒充
  const registered = s.avatarGen.series.some((item) => item.id === id) || BUILTIN_AVATAR_SERIES.some((item) => item.id === id);
  const series = getAvatarSeries(id);
  if (!registered) {
    return (
      <>
        <SubBack label={t("外观")} />
        <PageHead title={id} desc={t("找不到这套头像：已被删除，或提供它的插件已卸载。")} />
      </>
    );
  }
  const active = s.settings.settings.general.avatarSeries;
  const faces = buildFaces(series, s.assistants, s.avatarGen.runs, casting);
  const assistantCount = faces.filter((entry) => entry.users).length;
  const missing = faces.filter((entry) => !entry.drawn && entry.users);
  // 这套系列能不能给缺图 / 要重画生成一张：像素或图片系列，而且带着给头像画图的输入（castDesign）
  const canGenerate = canGenerateAvatars(series);
  const imageOff = s.settings.settings.image.source === "off";
  // 导出、删除只对自己设计的系列有
  const canManage = series.origin?.source === "user";

  // regenerate：画过一次以后再画，模型写的标志物先重写一遍
  const draw = async (face: string, regenerate = false) => {
    // 给这个头像单独选角，再带着基准画一张（已经画过的重画也走这里）
    setCasting((current) => ({ ...current, [face]: true }));
    const message = (await designAvatarSeries.generate(series.id, face, regenerate)).error;
    if (message) setCasting((current) => ({ ...current, [face]: false }));
    return message;
  };
  const redraw = async (entry: SeriesFace) => {
    setBusy(true);
    setError(null);
    const message = await draw(entry.face, entry.drawn);
    setBusy(false);
    if (message) setError(message);
    else setOpen(null);
  };
  const generateMissing = async () => {
    setBusy(true);
    setError(null);
    for (const entry of missing) {
      if (latestRun(s.avatarGen.runs, series.id, entry.face)?.status === "running") continue;
      const message = await draw(entry.face);
      if (message) { setError(message); break; }
    }
    setBusy(false);
  };
  const use = async () => {
    setBusy(true);
    const ok = await saveSettings({ general: { avatarSeries: series.id } }, { quiet: true });
    setBusy(false);
    if (!ok) setError(s.settingsError ?? s.notice ?? t("保存失败，请重试。"));
  };
  const opened = faces.find((entry) => entry.face === open);
  // 换头像：改助手指向的头像，颜色不变；换完面板跟着关掉（这一格可能已经没人用了）
  const pick = async (assistantId: string, face: string) => {
    const assistant = s.assistants.find((item) => item.id === assistantId);
    if (!assistant || parseSprite(assistant.sprite)?.face === face) return;
    setBusy(true);
    const message = await patchAssistant(assistantId, { sprite: faceSprite(face, parseSprite(assistant.sprite)?.color ?? "slate") });
    setBusy(false);
    if (message) setError(message);
    else setOpen(null);
  };

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead
        title={avatarName(series)}
        actions={canManage ? (
          <button type="button" className="hob-icon-btn" aria-label={t("更多")} aria-haspopup="menu" onClick={(event) => menu.toggle(series.id, event.currentTarget)}>
            <Icon name="more" size={17} />
          </button>
        ) : null}
      />
      <div className="series-family" role="group" aria-label={t("全家福")}>
        {faces.map((entry) => {
          const picture = characterForFace(series, entry.face);
          const faceMeta = faceById(entry.face);
          const baseName = picture ? avatarName(picture) : (faceMeta?.name ?? faceMeta?.emblem ?? entry.face);
          const parts = [baseName];
          if (entry.users) parts.push(t("使用中：{users}", { users: entry.users }));
          if (!entry.drawn) parts.push(t("缺图"));
          if (entry.running) parts.push(t("正在生成"));
          else if (entry.failed) parts.push(t("生成失败"));
          const cellLabel = parts.join(t("，"));
          return (
            <button key={entry.face} type="button" className={`series-cell${entry.running ? " running" : ""}`} aria-label={cellLabel} onClick={() => setOpen(entry.face)}>
              <span className="series-cell-face">
                {picture ? <Avatar series={series} character={picture.id} sprite={entry.sprite} size={88} /> : <FlamePlaceholder face={entry.face} sprite={entry.sprite} size={88} />}
                {entry.failed ? <span className="series-dot" aria-hidden="true" /> : null}
              </span>
              {entry.users ? <span className="series-cell-name" title={entry.users}>{entry.users}</span> : null}
            </button>
          );
        })}
      </div>
      {assistantCount === 0 ? <div className="note">{t("这一套里还没有头像。")}</div> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}
      <div className="sfoot series-foot">
        {active === series.id ? (
          <button type="button" className="hob-btn hob-btn-primary" disabled>{t("正在使用")}</button>
        ) : (
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void use()}>{t("使用")}</button>
        )}
        {canGenerate && missing.length && !imageOff ? (
          <button type="button" className="hob-btn" disabled={busy} onClick={() => void generateMissing()}>{t("生成 {n} 个", { n: missing.length })}</button>
        ) : null}
      </div>
      {canGenerate && missing.length && imageOff ? (
        <div className="note series-foot-note">{t("生成头像要用图像生成，还没配置。")}{canUseOwnKeys(s.me) ? <button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button> : null}</div>
      ) : null}
      {menu.menu ? createPortal(
        <div className="amenu series-menu" ref={menu.box} role="menu">
          <button type="button" role="menuitem" onClick={() => { menu.close(); void exportZip(); }}>{t("导出成插件")}</button>
          <button type="button" role="menuitem" onClick={() => { menu.close(); void remove(); }}>{t("删除这套")}</button>
        </div>, document.body,
      ) : null}
      {opened ? createPortal(
        <SeriesFaceSheet
          entry={opened}
          series={series}
          busy={busy}
          choices={faces.filter((entry) => entry.drawn).map((entry) => entry.face)}
          canGenerate={canGenerate && !imageOff}
          onRedraw={() => void redraw(opened)}
          onPick={(assistantId, face) => void pick(assistantId, face)}
          onClose={() => setOpen(null)}
        />, document.body,
      ) : null}
    </>
  );

  async function exportZip() {
    setBusy(true);
    const message = await exportAvatarSeries(series.id);
    setBusy(false);
    if (message) setError(message);
  }

  async function remove() {
    if (!window.confirm(t("删除这套系列？已生成的图和参考图将一并删除，无法恢复。"))) return;
    const { error: message } = await designAvatarSeries.remove(series.id);
    if (message) setError(message);
    else closeSub();
  }
}

type StepKey = "image" | "normalize" | "check";
type StepState = "active" | "done" | "failed";

const stepLabel = (key: StepKey) => key === "image" ? t("出图") : key === "normalize" ? t("规整") : t("检查");

/** 一次出图里已经走过的步骤和各自的状态；还没走到的步骤不列出。 */
export function attemptSteps(attempt: AvatarGenAttempt, isLast: boolean, current: StepKey | undefined): { key: StepKey; state: StepState }[] {
  const steps: { key: StepKey; state: StepState }[] = [];
  const pending = (key: StepKey) => isLast && current === key;
  if (attempt.image) steps.push({ key: "image", state: "done" });
  else if (attempt.error) steps.push({ key: "image", state: "failed" });
  else if (pending("image")) steps.push({ key: "image", state: "active" });
  if (!attempt.image) return steps;
  if (attempt.result) steps.push({ key: "normalize", state: "done" });
  else if (attempt.error) steps.push({ key: "normalize", state: "failed" });
  else if (pending("normalize")) steps.push({ key: "normalize", state: "active" });
  if (!attempt.result) return steps;
  if (attempt.checks) steps.push({ key: "check", state: attempt.checks.every((check) => check.ok) ? "done" : "failed" });
  else if (pending("check")) steps.push({ key: "check", state: "active" });
  return steps;
}

/** 一行一步：进行中有动画，完成打勾，失败打叉；右边是这一步的产物。 */
function Step({ label, state, children }: { label: string; state: StepState; children?: ReactNode }) {
  return (
    <div className={`gen-step ${state}`}>
      <span className="gen-state" aria-hidden="true">
        {state === "active" ? <Icon name="spin" size={14} className="spin" /> : state === "done" ? <Icon name="check" size={14} /> : <Icon name="close" size={14} />}
      </span>
      <span className="gen-label">{label}</span>
      <span className="gen-product">{children}</span>
    </div>
  );
}

/** 规整后的像素结果（还不一定是这张图）：套一个临时系列画出来，放大看。 */
function PixelPreview({ result, size }: { result: PixelAvatarResult; size: number }) {
  const character = { id: "candidate", name: "candidate", keywords: [], defaultColor: "slate" as const, art: result.art, pal: result.pal, eyeBg: result.eyeBg, eyeColor: result.eyeColor };
  const series: PixelAvatarSeries = { id: "candidate", name: "candidate", kind: "pixel", size: result.art.length, ink: result.ink, hob: "candidate", supportsProps: false, colorSlots: {}, characters: [character] };
  return <Avatar series={series} character="candidate" sprite="hob" size={size} />;
}

function Checks({ checks }: { checks: AvatarGenCheck[] }) {
  return (
    <ul className="gen-checks">
      {checks.map((check) => (
        <li key={check.key} className={check.ok ? "ok" : "bad"}>
          {check.ok ? <Icon name="check" size={13} /> : <Icon name="close" size={13} />}
          <span>{check.text}</span>
        </li>
      ))}
    </ul>
  );
}

function failureOf(attempt: AvatarGenAttempt): string {
  if (attempt.error) return attempt.error;
  return (attempt.checks ?? []).filter((check) => !check.ok).map((check) => check.text).join("；");
}

/** 生成进度卡：一个头像一次生成。每一步一行；重画追加一组「第 n 次：原因 …」。完成后是最终头像和重画，失败是原因和重试。 */
export function GenCard({ run, series, sprite, onRetry }: {
  run: AvatarGenRun;
  series: AvatarSeries;
  sprite: string;
  onRetry: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = run.status === "running" ? run.step : undefined;
  const picture = characterForFace(series, run.face);
  const retry = async () => {
    setBusy(true);
    setError(null);
    const message = await retryAvatarGen(run.id);
    setBusy(false);
    if (message) setError(message);
  };
  const product = (attempt: AvatarGenAttempt, key: StepKey): ReactNode => {
    if (key === "image") return attempt.image ? <img className="gen-thumb" src={appUrl(attempt.image.path)} alt={t("出图的原图")} width={48} height={48} /> : attempt.error ? <span className="gen-text bad">{attempt.error}</span> : null;
    if (key === "normalize") {
      return attempt.result?.kind === "pixel" ? <PixelPreview result={attempt.result} size={48} />
        : attempt.result?.kind === "image" ? <img className="gen-thumb" src={appUrl(attempt.result.src)} alt={t("规整后的结果")} width={48} height={48} />
        : attempt.error ? <span className="gen-text bad">{attempt.error}</span> : null;
    }
    return attempt.checks ? <Checks checks={attempt.checks} /> : null;
  };
  return (
    <div className="gen-card" role="status" aria-live="polite">
      <div className="gen-head">
        <span className="gen-title">
          {run.status === "running" ? t("正在生成 · 第 {n} 次", { n: run.attempts.length || 1 }) : run.status === "done" ? t("已生成 · 共 {n} 次出图", { n: run.attempts.length }) : t("生成失败 · 共 {n} 次出图", { n: run.attempts.length })}
        </span>
        {run.role ? <span className="gen-subject" title={run.role.subject}>{run.role.name}</span> : null}
      </div>
      <Step label={t("构思")} state={run.role ? "done" : run.status === "failed" ? "failed" : "done"}>
        {run.role ? <span className="gen-text" title={run.role.subject}>{run.role.name}</span> : null}
      </Step>
      {run.attempts.map((attempt, index) => (
        <div key={attempt.n} className="gen-attempt">
          {index > 0 ? (
            <div className="gen-retry">
              {t("第 {n} 次：原因 {reason}", { n: attempt.n, reason: failureOf(run.attempts[index - 1]!) })}
            </div>
          ) : null}
          {attemptSteps(attempt, index === run.attempts.length - 1, current).map(({ key, state }) => (
            <Step key={key} label={stepLabel(key)} state={state}>{product(attempt, key)}</Step>
          ))}
        </div>
      ))}
      {run.status === "done" && picture ? (
        <div className="gen-result">
          <div className="gen-sizes">
            {[24, 40, 64].map((size) => <Avatar key={size} series={series} character={picture.id} sprite={sprite} size={size} />)}
          </div>
          <div className="gen-actions">
            <span className="gen-auto">{run.auto ? t("已自动换上") : null}</span>
            <button type="button" className="hob-btn" disabled={busy} onClick={onRetry}>{t("重画")}</button>
          </div>
        </div>
      ) : null}
      {run.status === "failed" ? (
        <div className="gen-result">
          <div className="gen-fail">{run.error}</div>
          <div className="gen-actions">
            <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void retry()}>{t("重试")}</button>
          </div>
        </div>
      ) : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </div>
  );
}
