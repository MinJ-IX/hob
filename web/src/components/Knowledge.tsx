import { Select } from "./Select.tsx";
import { DelayedText, Empty } from "./Empty.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useMenu } from "./use-menu.ts";
import { createPortal } from "react-dom";
import { knowledgeGroup, type KnowledgeCollection, type KnowledgeEntry, type KnowledgeGroup } from "../../../shared/knowledge.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import { SetNavHead } from "./SettingsParts.tsx";
import { isPreviewImage } from "../image-group.ts";
import { Icon, type IconName } from "../icons.tsx";
import { readStoredKnowledgeView, storeKnowledgeView, type KnowledgeView } from "../knowledge-view.ts";
import { canUseOwnKeys } from "../account.ts";
import {
  closeKnowledge, createKnowledgeCollection, deleteKnowledgeCollection, deleteKnowledgeEntry,
  fileUrl, jumpToItem, loadKnowledge, openFilePreview, openJob, patchKnowledgeEntry,
  photoUrl, renameKnowledgeCollection, setKnowledgeFilter, uploadKnowledge, useApp, type State,
  patchAssistant, reindexKnowledge, openSettings, setSection, setNotice,
  getState,
} from "../store.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { FilePreviewOverlay } from "./FilePreview.tsx";
import { t } from "../../../shared/i18n.ts";

const groupKinds: [KnowledgeGroup | "", string][] = [
  ["", "all"], ["image", "image"], ["document", "document"],
  ["table", "table"], ["page", "page"], ["other", "other"],
];
function knowledgeKindLabel(kind: string): string {
  switch (kind) {
    case "all": return t("全部类型");
    case "image": return t("图片");
    case "document": return t("文档");
    case "table": return t("表格");
    case "page": return t("网页");
    case "other": return t("其他");
    default: return kind;
  }
}
function categoryLabel(category: string): string {
  switch (category) {
    case "all": return t("全部");
    case "output": return t("助手产出");
    case "chat": return t("对话上传");
    default: return category;
  }
}
type KnowledgeState = State["knowledge"];
export const collectionDeleteText = (name: string) => t("删除知识库「{name}」？直接上传到这里、又不在别的知识库里的文件会一起删除，其余文件只是移出。", { name });

function NameInput({ initial = "", label, save, cancel }: { initial?: string; label: string; save: (name: string) => Promise<boolean>; cancel: () => void }) {
  const [name, setName] = useState(initial);
  const [saving, setSaving] = useState(false);
  return (
    <form className="knowledge-name" onSubmit={(e) => {
      e.preventDefault();
      if (!name.trim() || saving) return;
      setSaving(true);
      void save(name.trim()).then((ok) => { if (ok) cancel(); else setSaving(false); });
    }}>
      <input
        autoFocus
        aria-label={label}
        value={name}
        disabled={saving}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); cancel(); } }}
      />
    </form>
  );
}

