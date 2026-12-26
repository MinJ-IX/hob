// 执行过程页（任务详情和助手回复的执行过程共用）：页头（头像、标题）、概要（状态、用时、柱子、步数、上下文）、过程列表、交付文件、折叠的详情。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { t } from "../../../shared/i18n.ts";
import type { JobStep } from "../../../shared/types.ts";
import { Icon, type IconName } from "../icons.tsx";
import { fileUrl, loadModels, openFilePreview } from "../store.ts";
import { Markdown } from "./Markdown.tsx";
import { Avatar } from "../sprites.tsx";
import { isPreviewImage } from "../image-group.ts";
import { barHeight, barsOf, currentRow, fmtClock, fmtStepDur, nowLabel, rowMs, stepSplit, type ProcRow, type StepKind } from "../run-steps.ts";
import { ContextMeter } from "./ContextMeter.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { diffLines } from "../steps.ts";

/** 进行中每秒走一下（用于总用时和正在跑那一步的用时） */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/** 模型的显示名：按模型列表把 "provider/id" 换成名字，列表里没有（模型已删）就照原样写。 */
export function useModelName(ref?: string): string | undefined {
  const [name, setName] = useState<string>();
  useEffect(() => {
    if (!ref) return;
    let live = true;
    void loadModels().then((view) => { if (live) setName(view?.models.find((model) => model.ref === ref)?.name); });
    return () => { live = false; };
  }, [ref]);
  return ref ? (name ?? ref) : undefined;
}

