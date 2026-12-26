// 右栏：进行中的任务 + 定时任务列表 / 定时任务编辑 / 助手设置 / 应用设置。
import { currentLocale, t, tIn } from "../../../shared/i18n.ts";
import { Select } from "./Select.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { DelayedText, Empty } from "./Empty.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { DetailRow } from "./DetailRow.tsx";
import { lazy, memo, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMenu } from "./use-menu.ts";
import { skillUsage } from "../skill-usage.ts";
import { skillOriginText } from "../skill-origin.ts";
import { activityParts } from "../../../shared/activity-text.ts";
import type { PluginView, ActivityLine, Assistant, AssistantTopicSummary, EffectiveRule, Face, GroupProfile, GroupSummary, LookPatch, ModelInfo, ModelsView, Routine, Rule, ThinkingLevel, TopicConfigView } from "../../../shared/types.ts";
import { readGroupDefaultModel } from "../../../shared/group-models.ts";
import { Icon } from "../icons.tsx";
import { BrandIcon, brandForRef } from "../brand-icons.tsx";
import { assistantStatus, followingModel, formatNext, nextRoutine, sidebarJobs } from "../sidebar-data.ts";
import { PanelRootDetails } from "./PanelRootDetails.tsx";
import { PluginIcon } from "./Plugins.tsx";
import { fitThinking, modelName, rosterOptions, usableRoster } from "../model-list.ts";
import { COLOR_IDS, COLORS, parseSprite } from "../../../shared/sprites.ts";
import { PRESET_FACES, faceSprite } from "../../../shared/faces.ts";
import { lookOf } from "../../../shared/look.ts";
import { avatarName, canGenerateAvatars, characterForFace, getAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { Avatar } from "../sprites.tsx";
import { useLeave } from "../motion.ts";
import { useDesktopScreens } from "../desktop-screens.ts";
import { getSelectedScreen, openDesktopFullscreen, setSelectedScreenForSession } from "../ui-state.ts";
import {
  addAssistantTopicRule,
  addRule,
  archiveGroup,
  assistantSessionKey,
  backPanel,
  changeAssistantSkill,
  createRoutine,
  deleteAssistantTopicRule,
  deleteRule,
  deleteRoutine,
  enableAssistantTopics,
  jumpToJob,
  jumpToDelegation,
  loadPlugins,
  patchPlugin,
  loadModels,
  loadKnowledge,
  loadAssistantSkills,
  loadAssistantTopicConfig,
  loadGroupProfile,
  openKnowledge,
  openFilePreview,
  archiveAssistant,
  openAssistantPanel,
  openGroupSettings,
  openMemberPanel,
  openJob,
  openJobs,
  openNewRoutine,
  openRoutine,
  openSettingsSection,
  openSidebarPage,
  patchAssistant,
  patchAssistantTopicConfig,
  patchGroup,
  patchGroupMemberModels,
  resetAssistantTopicRule,
  resetGroupRule,
  setNotice,
  updateAssistantTopicRule,
  updateRule,
  runRoutine,
  saveRoutine,
  openAssistantField,
  openAssistantPick,
  deleteAssistantFace,
  createAssistantFace,
  designAvatarSeries,
  showNowWide,
  setNowWide,
  takeDesktopInPanel,
  closeDesktopTake,
  panelLogin,
  finishLoginDesktop,
  closeLoginDesktop,
  toggleNowWide,
  useApp,
  subscribeEvents,
  writeAssistantLook,
  type AssistantField,
  type AssistantPick,
  type PanelPage,
  ensureFeedWatch,
} from "../store.ts";
import { cronText, fmtElapsed, fmtWhen, parseCron, routineRunUsage, scheduleCron, timePointText, WEEK, type Schedule } from "../util.ts";
import { CollapsePanelButton, PanelHead } from "./PanelHead.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { desktopUserWhere, panelAssistant, panelDesk } from "../panel-stack.ts";
import { AttrAction, AttrEditor, AttrRow, AttrText, AttrToggle, PickRow, firstLine } from "./AssistantRows.tsx";
import { DesktopWakeTracker } from "../desktop-wake.ts";
import { DELEGATION_STATUS, JOB_STATUS, StatusTag, jobStatusIcon } from "./status-meta.tsx";
import { GroupCluster, membersOf } from "./Groups.tsx";
import { ChannelRow } from "./ChannelRow.tsx";
import { FeedWatchList } from "./FeedWatchList.tsx";
import { PlaceJobs, TopicClose } from "./Topics.tsx";
import { topicsOf } from "../topics.ts";
import { isFollowUpRoutine } from "../../../shared/proactive.ts";

// noVNC 要顶层 await，单独分包按需加载
const DesktopMini = lazy(() => import("./DesktopView.tsx").then((m) => ({ default: m.DesktopMini })));
const DesktopScreen = lazy(() => import("./DesktopView.tsx").then((m) => ({ default: m.DesktopView })));

const desktopWakeTracker = new DesktopWakeTracker();

/** 长文本编辑页的标题。 */
function assistantFieldTitle(field: AssistantField): string {
  return field === "dutyLong" ? t("详细职责") : t("补充提示词");
}

/** 选择类属性点开后那一层的标题。 */
function assistantPickTitle(field: AssistantPick): string {
  if (field === "conversationModel") return t("对话模型");
  if (field === "workModel") return t("默认任务模型");
  if (field === "allowed") return t("可分派的模型");
  return t("代表色");
}

export const Panel = memo(function Panel({ mobile = false, page }: { mobile?: boolean; page?: PanelPage | null; leaving?: boolean }) {
  const s = useApp();
  const top = page === undefined ? s.panelStack.at(-1) : page;
  const panel = top && top.kind !== "job" && top.kind !== "jobs" && top.kind !== "file" ? top : { kind: "now" as const };
  // 群成员页和助手的根页长得一样，只是讲的是那个成员、头部带返回
  const member = panel.kind === "member";
  const kind = member ? "now" : panel.kind;
  // 选中群时右栏的根页是群信息（推进了成员页时除外）
  const memberOpen = s.panelStack.some((item) => item.kind === "member");
  const group = s.gsel && !member ? s.groups.find((g) => g.id === s.gsel) : undefined;
  const scopedPanel = panel.kind === "routines" || panel.kind === "skills" || panel.kind === "rules" || panel.kind === "topicRules" || panel.kind === "topicModels" || panel.kind === "newRoutine";
  const groupScope = scopedPanel ? (("groupId" in panel ? panel.groupId : undefined) ?? (!memberOpen ? s.gsel ?? undefined : undefined)) : undefined;
  const assistantTopic = !group && !member && s.sel && s.tsel ? (s.assistantTopics ?? []).find((item) => item.id === s.tsel && item.assistantId === s.sel) : undefined;
  const topicScope = panel.kind === "routines" || panel.kind === "topicRules" || panel.kind === "topicModels" || panel.kind === "newRoutine"
    ? (("topicId" in panel ? panel.topicId : undefined) ?? (!group && !memberOpen ? s.tsel ?? undefined : undefined))
    : undefined;
  const [rootScrolled, setRootScrolled] = useState(false);
  const selectedAssistant = s.profiles[panelAssistant(s.panelStack, s.sel)]?.assistant ?? s.assistants.find((a) => a.id === (panelAssistant(s.panelStack, s.sel)));
  const desktop = useDesktopScreens();
  const hasLogin = Boolean(panelLogin(s));
  const rootDesk = panelDesk(s.panelStack, s.sel, s.gsel, s.groups, desktop, s.tsel ? { topicId: s.tsel } : undefined, Boolean(!s.gsel && !s.tsel && selectedAssistant?.topics));
  const focus = !mobile && kind === "now" && (hasLogin || (s.nowWide && (rootDesk.awake || Boolean(s.deskTake))));
  useEffect(() => setRootScrolled(false), [s.sel, s.gsel, s.tsel]);
  const title = panel.kind === "routine" ? s.routines.find((r) => r.id === panel.id)?.name ?? t("定时任务") : panel.kind === "assistantField" ? assistantFieldTitle(panel.field) : panel.kind === "assistantPick" ? assistantPickTitle(panel.field) : kind === "newRoutine" ? t("新建定时任务") : kind === "routines" ? t("定时任务") : kind === "watch" ? t("关注") : kind === "skills" ? t("技能") : kind === "knowledge" ? t("知识库") : kind === "rules" || kind === "topicRules" ? t("规则") : kind === "topicModels" ? t("模型") : kind === "now" ? (group ? t("群信息") : member ? t("助手信息") : assistantTopic ? t("话题信息") : t("助手信息")) : kind === "groupSettings" ? t("编辑群") : t("编辑助手");
  return (
    <aside className={`panel${focus ? " desktop-focus" : ""}`} onScroll={(event) => { if (kind === "now") { const card = event.currentTarget.querySelector(".sidebar-card"); const head = event.currentTarget.querySelector(".phead"); setRootScrolled(!!card && !!head && card.getBoundingClientRect().bottom <= head.getBoundingClientRect().bottom); } }}>
      {!focus && !(page === null && s.panelStack.length > 1) ? <PanelHead className="phead" root={kind === "now" && !member} close={false} title={<span className="t">{kind === "now" && !group && !focus && rootScrolled && selectedAssistant ? <span className="sidebar-head-identity"><Avatar assistantId={selectedAssistant.id} sprite={selectedAssistant.sprite} size={24} />{selectedAssistant.name}</span> : title}</span>}>
        {kind === "now" && !group && !assistantTopic ? <button className="hob-icon-btn" title={t("编辑助手")} onClick={openAssistantPanel}><Icon name="edit" size={17} /></button> : null}
        {kind === "now" && group ? <button className="hob-icon-btn" title={t("编辑群")} onClick={() => openGroupSettings(group.parentId ?? group.id)}><Icon name="edit" size={17} /></button> : null}
        {kind === "routines" ? <button className="hob-icon-btn" title={t("新建定时任务")} onClick={openNewRoutine}><Icon name="plus" size={17} /></button> : null}
        {panel.kind === "routine" ? <button className="hob-btn hob-btn-primary hob-btn-sm" onClick={() => void runRoutine(panel.id)}>{t("立即运行")}</button> : null}
      </PanelHead> : null}
      <div className={`pbody sidebar-page-${kind}`}>
        {kind === "routine" ? (
          <RoutineEditor key={panel.kind === "routine" ? panel.id : ""} id={panel.kind === "routine" ? panel.id : ""} />
        ) : kind === "newRoutine" ? (
          <NewRoutine groupId={groupScope} topicId={topicScope} />
        ) : panel.kind === "groupSettings" ? (
          <GroupSettings id={panel.id} />
        ) : kind === "assistant" ? (
          <AssistantSettings key={panelAssistant(s.panelStack, s.sel)} />
        ) : panel.kind === "assistantField" ? (
          <AssistantFieldPage field={panel.field} />
        ) : panel.kind === "assistantPick" ? (
          <AssistantPickPage field={panel.field} />
        ) : kind === "routines" ? <RoutineList groupId={groupScope} topicId={topicScope} /> : kind === "watch" ? <AssistantWatch aid={panelAssistant(s.panelStack, s.sel)} /> : kind === "skills" ? <AssistantSkills aid={groupScope ?? panelAssistant(s.panelStack, s.sel)} /> : kind === "knowledge" ? <AssistantKnowledge aid={panelAssistant(s.panelStack, s.sel)} /> : kind === "rules" ? <AssistantRules aid={groupScope ?? panelAssistant(s.panelStack, s.sel)} group={!!groupScope} /> : kind === "topicRules" ? <TopicRules groupId={groupScope} assistantId={groupScope ? undefined : panelAssistant(s.panelStack, s.sel)} topicId={groupScope ? undefined : topicScope} /> : kind === "topicModels" ? <TopicModels groupId={groupScope} assistantId={groupScope ? undefined : panelAssistant(s.panelStack, s.sel)} topicId={groupScope ? undefined : topicScope} /> : group && !focus ? (
          group.parentId ? <><GroupPanel mobile={mobile} g={s.groups.find((g) => g.id === group.parentId) ?? group} topic={group} /><TopicClose topic={group} /></> : <GroupPanel mobile={mobile} g={group} />
        ) : (
          <>
            <PanelNow mobile={mobile} focus={focus} topic={assistantTopic}>{(desktopRow) => <>{!focus && member && s.gsel ? <GroupMemberModels aid={panelAssistant(s.panelStack, s.sel)} groupId={s.gsel} /> : null}{!focus ? <PanelRootDetails topicId={assistantTopic?.id} desktopRow={desktopRow} modelsRow={assistantTopic ? <TopicModelsRow assistantId={assistantTopic.assistantId} topic={assistantTopic} /> : undefined} channelRow={!member ? <ChannelRow node={assistantTopic ? { kind: "assistantTopic", assistantId: assistantTopic.assistantId, topicId: assistantTopic.id } : { kind: "assistant", assistantId: panelAssistant(s.panelStack, s.sel) }} /> : undefined} exportable={!member} /> : null}</>}</PanelNow>
            {!focus && assistantTopic ? <TopicClose topic={assistantTopic} /> : null}
          </>
        )}
      </div>
    </aside>
  );
}, (prev, next) => {
  if (next.leaving) return true;
  return prev.mobile === next.mobile && prev.page === next.page && prev.leaving === next.leaving;
});

function TopicModelsRow({ assistantId, topic }: { assistantId: string; topic: AssistantTopicSummary }) {
  const s = useApp();
  const config = s.assistantTopicConfigs?.[assistantSessionKey(assistantId, topic.id)];
  const hasOverrides = config?.value
    ? config.value.models.conversation.source === "topic" || config.value.models.work.source === "topic"
    : Boolean(topic.overrides?.models?.conversation || topic.overrides?.models?.work);
  return (
    <button onClick={() => openSidebarPage("topicModels", undefined, topic.id)}>
      <Icon name="layers" size={15} />
      <span>{t("模型")}</span>
      <small>{hasOverrides ? t("本话题") : t("跟随助手")}</small>
      <b>›</b>
    </button>
  );
}

/**
 * 右栏：群信息——群头像和名字、群主和人数、状态、负责什么、成员（任务模型下拉 + 头像忙碌点）、添加成员、结束这个群（话题为关闭这个话题）。
 * 成员的「设为群主 / 移出群」在成员行右边的 ⋯ 里（手机上一直看得见，桌面上悬停才出现）。
 */
function GroupPanel({ g, topic, mobile }: { g: GroupSummary; topic?: GroupSummary; mobile: boolean }) {
  const s = useApp();
  const members = membersOf(g, s.assistants);
  const owner = members.find((m) => m.id === g.ownerId);
  const target = topic ?? g;
  const places = topic ? [topic] : [g, ...topicsOf(s.groups, g.id)];
  const ids = places.map((place) => place.id);
  const busy = new Set(places.flatMap((place) => place.busy));
  const jobs = Object.values(s.jobs);
  const activeDelegations = Object.values(s.delegations).filter(
    (delegation) => (delegation.status === "running" || delegation.status === "waiting") && delegation.fromGroupId && (topic ? delegation.fromGroupId === topic.id : ids.includes(delegation.fromGroupId)),
  );
  const groupTopicTag = (fromGroupId?: string) => {
    if (topic || !fromGroupId || fromGroupId === g.id) return "";
    return s.groups.find((item) => item.id === fromGroupId)?.name ?? "";
  };
  const doing = (id: string) => jobs.filter((job) => job.groupId && ids.includes(job.groupId) && job.assistantId === id && (job.status === "running" || job.status === "queued" || job.status === "waiting")).length;
  const [adding, setAdding] = useState(false);
  const [ending, setEnding] = useState(false);
  const [view, setView] = useState<ModelsView | null>(null);
  const [memberModelError, setMemberModelError] = useState("");
  useEffect(() => { void loadModels().then(setView); }, []);
  useEffect(() => { setMemberModelError(""); }, [target.id]);
  const menu = useMenu();
  const replyMenu = useMenu();
  const picked = menu.menu ? s.assistants.find((a) => a.id === menu.menu!.id) : undefined;
  const resolved = s.groupProfiles[target.id];
  const settings = s.settings.settings.models;
  const modelNameOf = (ref: string) => modelName(ref, view?.models);
  const replyMode = target.replyMode ?? "owner";
  const replyIsTopic = Boolean(topic && (resolved?.value?.replyMode ? resolved.value.replyMode.source === "topic" : topic.overrides?.replyMode !== undefined));
  const replyLabel = replyMode === "all" ? t("全员回应") : t("群主回应");
  const groupReplyLabel = (g.replyMode ?? "owner") === "all" ? t("全员回应") : t("群主回应");

  const change = async (patch: { ownerId?: string; members?: string[] }) => {
    const failure = await patchGroup(g.id, patch);
    if (failure) setNotice(t("保存失败：{error}", { error: failure }));
    return !failure;
  };

  const changeReplyMode = async (mode: "owner" | "all" | null) => {
    const failure = await patchGroup(target.id, { replyMode: mode });
    if (failure) setNotice(t("保存失败：{error}", { error: failure }));
  };

  const topicDefaultModelText = (() => {
    if (!topic) return "";
    if (resolved?.error) return t("加载失败");
    const def = resolved?.value?.defaultModel;
    if (def) {
      if (def.source === "topic") return t("本话题 · {model}", { model: modelNameOf(def.pick.ref) });
      if (def.source === "group") return t("跟随群 · {model}", { model: modelNameOf(def.pick.ref) });
      return t("跟随各成员");
    }
    const topicPick = readGroupDefaultModel(topic.overrides?.models);
    if (topicPick) return t("本话题 · {model}", { model: modelNameOf(topicPick.ref) });
    const groupPick = readGroupDefaultModel(g.models);
    if (groupPick) return t("跟随群 · {model}", { model: modelNameOf(groupPick.ref) });
    return t("跟随各成员");
  })();

  return (
    <>
      <div className="group-card sidebar-card">
        <div className="sidebar-identity">
          <GroupCluster g={g} assistants={s.assistants} size={44} />
          <span>
            <strong>{topic ? topic.name : g.name}</strong>
            <small>{topic ? t("群「{group}」· 群主 · {name} · {n} 位成员", { group: g.name, name: owner?.name ?? g.ownerId, n: g.members.length }) : t("群主 · {name} · {n} 位成员", { name: owner?.name ?? g.ownerId, n: g.members.length })}</small>
          </span>
          <em className={busy.size ? "active" : ""}><span key={busy.size ? "busy" : "idle"}>{busy.size ? t("进行中") : t("空闲")}</span></em>
        </div>
        <div className="gpanel-origin"><small>{t("职责")}</small>{g.purpose || t("未填写")}</div>
        {topic ? (
          g.id !== topic.id && g.cwd ? (
            <div className="gpanel-origin"><small>{t("工作目录")} · {t("跟随群")}</small>{g.cwd}</div>
          ) : topic.cwd ? (
            <div className="gpanel-origin"><small>{t("工作目录")} · {t("本话题")}</small>{topic.cwd}</div>
          ) : null
        ) : g.cwd ? (
          <div className="gpanel-origin"><small>{t("工作目录")}</small>{g.cwd}</div>
        ) : null}
        {activeDelegations.map((delegation) => {
          const delegateTarget = s.assistants.find((assistant) => assistant.id === delegation.to);
          const fromTopic = groupTopicTag(delegation.fromGroupId);
          return <button className="sidebar-delegation" key={delegation.id} onClick={() => void jumpToDelegation(delegation.from, delegation.id, false)}>{delegateTarget ? <Avatar assistantId={delegateTarget.id} sprite={delegateTarget.sprite} size={22} /> : null}<span>{fromTopic ? `${fromTopic} · ` : ""}{t("交给「{name}」", { name: delegateTarget?.name ?? delegation.to })}</span><small><StatusTag meta={DELEGATION_STATUS[delegation.status]} /></small> ›</button>;
        })}
      </div>

      <PanelNow mobile={mobile} focus={false} deskOnly>
        {(desktopRow) => (
          <PanelRootDetails
            groupId={target.id}
            part="info"
            desktopRow={desktopRow}
            exportable
            modelsRow={topic ? (
              <button onClick={() => openSidebarPage("topicModels", target.id)}>
                <Icon name="layers" size={15} />
                <span>{t("模型")}</span>
                <small>{topicDefaultModelText}</small>
                <b>›</b>
              </button>
            ) : undefined}
            channelRow={<ChannelRow node={topic ? { kind: "groupTopic", topicId: topic.id } : { kind: "group", groupId: g.id }} />}
            replyModeRow={(
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={replyMenu.menu !== null}
                onClick={(event) => replyMenu.toggle("replyMode", event.currentTarget)}
              >
                <Icon name="reply" size={15} />
                <span>{t("未点名时")}</span>
                <small>{topic ? (replyIsTopic ? t("本话题 · {mode}", { mode: replyLabel }) : t("跟随群 · {mode}", { mode: replyLabel })) : replyLabel}</small>
                <b>›</b>
              </button>
            )}
          />
        )}
      </PanelNow>

      <PlaceJobs ids={ids} where={!topic} />

      <div className="group-card gmembers">
        {topic ? (
          <div className="gm-head">
            <span className="gm-title">{t("成员")}</span>
            <small>{t("成员随群")}</small>
          </div>
        ) : <span className="gm-title">{t("成员")}</span>}
        {members.map((m) => {
          const count = doing(m.id);
          const speaking = busy.has(m.id);
          const statusText = count ? t("进行中 {n}", { n: count }) : speaking ? t("正在发言") : "";
          const effective = resolved?.value?.memberModels[m.id];
          const isOwnOverride = effective?.source === (topic ? "topicMember" : "member");
          const inherited = effective?.inherited;
          const follow = inherited ? followingModel(inherited.source, modelNameOf(inherited.pick.ref)) : undefined;
          const shownName = effective ? modelNameOf(effective.pick.ref) : "";
          const modelTitle = effective ? (isOwnOverride ? shownName : follow?.text ?? shownName) : undefined;
          return (
            <div className="gm-row" key={m.id}>
              {/* 点头像或名字：右栏进这个助手的信息页，返回回到群信息 */}
              <button
                className="gm-open"
                title={statusText ? `${t("{name}的设置", { name: m.name })} · ${statusText}` : t("{name}的设置", { name: m.name })}
                onClick={() => openMemberPanel(m.id)}
              >
                <span className="gm-avatar">
                  <Avatar assistantId={m.id} sprite={m.sprite} size={30} />
                  {count > 0 || speaking ? <i className="gm-dot" aria-hidden="true" /> : null}
                </span>
                <span className="gm-info">
                  <strong>{m.name}</strong>
                  <small>{m.id === g.ownerId ? t("群主 · {duty}", { duty: m.duty }) : m.duty}</small>
                </span>
                {statusText ? <span className="sr-only">{statusText}</span> : null}
              </button>
              <Select
                className={`gm-model-pick${!resolved?.value || !isOwnOverride ? " following" : ""}`}
                aria-label={t("{name}的模型", { name: m.name })}
                title={modelTitle}
                align="right"
                minPopupWidth={220}
                disabled={!resolved?.value}
                value={isOwnOverride ? effective.pick.ref : ""}
                displayIcon={resolved?.value && effective ? <BrandIcon size={16} brand={brandForRef(effective.pick.ref, view?.models, s.settings.settings.providers)} /> : undefined}
                displayLabel={resolved?.error ? t("加载失败") : !resolved?.value ? t("正在加载…") : shownName}
                onChange={(ref) => {
                  const thinking = fitThinking(
                    view?.models.find((model) => model.ref === ref),
                    settings.roster.find((entry) => entry.ref === ref)?.thinking ?? inherited?.pick.thinking ?? settings.conversation.thinking,
                  );
                  void patchGroupMemberModels(target.id, m.id, { model: ref ? { ref, thinking } : null }).then((failure) => {
                    setMemberModelError(failure ?? "");
                    if (!failure) void loadGroupProfile(target.id);
                  });
                }}
                options={[
                  {
                    value: "",
                    label: follow?.option ?? t("跟随"),
                    icon: <BrandIcon size={20} brand={brandForRef(inherited?.pick.ref ?? "", view?.models, s.settings.settings.providers)} />,
                  },
                  ...rosterOptions(settings.roster, isOwnOverride ? effective?.pick.ref : undefined, view?.models).map((option) => ({
                    ...option,
                    icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} />,
                  })),
                ]}
              />
              {/* 群主没有操作菜单：占住同样的宽度，状态和别的行对齐 */}
              {m.id === g.ownerId ? <i className="gm-dots gm-dots-gap" aria-hidden="true"><Icon name="more" size={18} /></i> : (
                <button className="gm-dots" aria-label={t("{name}的操作", { name: m.name })} onClick={(event) => menu.toggle(m.id, event.currentTarget)}><Icon name="more" size={18} /></button>
              )}
            </div>
          );
        })}
        {memberModelError ? <div className="badline gm-error">{t("保存失败：{error}", { error: memberModelError })}</div> : null}
        {adding ? (
          <div className="gm-add">
            <div className="gm-add-head">
              <span>{t("选一个助手加进群")}</span>
              <button onClick={() => setAdding(false)}>{t("取消")}</button>
            </div>
            {s.assistants.filter((a) => !g.members.includes(a.id)).map((a) => (
              <button key={a.id} className="gm-row gm-pick" onClick={() => void change({ members: [...g.members, a.id] }).then((ok) => { if (ok) setAdding(false); })}>
                <Avatar assistantId={a.id} sprite={a.sprite} size={30} />
                <span><strong>{a.name}</strong><small>{a.duty}</small></span>
                <em className="gm-pick-add"><Icon name="plus" size={14} />{t("加入")}</em>
              </button>
            ))}
            {s.assistants.every((a) => g.members.includes(a.id)) ? <div className="gm-empty">{t("所有助手均已加入此群")}</div> : null}
          </div>
        ) : (
          <button className="gm-row gm-add-row" onClick={() => setAdding(true)}>
            <span className="addi"><Icon name="plus" size={14} /></span>{t("添加成员")}
          </button>
        )}
      </div>

      <PanelRootDetails groupId={target.id} part="tabs" />

      {!topic ? (
        ending ? (
          <div className="group-card sidebar-card-group mergeconfirm">
            {t("结束「{name}」？群会归档，时间线与任务均保留，不会转交给其他助手。", { name: g.name })}
            <div className="acts">
              <button className="hob-btn hob-btn-primary" onClick={() => void archiveGroup(g.id)}>{t("确认结束")}</button>
              <button className="hob-btn" onClick={() => setEnding(false)}>{t("取消")}</button>
            </div>
          </div>
        ) : (
          <button className="gm-end" onClick={() => setEnding(true)}>{t("结束这个群")}</button>
        )
      ) : null}

      {picked && menu.menu ? createPortal(
        <div className="amenu" ref={menu.box}>
          <button onClick={() => { menu.close(); void change({ ownerId: picked.id }); }}>{t("设为群主")}</button>
          <button onClick={() => { menu.close(); void change({ members: g.members.filter((id) => id !== picked.id) }); }}>{t("移出群")}</button>
        </div>,
        document.body,
      ) : null}

      {replyMenu.menu ? createPortal(
        <div className="amenu select-popup" ref={replyMenu.box} role="menu" style={{ minWidth: 160 }}>
          {topic ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!replyIsTopic}
              aria-selected={!replyIsTopic}
              onClick={() => {
                replyMenu.close();
                if (replyIsTopic) void changeReplyMode(null);
              }}
            >
              <span>{t("跟随群（{mode}）", { mode: groupReplyLabel })}</span>
              {!replyIsTopic ? <Icon name="check" size={15} /> : null}
            </button>
          ) : null}
          {([
            { mode: "owner" as const, label: t("群主回应") },
            { mode: "all" as const, label: t("全员回应") },
          ]).map(({ mode, label }) => {
            const checked = topic ? replyIsTopic && replyMode === mode : replyMode === mode;
            return (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                aria-selected={checked}
                onClick={() => {
                  replyMenu.close();
                  if (!checked) void changeReplyMode(mode);
                }}
              >
                <span>{label}</span>
                {checked ? <Icon name="check" size={15} /> : null}
              </button>
            );
          })}
          {!topic ? <div className="amenu-note">{t("本群默认，没单独改过的话题都会用")}</div> : null}
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/** children 拿到云桌面行（空闲或别处正在用时才有），放进下面定时任务那组；打开全屏仍由这里管。 */
function PanelNow({ mobile, focus, deskOnly = false, topic, children }: { mobile: boolean; focus: boolean; deskOnly?: boolean; topic?: AssistantTopicSummary; children?: (desktopRow: ReactNode) => ReactNode }) {
  const s = useApp();
  // 群信息页上讲的是屏幕在跑的那个成员，其余就是右栏讲的那个助手
  const desktop = useDesktopScreens();
  const panelAid = panelAssistant(s.panelStack, s.sel);
  const panelAsst = s.profiles[panelAid]?.assistant ?? s.assistants.find((a) => a.id === panelAid);
  const sessionKey = s.gsel ? `g:${s.gsel}` : `a:${s.sel ?? ""}${topic ? `@${topic.id}` : ""}`;
  const [selectedScreen, setSelectedScreenState] = useState<string | null>(() => getSelectedScreen(sessionKey));
  const setSelectedScreen = (next: string | null) => {
    setSelectedScreenForSession(sessionKey, next);
    setSelectedScreenState(next);
  };
  const prevSession = useRef(sessionKey);
  const takeSession = useRef<string | null>(null);
  if (s.deskTake && takeSession.current === null) takeSession.current = sessionKey;
  if (!s.deskTake) takeSession.current = null;
  useEffect(() => {
    if (prevSession.current !== sessionKey) {
      prevSession.current = sessionKey;
      setSelectedScreenState(getSelectedScreen(sessionKey));
      if (s.deskTake) closeDesktopTake();
    }
  }, [sessionKey, s.deskTake]);
  const deskOf = panelDesk(
    s.panelStack,
    s.sel,
    s.gsel,
    s.groups,
    desktop,
    topic ? { topicId: topic.id } : undefined,
    Boolean(!s.gsel && !topic && panelAsst?.topics),
    selectedScreen,
  );
  const aid = deskOf.aid;
  const assistant = s.profiles[aid]?.assistant ?? s.assistants.find((a) => a.id === aid);
  const allJobs = Object.values(s.jobs);
  const scopedJobs = topic ? allJobs.filter((j) => j.assistantId === aid && !j.groupId && j.topicId === topic.id) : allJobs;
  const scopedApprovals = topic
    ? Object.values(s.approvals).filter((ap) => !ap.groupId && ap.topicId === topic.id)
    : Object.values(s.approvals);
  const scopedDelegations = topic ? [] : Object.values(s.delegations);
  const { running: job, last } = sidebarJobs(scopedJobs, aid);
  const status = assistant
    // 忙不忙看实时的那份：档案是打开时拉的，可能比「开始忙了」的消息晚到，会一直停在空闲
    ? assistantStatus({ id: aid, busy: (topic ?? s.assistants.find((a) => a.id === aid) ?? assistant).busy }, scopedJobs, scopedApprovals, scopedDelegations)
    : "空闲";
  const next = nextRoutine(
    s.routines.filter((r) => r.assistantId === aid && !r.groupId && (!topic || r.topicId === topic.id)),
    s.settings.settings.general.timezone,
  );
  const topicTag = (topicId?: string) => {
    if (!topicId || topic || !assistant?.topics) return "";
    const found = (s.assistantTopics ?? []).find((item) => item.id === topicId && item.assistantId === aid);
    return found ? t("「{name}」", { name: found.name }) : "";
  };

  // 屏幕没休眠就显示小屏（预览连接，不算在看）；休眠了、从没开过才收成一行入口。
  const screenId = deskOf.screenId;
  const desk = deskOf.awake;
  const multiScreen = deskOf.screens.length > 1 && (deskOf.screens.some((item) => item.running) || Boolean(desktop.connected));
  const distinctAssistants = new Set(deskOf.screens.map((item) => item.assistantId)).size > 1;
  const usedWhere = deskOf.status === "elsewhere" && deskOf.usedBy ? desktopUserWhere(deskOf.usedBy, s.groups, s.assistants, s.gsel, s.assistantTopics) : undefined;
  const activeEphemeralJobTitle = deskOf.status === "active" && deskOf.meta?.kind === "ephemeral"
    ? ((deskOf.meta.owner?.kind === "job" ? deskOf.meta.owner.title : undefined)
      ?? (() => {
        const jid = (screenId ? desktop.users[screenId] : undefined)?.find((user) => user.jobId)?.jobId;
        return jid ? s.jobs[jid]?.title : undefined;
      })())
    : undefined;
  const baseDeskLabel = deskOf.status === "active"
    ? (activeEphemeralJobTitle ? t("「{where}」正在用", { where: activeEphemeralJobTitle }) : t("实时"))
    : usedWhere
      ? t("「{where}」正在用", { where: usedWhere })
      : deskOf.keepRunning
        ? t("保持运行")
        : t("空闲");
  const deskLabel = (() => {
    const parts: string[] = [];
    if (deskOnly && assistant && deskOf.status === "active") parts.push(assistant.name);
    if (deskOf.meta?.kind === "ephemeral") parts.push(t("临时"));
    if (deskOf.meta?.loginIsolation === "isolated") parts.push(t("独立登录"));
    parts.push(baseDeskLabel);
    return parts.join(" · ");
  })();
  const asleepMeta = [
    deskOf.meta?.loginIsolation === "isolated" ? t("独立登录") : "",
    deskOf.keepRunning ? t("保持运行") : "",
    t("已休眠"),
  ].filter(Boolean).join(" · ");
  const desktopRow = !multiScreen && deskOf.status === "asleep" && screenId ? (
    <button onClick={() => openDesktopFullscreen({ mode: "view", screenId, sessionKey })}><Icon name="monitor" size={15} /><span>{t("云桌面")}</span><small>{asleepMeta}</small><b>›</b></button>
  ) : null;
  const currentPanel = s.panelStack.at(-1);
  const wakeEligible = !mobile && s.page === "main" && Boolean(s.sel ?? s.gsel) && (!currentPanel || currentPanel.kind === "member");
  const login = mobile ? null : panelLogin(s);
  const userViewingDesktop = Boolean(s.deskTake || login);
  useEffect(() => {
    // 接管会断开助手连接。此时自动收起会卸载桌面并交还控制权，
    // 所以等用户退出后再用最新占用状态决定是否收起或切屏。
    if (userViewingDesktop) return;
    const action = desktopWakeTracker.observe(
      desktop.screens,
      deskOf.watch,
      deskOf.activeWatch,
      wakeEligible,
      s.collapsed,
      s.nowWide,
      sessionKey,
      Boolean(desktop.connected),
    );
    if (desktopWakeTracker.lastWokenScreen) {
      setSelectedScreen(desktopWakeTracker.lastWokenScreen);
    }
    if (action === "restore") setNowWide(false);
    else if (action === "expand") showNowWide();
  }, [desktop.screens, desktop.connected, deskOf.watch.join(), deskOf.activeWatch.join(), wakeEligible, s.collapsed, s.nowWide, sessionKey, userViewingDesktop]);
  useEffect(() => () => desktopWakeTracker.unwatch(), []);
  const previousLines = useRef<ActivityLine[]>([]);
  if (job) previousLines.current = job.activity;
  const lines = (job?.activity ?? previousLines.current).slice(desk ? -2 : -8);
  const logPresence = useLeave(Boolean(job) && !desk);
  // 新活动行淡入；打开面板时已经有的行不动
  const keys = lines.map((l) => `${l.at}|${l.verb}|${l.text}`);
  const seen = useRef<Set<string> | null>(null);
  if (seen.current === null) seen.current = new Set(keys);
  const freshLines = new Set(keys.filter((k) => !seen.current!.has(k)));
  useEffect(() => {
    for (const k of keys) seen.current!.add(k);
  });

  const log = (cls: string, title: string, onClick: () => void) => (
    <button className={`screen ${cls}`} title={title} onClick={onClick}>
      {lines.map((line, i) =>
        line.verb === "$" ? (
          <div key={keys[i]} className={freshLines.has(keys[i]) ? "new" : undefined}>
            <span className="p">$</span> {line.text}
          </div>
        ) : (
          <div key={keys[i]} className={freshLines.has(keys[i]) ? "new" : undefined}>
            <span className="v">{activityParts(line)[0]}</span>
            {activityParts(line)[1]}
          </div>
        ),
      )}
      <div><span className="cur" /></div>
    </button>
  );

  // 电脑上原地接管：右栏展开成这块屏幕，左边对话还在；手机上全屏
  const take = () => {
    if (!screenId) return;
    if (mobile) openDesktopFullscreen({ mode: "take", screenId, sessionKey, usedBy: takeUsedWhere });
    else takeDesktopInPanel(screenId);
  };

  const screenTabs = multiScreen ? (
    <div className="now-screen-tabs" role="tablist" aria-label={t("云桌面屏幕")}>
      {deskOf.screens.map((item) => {
        const ownerName = s.assistants.find((a) => a.id === item.assistantId)?.name ?? item.assistantId;
        const ownerHasMany = deskOf.screens.filter((entry) => entry.assistantId === item.assistantId).length > 1;
        const ownLabel = item.meta.kind === "primary"
          ? t("主屏")
          : item.meta.kind === "named"
            ? (item.meta.name || item.id)
            : (item.meta.name || t("临时"));
        const label = distinctAssistants
          ? (item.meta.kind === "primary" && !ownerHasMany ? ownerName : `${ownerName} · ${ownLabel}`)
          : ownLabel;
        const active = item.id === screenId;
        const tooltip = [
          label,
          item.meta.kind === "ephemeral" ? t("临时屏幕") : "",
          item.meta.loginIsolation === "isolated" ? t("独立登录") : "",
          item.status === "active"
            ? t("实时")
            : item.keepRunning
              ? (item.running ? t("保持运行") : t("保持运行 · 已休眠"))
              : item.running
                ? t("运行中")
                : t("已休眠"),
        ].filter(Boolean).join(" · ");
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            title={tooltip}
            className={`now-screen-tab${active ? " on" : ""}`}
            onClick={() => setSelectedScreen(item.id)}
          >
            {item.status === "active"
              ? <span className="now-screen-dot active" aria-hidden="true" />
              : item.running
                ? <span className="now-screen-dot running" aria-hidden="true" />
                : null}
            <span className="now-screen-tab-label">{label}</span>
            {item.meta.loginIsolation === "isolated" ? <span className="now-screen-iso">{t("独立")}</span> : null}
          </button>
        );
      })}
    </div>
  ) : null;

  const asleepTitle = deskOf.meta?.kind === "named"
    ? t("云桌面 · {name}", { name: deskOf.meta.name || screenId || "" })
    : deskOf.meta?.kind === "ephemeral"
      ? t("云桌面 · {name}", { name: deskOf.meta.name || t("临时") })
      : t("云桌面 · {name}", { name: t("主屏") });

  const activeScreenUsers = screenId ? (desktop.users[screenId] ?? []) : [];
  const takeUsedWhere = activeScreenUsers.length > 0
    ? ((activeScreenUsers[0]!.jobId && s.jobs[activeScreenUsers[0]!.jobId]?.title) || desktopUserWhere(activeScreenUsers[0]!, s.groups, s.assistants, s.gsel, s.assistantTopics))
    : usedWhere;
  const openViewFullscreen = () => {
    if (screenId) openDesktopFullscreen({ mode: "view", screenId, sessionKey, usedBy: takeUsedWhere });
  };
  const openPreview = mobile ? openViewFullscreen : toggleNowWide;
  const openPreviewLabel = mobile ? t("全屏查看云桌面") : t("在侧栏展开");

  const deskBlock = <>
      {desk || multiScreen ? (
        <div className="now-desk">
          {screenTabs}
          {desk ? (
            <div className="now-screen">
              <button className="now-hit" title={openPreviewLabel} aria-label={openPreviewLabel} onClick={openPreview} />
              <Suspense fallback={null}><DesktopMini key={screenId} screen={screenId!} preview /></Suspense>
              <div className="now-top">
                <span className="now-live" title={deskLabel}><span className="now-live-text">{deskLabel}</span></span>
                <div className="now-acts">
                  {!mobile ? <button className="now-btn" title={t("在侧栏展开")} aria-label={t("在侧栏展开")} onClick={toggleNowWide}><Icon name="panel" size={15} /></button> : null}
                  <button className="now-btn" title={t("全屏")} aria-label={t("全屏查看云桌面")} onClick={openViewFullscreen}><Icon name="expand" size={15} /></button>
                  <button className="now-btn txt" title={t("接管云桌面")} onClick={take}><Icon name="pointer" size={14} />{t("接管")}</button>
                </div>
              </div>
            </div>
          ) : (
            <button type="button" className="now-asleep-row" onClick={() => screenId && openDesktopFullscreen({ mode: "view", screenId, sessionKey })}>
              <Icon name="monitor" size={15} />
              <span>{asleepTitle}</span>
              <small>{asleepMeta}</small>
              <b>›</b>
            </button>
          )}
          {desk && job ? log("strip", openPreviewLabel, openPreview) : null}
        </div>
      ) : null}
      {desktop.error ? <div className="badline">{t("云桌面状态读取失败：{error}", { error: desktop.error })}</div> : null}
    </>;

  // 群信息页：只放屏幕在跑的那个成员的小屏，身份和任务由群信息自己讲；非本会话占用时通过 children 放进信息卡
  if (deskOnly) return <>{desk || multiScreen ? <div className="group-card sidebar-card">{deskBlock}</div> : deskBlock}{children?.(desktopRow)}</>;

  // 登录卡点了「去登录」：右栏展开成对应屏幕，就地接管，「完成」就是登完
  if (focus && login) {
    const loginScreen = login.screenId ?? desktop.profiles[login.assistantId] ?? login.assistantId;
    const loginApprovalId = login.approvalId;
    return <div className="focus-desktop focus-login">
      <Suspense fallback={null}>
        <DesktopScreen
          key={`${loginApprovalId}:${loginScreen}`}
          embedded
          initialScreen={loginScreen}
          takeOver
          loginApprovalId={loginApprovalId}
          onDone={() => finishLoginDesktop(loginApprovalId, loginScreen)}
          onClose={() => closeLoginDesktop(loginApprovalId)}
        />
      </Suspense>
    </div>;
  }

  if (focus && s.deskTake && (s.deskTake === screenId || deskOf.watch.includes(s.deskTake) || takeSession.current === sessionKey)) return <div className="focus-desktop focus-login">
    <Suspense fallback={null}><DesktopScreen key={s.deskTake} embedded initialScreen={s.deskTake} takeOver usedBy={s.deskTake === screenId ? takeUsedWhere : undefined} onClose={closeDesktopTake} /></Suspense>
  </div>;

  if (focus && (desk || multiScreen)) return <div className="focus-desktop">
    <div className="focus-head"><strong>{assistant?.name}</strong>{desk ? <span className="focus-live">{deskLabel}</span> : <span className="focus-asleep">{asleepMeta}</span>}<span className="sp" />
      <button className="hob-icon-btn" title={t("缩小右栏")} aria-label={t("缩小右栏")} onClick={toggleNowWide}><Icon name="shrink" size={17} /></button>
      <button className="hob-icon-btn" title={t("全屏")} aria-label={t("全屏查看云桌面")} onClick={() => screenId && openDesktopFullscreen({ mode: "view", screenId, sessionKey, usedBy: takeUsedWhere })}><Icon name="expand" size={17} /></button>
      {desk ? <button className="hob-icon-btn focus-take" title={t("接管云桌面")} onClick={take}><Icon name="pointer" size={14} />{t("接管")}</button> : null}
      <CollapsePanelButton />
    </div>
    {screenTabs}
    {desk ? (
      <div className="now-screen"><Suspense fallback={null}><DesktopMini key={screenId} screen={screenId!} /></Suspense></div>
    ) : (
      <div className="now-screen focus-asleep-stage">
        <div className="desktop-msg">
          <Icon name="monitor" size={22} />
          <span>{asleepTitle}</span>
          <button type="button" className="hob-btn hob-btn-primary" onClick={() => screenId && openDesktopFullscreen({ mode: "view", screenId, sessionKey })}>{t("唤醒屏幕")}</button>
        </div>
      </div>
    )}
    {job ? <button className="focus-job" onClick={() => openJob(job.id)}><span>{job.title}</span><small>{t("已进行 {time}", { time: fmtElapsed(job.startedAt ?? job.createdAt) })}</small></button> : null}
  </div>;

  return (
    <>
    <div className="group-card sidebar-card">
      {assistant ? <div className="sidebar-identity"><Avatar assistantId={assistant.id} sprite={assistant.sprite} size={44} /><span><strong>{assistant.name}</strong><small>{topic ? topic.name : assistant.duty}</small></span><em className={`${status !== "空闲" ? "active" : ""}${status === "等你处理" ? " needs" : ""}`}><span key={status}>{t(status)}</span></em></div> : null}
      {topic ? (
        assistant?.cwd ? (
          <div className="gpanel-origin"><small>{t("工作目录")} · {t("跟随助手")}</small>{assistant.cwd}</div>
        ) : topic.cwd ? (
          <div className="gpanel-origin"><small>{t("工作目录")} · {t("本话题")}</small>{topic.cwd}</div>
        ) : null
      ) : !assistant?.primary && assistant?.cwd ? (
        <div className="gpanel-origin"><small>{t("工作目录")}</small>{assistant.cwd}</div>
      ) : null}
      {deskBlock}
      {!desk ? <div className={`now-log${job ? " open" : ""}`} inert={!job}><div>{logPresence.mounted && job ? log("jd-open", t("打开任务详情"), () => openJob(job.id)) : logPresence.mounted ? log("jd-open", t("打开任务详情"), () => {}) : null}</div></div> : null}
      {job ? (
        <>
          <div className="caprow"><span className="cap">{[job.title, topicTag(job.topicId), job.routineId ? t("定时执行") : "", t("已进行 {time}", { time: fmtElapsed(job.startedAt ?? job.createdAt) })].filter(Boolean).join(" · ")}</span><button className="more" onClick={() => openJob(job.id)}>{t("任务详情")} ›</button></div>
        </>
      ) : <div className="sidebar-facts">{last ? <button onClick={() => openJob(last.id)}>{t("上次")} <span>{jobStatusIcon(last.status, 14)}<span>{last.title}{topicTag(last.topicId) ? ` · ${topicTag(last.topicId)}` : ""}</span></span><small>{fmtWhen(last.endedAt!)}</small></button> : null}{next ? <div>{t("下一次")} <span><span aria-hidden="true">⏱</span><span>{next.routine.name}{topicTag(next.routine.topicId) ? ` · ${topicTag(next.routine.topicId)}` : ""}</span></span><small>{formatNext(next.at, s.settings.settings.general.timezone)}</small></div> : null}</div>}

      {Object.values(s.delegations).filter((delegation) => !delegation.fromGroupId && delegation.from === aid && (topic ? delegation.fromTopicId === topic.id : true) && (delegation.status === "running" || delegation.status === "waiting")).map((delegation) => {
        const target = s.assistants.find((assistant) => assistant.id === delegation.to);
        const fromTopic = topicTag(delegation.fromTopicId);
        return <button className="sidebar-delegation" key={delegation.id} onClick={() => void jumpToDelegation(aid, delegation.id, false)}>{target ? <Avatar assistantId={target.id} sprite={target.sprite} size={22} /> : null}<span>{fromTopic ? `${fromTopic} · ` : ""}{t("交给「{name}」", { name: target?.name ?? delegation.to })}</span><small><StatusTag meta={DELEGATION_STATUS[delegation.status]} /></small> ›</button>;
      })}
    </div>
    {children?.(desktopRow)}
    </>
  );
}

function GroupSettings({ id }: { id: string }) {
  const s = useApp();
  const group = s.groups.find((item) => item.id === id);
  const [view, setView] = useState<ModelsView | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { void loadModels().then(setView); }, []);
  if (!group) return <Empty>{t("该群已不存在")}</Empty>;
  const save = async (patch: Parameters<typeof patchGroup>[1]) => { const failure = await patchGroup(id, patch); setError(failure ?? ""); return !failure; };
  const settings = s.settings.settings.models;
  return <>
    <div className="pgroup"><div className="bigav"><GroupCluster g={group} assistants={s.assistants} size={64} /></div>
      <div className="sech"><span>{t("基本信息")}</span></div><div className="group-card sidebar-card-group">
      {([ ["name", t("群名")], ["purpose", t("职责")] ] as const).map(([key, label]) => <div key={key}><div className="lbl">{label}</div><PanelText value={group[key] ?? ""} multiline={key === "purpose"} save={(value) => save({ [key]: value })} /></div>)}
      <AttrToggle label={t("放在顶部")} on={Boolean(group.pinnedAt)} onToggle={() => void save({ pinned: !group.pinnedAt })} />
      {group.cwd ? (
        <>
          <div className="lbl">{t("工作目录")}</div>
          <div className="field ro" title={group.cwd}>{group.cwd}</div>
          <div className="note">{t("创建时已绑定，群内及所有话题共用此目录，不可修改。")}</div>
        </>
      ) : null}
      </div></div>
    <div className="pgroup"><div className="sech"><span>{t("模型")}</span></div>
    <div className="group-card sidebar-card-group">{(() => {
      const current = readGroupDefaultModel(group.models);
      const nameOf = (ref: string) => modelName(ref, view?.models);
      return <div>
        <div className="lbl">{t("成员默认模型")}</div>
        <Select
          className={current ? undefined : "following"}
          aria-label={t("成员默认模型")}
          value={current?.ref ?? ""}
          displayLabel={current ? nameOf(current.ref) : t("跟随各成员")}
          displayIcon={current ? <BrandIcon size={20} brand={brandForRef(current.ref, view?.models, s.settings.settings.providers)} /> : undefined}
          onChange={(ref) => {
            const model = view?.models.find((item) => item.ref === ref);
            void save({ models: { default: ref ? { ref, thinking: fitThinking(model, settings.roster.find((entry) => entry.ref === ref)?.thinking ?? settings.conversation.thinking) } : null } });
          }}
          options={[
            { value: "", label: t("跟随各成员") },
            ...rosterOptions(settings.roster, current?.ref, view?.models).map((option) => ({
              ...option,
              icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} />,
            })),
          ]}
        />
      </div>;
    })()}
    <div className="note">{t("成员在本群单独设过的，按成员的；都没设，跟随助手自己的。")}</div></div></div>
    {error ? <div className="badline">{t("保存失败：{error}", { error })}</div> : null}
  </>;
}