function Categories({ collections, selected, narrow }: { collections: KnowledgeCollection[]; selected: string; narrow: boolean }) {
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const menu = useMenu();
  const current = collections.find((c) => c.id === menu.menu?.id);
  const rows = <>
      {[["all", "all"], ["output", "output"], ["chat", "chat"]].map(([id, key]) => (
        <div key={id}>
          <button className={`navrow${selected === id ? " sel" : ""}`} onClick={() => setKnowledgeFilter({ category: id })}>
            {categoryLabel(key)}
          </button>
        </div>
      ))}
      {!narrow && <div className="knowledge-label">{t("我的知识库")}</div>}
      {collections.map((collection) => (
        <div
          className={`knowledge-category${menu.menu?.id === collection.id ? " menu-open" : ""}${selected === collection.id ? " selected" : ""}`}
          key={collection.id}
          onContextMenu={(e) => {
            e.preventDefault();
            const button = e.currentTarget.querySelector<HTMLButtonElement>(".category-dots");
            if (button) menu.toggle(collection.id, button);
          }}
        >
          {renaming === collection.id ? (
            <NameInput initial={collection.name} label={t("知识库名称")} save={(name) => renameKnowledgeCollection(collection.id, name)} cancel={() => setRenaming(null)} />
          ) : (
            <button className={`navrow${selected === collection.id ? " sel" : ""}`} onClick={() => setKnowledgeFilter({ category: collection.id })}>
              <span>{collection.name}</span>
              <span className="knowledge-count">{collection.count}</span>
            </button>
          )}
          <button className="knowledge-dots category-dots" aria-label={`${collection.name}${t("的操作")}`} onClick={(e) => menu.toggle(collection.id, e.currentTarget)}>
            <Icon name="more" size={18} />
          </button>
        </div>
      ))}
      <div>
        {creating ? (
          <NameInput label={t("新知识库名称")} save={async (name) => !!await createKnowledgeCollection(name)} cancel={() => setCreating(false)} />
        ) : (
          <button className="navrow knowledge-new" onClick={() => setCreating(true)}>＋ {t("新建")}</button>
        )}
      </div>
  </>;
  const menuTab = (collection: KnowledgeCollection, chip = false) => (
    <button className={`knowledge-dots category-dots${chip ? " knowledge-chip-dots" : ""}`} aria-label={`${collection.name}${t("的操作")}`} onClick={(e) => menu.toggle(collection.id, e.currentTarget)}>
      <Icon name="more" size={18} />
    </button>
  );
  // 手机：分类排成一行胶囊（和首页、插件的筛选同一个样式），整颗是一个可点的圆角块，数字跟名字在同一颗里；放不下横向滑。
  const chips = <>
    {[['all', 'all'], ['output', 'output'], ['chat', 'chat']].map(([id, key]) => (
      <button key={id} className={`hob-chip${selected === id ? " on" : ""}`} onClick={() => setKnowledgeFilter({ category: id })}>
        {categoryLabel(key)}
      </button>
    ))}
    {collections.map((collection) => (
      <span
        className={`hob-chip knowledge-chip${selected === collection.id ? " on" : ""}${menu.menu?.id === collection.id ? " menu-open" : ""}`}
        key={collection.id}
        onContextMenu={(e) => {
          e.preventDefault();
          const button = e.currentTarget.querySelector<HTMLButtonElement>(".knowledge-chip-dots");
          if (button) menu.toggle(collection.id, button);
          else menu.toggle(collection.id, e.currentTarget);
        }}
      >
        {renaming === collection.id ? (
          <NameInput initial={collection.name} label={t("知识库名称")} save={(name) => renameKnowledgeCollection(collection.id, name)} cancel={() => setRenaming(null)} />
        ) : (
          <button className="knowledge-chip-label" onClick={() => setKnowledgeFilter({ category: collection.id })}>
            {collection.name}
            <span className="knowledge-chip-count">{collection.count}</span>
          </button>
        )}
        {selected === collection.id && renaming !== collection.id ? menuTab(collection, true) : null}
      </span>
    ))}
    {creating ? (
      <NameInput label={t("新知识库名称")} save={async (name) => !!await createKnowledgeCollection(name)} cancel={() => setCreating(false)} />
    ) : (
      <button className="hob-chip knowledge-new" onClick={() => setCreating(true)}>＋ {t("新建")}</button>
    )}
  </>;
  return (
    <nav className={narrow ? "knowledge-categories" : "setnav"} aria-label={t("知识库分类")}>
      {narrow ? chips : <><SetNavHead title={t("知识库")} onBack={closeKnowledge} /><div className="setnav-scroll">{rows}</div></>}
      {current && createPortal(
        <div className="amenu knowledge-popup" ref={menu.box}>
          <button onClick={() => { menu.close(); setRenaming(current.id); }}>{t("改名")}</button>
          <button onClick={() => {
            menu.close();
            if (window.confirm(collectionDeleteText(current.name))) void deleteKnowledgeCollection(current.id);
          }}>{t("删除")}</button>
        </div>, document.body,
      )}
    </nav>
  );
}

function knowledgeEntryIcon(group: KnowledgeGroup): IconName {
  if (group === "table") return "table";
  if (group === "page") return "globe";
  if (group === "other") return "file";
  return "doc";
}

