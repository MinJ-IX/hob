// 单轮回复的执行过程（桌面右侧宽抽屉 / 手机全屏），样式与步骤渲染复用任务详情。
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { useLeave } from "../motion.ts";
import { procRows } from "../run-steps.ts";
import {
  closePanelPages,
  compactAssistant,
  loadTurnTranscript,
  sessionBusy,
  shallow,
  togglePreviewFull,
  turnKey,
  useAppSelect,
  type PanelPage,
  type State,
} from "../store.ts";
import { clock, fmtDuration, fmtWhen } from "../util.ts";
import { PanelHead } from "./PanelHead.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { Details, NowHead, ProcessSection, StageBars, StageHead, StateHead, Summary, nowOf, useModelName, useNow, useProcess } from "./RunPage.tsx";
import { CompactContextButton } from "./ContextMeter.tsx";
import { fmtClock } from "../run-steps.ts";

/** 超过该时长无新步骤推进时，概要的状态下面写一行提醒。 */
const STALE_FOOT_MS = 2 * 60_000;

const pickNoopTop = (): PanelPage | undefined => undefined;
const pickTopPanel = (s: State): PanelPage | undefined => s.panelStack.at(-1);

export const TurnOverlay = memo(function TurnOverlay({
  embedded = false,
  page,
  leaving = false,
}: {
  embedded?: boolean;
  page?: PanelPage;
  leaving?: boolean;
}) {
  const storeTop = useAppSelect(page ? pickNoopTop : pickTopPanel);
  const top = page ?? storeTop;
  const detail = top?.kind === "turn" ? top : null;
  const presence = useLeave(Boolean(detail), 180);
  const last = useRef(detail);
  if (detail) last.current = detail;

  const shown = detail ?? last.current;
  if (!presence.mounted || !shown) return null;
  return (
    <div className={`${embedded ? "jd-embedded" : "jd-overlay"}${presence.leaving ? " leaving" : ""}`} onClick={embedded ? undefined : closePanelPages}>
      <div className="jd" onClick={(event) => event.stopPropagation()}>
        <TurnDetail
          key={`${shown.groupId ?? ""}:${shown.assistantId}:${shown.topicId ?? ""}:${shown.itemId ?? "current"}`}
          assistantId={shown.assistantId}
          groupId={shown.groupId}
          topicId={shown.topicId}
          itemId={shown.itemId}
          full={page ? Boolean(shown.full) : undefined}
          frozen={leaving || presence.leaving}
        />
      </div>
    </div>
  );
}, (prev, next) => {
  if (next.leaving) return true;
  return prev.embedded === next.embedded && prev.page === next.page && prev.leaving === next.leaving;
});