function GroupMemberModels({ aid, groupId }: { aid: string; groupId: string }) {
  const s = useApp();
  const selected = s.groups.find((g) => g.id === groupId);
  const group = s.groups.find((g) => g.id === (selected?.parentId ?? groupId));
  const target = selected ?? group;
  const isTopic = Boolean(target?.parentId);
  const assistant = s.profiles[aid]?.assistant ?? s.assistants.find((a) => a.id === aid);
  const [view, setView] = useState<ModelsView | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { void loadModels().then(setView); if (target) void loadGroupProfile(target.id); }, [target?.id]);
  if (!group || !target || !assistant) return null;
  const resolved = s.groupProfiles[target.id];
  const settings = s.settings.settings.models;
  const name = (ref: string) => modelName(ref, view?.models);
  const effective = resolved?.value?.memberModels[aid];
  const inherited = effective?.inherited;
  const follow = inherited ? followingModel(inherited.source, name(inherited.pick.ref)) : undefined;
  const pick = effective?.source === (isTopic ? "topicMember" : "member") ? effective.pick : undefined;
  const label = tIn("群成员", "模型");
  return <div className="group-card sidebar-info group-member-models">
    <div className="group-member-models-head"><span>{t("在「{name}」里", { name: target.name })}</span><small>{isTopic ? t("只在本话题生效") : t("只在本群生效")}</small></div>
    <label className="group-member-model-row">
      <span>{label}</span><span className={pick ? "" : "following"}><BrandIcon size={20} brand={brandForRef(pick?.ref ?? inherited?.pick.ref ?? "", view?.models, s.settings.settings.providers)} /><span className="gm-model-text">{pick ? name(pick.ref) : follow ? follow.text : resolved?.error ? t("加载失败") : t("正在加载…")}</span></span><Icon name="updown" size={14} />
      <Select aria-label={label} value={pick?.ref ?? ""} onChange={(ref) => {
        const thinking = fitThinking(view?.models.find((model) => model.ref === ref), settings.roster.find((entry) => entry.ref === ref)?.thinking ?? inherited?.pick.thinking ?? settings.conversation.thinking);
        void patchGroupMemberModels(target.id, aid, { model: ref ? { ref, thinking } : null }).then((failure) => { setError(failure ?? ""); if (!failure) void loadGroupProfile(target.id); });
      }} options={[{ value: "", label: follow?.option ?? t("跟随"), icon: <BrandIcon size={20} brand={brandForRef(inherited?.pick.ref ?? "", view?.models, s.settings.settings.providers)} /> }, ...rosterOptions(settings.roster, pick?.ref, view?.models).map((option) => ({ ...option, icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} /> }))]} />
    </label>
    {error ? <div className="badline">{t("保存失败：{error}", { error })}</div> : null}
  </div>;
}