function fileExtensionBadge(name: string): string {
  const base = name.trim();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "");
  return ext.length >= 1 && ext.length <= 5 ? ext.toUpperCase() : "";
}

export function KnowledgeViewToggle({ view, onChange }: { view: KnowledgeView; onChange: (view: KnowledgeView) => void }) {
  return (
    <div
      className="seg knowledge-view-seg"
      role="radiogroup"
      aria-label={t("视图方式")}
      style={{ "--seg-count": 2, "--seg-index": view === "grid" ? 1 : 0 } as CSSProperties}
    >
      <button
        type="button"
        role="radio"
        aria-checked={view === "list"}
        aria-label={t("列表视图")}
        title={t("列表视图")}
        className={view === "list" ? "on" : undefined}
        onClick={() => onChange("list")}
      >
        <Icon name="tasks" size={16} />
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={view === "grid"}
        aria-label={t("图标视图")}
        title={t("图标视图")}
        className={view === "grid" ? "on" : undefined}
        onClick={() => onChange("grid")}
      >
        <Icon name="apps" size={16} />
      </button>
    </div>
  );
}

function Filters({ knowledge, assistants, search, onSearchChange, onCompositionStart, onCompositionEnd, uploading, upload, view, onViewChange }: {
  knowledge: KnowledgeState;
  assistants: AssistantSummary[];
  search: string;
  onSearchChange: (next: string, composing: boolean) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (next: string) => void;
  uploading: boolean;
  upload: (files: File[]) => void;
  view: KnowledgeView;
  onViewChange: (view: KnowledgeView) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const collection = knowledge.collections.some((c) => c.id === knowledge.category);
  return (
    <div className="knowledge-filters">
      <label className="knowledge-search">
        <Icon name="search" size={16} />
        <input
          aria-label={t("搜索知识库")}
          placeholder={t("搜索知识库")}
          value={search}
          onChange={(e) => onSearchChange(e.target.value, Boolean((e.nativeEvent as InputEvent | undefined)?.isComposing))}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={(e) => onCompositionEnd(e.currentTarget.value)}
        />
      </label>
      <Select aria-label={t("类型")} value={knowledge.kind} onChange={(value) => setKnowledgeFilter({ kind: value as KnowledgeGroup | "" })} options={groupKinds.map(([value, key]) => ({ value, label: knowledgeKindLabel(key) }))} />
      <Select aria-label={t("助手")} value={knowledge.assistantId} onChange={(value) => setKnowledgeFilter({ assistantId: value })} options={[{ value: "", label: t("全部助手") }, ...assistants.map((assistant) => ({ value: assistant.id, label: assistant.name }))]} />
      <KnowledgeViewToggle view={view} onChange={onViewChange} />
      {collection && <>
        <input ref={input} type="file" multiple hidden onChange={(e) => { upload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        <button className="hob-btn hob-btn-lg" disabled={uploading} onClick={() => input.current?.click()}>
          {uploading ? t("正在上传…") : t("上传")}
        </button>
      </>}
    </div>
  );
}

export function CollectionChoices({ entry, collections }: { entry: KnowledgeEntry; collections: KnowledgeCollection[] }) {
  return <>{collections.map((collection) => (
    <label key={collection.id}>
      <input
        type="checkbox"
        checked={entry.collections.includes(collection.id)}
        onChange={(e) => {
          const ids = e.target.checked ? [...entry.collections, collection.id] : entry.collections.filter((id) => id !== collection.id);
          void patchKnowledgeEntry(entry.id, { collections: ids });
        }}
      />
      {collection.name}
    </label>
  ))}</>;
}

export function EntryMenuActions({ entry, collections, category, join, rename, remove, confirm }: { entry: KnowledgeEntry; collections: KnowledgeCollection[]; category: string; join: () => void; rename: () => void; remove: () => void; confirm: () => void }) {
  return <>
    <button onClick={join}>{t("加入知识库")}</button>
    <button onClick={rename}>{t("改名")}</button>
    <a href={fileUrl(entry.path)} download={entry.name}>{t("下载")}</a>
    {collections.some((c) => c.id === category) && <button onClick={remove}>{t("移出这个知识库")}</button>}
    <button onClick={confirm}>{t("删除")}</button>
  </>;
}

export function EntryRow({ entry, collections, assistants, selected, category, view = "list" }: { entry: KnowledgeEntry & { snippet?: string }; collections: KnowledgeCollection[]; assistants: AssistantSummary[]; selected: boolean; category: string; view?: KnowledgeView }) {
  const menu = useMenu();
  const [joining, setJoining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const group = knowledgeGroup(entry.kind);
  const assistant = assistants.find((item) => item.id === entry.source?.assistantId);
  const source = entry.source;
  const index = entry.index?.state === "queued" || entry.index?.state === "indexing" ? t("正在建索引…") : entry.index?.state === "failed" ? t("未能建索引：{error}", { error: entry.index.error || t("未知原因") }) : entry.index?.state === "unsupported" ? t("此类文件暂不支持建立索引") : "";
  const meta = [entry.origin === "upload" ? t("上传") : assistant?.name, fmtWhen(entry.updatedAt), fmtBytes(entry.size), entry.versions?.length ? t("第 {n} 版", { n: entry.versions.length + 1 }) : "", index].filter(Boolean).join(" · ");
  const compactMeta = [fmtWhen(entry.updatedAt), fmtBytes(entry.size)].filter(Boolean).join(" · ");
  const tags = entry.collections
    .map((id) => collections.find((item) => item.id === id))
    .filter((item): item is KnowledgeCollection => Boolean(item));
  const open = (e: React.MouseEvent<HTMLElement>) => { if (!renaming) openFilePreview(entry.path, entry.name, { origin: e.currentTarget }); };
  const imagePath = isPreviewImage(entry.path) ? entry.path : undefined;
  const onOpenKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!renaming && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.currentTarget.click(); }
  };
  const sourceButton = source && (source.itemId || source.jobId) ? (
    <button type="button" className="knowledge-source" onClick={() => {
      if (source.itemId) void jumpToItem(source.assistantId, source.itemId);
      else if (source.jobId) { closeKnowledge(); openJob(source.jobId); }
    }}>{t("出处")}</button>
  ) : null;
  const dotsButton = (
    <button type="button" className="knowledge-dots" aria-label={`${entry.name}${t("的操作")}`} onClick={(e) => { menu.toggle(entry.id, e.currentTarget); setJoining(false); }}>
      <Icon name="more" size={view === "grid" ? 16 : 18} />
    </button>
  );
  const popup = menu.menu && createPortal(
    <div className="amenu knowledge-popup" ref={menu.box}>
      {joining ? <>
        <div className="knowledge-menu-title">{t("加入知识库")}</div>
        <CollectionChoices entry={entry} collections={collections} />
        {creating ? (
          <NameInput label={t("新知识库名称")} save={async (name) => {
            const c = await createKnowledgeCollection(name, false);
            return !!c && await patchKnowledgeEntry(entry.id, { collections: [...entry.collections, c.id] });
          }} cancel={() => setCreating(false)} />
        ) : <button onClick={() => setCreating(true)}>＋ {t("新建知识库")}</button>}
      </> : (
        <EntryMenuActions
          entry={entry}
          collections={collections}
          category={category}
          join={() => setJoining(true)}
          rename={() => { menu.close(); setRenaming(true); }}
          remove={() => { menu.close(); void patchKnowledgeEntry(entry.id, { collections: entry.collections.filter((id) => id !== category) }); }}
          confirm={() => {
            menu.close();
            if (window.confirm(t("删除「{name}」？会从所有知识库里移除，不能恢复。", { name: entry.name }))) void deleteKnowledgeEntry(entry.id);
          }}
        />
      )}
    </div>, document.body,
  );
  if (view === "grid") {
    const ext = fileExtensionBadge(entry.name);
    return (
      <div className={`knowledge-card${selected ? " selected" : ""}${menu.menu ? " menu-open" : ""}`}>
        <div
          className="knowledge-card-open" data-image-path={imagePath} data-image-name={entry.name}
          role="button"
          tabIndex={0}
          onClick={open}
          onKeyDown={onOpenKeyDown}
        >
          <div className="knowledge-card-preview" data-kind={group}>
            {group === "image" ? (
              <img src={photoUrl(entry.path)} alt="" loading="lazy" />
            ) : (
              <>
                <Icon name={knowledgeEntryIcon(group)} size={32} />
                {ext ? <span className="knowledge-card-ext">{ext}</span> : null}
              </>
            )}
          </div>
          <div className="knowledge-card-body">
            {renaming ? (
              <NameInput initial={entry.name} label={t("文件名称")} save={(name) => patchKnowledgeEntry(entry.id, { name })} cancel={() => setRenaming(false)} />
            ) : (
              <strong className="knowledge-card-title" title={entry.name}>{entry.name}</strong>
            )}
            {entry.snippet ? <span className="knowledge-description">{entry.snippet}</span> : null}
            <span className="knowledge-card-meta" title={meta}>
              <span className="knowledge-meta-text">{compactMeta}</span>
            </span>
            {tags.length ? (
              <span className="knowledge-tags">
                {tags.map((collection) => <span key={collection.id}>{collection.name}</span>)}
              </span>
            ) : null}
          </div>
        </div>
        <div className="knowledge-card-bar">
          {sourceButton}
          <div className="knowledge-actions">{dotsButton}</div>
        </div>
        {popup}
      </div>
    );
  }
  return (
    <div className={`knowledge-row${selected ? " selected" : ""}`}>
      <div
        className="knowledge-open" data-image-path={imagePath} data-image-name={entry.name}
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={onOpenKeyDown}
      >
        <span className="knowledge-thumb">
          {group === "image" ? <img src={photoUrl(entry.path)} alt="" /> : <Icon name={group === "table" ? "table" : group === "page" ? "globe" : "doc"} size={24} />}
        </span>
        <div className="knowledge-info">
          {renaming ? (
            <NameInput initial={entry.name} label={t("文件名称")} save={(name) => patchKnowledgeEntry(entry.id, { name })} cancel={() => setRenaming(false)} />
          ) : <strong>{entry.name}</strong>}
          {entry.snippet || entry.description ? <span className="knowledge-description">{entry.snippet || entry.description}</span> : null}
          <span className="knowledge-meta">
            <span className="knowledge-meta-text">{meta}</span>
            <span className="knowledge-tags">
              {tags.map((collection) => <span key={collection.id}>{collection.name}</span>)}
            </span>
          </span>
        </div>
      </div>
      {sourceButton}
      <div className="knowledge-actions">
        {dotsButton}
      </div>
      {popup}
    </div>
  );
}

export function EntryList({ knowledge, assistants, previewPath, upload, onUploadClick, onResetFilters, view = "list" }: { knowledge: KnowledgeState; assistants: AssistantSummary[]; previewPath?: string; upload: (files: File[]) => void; onUploadClick: () => void; onResetFilters?: () => void; view?: KnowledgeView }) {
  const collection = knowledge.collections.some((c) => c.id === knowledge.category);
  const filtered = Boolean(knowledge.q || knowledge.kind || knowledge.assistantId);
  return (
    <div
      className="knowledge-list" data-image-group=""
      onDragOver={(e) => { if (collection) e.preventDefault(); }}
      onDrop={(e) => { if (collection) { e.preventDefault(); upload(Array.from(e.dataTransfer.files)); } }}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) void loadKnowledge(true);
      }}
    >
      {knowledge.error && !knowledge.entries.length ? (
        <ErrorState title={t("知识库加载失败")} error={knowledge.error} onRetry={() => void loadKnowledge()} />
      ) : knowledge.loading && !knowledge.entries.length ? (
        <DelayedSkeleton kind="list" count={5} />
      ) : !knowledge.entries.length ? (
        filtered ? (
          <FilterEmpty onReset={() => (onResetFilters ? onResetFilters() : setKnowledgeFilter({ q: "", kind: "", assistantId: "" }))} />
        ) : knowledge.category === "output" ? (
          <EmptyState icon="doc" title={t("暂无助手产出")} action={{ label: t("去对话看看"), onClick: closeKnowledge }} />
        ) : knowledge.category === "chat" ? (
          <EmptyState icon="doc" title={t("暂无对话上传的文件")} action={{ label: t("去对话看看"), onClick: closeKnowledge }} />
        ) : (
          <EmptyState icon="archive" title={t("暂无资料")} action={{ label: t("上传文件"), onClick: onUploadClick }} />
        )
      ) : null}
      {knowledge.entries.length ? (
        <div className={view === "grid" ? "knowledge-grid" : "hob-group knowledge-rows"}>
          {knowledge.entries.map((entry) => (
            <EntryRow key={entry.id} entry={entry} collections={knowledge.collections} assistants={assistants} selected={entry.path === previewPath} category={knowledge.category} view={view} />
          ))}
        </div>
      ) : null}
      {knowledge.error && knowledge.entries.length ? (
        <ErrorState size="compact" title={t("知识库加载失败")} error={knowledge.error} onRetry={() => void loadKnowledge()} />
      ) : null}
      {knowledge.loading && knowledge.entries.length ? <Empty large><DelayedText text={t("正在加载…")} /></Empty> : null}
      {knowledge.hasMore && !knowledge.loading ? <button className="knowledge-more" onClick={() => void loadKnowledge(true)}>{t("加载更多")}</button> : null}
    </div>
  );
}

