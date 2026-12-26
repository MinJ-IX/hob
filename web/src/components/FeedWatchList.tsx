import { t } from "../../../shared/i18n.ts";
import type { FeedWatchItem, FeedWatchView } from "../../../shared/types.ts";
import {
  dismissUnwatchedFeed,
  restoreUnwatchedFeedEntry,
  resumeWatchFeed,
  unwatchFeed,
  useAppSelect,
  type UnwatchedFeedEntry,
} from "../store.ts";
import { fmtWhen } from "../util.ts";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const EMPTY_UNWATCHED: UnwatchedFeedEntry[] = [];
const EMPTY_ORDER: Record<string, string[]> = {};

function watchStatusText(item: FeedWatchItem): string {
  if (item.paused) return t("已暂停 · 两次不感兴趣");
  if (item.error) return `${watchErrorText(item.error)}${item.failedAt ? ` · ${fmtWhen(item.failedAt)}` : ""}`;
  if (item.foundAt) return t("最近查到新内容：{time}", { time: fmtWhen(item.foundAt) });
  if (item.checkedAt) return t("尚未查到新内容");
  return t("尚未查询");
}

type MergedWatchRow =
  | { kind: "active"; key: string; item: FeedWatchItem }
  | { kind: "unwatched"; key: string; entry: UnwatchedFeedEntry };

function mergeWatchRows(
  activeItems: FeedWatchItem[],
  unwatchedItems: UnwatchedFeedEntry[],
  orderIds?: string[],
): MergedWatchRow[] {
  if (!unwatchedItems.length) {
    return activeItems.map((item) => ({ kind: "active", key: item.id, item }));
  }
  const activeById = new Map(activeItems.map((item) => [item.id, item]));
  const unwatchedById = new Map(unwatchedItems.map((entry) => [entry.item.id, entry]));
  const order = orderIds ? [...orderIds] : [];
  for (const entry of unwatchedItems) {
    if (!order.includes(entry.item.id)) order.push(entry.item.id);
  }
  for (const item of activeItems) {
    if (!order.includes(item.id)) order.push(item.id);
  }
  const rows: MergedWatchRow[] = [];
  const emitted = new Set<string>();
  for (const id of order) {
    if (emitted.has(id)) continue;
    const active = activeById.get(id);
    if (active) {
      rows.push({ kind: "active", key: id, item: active });
      emitted.add(id);
      continue;
    }
    const unwatched = unwatchedById.get(id);
    if (unwatched) {
      rows.push({ kind: "unwatched", key: `removed:${unwatched.key}`, entry: unwatched });
      emitted.add(id);
    }
  }
  return rows;
}

const TRANSIENT_WATCH_ERROR =
  /\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ECONNRESET|UND_ERR_SOCKET|EPIPE|ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\b|TimeoutError|AbortError|请求超时|Request timed out|timed?\s*out|没有响应|did not respond|socket hang up|other side closed|connection reset|getaddrinfo/i;

/** 给用户看的关注项失败说明（原始报错留在 item.error 里给助手看）。 */
export function watchErrorText(error: string): string {
  if (TRANSIENT_WATCH_ERROR.test(error)) return t("无法连接，可能是网络暂时不稳定，下次将重试");
  if (/\b404\b/.test(error)) return t("地址不存在，可能填写有误或已删除，可在对话中要求助手修改");
  return t("查询失败：{error}", { error });
}

function kindText(kind: FeedWatchItem["kind"]): string {
  if (kind === "github") return t("GitHub 仓库");
  if (kind === "rss") return t("RSS");
  if (kind === "page") return t("网页更新");
  return t("搜索词");
}

function WatchItemRow({
  item,
  assistantId,
  onUnwatch,
}: {
  item: FeedWatchItem;
  assistantId: string;
  onUnwatch: (assistantId: string, itemId: string) => void;
}) {
  return (
    <div className="watch-item">
      <span className={`watch-kind kind-${item.kind}`}>{kindText(item.kind)}</span>
      <div className="watch-main">
        <div className="watch-target">{item.target}</div>
        <div className="watch-why">{item.why}</div>
        <div className={`watch-status${!item.paused && item.error ? " watch-status-error" : ""}`}>
          {watchStatusText(item)}
        </div>
      </div>
      <div className="watch-unwatch">
        {item.paused && <button type="button" className="hob-btn hob-btn-sm" onClick={() => void resumeWatchFeed(assistantId, item.id)}>{t("恢复关注")}</button>}
        <button
          type="button"
          className="hob-btn hob-btn-sm"
          onClick={() => onUnwatch(assistantId, item.id)}
        >
          {t("取消关注")}
        </button>
      </div>
    </div>
  );
}