/** 停了的定时任务怎么说：列表和详情用同一句，详情后面再带时间。 */
function stoppedText(routine: Routine): string | undefined {
  if (routine.stopReason === "hit") return t("已触发，已停止");
  if (routine.stopReason === "finished") return t("已完成");
  if (routine.stopReason === "expiredWhileClosed") return t("已过期，已停止");
  return undefined;
}

function routineDetail(r: Routine, s: ReturnType<typeof useApp>) {
  const topic = r.groupId ? s.groups.find((g) => g.id === r.groupId) : undefined;
  const assistantTopic = !r.groupId && r.topicId ? (s.assistantTopics ?? []).find((item) => item.id === r.topicId && item.assistantId === r.assistantId) : undefined;
  const topicName = topic?.parentId ? topic.name : assistantTopic?.name;
  return <>{isFollowUpRoutine(r) ? `${t("跟进")} · ` : ""}{r.active ? <>{cronText(r.schedules[0] ?? "")}{r.check ? r.checks?.failing ? <> · <span className="rt-bad">{t("检查失败")}</span></> : ` · ${t("检查 {total} 次 · 触发 {hits} 次", { total: r.checks?.total ?? 0, hits: r.checks?.hits ?? 0 })}` : r.runs[0] ? <> · {t("上次")} {r.runs[0].status === "handed" ? t("交给群主") : <StatusTag meta={JOB_STATUS[r.runs[0].status]} />} {fmtWhen(r.runs[0].at)}</> : null}</> : stoppedText(r) ?? t("已暂停")}{topicName ? ` · ${t("发到话题「{name}」", { name: topicName })}` : ""}</>;
}