const TurnDetail = memo(function TurnDetail({
  assistantId,
  groupId,
  topicId,
  itemId,
  full: fullProp,
}: {
  assistantId: string;
  groupId?: string;
  topicId?: string;
  itemId?: string;
  full?: boolean;
  frozen?: boolean;
}) {
  const key = turnKey(assistantId, itemId, { topicId, groupId });
  const pick = useCallback(
    (s: State) => {
      const top = s.panelStack.at(-1);
      const turn = s.turns[key];
      const ownerId = assistantId || turn?.assistantId || "";
      // 这段会话现在是不是在压缩上下文：跟着活动状态走（刷新后从概要恢复，之后跟事件）
      const activity = groupId
        ? s.groupActivity[groupId]?.[assistantId]
        : topicId
          ? s.assistantTopics.find((topic) => topic.id === topicId)?.activity
          : s.assistants.find((a) => a.id === ownerId)?.activity;
      return {
        turn,
        loading: Boolean(s.turnLoading[key]),
        error: s.turnErrors[key] ?? null,
        owner: ownerId ? s.assistants.find((a) => a.id === ownerId) : undefined,
        full: fullProp !== undefined ? fullProp : Boolean(top?.kind === "turn" && top.full),
        compacting: activity?.state === "compacting",
        busy: Boolean(turn?.running) || sessionBusy(s, ownerId, { topicId, groupId }),
      };
    },
    [key, assistantId, groupId, topicId, fullProp],
  );
  const { turn, loading, error, owner, full, compacting, busy } = useAppSelect(pick, shallow);
  const now = useNow(Boolean(turn?.running));
  const process = useProcess(false);
  // 回复结束后过程就是这一页的正文：展开着；正在回复时收起，只露出最近几条
  const done = Boolean(turn && !turn.running);
  useEffect(() => process.setListOpen(done), [done]);
  const model = useModelName(turn?.model);

  const startedAt = turn?.startedAt ?? "";
  const rows = useMemo(() => (turn ? procRows(turn.steps, turn.startedAt, turn.running) : []), [turn?.steps, turn?.startedAt, turn?.running]);
  const elapsedMs = turn ? (turn.running ? Math.max(0, now - Date.parse(startedAt)) : (turn.durationMs ?? 0)) : 0;
  const tools = rows.filter((row) => row.type === "tool").length;
  const current = nowOf(rows);

  const lastAt = turn?.lastStepAt ?? turn?.startedAt;
  const idleMs = turn?.running && lastAt ? Math.max(0, now - Date.parse(lastAt)) : 0;
  const idleMins = Math.floor(idleMs / 60_000);
  const stale = Boolean(turn?.running && idleMs >= STALE_FOOT_MS);
  const when = turn
    ? turn.running
      ? t("{when} 开始回复", { when: fmtWhen(turn.startedAt) })
      : `${fmtWhen(turn.startedAt)} – ${clock(new Date(Date.parse(turn.startedAt) + (turn.durationMs ?? 0)))}`
    : "";

  return (
    <>
      <PanelHead className="jdhead" title={<span className="t">{t("执行过程")}</span>} close>
        <button className="hob-icon-btn fp-act fp-wide-btn" title={t("切换全宽")} onClick={togglePreviewFull}>
          <Icon name={full ? "shrink" : "expand"} size={17} />
        </button>
      </PanelHead>
      <div className="jdbody">
        {!turn && loading ? (
          <DelayedSkeleton kind="list" compact count={5} />
        ) : !turn && error ? (
          <ErrorState
            size="compact"
            title={t("无法加载执行过程")}
            error={error}
            onRetry={() => void loadTurnTranscript(assistantId, itemId, { topicId, groupId })}
          />
        ) : !turn ? (
          <EmptyState size="compact" icon="tasks" title={t("还没有执行步骤")} />
        ) : (
          <>
            <StageHead assistantId={owner?.id} sprite={owner?.sprite} name={owner?.name} when={when} />
            <Summary
              head={turn.running ? <NowHead label={current.label} obj={current.obj} mono={current.mono} /> : <StateHead tone="text" text={t("已回复")} />}
              time={turn.running ? fmtClock(elapsedMs) : fmtDuration(elapsedMs)}
              note={stale ? (idleMins >= 1 ? t("上一步 {n} 分钟前", { n: idleMins }) : t("上一步 刚刚")) : undefined}
              noteTone="warn"
              count={tools}
              model={model}
              contextPercent={turn.contextPercent}
              compacting={compacting}
              action={groupId ? undefined : (
                <CompactContextButton
                  compacting={compacting}
                  busy={busy}
                  onCompact={() => compactAssistant(assistantId, topicId ? { topicId } : undefined)}
                />
              )}
            >
              {tools ? <StageBars rows={rows} elapsedMs={elapsedMs} onPick={process.reveal} /> : null}
            </Summary>
            <Details>
              <ProcessSection rows={rows} elapsedMs={elapsedMs} cwd={turn.cwd} process={process} live={turn.running} />
            </Details>
          </>
        )}
      </div>
    </>
  );
}, (prev, next) => {
  if (next.frozen) return true;
  return (
    prev.assistantId === next.assistantId &&
    prev.groupId === next.groupId &&
    prev.topicId === next.topicId &&
    prev.itemId === next.itemId &&
    prev.full === next.full &&
    prev.frozen === next.frozen
  );
});