export function AssistantChoices({ collectionId, collections, assistants, busy, setBusy }: { collectionId: string; collections: KnowledgeCollection[]; assistants: AssistantSummary[]; busy: boolean; setBusy: (busy: boolean) => void }) {
  return <>{assistants.map((a) => <label key={a.id}><input type="checkbox" checked={a.knowledge?.includes(collectionId) ?? false} disabled={busy} onChange={() => { const ids = (a.knowledge ?? []).filter((id) => collections.some((c) => c.id === id)); setBusy(true); void patchAssistant(a.id, { knowledge: ids.includes(collectionId) ? ids.filter((id) => id !== collectionId) : [...ids, collectionId] }).finally(() => setBusy(false)); }} />{a.name}</label>)}</>;
}

export function IndexRetry({ id, busy, setBusy }: { id: string; busy: boolean; setBusy: (busy: boolean) => void }) {
  return <button disabled={busy} onClick={() => { setBusy(true); void reindexKnowledge(id).then(() => loadKnowledge(false, true)).catch((e: unknown) => setNotice(t("重试失败：{error}", { error: e instanceof Error ? e.message : String(e) }))).finally(() => setBusy(false)); }}>{t("重试")}</button>;
}

export function CollectionStatus({ collection, collections, assistants, embedding }: { collection: KnowledgeCollection; collections: KnowledgeCollection[]; assistants: AssistantSummary[]; embedding: boolean }) {
  const menu = useMenu("left");
  const bound = assistants.filter((a) => a.knowledge?.includes(collection.id));
  const [busy, setBusy] = useState(false);
  return <div className="knowledge-status">
    <div>{bound.length ? t("供 {assistants} 使用", { assistants: bound.map((a) => a.name).join(t("、")) }) : <strong>{t("尚未有助手使用此知识库")}</strong>} · <button onClick={(e) => menu.toggle(collection.id, e.currentTarget)}>{bound.length ? t("修改") : t("选择助手")}</button></div>
    {menu.menu && createPortal(<div className="amenu knowledge-popup" ref={menu.box}><AssistantChoices collectionId={collection.id} collections={collections} assistants={assistants} busy={busy} setBusy={setBusy} /></div>, document.body)}
    <div>{t("已建索引 {indexed}/{total}", { indexed: collection.indexed ?? 0, total: collection.count - (collection.unsupported ?? 0) })}{(collection.failed ?? 0) > 0 ? <> · {t("{n} 个失败", { n: collection.failed ?? 0 })} · <IndexRetry id={collection.id} busy={busy} setBusy={setBusy} /></> : null}{!embedding ? <> · {t("仅按关键词搜索")}{canUseOwnKeys(getState().me) ? <> · <button onClick={() => { openSettings(); setSection("knowledge"); }}>{t("前往设置向量模型")}</button></> : null}</> : null}</div>
  </div>;
}