function AssistantWatch({ aid }: { aid: string }) {
  const s = useApp();
  useEffect(ensureFeedWatch, []);
  return (
    <>
      <div className="note">{t("助手列出来、代码定时去查的东西。不需要的可以直接取消关注；想新增或修改，在对话里跟助手说。")}</div>
      <FeedWatchList view={s.feedWatch} error={s.feedWatchError} assistantId={aid} />
    </>
  );
}

function RoutineList({ groupId, topicId }: { groupId?: string; topicId?: string }) {
  const s = useApp();
  const target = groupId ? s.groups.find((g) => g.id === groupId) : undefined;
  const isTopic = Boolean(target?.parentId);
  const routines = s.routines.filter((r) => groupId ? (isTopic ? r.groupId === groupId : r.groupId === groupId || s.groups.some((g) => g.id === r.groupId && g.parentId === groupId)) : r.assistantId === panelAssistant(s.panelStack, s.sel) && !r.groupId && (!topicId || r.topicId === topicId));
  return routines.length ? <div className="group-card sidebar-card-group card-rows">{routines.map((r) => <DetailRow key={r.id} leading={<Icon name={r.active ? "clock" : "pause"} size={18} />} title={r.name} detail={routineDetail(r, s)} onClick={() => openRoutine(r.id)} />)}</div> : <EmptyState size="compact" icon="clock" title={isTopic || topicId ? t("这个话题还没有定时任务") : groupId ? t("这个群还没有定时任务") : t("这个助手还没有定时任务")} action={{ label: t("新建定时任务"), onClick: openNewRoutine }} />;
}