/** 柱子区的宽度：放得下几根由它决定。拿不到 ResizeObserver 时按 600px 算。 */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || 600);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** 第几轮 + 头像 + 名字 + 时间：舞台最上面那行小灰字；多轮时轮次切换放在标题下面。 */
export function StageHead({ assistantId, sprite, name, when, title, rounds }: {
  assistantId?: string;
  sprite?: string;
  name?: string;
  when: string;
  title?: string;
  rounds?: { count: number; current: number; onPick: (index: number) => void };
}) {
  return (
    <>
      <div className="run-who">
        {assistantId ? <Avatar assistantId={assistantId} sprite={sprite ?? ""} size={22} /> : null}
        <span>{[name, when].filter(Boolean).join(" · ")}</span>
      </div>
      {title ? <h1 className="run-title">{title}</h1> : null}
      {rounds ? (
        <div className="hob-chips run-rounds" role="tablist" aria-label={t("轮次")}>
          {Array.from({ length: rounds.count }, (_, index) => (
            <button key={index} role="tab" aria-selected={index === rounds.current} className={`hob-chip${index === rounds.current ? " on" : ""}`} onClick={() => rounds.onPick(index)}>
              {rounds.count > 4 ? index + 1 : t("第 {n} 轮", { n: index + 1 })}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** 最上面一块：左上是现在的状态，右上是用时，中间柱子，左下步数和模型，右下上下文。note 是状态下面一行（失败原因、停住的提醒）。 */
export function Summary({ head, time, note, noteTone, count, model, contextPercent, compacting, action, children }: {
  head: ReactNode;
  time?: string;
  note?: string;
  noteTone?: "bad" | "warn";
  count?: number;
  model?: string;
  contextPercent?: number;
  compacting?: boolean;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="run-sum">
      <div className="run-sum-row">
        <div className="run-sum-what">{head}</div>
        {time ? <span className="run-sum-time">{time}</span> : null}
      </div>
      {note ? <div className={`run-sum-note${noteTone ? ` ${noteTone}` : ""}`}>{note}</div> : null}
      {children}
      {count || model || contextPercent !== undefined || compacting || action ? (
        <div className="run-sum-row run-sum-foot">
          <span className="run-sum-meta">{[count ? t("{n} 步", { n: count }) : "", model ?? ""].filter(Boolean).join(" · ")}</span>
          <span className="run-sum-ctx">
            <ContextMeter percent={contextPercent} compacting={compacting} />
            {action}
          </span>
        </div>
      ) : null}
    </section>
  );
}

/** 进行中：一个跟着呼吸的点 + 在做什么 + 对象。点和正在跑的那根柱子同一个颜色。 */
export function NowHead({ label, obj, mono }: { label: string; obj?: string; mono?: boolean }) {
  return (
    <>
      <span className="run-pulse" aria-hidden="true" />
      <b>{label}</b>
      {obj ? <span className={`run-sum-obj${mono ? " mono" : ""}`} title={obj}>{obj}</span> : null}
    </>
  );
}

/** 做完：一行状态。tone 决定颜色：ok 绿、bad 红、mute 灰、text 正文色。 */
export function StateHead({ tone, text }: { tone: "ok" | "bad" | "mute" | "text"; text: string }) {
  return (
    <span className={`run-state ${tone}`}>
      {tone === "ok" || tone === "text" ? <Icon name="check" size={15} w={2} /> : tone === "bad" ? <Icon name="alert" size={15} /> : null}
      {text}
    </span>
  );
}

const KIND_CLASS: Record<StepKind, string> = {
  run: "run", read: "read", list: "read", edit: "edit", write: "edit", search: "search", web: "read", done: "done", think: "read", say: "read", other: "read",
};

/** 一根柱子占的宽度（22px 柱子 + 2px 间隔），和样式里的一致 */
const BAR_PITCH = 24;

/**
 * 柱子：一步一根，宽度固定，按用时对数缩放，颜色按动作，出错的标红；在跑的那根和状态点同色、随用时长高。
 * 放不下就左右滑（触控板、手机直接滑，鼠标按住拖），打开时停在最新的一步；停在最右边时新的一步来了跟过去，往回翻看时不拽回来。
 * 第一次画出来时看得见的那些从左到右依次长出来（整排错开最多 0.7 秒），之后新的一步单独长出来。onPick 有就是按钮（点了打开那一步）。
 */
export function StageBars({ rows, elapsedMs, height = 44, onPick }: {
  rows: ProcRow[];
  elapsedMs: number;
  height?: number;
  onPick?: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  // 刚画出来的头一刻（量宽度会再画一遍）出现的柱子各记一个错开的延迟，之后一直沿用，免得动画中途被改
  const born = useRef(0);
  if (!born.current) born.current = performance.now();
  const delays = useRef(new Map<string, number>());
  const early = performance.now() - born.current < 200;
  const bars = barsOf(rows, elapsedMs);
  const max = Math.max(0, ...bars.map((bar) => (bar.ev ? 0 : bar.ms)));
  const shown = Math.max(1, Math.ceil(width / BAR_PITCH));
  const hidden = Math.max(0, bars.length - shown);
  const stagger = Math.min(30, 700 / Math.min(shown, Math.max(1, bars.length)));

  // 停在最右边就跟着新的一步走；左右还有内容时那一边渐隐
  const stick = useRef(true);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const end = el.scrollWidth - el.clientWidth;
    stick.current = el.scrollLeft >= end - 4;
    setEdges((prev) => {
      const next = { left: el.scrollLeft > 4, right: el.scrollLeft < end - 4 };
      return prev.left === next.left && prev.right === next.right ? prev : next;
    });
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollLeft = el.scrollWidth;
    measure();
  }, [bars.length, width]);

  // 鼠标按住拖着滑；拖过了就不算点了这一根
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    drag.current = { x: event.clientX, left: event.currentTarget.scrollLeft, moved: false };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    const dx = event.clientX - state.x;
    if (!state.moved && Math.abs(dx) < 4) return;
    if (!state.moved) event.currentTarget.setPointerCapture(event.pointerId);
    state.moved = true;
    event.currentTarget.scrollLeft = state.left - dx;
  };
  const onPointerUp = () => {
    // 点击事件在抬起之后才到：留到下一拍再清，让 onClickCapture 看得到这次拖过
    window.setTimeout(() => { drag.current = null; });
  };

  return (
    <div
      className={`run-bars${edges.left ? " more-left" : ""}${edges.right ? " more-right" : ""}`}
      ref={ref}
      style={{ height }}
      onScroll={measure}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClickCapture={(event) => { if (drag.current?.moved) { event.preventDefault(); event.stopPropagation(); } }}
    >
      {bars.map((bar, index) => {
        if (bar.ev) return <span key={bar.id} className="run-cut" />;
        const className = `run-bar k-${KIND_CLASS[bar.kind]}${bar.running ? " cur" : ""}${bar.bad ? " bad" : ""}`;
        if (early && !delays.current.has(bar.key)) delays.current.set(bar.key, Math.round(Math.max(0, index - hidden) * stagger));
        const delay = delays.current.get(bar.key);
        const style = { height: barHeight(bar.ms, max, height), animationDelay: delay ? `${delay}ms` : undefined };
        return onPick ? (
          <button key={bar.key} type="button" className="run-bar-slot" title={bar.label} aria-label={bar.label} onClick={() => onPick(bar.id)}>
            <span className={className} style={style} aria-hidden="true" />
          </button>
        ) : (
          <span key={bar.key} className={className} style={style} title={bar.label} />
        );
      })}
    </div>
  );
}

/** 要花时间读的东西收成一组整行折叠：结论、过程、任务内容、工作目录。 */
export function Details({ children }: { children: ReactNode }) {
  return <div className="run-more">{children}</div>;
}

/** 一段长文的字数，给折叠行右边用。 */
export function charCount(text: string): string {
  return t("约 {n} 字", { n: text.length });
}

/** 展开过程的状态：哪些行展开着、「过程」这一行是否展开、要滚到哪一步。 */
export function useProcess(initialListOpen = false) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [listOpen, setListOpen] = useState(initialListOpen);
  const [focus, setFocus] = useState<string | null>(null);
  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const reveal = (id: string) => {
    setListOpen(true);
    setOpen((prev) => new Set(prev).add(id));
    setFocus(id);
  };
  useEffect(() => {
    if (!focus) return;
    const target = Array.from(document.querySelectorAll<HTMLElement>("[data-step]")).find((el) => el.dataset.step === focus);
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target?.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
    setFocus(null);
  }, [focus]);
  return { open, toggle, listOpen, setListOpen, reveal };
}

/** 进行中「过程」收起时露出的最近几条：点进来是想看现在在干什么 */
const RECENT_ROWS = 5;

/**
 * 折叠组里的「过程」一行，和结论、任务内容、工作目录同一种行。
 * 进行中（live）收起时也露出最近几条，点开时更早的接在它们上面，正在跑的那条正常颜色、其余调淡；结束后收起就只有这一行。
 */
export function ProcessSection({ rows, elapsedMs, cwd, process, live, loading }: {
  rows: ProcRow[];
  elapsedMs: number;
  cwd?: string;
  process: ReturnType<typeof useProcess>;
  live: boolean;
  loading?: boolean;
}) {
  const tools = rows.filter((row) => row.type === "tool").length;
  const cut = live ? Math.max(0, rows.length - RECENT_ROWS) : rows.length;
  const earlier = rows.slice(0, cut);
  const recent = rows.slice(cut);
  const tail = loading ? <DelayedSkeleton kind="list" compact count={3} /> : recent.length ? <ProcessList rows={recent} elapsedMs={elapsedMs} cwd={cwd} process={process} /> : live ? <div className="run-empty">{t("暂无执行步骤")}</div> : null;
  return (
    <div className={`run-proc${tail ? " has-tail" : ""}${live && rows.some((row) => row.running) ? " dim" : ""}`}>
      <Disclosure
        label={t("过程")}
        count={tools ? t("{n} 步", { n: tools }) : undefined}
        open={process.listOpen && earlier.length > 0}
        disabled={!earlier.length}
        onToggle={() => process.setListOpen((value) => !value)}
      >
        {() => <ProcessList rows={earlier} elapsedMs={elapsedMs} cwd={cwd} process={process} />}
      </Disclosure>
      {tail ? <div className="run-proc-tail">{tail}</div> : null}
    </div>
  );
}

/** 过程列表：三列（时间 | 动作和对象 | 用时），展开的内容接在这一行下面。 */
export function ProcessList({ rows, elapsedMs, cwd, process }: {
  rows: ProcRow[];
  elapsedMs: number;
  cwd?: string;
  process: ReturnType<typeof useProcess>;
}) {
  if (!rows.length) return <div className="run-empty">{t("暂无执行步骤")}</div>;
  return <ProcRows rows={rows} elapsedMs={elapsedMs} cwd={cwd} process={process} />;
}

function ProcRows({ rows, elapsedMs, cwd, process }: { rows: ProcRow[]; elapsedMs: number; cwd?: string; process: ReturnType<typeof useProcess> }) {
  return (
    <div className="run-list">
      {rows.map((row) => row.type === "event" ? (
        <div key={row.id} className="run-ev">
          <span>{[row.label, row.text].filter(Boolean).join("：")}</span>
        </div>
      ) : (
        <ProcLine key={row.id} row={row} elapsedMs={elapsedMs} open={process.open.has(row.id)} onToggle={() => process.toggle(row.id)} cwd={cwd} />
      ))}
    </div>
  );
}

function ProcLine({ row, elapsedMs, open, onToggle, cwd }: { row: Exclude<ProcRow, { type: "event" }>; elapsedMs: number; open: boolean; onToggle: () => void; cwd?: string }) {
  const bad = row.type === "tool" && Boolean(row.step.isError);
  const ms = rowMs(row, elapsedMs);
  const body = row.type === "tool" ? <ToolBody step={row.step} cwd={cwd} /> : row.type === "think" ? <div className="run-think">{row.text}</div> : <Markdown className="run-say md" text={row.text} />;
  const canOpen = row.type !== "tool" || hasBody(row.step);
  const obj = row.label.obj;
  const computer = row.type === "tool" ? row.step.computer : undefined;
  const place = computer?.id === "desktop" ? t("云桌面") : computer?.name;
  return (
    <>
      <span className={`run-t${row.running ? " live" : ""}`}>{fmtClock(row.offsetMs)}</span>
      <button
        type="button"
        className={`run-m${row.running ? " live" : ""}${bad ? " bad" : ""}`}
        data-step={row.id}
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={onToggle}
      >
        <span className="run-ic">{row.running ? <Icon name="spin" size={14} className="spin" /> : <Icon name={row.label.icon} size={14} />}</span>
        <span className="run-v">{row.label.verb}</span>
        <span className={`run-o${row.label.mono ? " mono" : ""}${row.type === "think" ? " think" : ""}`} title={obj}>{obj}</span>
        {place ? <span className="run-at" title={place}><span className="sr-only">{t("在 {name} 上", { name: place })}</span><span aria-hidden="true">{place}</span></span> : null}
      </button>
      <span className={`run-d${row.running ? " live" : ""}`} title={row.type === "tool" ? stepSplit(row.step) : undefined}>{fmtStepDur(ms)}</span>
      {open && canOpen ? <div className="run-x">{body}</div> : null}
    </>
  );
}

function hasBody(step: JobStep): boolean {
  if (step.output || step.outputPath) return true;
  if (step.isError) return false;
  const args = step.args ?? {};
  return Object.keys(args).length > 0 && step.name !== "bash";
}

function editPairs(step: JobStep): { oldText: string; newText: string }[] {
  const edits = (step.args as { edits?: unknown } | undefined)?.edits;
  if (!Array.isArray(edits)) return [];
  return edits.map((edit) => ({
    oldText: String((edit as { oldText?: unknown })?.oldText ?? ""),
    newText: String((edit as { newText?: unknown })?.newText ?? ""),
  }));
}

/** 工具展开的内容：修改显示差异；命令输出和读到的内容放深色终端块。 */
function ToolBody({ step, cwd }: { step: JobStep; cwd?: string }) {
  const args = step.args ?? {};
  const pairs = editPairs(step);
  const path = String(args.path ?? "");
  const abs = path.startsWith("/") ? path : cwd && path ? `${cwd.replace(/\/+$/, "")}/${path}` : "";
  const command = step.name === "bash" || step.name === "browser" ? String(args.command ?? args.code ?? "") : "";
  const text = step.output ?? (command ? "" : step.name === "write" ? "" : JSON.stringify(args, null, 2));
  return (
    <div className="run-body">
      {pairs.length ? (
        <>
          {abs ? <button type="button" className="run-path mono" title={abs} onClick={() => openFilePreview(abs)}>{path}</button> : null}
          {pairs.map((pair, index) => <DiffBlock key={index} before={pair.oldText} after={pair.newText} />)}
        </>
      ) : null}
      {step.name === "write" && typeof args.contentLength === "number" ? <div className="run-kv">{t("{n} 字", { n: String(args.contentLength) })}</div> : null}
      {text || command ? <pre className="run-term">{command ? `$ ${command}${text ? `\n${text}` : ""}` : text}</pre> : null}
      {step.outputPath ? (
        <button type="button" className="run-file-link" onClick={() => openFilePreview(step.outputPath!)}>
          <Icon name="doc" size={12} />
          {t("完整输出")}
        </button>
      ) : null}
    </div>
  );
}

function DiffBlock({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  return (
    <div className="jd-diff">
      {lines.map((line, index) => (
        <div className={`dl ${line.sign === "-" ? "del" : line.sign === "+" ? "add" : ""}`} key={index}>
          <span className="sg">{line.sign}</span>
          <span className="mono">{line.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

/** 文件角标：按扩展名分四类颜色，其余灰。 */
export function fileTone(name: string): { label: string; cls: string } {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const label = ext ? ext.toUpperCase().slice(0, 4) : "";
  if (/^(md|markdown|txt|doc|docx|pdf|rtf)$/.test(ext)) return { label, cls: "doc" };
  if (/^(csv|tsv|xls|xlsx|numbers)$/.test(ext)) return { label, cls: "table" };
  if (/^(js|mjs|cjs|ts|tsx|jsx|py|sh|rb|go|rs|json|html|css|sql)$/.test(ext)) return { label, cls: "code" };
  if (isPreviewImage(name)) return { label, cls: "img" };
  return { label, cls: "other" };
}

function fileIconName(cls: string): IconName {
  if (cls === "table") return "table";
  if (cls === "code") return "code";
  if (cls === "img") return "image";
  if (cls === "doc") return "doc";
  return "file";
}

/** 交付的文件：每个一小块（类型图标或缩略图 + 完整文件名和后缀 + 大小），点开走文件预览。 */
export function FileCards({ files }: { files: { path: string; name: string; size?: number; error?: boolean }[] }) {
  return (
    <div className="run-files">
      {files.map((file) => {
        const tone = fileTone(file.name);
        const image = isPreviewImage(file.path);
        return (
          <button key={file.path} type="button" className="run-file" data-image-path={image ? file.path : undefined} onClick={(event) => openFilePreview(file.path, undefined, { origin: event.currentTarget })}>
            {image ? (
              <img className="run-file-thumb" src={fileUrl(file.path, { thumb: true })} alt="" />
            ) : (
              <span className={`run-ft ${tone.cls}`} aria-hidden="true">
                <Icon name={fileIconName(tone.cls)} size={15} />
              </span>
            )}
            <span className="run-file-text">
              <b>{file.name}</b>
              <small>{file.error ? t("大小读取失败") : file.size !== undefined ? formatBytes(file.size) : ""}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 当前在跑的那一步（或末尾的思考）的说明，给「正在做什么」卡片用。 */
export function nowOf(rows: ProcRow[]): { label: string; obj?: string; mono?: boolean } {
  const row = currentRow(rows);
  if (!row) return { label: t("正在思考") };
  return { label: nowLabel(row.label.kind), obj: row.type === "think" ? row.text.split("\n")[0] : row.label.obj, mono: row.label.mono };
}