export function Knowledge({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const knowledge = s.knowledge;
  const top = s.panelStack.at(-1);
  const preview = top?.kind === "file" ? top : null;
  const [uploading, setUploading] = useState(false);
  const [view, setView] = useState<KnowledgeView>(() => readStoredKnowledgeView());
  const [search, setSearch] = useState(knowledge.q);
  const composingRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);
  const lastQRef = useRef(knowledge.q);
  const emptyUploadInput = useRef<HTMLInputElement>(null);

  const clearPendingSearch = () => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
  };

  const scheduleSearch = (next: string) => {
    clearPendingSearch();
    if (next === lastQRef.current) return;
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      lastQRef.current = next;
      setKnowledgeFilter({ q: next });
    }, 250);
  };

  useEffect(() => clearPendingSearch, []);

  useEffect(() => {
    if (knowledge.q === lastQRef.current) return;
    lastQRef.current = knowledge.q;
    if (composingRef.current) return;
    clearPendingSearch();
    setSearch(knowledge.q);
  }, [knowledge.q]);

  const handleSearchChange = (next: string, eventComposing: boolean) => {
    setSearch(next);
    if (composingRef.current || eventComposing) {
      clearPendingSearch();
      return;
    }
    scheduleSearch(next);
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
    clearPendingSearch();
  };

  const handleCompositionEnd = (next: string) => {
    composingRef.current = false;
    setSearch(next);
    scheduleSearch(next);
  };

  const handleResetFilters = () => {
    clearPendingSearch();
    composingRef.current = false;
    lastQRef.current = "";
    setSearch("");
    setKnowledgeFilter({ q: "", kind: "", assistantId: "" });
  };
  const changeView = (next: KnowledgeView) => {
    setView(next);
    storeKnowledgeView(next);
  };
  const upload = (files: File[]) => {
    if (!files.length || uploading) return;
    setUploading(true);
    const inCollection = knowledge.collections.some((c) => c.id === knowledge.category);
    const run = async () => {
      if (inCollection) {
        await uploadKnowledge(knowledge.category, files);
        return;
      }
      const existing = knowledge.collections[0];
      if (existing) {
        setKnowledgeFilter({ category: existing.id });
        await uploadKnowledge(existing.id, files);
        return;
      }
      const created = await createKnowledgeCollection(t("默认知识库"), true);
      if (created) await uploadKnowledge(created.id, files);
    };
    void run().finally(() => setUploading(false));
  };
  useEffect(() => {
    if (s.page !== "knowledge" || preview) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeKnowledge(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page, preview]);
  return (
    <main className={`setpage knowledge${narrow ? " narrow" : ""}${preview && !narrow ? " has-preview" : ""}${preview?.full && !narrow ? " preview-full" : ""}${leaving ? " leaving" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button className="hob-icon-btn" title={t("返回")} onClick={closeKnowledge}><Icon name="left" size={17} /></button>
          <span className="t">{t("知识库")}</span>
        </div>
      ) : null}
      <Categories collections={knowledge.collections} selected={knowledge.category} narrow={narrow} />
      <section className="knowledge-main">
        <Filters
          knowledge={knowledge}
          assistants={s.assistants}
          search={search}
          onSearchChange={handleSearchChange}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          uploading={uploading}
          upload={upload}
          view={view}
          onViewChange={changeView}
        />
        <input ref={emptyUploadInput} type="file" multiple hidden onChange={(e) => { upload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        {knowledge.collections.find((c) => c.id === knowledge.category) ? <CollectionStatus collection={knowledge.collections.find((c) => c.id === knowledge.category)!} collections={knowledge.collections} assistants={s.assistants} embedding={s.settings.settings.knowledge?.embedding.source === "openai"} /> : null}
        <EntryList knowledge={knowledge} assistants={s.assistants} previewPath={preview?.path} upload={upload} onUploadClick={() => emptyUploadInput.current?.click()} onResetFilters={handleResetFilters} view={view} />
      </section>
      {!narrow && preview ? <aside className="knowledge-preview"><FilePreviewOverlay embedded /></aside> : null}
    </main>
  );
}