function AssistantRules({ aid, group = false }: { aid: string; group?: boolean }) {
  const s = useApp();
  const rules = group ? s.groupProfiles[aid]?.value?.rules ?? [] : s.profiles[aid]?.rules ?? [];
  useEffect(() => { if (group) void loadGroupProfile(aid); }, [aid, group]);
  if (group && s.groupProfiles[aid]?.error) return <ErrorState size="compact" title={t("规则加载失败")} error={s.groupProfiles[aid].error} onRetry={() => void loadGroupProfile(aid)} />;
  return <>
    <div className="note">{t("每条写明处理方式，以及需要事先确认的情况。")}{group ? ` ${t("本群默认，没单独改过的话题都会用。")}` : ""}</div>
    {!rules.length ? <EmptyState size="compact" icon="rule" title={t("暂无规则")} /> : null}
    <div className="group-card sidebar-card-group card-rows">{rules.map((rule) => <RuleRow key={rule.id} aid={aid} rule={rule} />)}<RuleCreator aid={aid} /></div>
  </>;
}

function TopicRules({ groupId, assistantId, topicId }: { groupId?: string; assistantId?: string; topicId?: string }) {
  const s = useApp();
  const isGroup = Boolean(groupId);
  const configKey = assistantId && topicId ? assistantSessionKey(assistantId, topicId) : "";
  const resolved = isGroup ? s.groupProfiles[groupId!] : s.assistantTopicConfigs?.[configKey];
  useEffect(() => {
    if (groupId) void loadGroupProfile(groupId);
    else if (assistantId && topicId) void loadAssistantTopicConfig(assistantId, topicId);
  }, [groupId, assistantId, topicId]);
  if (isGroup ? !groupId : !assistantId || !topicId) return null;
  if (resolved?.error) return <ErrorState size="compact" title={t("规则加载失败")} error={resolved.error} onRetry={() => void (isGroup ? loadGroupProfile(groupId!) : loadAssistantTopicConfig(assistantId!, topicId!))} />;
  if (!resolved?.value) return <SidebarLoading />;
  const rules = resolved.value.rules;
  const hidden = resolved.value.hiddenRules ?? [];
  const parentLabel = isGroup ? t("跟随群") : t("跟随助手");
  const targetAid = groupId ?? assistantId!;
  const onUpdate = isGroup ? undefined : (id: string, text: string) => updateAssistantTopicRule(assistantId!, topicId!, { id, text });
  const onDelete = isGroup ? undefined : (id: string) => deleteAssistantTopicRule(assistantId!, topicId!, id);
  const onAdd = isGroup ? undefined : (text: string) => addAssistantTopicRule(assistantId!, topicId!, text);
  const onResetRule = (id: string) => isGroup ? void resetGroupRule(groupId!, id) : void resetAssistantTopicRule(assistantId!, topicId!, id);
  return <>
    <div className="note">{t("每条写明处理方式，以及需要事先确认的情况。")} {t("只在本话题生效")}</div>
    {!rules.length ? <EmptyState size="compact" icon="rule" title={t("暂无规则")} /> : null}
    <div className="group-card sidebar-card-group card-rows">
      {rules.map((rule) => (
        <RuleRow
          key={rule.id}
          aid={targetAid}
          rule={rule}
          topic
          parentLabel={parentLabel}
          onUpdate={onUpdate ? (text) => onUpdate(rule.id, text) : undefined}
          onDelete={onDelete ? () => onDelete(rule.id) : undefined}
          onReset={rule.from === "parent" && rule.changed ? () => onResetRule(rule.id) : undefined}
        />
      ))}
      <RuleCreator aid={targetAid} onAdd={onAdd} />
    </div>
    {hidden.length ? (
      <>
        <div className="lbl">{t("已在本话题停用")}</div>
        <div className="group-card sidebar-card-group card-rows hidden-rules">
          {hidden.map((rule) => (
            <div className="rule-wrap" key={rule.id}>
              <div className="rule">
                <span className="rule-text muted">{rule.text}</span>
                <span className="v">
                  <button type="button" className="rule-reset" onClick={() => onResetRule(rule.id)}>{t("恢复跟随")}</button>
                </span>
              </div>
            </div>
          ))}
        </div>
      </>
    ) : null}
  </>;
}

function TopicModels({ groupId, assistantId, topicId }: { groupId?: string; assistantId?: string; topicId?: string }) {
  const s = useApp();
  const isGroup = Boolean(groupId);
  const groupTopic = groupId ? s.groups.find((g) => g.id === groupId) : undefined;
  const parent = groupTopic?.parentId ? s.groups.find((g) => g.id === groupTopic.parentId) ?? groupTopic : groupTopic;
  const assistant = !isGroup && assistantId ? s.profiles[assistantId]?.assistant ?? s.assistants.find((a) => a.id === assistantId) : undefined;
  const assistantTopic = !isGroup && assistantId && topicId ? (s.assistantTopics ?? []).find((item) => item.id === topicId && item.assistantId === assistantId) : undefined;
  const [view, setView] = useState<ModelsView | null>(null);
  const [error, setError] = useState("");
  const configKey = assistantId && topicId ? assistantSessionKey(assistantId, topicId) : "";
  useEffect(() => {
    void loadModels().then(setView);
    if (groupId) void loadGroupProfile(groupId);
    else if (assistantId && topicId) void loadAssistantTopicConfig(assistantId, topicId);
  }, [groupId, assistantId, topicId]);
  if (isGroup ? (!groupTopic || !parent) : (!assistant || !assistantTopic)) return <Empty>{t("该话题已不存在")}</Empty>;
  const resolved = isGroup ? s.groupProfiles[groupId!] : s.assistantTopicConfigs?.[configKey];
  if (resolved?.error) return <ErrorState size="compact" title={t("加载失败")} error={resolved.error} onRetry={() => void (isGroup ? loadGroupProfile(groupId!) : loadAssistantTopicConfig(assistantId!, topicId!))} />;
  if (!resolved?.value) return <SidebarLoading />;
  const profile = resolved.value;
  const settings = s.settings.settings.models;
  const nameOf = (ref: string) => modelName(ref, view?.models);
  const members = isGroup && parent ? membersOf(parent, s.assistants) : [];

  if (isGroup) {
    const groupProfile = profile as GroupProfile;
    const def = groupProfile.defaultModel;
    const isTopicSet = def?.source === "topic";
    const inherited = def?.source === "topic" ? def.inherited : def?.source === "group" ? { source: "group" as const, pick: def.pick } : undefined;
    const inheritedName = inherited ? nameOf(inherited.pick.ref) : "";
    const followText = inherited ? t("跟随群 · {model}", { model: inheritedName }) : t("跟随各成员");
    const followOption = inherited ? t("跟随群（{name}）", { name: inheritedName }) : t("跟随各成员");
    const shownPick = def && def.source !== "eachMember" ? def.pick : undefined;
    const saveGroupDefault = (ref: string | null) => {
      const thinking = ref
        ? fitThinking(view?.models.find((item) => item.ref === ref), settings.roster.find((entry) => entry.ref === ref)?.thinking ?? inherited?.pick.thinking ?? settings.conversation.thinking)
        : undefined;
      void patchGroup(groupId!, { models: { default: ref ? { ref, thinking: thinking! } : null } }).then((failure) => {
        setError(failure ?? "");
        if (!failure) void loadGroupProfile(groupId!);
      });
    };
    const saveMember = (aid: string, ref: string | null) => {
      const inheritedMember = groupProfile.memberModels[aid]?.inherited;
      const thinking = ref
        ? fitThinking(view?.models.find((item) => item.ref === ref), settings.roster.find((entry) => entry.ref === ref)?.thinking ?? inheritedMember?.pick.thinking ?? settings.conversation.thinking)
        : undefined;
      void patchGroupMemberModels(groupId!, aid, { model: ref ? { ref, thinking: thinking! } : null }).then((failure) => {
        setError(failure ?? "");
        if (!failure) void loadGroupProfile(groupId!);
      });
    };
    return <>
      <div className="pgroup">
        <div className="sech"><span>{t("话题默认")}</span></div>
        <div className="group-card sidebar-card-group">
          <div>
            <div className="lbl tm-lbl">
              <span>{t("成员默认模型")}</span>
              {isTopicSet ? <button type="button" className="rule-reset" onClick={() => saveGroupDefault(null)}>{t("恢复跟随")}</button> : null}
            </div>
            <Select
              className={isTopicSet ? undefined : "following"}
              aria-label={t("成员默认模型")}
              value={isTopicSet ? def.pick.ref : ""}
              displayLabel={isTopicSet ? t("本话题 · {model}", { model: nameOf(def.pick.ref) }) : followText}
              displayIcon={shownPick ? <BrandIcon size={20} brand={brandForRef(shownPick.ref, view?.models, s.settings.settings.providers)} /> : undefined}
              onChange={(ref) => saveGroupDefault(ref || null)}
              options={[
                { value: "", label: followOption, icon: <BrandIcon size={20} brand={brandForRef(inherited?.pick.ref ?? "", view?.models, s.settings.settings.providers)} /> },
                ...rosterOptions(settings.roster, isTopicSet ? def.pick.ref : undefined, view?.models).map((option) => ({
                  ...option,
                  icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} />,
                })),
              ]}
            />
          </div>
        </div>
      </div>

      {members.length ? <div className="pgroup">
        <div className="sech"><span>{t("成员模型")}</span></div>
        <div className="group-card sidebar-card-group">
          {members.map((m) => {
            const effective = groupProfile.memberModels[m.id];
            const isTopicMember = effective?.source === "topicMember";
            const inheritedMember = effective?.inherited;
            const follow = inheritedMember ? followingModel(inheritedMember.source, nameOf(inheritedMember.pick.ref)) : undefined;
            const shownName = effective ? nameOf(effective.pick.ref) : "";
            return (
              <div key={m.id}>
                <div className="lbl tm-lbl">
                  <span className="tm-member"><Avatar assistantId={m.id} sprite={m.sprite} size={18} />{m.name}</span>
                  {isTopicMember ? <button type="button" className="rule-reset" onClick={() => saveMember(m.id, null)}>{t("恢复跟随")}</button> : null}
                </div>
                <Select
                  className={isTopicMember ? undefined : "following"}
                  aria-label={t("{name}的模型", { name: m.name })}
                  value={isTopicMember ? effective.pick.ref : ""}
                  displayLabel={isTopicMember ? t("本话题 · {model}", { model: shownName }) : follow?.text ?? shownName}
                  displayIcon={effective ? <BrandIcon size={20} brand={brandForRef(effective.pick.ref, view?.models, s.settings.settings.providers)} /> : undefined}
                  onChange={(ref) => saveMember(m.id, ref || null)}
                  options={[
                    { value: "", label: follow?.option ?? t("跟随"), icon: <BrandIcon size={20} brand={brandForRef(inheritedMember?.pick.ref ?? "", view?.models, s.settings.settings.providers)} /> },
                    ...rosterOptions(settings.roster, isTopicMember ? effective?.pick.ref : undefined, view?.models).map((option) => ({
                      ...option,
                      icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} />,
                    })),
                  ]}
                />
              </div>
            );
          })}
        </div>
      </div> : null}
      {error ? <div className="badline">{t("保存失败：{error}", { error })}</div> : null}
    </>;
  }

  const topicCfg = profile as TopicConfigView;
  const saveDefault = (key: "conversation" | "work", ref: string | null) => {
    const inherited = topicCfg.models?.[key]?.inherited;
    const thinking = ref
      ? fitThinking(view?.models.find((item) => item.ref === ref), settings.roster.find((entry) => entry.ref === ref)?.thinking ?? inherited?.pick.thinking ?? settings[key].thinking)
      : undefined;
    void patchAssistantTopicConfig(assistantId!, topicId!, { models: { [key]: ref ? { ref, thinking: thinking! } : null } }).then((failure) => {
      setError(failure ?? "");
    });
  };

  return <>
    <div className="pgroup">
      <div className="sech"><span>{t("话题默认")}</span></div>
      <div className="group-card sidebar-card-group">
        {([["conversation", t("对话模型")], ["work", t("默认任务模型")]] as const).map(([key, label]) => {
          const effective = topicCfg.models?.[key];
          const isTopicSet = effective?.source === "topic";
          const inherited = effective?.inherited;
          const inheritedName = inherited ? nameOf(inherited.pick.ref) : "";
          const followText = inherited
            ? inherited.source === "assistant"
              ? t("跟随助手 · {model}", { model: inheritedName })
              : t("跟随全局 · {model}", { model: inheritedName })
            : t("跟随助手");
          const followOption = inherited
            ? inherited.source === "assistant"
              ? t("跟随助手（{name}）", { name: inheritedName })
              : t("跟随全局（{name}）", { name: inheritedName })
            : t("跟随助手");
          const shownName = effective ? nameOf(effective.pick.ref) : "";
          const roster = key === "work" && assistant?.models?.allowed?.length
            ? settings.roster.filter((entry) => assistant.models!.allowed!.includes(entry.ref))
            : settings.roster;
          return (
            <div key={key}>
              <div className="lbl tm-lbl">
                <span>{label}</span>
                {isTopicSet ? <button type="button" className="rule-reset" onClick={() => saveDefault(key, null)}>{t("恢复跟随")}</button> : null}
              </div>
              <Select
                className={isTopicSet ? undefined : "following"}
                aria-label={label}
                value={isTopicSet ? effective.pick.ref : ""}
                displayLabel={isTopicSet ? t("本话题 · {model}", { model: shownName }) : followText}
                displayIcon={effective ? <BrandIcon size={20} brand={brandForRef(effective.pick.ref, view?.models, s.settings.settings.providers)} /> : undefined}
                onChange={(ref) => saveDefault(key, ref || null)}
                options={[
                  { value: "", label: followOption, icon: <BrandIcon size={20} brand={brandForRef(inherited?.pick.ref ?? "", view?.models, s.settings.settings.providers)} /> },
                  ...rosterOptions(roster, isTopicSet ? effective?.pick.ref : undefined, view?.models).map((option) => ({
                    ...option,
                    icon: <BrandIcon size={20} brand={brandForRef(option.value, view?.models, s.settings.settings.providers)} />,
                  })),
                ]}
              />
            </div>
          );
        })}
      </div>
    </div>
    {error ? <div className="badline">{t("保存失败：{error}", { error })}</div> : null}
  </>;
}