function UnwatchedItemRow({
  entry,
  onRestore,
  onDismiss,
}: {
  entry: UnwatchedFeedEntry;
  onRestore: (assistantId: string, itemId: string) => void;
  onDismiss: (assistantId: string, itemId: string) => void;
}) {
  const { item, assistantId } = entry;
  return (
    <div className="watch-item watch-item-removed" role="status">
      <span className={`watch-kind kind-${item.kind}`}>{kindText(item.kind)}</span>
      <div className="watch-main">
        <div className="watch-target">{item.target}</div>
        <div className="watch-why">{item.why}</div>
        <div className="watch-status">
          {t("已取消关注 · {status}", { status: watchStatusText(item) })}
        </div>
      </div>
      <div className="watch-unwatch">
        <button
          type="button"
          className="hob-btn hob-btn-sm"
          aria-label={t("恢复关注「{target}」", { target: item.target })}
          onClick={() => onRestore(assistantId, item.id)}
        >
          {t("恢复关注")}
        </button>
        <button
          type="button"
          className="hob-btn hob-btn-sm"
          aria-label={t("收起「{target}」的恢复提示", { target: item.target })}
          onClick={() => onDismiss(assistantId, item.id)}
        >
          {t("收起")}
        </button>
      </div>
    </div>
  );
}

/**
 * 关注清单：动态页展示全部助手（按助手分组），右栏只传 assistantId 展示该助手的条目。
 * 每一项写清类型、目标、为什么盯、最近状态，并提供「取消关注」。
 * 取消关注后在原位保留恢复入口（可显式收起），不自动超时消失。
 */
export function FeedWatchList({
  view,
  error,
  assistantId,
  emptyText,
  onRetry,
  onEmptyAction,
  onUnwatch,
  unwatchedItems,
  onRestoreUnwatched,
  onDismissUnwatched,
}: {
  view: FeedWatchView | null;
  error: string | null;
  assistantId?: string;
  emptyText?: string;
  onRetry?: () => void;
  onEmptyAction?: () => void;
  onUnwatch?: (assistantId: string, itemId: string) => void;
  unwatchedItems?: UnwatchedFeedEntry[];
  onRestoreUnwatched?: (assistantId: string, itemId: string) => void;
  onDismissUnwatched?: (assistantId: string, itemId: string) => void;
}) {
  const storeUnwatched = useAppSelect((s) => s.unwatchedFeedItems ?? EMPTY_UNWATCHED);
  const storeOrder = useAppSelect((s) => s.feedWatchOrder ?? EMPTY_ORDER);
  const removedList = unwatchedItems ?? storeUnwatched;
  const handleUnwatch = onUnwatch ?? ((aid: string, itemId: string) => { void unwatchFeed(aid, itemId); });
  const handleRestore = onRestoreUnwatched ?? ((aid: string, itemId: string) => { void restoreUnwatchedFeedEntry(aid, itemId); });
  const handleDismiss = onDismissUnwatched ?? ((aid: string, itemId: string) => { dismissUnwatchedFeed(aid, itemId); });
  if (error) {
    return (
      <ErrorState
        size={assistantId ? "compact" : "page"}
        title={t("关注清单加载失败")}
        error={error}
        onRetry={onRetry}
      />
    );
  }
  if (!view) {
    return <DelayedSkeleton kind="list" compact={Boolean(assistantId)} />;
  }
  if (assistantId) {
    const items = view.groups.find((group) => group.assistantId === assistantId)?.items ?? [];
    const removedForAssistant = removedList.filter((entry) => entry.assistantId === assistantId);
    const rows = mergeWatchRows(items, removedForAssistant, storeOrder[assistantId]);
    if (!rows.length) {
      return <EmptyState size="compact" icon="eye" title={emptyText ?? t("这个助手还没有关注的东西")} />;
    }
    return (
      <div className="group-card sidebar-card-group watch-card">
        {rows.map((row) =>
          row.kind === "active"
            ? <WatchItemRow key={row.key} item={row.item} assistantId={assistantId} onUnwatch={handleUnwatch} />
            : <UnwatchedItemRow key={row.key} entry={row.entry} onRestore={handleRestore} onDismiss={handleDismiss} />,
        )}
      </div>
    );
  }
  const mergedGroups = view.groups.map((group) => ({
    assistantId: group.assistantId,
    assistantName: group.assistantName,
    items: group.items,
  }));
  const seenGroupIds = new Set(mergedGroups.map((group) => group.assistantId));
  for (const entry of removedList) {
    if (seenGroupIds.has(entry.assistantId)) continue;
    seenGroupIds.add(entry.assistantId);
    mergedGroups.splice(Math.min(entry.groupIndex, mergedGroups.length), 0, {
      assistantId: entry.assistantId,
      assistantName: entry.assistantName,
      items: [],
    });
  }
  if (!mergedGroups.length) {
    return (
      <EmptyState
        icon="eye"
        title={emptyText ?? t("暂无关注清单")}
        action={onEmptyAction ? { label: t("去和 Hob 聊聊"), onClick: onEmptyAction } : undefined}
      />
    );
  }
  return (
    <div className="watch-groups">
      {mergedGroups.map((group) => {
        const removedForAssistant = removedList.filter((entry) => entry.assistantId === group.assistantId);
        const rows = mergeWatchRows(group.items, removedForAssistant, storeOrder[group.assistantId]);
        return (
          <div className="watch-group" key={group.assistantId}>
            <div className="watch-head">{group.assistantName}</div>
            <div className="group-card watch-card">
              {rows.map((row) =>
                row.kind === "active"
                  ? <WatchItemRow key={row.key} item={row.item} assistantId={group.assistantId} onUnwatch={handleUnwatch} />
                  : <UnwatchedItemRow key={row.key} entry={row.entry} onRestore={handleRestore} onDismiss={handleDismiss} />,
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