function ScheduleRow({
  value,
  onSave,
  onRemove,
}: {
  value: string;
  onSave: (next: string) => void;
  /** 不止一个执行时间时才能删 */
  onRemove?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const sch = parseCron(value);

  // 具体时间点只显示、能删；cron 编辑器改不了它
  if (timePointText(value)) {
    return (
      <div className="w">
        <Icon name="clock" size={15} />
        {cronText(value)}
        {onRemove ? (
          <button className="hob-btn hob-btn-danger" style={{ marginLeft: "auto" }} onClick={onRemove}>
            {t("删除")}
          </button>
        ) : null}
      </div>
    );
  }

  if (!open) {
    return (
      <button className="w" onClick={() => setOpen(true)}>
        <Icon name="clock" size={15} />
        {cronText(value)}
      </button>
    );
  }

  const update = (patch: Partial<Schedule>) => {
    const base: Schedule = sch.kind === "raw" ? { ...sch, kind: "daily" } : sch;
    onSave(scheduleCron({ ...base, ...patch }));
  };
  const time = `${String(sch.hour).padStart(2, "0")}:${String(sch.minute).padStart(2, "0")}`;

  return (
    <div className="w sched-edit">
      <Select value={sch.kind} onChange={(value) => update({ kind: value as Schedule["kind"] })} options={[{ value: "daily", label: t("每天") }, { value: "weekly", label: t("每周") }, { value: "monthly", label: t("每月") }, { value: "raw", label: t("自定义") }]} />
      {sch.kind === "weekly" ? (
        <Select value={String(sch.weekday)} onChange={(value) => update({ weekday: Number(value) })} options={WEEK.map((w, i) => ({ value: String(i), label: t("周{day}", { day: w }) }))} />
      ) : null}
      {sch.kind === "monthly" ? (
        <input
          type="number"
          min={1}
          max={28}
          value={sch.day}
          onChange={(e) => update({ day: Number(e.target.value) || 1 })}
        />
      ) : null}
      {sch.kind === "raw" ? (
        <input className="rawcron" value={sch.raw} onChange={(e) => onSave(e.target.value)} />
      ) : (
        <input
          type="time"
          value={time}
          onChange={(e) => {
            const [h, m] = e.target.value.split(":").map(Number);
            update({ hour: h || 0, minute: m || 0 });
          }}
        />
      )}
      {onRemove ? (
        <button className="hob-btn hob-btn-danger" onClick={onRemove}>
            {t("删除")}
          </button>
      ) : null}
      <button className="hob-btn" onClick={() => setOpen(false)}>
        {t("完成")}
      </button>
    </div>
  );
}

/** 新建定时任务：先在本地填写，名称和任务内容都有了才创建（建好后切到它的编辑页）。 */
function NewRoutine({ groupId, topicId }: { groupId?: string; topicId?: string }) {
  const s = useApp();
  const selectedGroup = s.groups.find((g) => g.id === groupId);
  const group = selectedGroup?.parentId ? s.groups.find((g) => g.id === selectedGroup.parentId) ?? selectedGroup : selectedGroup;
  const aid = groupId ? group?.ownerId ?? "" : panelAssistant(s.panelStack, s.sel);
  const [destination, setDestination] = useState(groupId ?? "");
  const [name, setName] = useState("");
  const [instruction, setInstruction] = useState("");
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [active, setActive] = useState(true);
  const [busy, setBusy] = useState(false);
  const ready = name.trim() !== "" && instruction.trim() !== "" && !busy;
  const create = async () => {
    setBusy(true);
    await createRoutine({
      assistantId: aid,
      ...(groupId ? { groupId: destination } : {}),
      ...(!groupId && topicId ? { topicId } : {}),
      name: name.trim(),
      instruction: instruction.trim(),
      schedules: [schedule],
      active,
    });
    setBusy(false);
  };

  return (
    <>
      <div className="group-card sidebar-card-group"><div className="ctl"><span>{t("启用")}</span><span className="sp" /><button className={`tog${active ? "" : " off"}`} title={active ? t("暂停") : t("启用")} onClick={() => setActive(!active)} /></div></div>
      <div className="lbl">{t("名称")}</div>
      <label className="field">
        <input autoFocus value={name} placeholder={t("如「每日简报」")} onChange={(e) => setName(e.target.value)} />
      </label>

      <div className="lbl">{t("任务内容")}</div>
      <label className="field">
        <textarea
          rows={4}
          value={instruction}
          placeholder={groupId ? t("执行时交给群主处理的内容，写明所需结果") : t("执行时交给后台任务执行的内容，写明所需结果")}
          onChange={(e) => setInstruction(e.target.value)}
        />
      </label>

      <div className="lbl">{t("执行时间")}</div>
      <div className="when">
        <ScheduleRow value={schedule} onSave={setSchedule} />
      </div>

      {group ? <RoutineTarget group={group} destination={destination} onDestination={setDestination} /> : null}
      <div className="ctl">
        <span className="sp" />
        <button className="hob-btn" onClick={backPanel}>
          {t("取消")}
        </button>
        <button className="hob-btn hob-btn-primary" disabled={!ready} onClick={() => void create()}>
          {t("创建")}
        </button>
      </div>
    </>
  );
}

function RoutineTarget({ group, destination, onDestination }: { group: GroupSummary; destination: string; onDestination: (id: string) => void }) {
  const s = useApp();
  return <><div className="lbl">{t("发到")}</div><div className="group-card sidebar-card-group"><Select aria-label={t("发到")} value={destination} onChange={onDestination} options={[{ value: group.id, label: t("综合") }, ...s.groups.filter((topic) => topic.parentId === group.id && !topic.closedAt).map((topic) => ({ value: topic.id, label: t("话题「{name}」", { name: topic.name }) }))]} /></div></>;
}

function RoutineEditor({ id }: { id: string }) {
  const s = useApp();
  const r = s.routines.find((x) => x.id === id);
  const place = s.groups.find((group) => group.id === r?.groupId);
  const group = s.groups.find((item) => item.id === (place?.parentId ?? place?.id));
  const [scriptOpen, setScriptOpen] = useState(false);
  if (!r) return <Empty>{t("这个定时任务已不存在。")}</Empty>;

  return (
    <>
      <div className="group-card sidebar-card-group"><div className="ctl">
        <span style={{ fontSize: "var(--fs-base)" }}>{t("启用")}</span>
        <span className="sp" />
        <button
          className={`tog${r.active ? "" : " off"}`}
          title={r.active ? t("暂停") : t("启用")}
          onClick={() => void saveRoutine(r.id, { active: !r.active })}
        />
      </div></div>

      <div className="lbl">{t("名称")}</div>
      <label className="field">
        <input
          defaultValue={r.name}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v && v !== r.name) void saveRoutine(r.id, { name: v });
          }}
        />
      </label>

      <div className="lbl">{t("类型")}</div>
      {r.check ? <Select aria-label={t("类型")} value={r.check.then} onChange={(then) => void saveRoutine(r.id, { check: { ...r.check!, then: then === "notify" ? "notify" : "job" } })} options={[{ value: "job", label: r.groupId ? t("先检查，有输出交给群主处理") : t("先检查，有输出交给助手处理") }, { value: "notify", label: t("先运行检查，有输出时仅提醒") }]} />
        : <div className="field ro">{r.groupId ? t("到点交给群主处理") : t("到点交给助手处理")}</div>}
      {r.check?.then === "notify" ? <div className="rt-when-note">{t("有输出时原样发到对话，下面的任务内容不会执行。")}</div> : null}

      <div className="lbl">{t("任务内容")}</div>
      <label className="field">
        <textarea
          rows={4}
          defaultValue={r.instruction}
          onBlur={(e) => {
            if (e.target.value !== r.instruction) void saveRoutine(r.id, { instruction: e.target.value });
          }}
        />
      </label>

      <div className="lbl">{t("执行时间")}</div>
      <div className="when">
        {r.schedules.map((c, i) => (
          <ScheduleRow
            key={i}
            value={c}
            onSave={(next) => {
              const arr = r.schedules.slice();
              arr[i] = next;
              void saveRoutine(r.id, { schedules: arr });
            }}
            onRemove={
              r.schedules.length > 1
                ? () => void saveRoutine(r.id, { schedules: r.schedules.filter((_, j) => j !== i) })
                : undefined
            }
          />
        ))}
        <button className="w" onClick={() => void saveRoutine(r.id, { schedules: [...r.schedules, "0 9 * * *"] })}>
          <Icon name="plus" size={14} />
          {t("添加执行时间")}
        </button>
      </div>
      {r.once || stoppedText(r) ? (
        <div className="rt-when-note">
          {[r.once ? t("运行一次后停止") : "", stoppedText(r) ? `${stoppedText(r)}${r.stoppedAt ? ` · ${fmtWhen(r.stoppedAt)}` : ""}` : ""].filter(Boolean).join(" · ")}
        </div>
      ) : null}

      {group ? <RoutineTarget group={group} destination={r.groupId ?? group.id} onDestination={(groupId) => void saveRoutine(r.id, { groupId })} /> : null}
      {r.check ? (
        <>
          <div className="lbl">{t("检查")}</div>
          <div className="group-card sidebar-card-group">
            <div className="rt-check-line">
              {t("检查 {total} 次 · 触发 {hits} 次", { total: r.checks?.total ?? 0, hits: r.checks?.hits ?? 0 })}{r.checks?.lastAt ? ` · ${t("上次")} ${fmtWhen(r.checks.lastAt)}` : ""}
            </div>
            {r.check.computer ? <div className="rt-check-line">{t("在电脑 {name} 上运行", { name: s.computers?.find((item) => item.id === r.check!.computer)?.name ?? r.check.computer })}</div> : null}
            {r.checks?.away ? <div className="rt-check-line badline">{r.checks.away}</div> : null}
            {r.checks?.failing ? <div className="rt-check-line badline">{t("失败原因：{error}", { error: r.checks.failing })}</div> : null}
            {r.checks?.history?.filter(check => check.outcome !== "quiet").map((check, index) => <div className={`rt-check-line${check.outcome === "failed" ? " badline" : ""}`} key={`${check.at}-${index}`}>{fmtWhen(check.at)} · {check.outcome === "failed" ? t("检查失败") : r.check?.then === "notify" ? t("有输出，已发到对话") : r.groupId ? t("有输出，已交给群主") : t("有输出，已交给助手")}</div>)}
          </div>
          <Disclosure className="rt-script" label={t("检查脚本")} count={t("{n} 行", { n: r.check.script.split("\n").length })} open={scriptOpen} onToggle={() => setScriptOpen(value => !value)}>
            <pre className="mono">{r.check.script}</pre>
          </Disclosure>
        </>
      ) : null}

      <div className="lbl">{t("运行记录")}</div>
      <div className="group-card sidebar-card-group sidebar-runs">
      {r.runs.length ? (
        r.runs.map((run) => {
          if (!run.jobId) return <div className="run" key={run.at}><span className="rt">{fmtWhen(run.at)} · {t("交给群主")}</span></div>;
          const job = s.jobs[run.jobId];
          const st = job?.status ?? run.status;
          const spinning = st === "running" || st === "queued";
          const bad = st === "failed" || st === "stuck";
          const usage = routineRunUsage(run);
          return (
            <button className={`run${bad ? " bad" : ""}`} key={run.jobId} onClick={() => void jumpToJob(r.assistantId, run.jobId!)}>
              <span className="rt">
                {fmtWhen(run.at)}
                {usage ? <small>{usage}</small> : null}
              </span>
              <Icon name={spinning ? "spin" : bad ? "close" : "check"} size={16} className={spinning ? "spin" : ""} />
            </button>
          );
        })
      ) : (
        <Empty>{t("暂无运行记录")}</Empty>
      )}
      </div>

      <div className="group-card sidebar-card-group sidebar-danger" style={{ marginTop: 18 }}>
        <button
          className="hob-btn hob-btn-danger-quiet"
          onClick={async () => {
            if (!window.confirm(t("删除定时任务「{name}」？已有的运行记录会保留在对话里。", { name: r.name }))) return;
            await deleteRoutine(r.id);
            backPanel();
          }}
        >
          {t("删除定时任务")}
        </button>
      </div>
    </>
  );
}

function useAssistantSave(aid: string) {
  const [message, setMessage, clear] = useSaveMessage();
  const [busy, setBusy] = useState(false);
  const save = async (patch: Partial<Assistant> & { look?: LookPatch }) => {
    setBusy(true);
    const error = await patchAssistant(aid, patch);
    setBusy(false);
    setMessage(error ?? t("已保存"));
    return !error;
  };
  return { save, busy, message, clear, fail: (error: string) => setMessage(error) };
}

function PanelSaveStatus({ message }: { message: string | null }) {
  return <SaveMessage message={message} />;
}

function PanelText({ value, multiline, placeholder, long, label, save, onEdit }: { value: string; multiline?: boolean; placeholder?: string; long?: boolean; label?: string; save: (text: string) => Promise<boolean>; onEdit?: () => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const props = { value: text, placeholder, "aria-label": label ?? (multiline && long ? t("补充提示词") : undefined), onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setText(e.target.value); onEdit?.(); }, onBlur: () => { if (text !== value) void save(text).then((ok) => { if (!ok) setText(value); }); }, onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => { if (e.key === "Enter" && !e.shiftKey && !long) { e.preventDefault(); e.currentTarget.blur(); } } };
  return <label className={`field${long ? " instructions-field" : ""}`}>{multiline ? <textarea rows={long ? 8 : 2} {...props} /> : <input {...props} />}</label>;
}

/**
 * 头像下面那一组的两行：标志物和代表色。
 * 标志物点一下行内改；旁边一个小的「让模型写」，有了以后是「重新写」。正在写时按钮显示进行中的状态，失败显示原因。
 * 代表色只显示，点进去是颜色列表。主助手是整套头像的基准，没有标志物，也就没有可写的东西，不放按钮。
 */
function AssistantLookRows({ aid }: { aid: string }) {
  const s = useApp();
  const feedback = useAssistantSave(aid);
  const profile = s.profiles[aid];
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // 新建助手后的后台写、别的页面点的「让模型写」也在这里显示成进行中
  useEffect(() => subscribeEvents((ev) => {
    if (ev.type === "assistant-look" && ev.assistantId === aid) setWriting(ev.writing);
  }), [aid]);
  if (!profile) return null;
  const a = profile.assistant;
  const look = lookOf(a);
  const parsed = parseSprite(a.sprite);
  // 存的是整份：改过内容就带上；不带 error，改过内容上一次写失败的原因就不用了
  const save = (emblem: string) => feedback.save({ look: { ...(emblem.trim() ? { emblem } : {}) } });
  const write = async (rewrite: boolean) => {
    if (writing) return;
    setFailure(null);
    setWriting(true);
    try {
      // 写完的结果（含记在 look.error 里的原因）已并进助手；这里只记请求本身的失败（比如没配模型）
      const error = await writeAssistantLook(aid, rewrite);
      if (error) setFailure(error);
    } finally {
      setWriting(false);
    }
  };
  const error = failure ?? a.faceError;
  return (
    <>
      {a.primary ? (
        <AttrRow label={t("标志物")} value={t("主助手没有标志物")} />
      ) : (
        <AttrText
          label={t("标志物")}
          value={writing ? t("正在写…") : look.emblem ?? ""}
          placeholder={t("尚未填写")}
          disabled={writing}
          action={{
            label: writing ? t("正在写…") : look.emblem ? t("重新写") : t("让模型写"),
            disabled: writing || feedback.busy,
            onClick: () => void write(!look.emblem),
          }}
          onSave={save}
        />
      )}
      {parsed ? (
        <AttrRow
          label={t("代表色")}
          leading={<span className="look-swatch" style={{ background: COLORS[look.color].o }} />}
          value={t(COLORS[look.color].name)}
          onClick={() => openAssistantPick("color")}
        />
      ) : null}
      {error ? <div className="as-err">{error}</div> : null}
      <SaveMessage message={feedback.message} toast />
    </>
  );
}

/** 长文本的编辑页：一层盖在助手设置上，整页一块输入框，标题栏的返回即保存。 */
function AssistantFieldPage({ field }: { field: AssistantField }) {
  const s = useApp();
  const aid = panelAssistant(s.panelStack, s.sel);
  const feedback = useAssistantSave(aid);
  const a = s.profiles[aid]?.assistant;
  if (!a) return <Empty><DelayedText text={t("正在读取档案…")} /></Empty>;
  const save = (text: string) => feedback.save({ [field]: text } as Partial<Assistant>);
  return (
    <>
      <AttrEditor
        value={(field === "dutyLong" ? a.dutyLong : a.instructions) ?? ""}
        placeholder={
          field === "dutyLong"
            ? t("说明负责的事项和适用场景。")
            : t("写给这个助手的话：性格、说话方式、工作方法、格式要求……都可以。会原样接进它的提示词。")
        }
        onSave={save}
      />
      <SaveMessage message={feedback.message} toast />
    </>
  );
}

/**
 * 选择类属性点开后的选项列表：对话模型、默认任务模型、可分派的模型、代表色。
 * 单选的点一下保存再回来；可分派的模型是多选，改完留在这里，再点标题栏的返回。
 */
function AssistantPickPage({ field }: { field: AssistantPick }) {
  const s = useApp();
  const aid = panelAssistant(s.panelStack, s.sel);
  const feedback = useAssistantSave(aid);
  const profile = s.profiles[aid];
  const [view, setView] = useState<ModelsView | null>(null);
  useEffect(() => {
    void loadModels().then(setView);
  }, []);
  if (!profile) return <Empty><DelayedText text={t("正在读取档案…")} /></Empty>;
  const a = profile.assistant;
  const models = a.models ?? {};
  const globals = s.settings.settings.models;
  const roster = globals.roster;
  const nameOf = (ref: string) => modelName(ref, view?.models);
  const brandOf = (ref: string) => <BrandIcon size={20} brand={brandForRef(ref, view?.models, s.settings.settings.providers)} />;
  // 选完就回来；保存失败留在这一页，原因在下面的提示里
  const pickThenBack = async (patch: Partial<Assistant>) => {
    if (await feedback.save(patch)) backPanel();
  };

  if (field === "color") {
    const look = lookOf(a);
    const parsed = parseSprite(a.sprite);
    return (
      <>
        <div className="group-card card-rows" role="radiogroup" aria-label={t("代表色")}>
          {parsed
            ? COLOR_IDS.map((color) => (
                <PickRow
                  key={color}
                  role="radio"
                  label={t(COLORS[color].name)}
                  icon={<span className="look-swatch" style={{ background: COLORS[color].o }} />}
                  checked={color === look.color}
                  onClick={() => void pickThenBack({ sprite: faceSprite(parsed.face, color) })}
                />
              ))
            : null}
        </div>
        <SaveMessage message={feedback.message} toast />
      </>
    );
  }

  if (field === "allowed") {
    const allowed = models.allowed ?? [];
    const current = allowed.length ? allowed : roster.map((entry) => entry.ref);
    const save = (refs: string[]) => {
      const next = { ...models };
      const all = roster.every((entry) => refs.includes(entry.ref));
      if (refs.length && !all) next.allowed = refs;
      else delete next.allowed;
      return feedback.save({ models: next });
    };
    return (
      <>
        <div className="group-card card-rows" role="group" aria-label={t("可分派的模型")}>
          <PickRow role="checkbox" label={t("全部")} checked={!allowed.length} onClick={() => void save([])} />
          {usableRoster(roster, view?.models).map((entry) => (
            <PickRow
              key={entry.ref}
              role="checkbox"
              label={nameOf(entry.ref)}
              icon={brandOf(entry.ref)}
              checked={current.includes(entry.ref)}
              onClick={() => void save(current.includes(entry.ref) ? current.filter((ref) => ref !== entry.ref) : [...current, entry.ref])}
            />
          ))}
        </div>
        <SaveMessage message={feedback.message} toast />
      </>
    );
  }

  const key = field === "conversationModel" ? "conversation" : "work";
  const fallback = globals[key].thinking;
  const options = [
    { ref: "", label: t("跟随全局（{name}）", { name: nameOf(globals[key].ref) }), icon: brandOf(globals[key].ref) },
    ...rosterOptions(roster, models[key]?.ref, view?.models).map(({ value, label }) => ({ ref: value, label, icon: brandOf(value) })),
  ];
  const pick = (ref: string) => {
    const next = { ...models };
    if (ref) {
      const thinking = fitThinking(view?.models.find((model) => model.ref === ref), roster.find((entry) => entry.ref === ref)?.thinking ?? fallback);
      next[key] = { ref, thinking };
    } else {
      delete next[key];
    }
    void pickThenBack({ models: next });
  };
  return (
    <>
      <div className="group-card card-rows" role="radiogroup" aria-label={field === "conversationModel" ? t("对话模型") : t("默认任务模型")}>
        {options.map((option) => (
          <PickRow
            key={option.ref || "global"}
            role="radio"
            label={option.label}
            icon={option.icon}
            checked={(models[key]?.ref ?? "") === option.ref}
            onClick={() => pick(option.ref)}
          />
        ))}
      </div>
      <SaveMessage message={feedback.message} toast />
    </>
  );
}

function AssistantModelRows({ aid }: { aid: string }) {
  const s = useApp();
  const profile = s.profiles[aid];
  const [view, setView] = useState<ModelsView | null>(null);
  useEffect(() => {
    void loadModels().then(setView);
  }, []);
  if (!profile) return null;
  const models = profile.assistant.models ?? {};
  const globals = s.settings.settings.models;
  const nameOf = (ref: string) => modelName(ref, view?.models);
  const allowed = models.allowed ?? [];
  const roleRow = (label: string, key: "conversation" | "work") => (
    <AttrRow
      label={label}
      value={models[key]?.ref ? nameOf(models[key]!.ref) : t("跟随全局（{name}）", { name: nameOf(globals[key].ref) })}
      onClick={() => openAssistantPick(key === "conversation" ? "conversationModel" : "workModel")}
    />
  );
  return (
    <>
      {roleRow(t("对话模型"), "conversation")}
      {roleRow(t("默认任务模型"), "work")}
      <AttrRow
        label={t("可分派的模型")}
        value={allowed.length ? t("已选 {n} 个", { n: allowed.length }) : t("全部")}
        onClick={() => openAssistantPick("allowed")}
      />
    </>
  );
}

function AssistantAbilities({ aid }: { aid: string }) {
  const s = useApp();
  const feedback = useAssistantSave(aid);
  const profile = s.profiles[aid];
  if (!profile) return null;
  const abilities = profile.assistant.abilities ?? { exec: true, write: true, image: true };
  // 设置里没有图像模型时，图像生成开关没有意义：显示成灰的，点了也没用
  const imageReady = s.settings.settings.image.source !== "off";
  const save = (patch: Partial<typeof abilities>) =>
    void feedback.save({ abilities: { ...abilities, ...patch } });
  return (
    <>
      <AttrToggle label={t("执行命令")} on={abilities.exec} disabled={feedback.busy} onToggle={() => save({ exec: !abilities.exec })} />
      <AttrToggle label={t("修改文件")} on={abilities.write} disabled={feedback.busy} onToggle={() => save({ write: !abilities.write })} />
      <AttrToggle
        label={t("图像生成")}
        on={imageReady && abilities.image}
        disabled={!imageReady || feedback.busy}
        title={imageReady ? undefined : t("需要先在 设置 → 图像生成 中完成配置")}
        onToggle={() => save({ image: !abilities.image })}
      />
    </>
  );
}

function SidebarLoading() {
  return <DelayedSkeleton kind="list" compact count={3} />;
}

function AssistantKnowledge({ aid }: { aid: string }) {
  const s = useApp();
  const feedback = useAssistantSave(aid);
  useEffect(() => { void loadKnowledge(); }, []);
  const ids = (s.profiles[aid]?.assistant.knowledge ?? []).filter((id) => s.knowledge.collections.some((collection) => collection.id === id));
  return <><PanelSaveStatus message={feedback.message} />
    {s.knowledge.error ? <ErrorState size="compact" title={t("加载失败")} error={s.knowledge.error} onRetry={() => void loadKnowledge()} /> : null}
    {!s.knowledge.collectionsLoaded ? s.knowledge.error ? null : <SidebarLoading /> : s.knowledge.collections.length ? <div className="group-card sidebar-card-group card-rows">{s.knowledge.collections.map((collection) => <div className="ctl" key={collection.id}><span>{collection.name}</span><span className="sp" /><button className={`tog${ids.includes(collection.id) ? "" : " off"}`} aria-label={collection.name} aria-pressed={ids.includes(collection.id)} disabled={feedback.busy} onClick={() => void feedback.save({ knowledge: ids.includes(collection.id) ? ids.filter((id) => id !== collection.id) : [...ids, collection.id] })} /></div>)}</div> : <EmptyState size="compact" icon="archive" title={t("暂无知识库")} action={{ label: t("去知识库"), onClick: openKnowledge }} />}
  </>;
}

function AssistantSkills({ aid }: { aid: string }) {
  const app = useApp();
  const state = app.assistantSkills[aid];
  const menu = useMenu();
  useEffect(() => { if (!state?.loading) void loadAssistantSkills(aid); }, [aid]);
  const selected = state?.skills.find((skill) => skill.name === menu.menu?.id);
  return <>{state?.error ? <ErrorState size="compact" title={t("加载失败")} error={state.error} onRetry={() => void loadAssistantSkills(aid)} /> : null}
    {!state?.loaded ? state?.error ? null : <SidebarLoading /> : state.skills.length ? <div className="group-card sidebar-card-group card-rows">{state.skills.map((skill) => <div className="hob-row assistant-skill" key={skill.name}>
      <button className="assistant-skill-info" onClick={() => openFilePreview(skill.path)} title={`${skill.description} · ${skillUsage(skill)}`}><strong>{skill.title}</strong><span>{skill.description} · {skillUsage(skill)}{skillOriginText(skill, app) ? ` · ${skillOriginText(skill, app)}` : ""}</span></button>
      <button className={`tog${skill.enabled ? "" : " off"}`} aria-label={skill.title} aria-pressed={skill.enabled} onClick={() => void changeAssistantSkill(aid, skill.name, skill.enabled ? "disable" : "enable")} />
      <button className="knowledge-dots" aria-label={t("{name}的操作", { name: skill.title })} onClick={(e) => menu.toggle(skill.name, e.currentTarget)}><Icon name="more" size={18} /></button>
    </div>)}</div> : <EmptyState size="compact" icon="book" title={t("暂无技能")} action={{ label: t("查看技能设置"), onClick: () => openSettingsSection("skills") }} />}
    {selected && menu.menu && createPortal(<div className="amenu knowledge-popup" ref={menu.box}>
      <button onClick={() => { menu.close(); openFilePreview(selected.path); }}>{t("查看")}</button>
      {selected.version > 1 ? <button onClick={() => { menu.close(); void changeAssistantSkill(aid, selected.name, "rollback"); }}>{t("回退到上一版")}</button> : null}
      <button onClick={() => { menu.close(); if (window.confirm(t("删除「{title}」？", { title: selected.title }))) void changeAssistantSkill(aid, selected.name, "delete"); }}>{t("删除")}</button>
    </div>, document.body)}
  </>;
}

/**
 * 换头像：所有头像（预设加自己做的）摆成一个网格，主一个网格，不分火苗和别的形象。
 * 每格画这个头像在当前这一套里的图；没有图的画它火苗里的样子，淡一些。当前的高亮；下面一排颜色。
 * 自己做的头像、没有助手在用时可以删（接口也会拒还有人在用的）。
 * 这一套能生成时，最后一格是「＋」：新做一个自定义头像、指过去、开始画（失败能重试）。火苗下没有「＋」。
 * 不管当前是哪一套，换的都是助手指向的头像（所有形象一起变）。
 */
export function SpritePicker({ aid, sprite, series: seriesOverride, onDone }: { aid: string; sprite: string; series?: AvatarSeries; onDone: () => void }) {
  const s = useApp();
  const feedback = useAssistantSave(aid);
  const series = seriesOverride ?? getAvatarSeries(s.settings.settings.general.avatarSeries);
  const parsed = parseSprite(sprite);
  const color = parsed?.color ?? "slate";
  const pick = (next: string) => {
    if (next !== sprite) void feedback.save({ sprite: next });
  };
  // 这一套里有图的排前面，没图的（挑了要补画）排后面；火苗里每个头像都有图，顺序不变
  const all = [...PRESET_FACES, ...s.faces];
  const faces = [...all.filter((face) => characterForFace(series, face.id)), ...all.filter((face) => !characterForFace(series, face.id))];
  const usersOf = (faceId: string) => s.assistants.filter((a) => parseSprite(a.sprite)?.face === faceId).length;
  const canGenerate = canGenerateAvatars(series) && !series.supportsProps && s.settings.settings.image.source !== "off";
  const [newFace, setNewFace] = useState<{ faceId?: string; error: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const addFace = async () => {
    setBusy(true);
    const result = await createAssistantFace(aid);
    setBusy(false);
    setNewFace(result);
  };
  const retryNewFace = async () => {
    if (!newFace?.faceId) return;
    setBusy(true);
    const { error } = await designAvatarSeries.generate(series.id, newFace.faceId);
    setBusy(false);
    setNewFace(error ? { faceId: newFace.faceId, error } : null);
  };
  const removeFace = async (face: Face) => {
    if (!window.confirm(t("删除头像「{name}」？", { name: face.name }))) return;
    const error = await deleteAssistantFace(face.id);
    if (error) feedback.fail(error);
  };
  return (
    <>
      <PanelSaveStatus message={feedback.message} />
      <div className="sprite-pick">
        {faces.map((face) => (
          <div className="sprite-face" key={face.id}>
            <button
              className={face.id === parsed?.face ? "on" : undefined}
              title={face.name}
              onClick={() => pick(faceSprite(face.id, color))}
            >
              <span className={characterForFace(series, face.id) ? undefined : "sprite-face-missing"}>
                <Avatar series={series} sprite={faceSprite(face.id, color)} size={34} />
              </span>
            </button>
            {!face.preset && !usersOf(face.id) ? (
              <button className="sprite-face-del" title={t("删除头像")} aria-label={t("删除头像")} onClick={() => void removeFace(face)}>
                <Icon name="close" size={10} />
              </button>
            ) : null}
          </div>
        ))}
        {canGenerate ? (
          <button type="button" className="sprite-face sprite-new" title={t("新建头像")} aria-label={t("新建头像")} disabled={busy} onClick={() => void addFace()}>
            <span className="series-pending"><Icon name="plus" size={20} /></span>
          </button>
        ) : null}
      </div>
      {newFace?.error ? (
        <div className="gen-result">
          <div className="gen-fail">{newFace.error}</div>
          <div className="gen-actions"><button type="button" className="hob-btn hob-btn-primary" disabled={busy || !newFace.faceId} onClick={() => void retryNewFace()}>{t("重试")}</button></div>
        </div>
      ) : null}
      <div className="sprite-colors">
        {/* 生图系列不跟助手颜色变，这一排没有意义，就不摆出来 */}
        {series.kind !== "image"
          ? COLOR_IDS.map((c) => (
              <button
                key={c}
                className={c === color ? "on" : undefined}
                title={COLORS[c].name}
                style={{ background: COLORS[c].o }}
                onClick={() => pick(faceSprite(parsed?.face ?? "hob", c))}
              />
            ))
          : null}
        <button className="hob-btn" onClick={onDone}>
          {t("完成")}
        </button>
      </div>
    </>
  );
}

function RuleRow({ aid, rule, topic = false, parentLabel, onUpdate, onDelete, onReset }: { aid: string; rule: Rule | EffectiveRule; topic?: boolean; parentLabel?: string; onUpdate?: (text: string) => Promise<string | null>; onDelete?: () => Promise<void>; onReset?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(rule.text);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage, clearError] = useSaveMessage();
  const cancel = useRef(false);
  const effective = "from" in rule ? rule : undefined;
  const badge = topic && effective
    ? effective.from === "topic"
      ? t("本话题的")
      : effective.changed
        ? t("本话题改过")
        : parentLabel ?? t("跟随群")
    : undefined;
  const save = async (nextText: string) => {
    setBusy(true);
    const error = await (onUpdate ? onUpdate(nextText) : updateRule(aid, { id: rule.id, text: nextText }));
    setBusy(false);
    if (!error) setEditing(false);
    setMessage(error ?? t("已保存"));
  };
  const commitText = () => {
    if (cancel.current) { cancel.current = false; return; }
    const value = text.trim();
    if (value === rule.text) { setEditing(false); return; }
    if (!value) { setMessage(t("规则内容不能为空。")); return; }
    void save(value);
  };
  return (
    <div className="rule-wrap">
      <div className="rule">
        {editing ? (
          <input className="rule-input" autoFocus value={text} maxLength={1000} disabled={busy}
            onChange={(e) => { setText(e.target.value); clearError(); }} onBlur={commitText}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") { cancel.current = true; setText(rule.text); setEditing(false); }
            }} />
        ) : (
          <button className="rule-text" onClick={() => { cancel.current = false; setText(rule.text); setEditing(true); }} disabled={busy} title={t("编辑规则")}>{rule.text}</button>
        )}
        <span className="v">
          {badge ? <span className={`rule-badge${effective?.from === "topic" ? " own" : effective?.changed ? " changed" : ""}`}>{badge}</span> : null}
          {onReset ? <button type="button" className="rule-reset" disabled={busy} onClick={onReset}>{t("恢复跟随")}</button> : null}
          <button className="del" title={topic && effective?.from === "parent" ? t("本话题不用这条") : t("删除这条规则")} disabled={busy} onClick={() => setConfirming(true)}><Icon name="close" size={13} /></button>
        </span>
      </div>
      {confirming ? (
        <div className="rule-confirm">
          <span>{topic && effective?.from === "parent" ? t("本话题不用这条") : t("删除这条规则")}</span>
          <span className="sp" />
          <button type="button" className="hob-btn hob-btn-danger" disabled={busy} onClick={() => { setBusy(true); void (onDelete ? onDelete() : deleteRule(aid, rule.id)).finally(() => { setBusy(false); setConfirming(false); }); }}>{topic && effective?.from === "parent" ? tIn("规则", "停用") : t("删除")}</button>
          <button type="button" className="hob-btn" disabled={busy} onClick={() => setConfirming(false)}>{t("取消")}</button>
        </div>
      ) : null}
      {message ? <SaveMessage message={message} /> : null}
    </div>
  );
}

function RuleCreator({ aid, onAdd }: { aid: string; onAdd?: (text: string) => Promise<string | null> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage, clearError] = useSaveMessage();
  const cancel = () => { setEditing(false); setText(""); setMessage(null); };
  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    setMessage(null);
    const error = await (onAdd ? onAdd(text.trim()) : addRule(aid, text.trim()));
    setBusy(false);
    if (error) { setMessage(error); return; }
    setText("");
    setEditing(false);
    setMessage(t("已保存"));
  };
  return <div className="rule-wrap">
    {editing ? <form className="rule-new" onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.preventDefault(); cancel(); } }}>
      <input className="rule-input" autoFocus aria-label={t("规则文字")} placeholder={t("输入规则内容")} maxLength={1000} value={text} disabled={busy} onChange={(e) => { setText(e.target.value); clearError(); }} />
      <div className="ctl">
        <span className="sp" />
        <button type="button" className="hob-btn" disabled={busy} onClick={cancel}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || !text.trim()}>{busy ? t("正在保存…") : t("保存")}</button>
      </div>
    </form> : <button className="rule-add" onClick={() => { setMessage(null); setEditing(true); }}>＋ {t("新增规则")}</button>}
    {message ? <SaveMessage message={message} /> : null}
  </div>;
}

function AssistantPlugins({ aid }: { aid: string }) {
  const { assistants } = useApp();
  const [items, setItems] = useState<PluginView[]>([]);
  const [error, setError] = useState("");
  useEffect(() => { void loadPlugins().then(view => setItems(view.plugins)).catch(e => setError(e instanceof Error ? e.message : String(e))); }, [aid]);
  return <div className="group-card card-rows">{error && <div className="as-err">{error}</div>}{items.map(item => {
    const selected = item.plugin.assistants ?? assistants.map(a => a.id);
    const enabled = selected.includes(aid);
    const name = String(item.manifest.name ?? item.plugin.id);
    return <AttrToggle key={item.plugin.id} label={name} icon={<PluginIcon name={name} id={item.plugin.id} manifest={item.manifest} />} on={enabled} onToggle={() => { const next = enabled ? selected.filter(id => id !== aid) : [...selected, aid]; void patchPlugin(item.plugin.id, { assistants: next }).then(updated => setItems(current => current.map(p => p.plugin.id === updated.plugin.id ? updated : p))).catch(e => setError(e instanceof Error ? e.message : String(e))); }} />;
  })}</div>;
}

function formatTopicModeDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(currentLocale() === "en" ? "en-US" : "zh-CN", { year: "numeric", month: "short", day: "numeric" }).format(date);
}

function AssistantSettings() {
  const s = useApp();
  const aid = panelAssistant(s.panelStack, s.sel);
  const profile = s.profiles[aid];
  const [picking, setPicking] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [confirmTopics, setConfirmTopics] = useState(false);
  const [topicModeBusy, setTopicModeBusy] = useState(false);
  const [topicModeError, setTopicModeError] = useState("");
  const feedback = useAssistantSave(aid);
  if (!profile) return <Empty><DelayedText text={t("正在读取档案…")} /></Empty>;
  const a = profile.assistant;
  const switchTopics = async () => {
    if (topicModeBusy) return;
    setTopicModeBusy(true);
    setTopicModeError("");
    const err = await enableAssistantTopics(aid);
    setTopicModeBusy(false);
    if (err) setTopicModeError(err);
    else setConfirmTopics(false);
  };

  return (
    <>
      <div className="pgroup">
        <div className="bigav">
          <Avatar assistantId={a.id} sprite={a.sprite} size={96} motion="home" onClick={() => setPicking((v) => !v)} title={t("更换头像")} />
        </div>
        <div className="as-name">{a.name}</div>
        {picking ? <SpritePicker aid={aid} sprite={a.sprite} onDone={() => setPicking(false)} /> : null}

        <div className="group-card card-rows">
          <AssistantLookRows aid={aid} />
        </div>

        <div className="sech"><span>{t("基本信息")}</span></div>
        <div className="group-card card-rows">
          <AttrText
            label={t("名字")}
            value={a.name}
            onSave={(name) => {
              if (!name.trim()) {
                feedback.fail(t("名字不能为空。"));
                return Promise.resolve(false);
              }
              return feedback.save({ name: name.trim() });
            }}
          />
          <AttrText label={t("职责简介")} value={a.duty} onSave={(duty) => feedback.save({ duty })} />
          <AttrRow label={t("详细职责")} value={firstLine(a.dutyLong)} onClick={() => openAssistantField("dutyLong")} />
          <AttrRow label={t("补充提示词")} value={firstLine(a.instructions)} onClick={() => openAssistantField("instructions")} />
          {!a.primary && a.cwd ? <AttrRow label={t("工作目录")} value={a.cwd} title={a.cwd} /> : null}
          {!a.primary ? (
            <AttrRow
              label={t("对话方式")}
              value={a.topics ? t("多话题 · 开启于 {date}", { date: formatTopicModeDate(a.topics.enabledAt) }) : t("单会话")}
              onClick={a.topics ? undefined : () => { setTopicModeError(""); setConfirmTopics(true); }}
            />
          ) : null}
        </div>
        <SaveMessage message={feedback.message} toast />
      </div>

      {confirmTopics ? (
        <DialogShell
          label={t("改成多话题")}
          title={t("改成多话题")}
          className="topic-mode-dialog"
          onClose={() => { if (!topicModeBusy) setConfirmTopics(false); }}
          onSubmit={(event) => { event.preventDefault(); void switchTopics(); }}
          actions={
            <>
              <button type="button" className="hob-btn" disabled={topicModeBusy} onClick={() => setConfirmTopics(false)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-primary" disabled={topicModeBusy}>{t("改成多话题")}</button>
            </>
          }
        >
          <div className="topic-mode-body">{t("现在这条对话会成为主对话，历史都保留。之后可以为不同的事创建话题，每个话题是独立的对话。改成多话题后不能改回单会话。")}</div>
          {topicModeError ? <div className="gcreate-error">{topicModeError}</div> : null}
        </DialogShell>
      ) : null}

      <div className="pgroup">
        <div className="sech">
          <span>{t("模型")}</span>
        </div>
        <div className="group-card card-rows"><AssistantModelRows aid={aid} /></div>
        <div className="sech"><span>{t("能力")}</span></div>
        <div className="group-card card-rows"><AssistantAbilities aid={aid} /></div>
        <div className="sech"><span>{t("插件")}</span></div>
        <AssistantPlugins aid={aid} />
      </div>

      <div className="pgroup">
        <div className="sech">
          <span>{t("通知与位置")}</span>
        </div>

        <div className="group-card card-rows">
          <AttrToggle
            label={t("需要我回答或做完时通知我")}
            on={a.notify}
            disabled={feedback.busy}
            onToggle={() => void feedback.save({ notify: !a.notify })}
          />
          {a.primary ? null : (
            <AttrToggle label={t("放在顶部")} on={a.pinned} disabled={feedback.busy} onToggle={() => void feedback.save({ pinned: !a.pinned })} />
          )}
          {a.primary ? null : (
            <AttrToggle
              label={t("收起这个助手")}
              on={Boolean(a.hidden)}
              disabled={feedback.busy}
              onToggle={() => void feedback.save({ hidden: !a.hidden })}
            />
          )}
        </div>
      </div>
      {a.primary ? null : (
        <div className="pgroup">
          <div className="sech"><span>{t("危险操作")}</span></div>
          <div className="group-card card-rows">
            <AttrAction label={t("归档这个助手")} danger onClick={() => setArchiving(true)} />
          </div>
        </div>
      )}
      {archiving ? (
        <DialogShell
          label={t("归档这个助手")}
          title={t("归档这个助手")}
          className="topic-mode-dialog"
          onClose={() => setArchiving(false)}
          onSubmit={(event) => { event.preventDefault(); void archiveAssistant(aid); }}
          actions={
            <>
              <button type="button" className="hob-btn" onClick={() => setArchiving(false)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-danger">{t("确认归档")}</button>
            </>
          }
        >
          <div className="topic-mode-body">{t("归档「{name}」？它将从列表中移除，定时任务一并停止。对话、规则和历史任务均保留，不会转交给 Hob。", { name: a.name })}</div>
        </DialogShell>
      ) : null}
    </>
  );
}
