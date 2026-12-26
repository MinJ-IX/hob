// 首页两端共用的小块：数字方块、区段标题、等你处理一张卡、进行中一行、最近一步。
// 手机首页（PhoneHome）和电脑首页（HomeBoard）都从这里取，样式也共用 styles.css 里的 .hs-*，
// 两个页面只在排列和间距上分开，看起来是一家人。
import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { staff } from "../../../shared/service.ts";
import { plainText } from "../../../shared/plain-text.ts";
import { activityParts } from "../../../shared/activity-text.ts";
import type { ActivityLine, Approval, AssistantSummary, Job } from "../../../shared/types.ts";
import { canUseOwnKeys } from "../account.ts";
import { appUrl } from "../base-url.ts";
import { answerHere, whereOf, type HomeFeedPreviewItem, type HomeResumeItem, type HomeStarter } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, jumpToApproval, openAddProvider, openAssistantMain, openAssistantTopic, openFeed, openJob, openJobs, select, selectGroup, useApp, useAppSelect } from "../store.ts";
import { fmtElapsed, fmtWhen } from "../util.ts";
import { GroupCluster } from "./Groups.tsx";
import { FeedLinkImage, LinkImageFallback } from "./FeedLinkImage.tsx";
import { openJobRow } from "./HomeSections.tsx";

/** 还没有可用的对话模型：主人去添加一个；别人的模型是管理员给的，说明情况和找谁，不叫他去配。首页和对话里各有各的样式。 */
export function SetupModelCard({ home }: { home?: boolean }) {
  const me = useAppSelect((s) => s.me), member = me?.role === "member";
  return (
    <div className={home ? "home-setup" : "setup"}>
      {member ? (
        <div>
          <div className="home-setup-t">{t("模型服务暂不可用")}</div>
          <div className="note">{t("请稍后再试。如仍无法使用，请联系{admin}。", { admin: staff() })}</div>
        </div>
      ) : <div className={home ? "home-setup-t" : undefined}>{t("添加一个模型")}</div>}
      {!member || canUseOwnKeys(me) ? (
        <button type="button" className={member ? "hob-btn" : "hob-btn hob-btn-primary"} onClick={() => openAddProvider()}>
          {member ? t("使用自己的 API Key") : t("添加服务商")}
        </button>
      ) : null}
    </div>
  );
}

/** 一句简明摘要里可点击的一项：数字（或钟点）配短标签；有待处理时用橙色强调。 */
export interface HomeTile {
  n: ReactNode;
  label: string;
  hot?: boolean;
  onClick?: () => void;
}

export function HomeTiles({ tiles, calm }: { tiles: HomeTile[]; calm?: string }) {
  if (!tiles.length) {
    if (!calm) return null;
    return (
      <div className="hs-tiles hs-tiles-calm">
        <span className="hs-calm">{calm}</span>
      </div>
    );
  }
  return (
    <div className="hs-tiles">
      {calm ? <span className="hs-calm-prefix">{calm}</span> : null}
      {tiles.map((tile, index) => (
        <span key={index} className="hs-item">
          {index > 0 || calm ? <span className="hs-sep" aria-hidden="true">·</span> : null}
          <button type="button" className={`hs-tile${tile.hot ? " hot" : ""}`} disabled={!tile.onClick} onClick={tile.onClick}>
            {tile.hot ? <span className="hs-hot-dot" aria-hidden="true" /> : null}
            <span className="hs-n">{tile.n}</span>
            <span className="hs-l">{tile.label}</span>
          </button>
        </span>
      ))}
    </div>
  );
}

/** 一个区段：标题小、浅，后面的数是更浅的灰，右边可以放「全部」这类小东西；内容在下面。 */
export function HomeSec({ part, title, count, aside, className, children }: { part?: string; title: string; count?: number; aside?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`hs-sec${className ? ` ${className}` : ""}`} {...(part ? { "data-part": part } : {})}>
      <h2>
        {title}
        {count ? <span>{count}</span> : null}
        {aside ? <span className="hs-aside">{aside}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** 一件等你处理的事：谁、在哪、什么时候、问什么；能直接答的把选项摆出来，推荐的那个实心。 */
export function AskCard({ approval }: { approval: Approval }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = whereOf(approval, s.groups, s.assistantTopics ?? []);
  return (
    <article className="hs-ask">
      <button className="hs-who" onClick={() => void jumpToApproval(approval.id)}>
        <Avatar assistantId={approval.assistantId} sprite={owner?.sprite ?? "hob"} size={22} />
        <span className="hs-name">{owner?.name ?? approval.assistantId}</span>
        {where ? <span className="hs-where">{where}</span> : null}
        <span className="hs-when">{fmtWhen(approval.createdAt)}</span>
      </button>
      <div className="hs-q">{approval.title}</div>
      {approval.detail ? <p className="hs-d">{approval.detail}</p> : null}
      <div className="hs-opts" data-approval={approval.id}>
        {answerHere(approval)
          ? approval.options.map((option) => (
              <button key={option.key} className={`hs-opt${option.key === approval.recommended ? " rec" : ""}`} onClick={() => void answer(approval.id, { key: option.key })}><span className="hs-opt-t">{option.label}</span></button>
            ))
          : <button className="hs-opt rec" onClick={() => void jumpToApproval(approval.id)}><span className="hs-opt-t">{t("去回答")}</span></button>}
      </div>
    </article>
  );
}

/** 进行中的一件：头像、任务名、此刻那一步、跑了多久。 */
export function LiveRow({ job, now }: { job: Job; now: number }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === job.assistantId);
  return (
    <button className="hs-row live" onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])}>
      <Avatar assistantId={job.assistantId} sprite={owner?.sprite ?? "hob"} size={34} motion="peek" />
      <span className="hs-main">
        <span className="hs-live-top">
          <span className="hs-t">{job.title}</span>
          <span className="hs-time">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
        </span>
        <Step line={job.activity.at(-1)} />
      </span>
    </button>
  );
}

/** 最近一步：换了一行就淡入；末尾一个橙色光标，和右栏的实时过程一个样子。 */
export function Step({ line }: { line: ActivityLine | undefined }) {
  const key = line ? `${line.at}|${line.verb}|${line.text}` : "";
  const [shown, setShown] = useState(key);
  const [fade, setFade] = useState(false);
  useEffect(() => {
    if (shown === key) return;
    setShown(key);
    setFade(true);
    const timer = setTimeout(() => setFade(false), 600);
    return () => clearTimeout(timer);
  }, [key, shown]);
  const [verb, text] = line ? activityParts(line) : ["", t("准备中")];
  return (
    <span className={`hl-step${fade ? " fade" : ""}`}>
      {verb ? <span className="hl-verb">{verb}</span> : null}
      <span className="hl-text">{text}</span>
      <span className="hl-cur" aria-hidden="true" />
    </span>
  );
}

/** 闲时「继续上次」中的单行：任务直达结果详情，话题/对话准确回到原位置，不展示私密聊天正文或文件路径。 */
export function ResumeRow({ item, assistants, now }: { item: HomeResumeItem; assistants: AssistantSummary[]; now: number }) {
  const nowDate = new Date(now);
  const when = fmtWhen(item.at, nowDate);
  if (item.kind === "job") {
    const meta = item.where ? `${item.assistant.name} · ${item.where}` : item.assistant.name;
    return (
      <button
        type="button"
        className="hs-row hs-resume-row"
        data-resume-kind="job"
        data-resume-id={item.job.id}
        onClick={() => openJob(item.job.id)}
      >
        <Avatar assistantId={item.assistant.id} sprite={item.assistant.sprite} size={34} />
        <span className="hs-main">
          <span className="hs-live-top">
            <span className="hs-t">{item.job.title}</span>
            <span className="hs-time">{when}</span>
          </span>
          <span className="hs-resume-sub">
            <span className="hs-resume-mark done" aria-hidden="true"><Icon name="check" size={12} /></span>
            <span className="hs-resume-meta">{meta}</span>
          </span>
        </span>
      </button>
    );
  }
  if (item.kind === "assistant-topic") {
    return (
      <button
        type="button"
        className="hs-row hs-resume-row"
        data-resume-kind="assistant-topic"
        data-resume-id={item.topic.id}
        onClick={() => void openAssistantTopic(item.assistant.id, item.topic.id)}
      >
        <Avatar assistantId={item.assistant.id} sprite={item.assistant.sprite} size={34} />
        <span className="hs-main">
          <span className="hs-live-top">
            <span className="hs-t">{item.topic.name}</span>
            <span className="hs-time">{when}</span>
          </span>
          <span className="hs-resume-sub">
            <span className="hs-resume-mark" aria-hidden="true"><Icon name="chat" size={12} /></span>
            <span className="hs-resume-meta">{item.assistant.name}</span>
          </span>
        </span>
      </button>
    );
  }
  if (item.kind === "group-topic") {
    return (
      <button
        type="button"
        className="hs-row hs-resume-row"
        data-resume-kind="group-topic"
        data-resume-id={item.group.id}
        onClick={() => void selectGroup(item.group.id, true, false, true)}
      >
        <GroupCluster g={item.parent} assistants={assistants} size={34} />
        <span className="hs-main">
          <span className="hs-live-top">
            <span className="hs-t">{item.group.name}</span>
            <span className="hs-time">{when}</span>
          </span>
          <span className="hs-resume-sub">
            <span className="hs-resume-mark" aria-hidden="true"><Icon name="hash" size={12} /></span>
            <span className="hs-resume-meta">{item.parent.name}</span>
          </span>
        </span>
      </button>
    );
  }
  if (item.kind === "group") {
    return (
      <button
        type="button"
        className="hs-row hs-resume-row"
        data-resume-kind="group"
        data-resume-id={item.group.id}
        onClick={() => void selectGroup(item.group.id, true, false, true)}
      >
        <GroupCluster g={item.group} assistants={assistants} size={34} />
        <span className="hs-main">
          <span className="hs-live-top">
            <span className="hs-t">{item.group.name}</span>
            <span className="hs-time">{when}</span>
          </span>
          {item.group.purpose ? (
            <span className="hs-resume-sub">
              <span className="hs-resume-meta">{item.group.purpose}</span>
            </span>
          ) : null}
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className="hs-row hs-resume-row"
      data-resume-kind="assistant"
      data-resume-id={item.assistant.id}
      onClick={() => {
        if (item.assistant.topics) void openAssistantMain(item.assistant.id);
        else void select(item.assistant.id, true, false, true);
      }}
    >
      <Avatar assistantId={item.assistant.id} sprite={item.assistant.sprite} size={34} />
      <span className="hs-main">
        <span className="hs-live-top">
          <span className="hs-t">{item.assistant.name}</span>
          <span className="hs-time">{when}</span>
        </span>
        {item.assistant.duty ? (
          <span className="hs-resume-sub">
            <span className="hs-resume-meta">{item.assistant.duty}</span>
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** 闲时主区：继续上次（最近完成的任务 + 不足时补位的近期可见话题/对话）。 */
export function ResumeSection({
  items,
  assistants,
  now,
  part,
}: {
  items: HomeResumeItem[];
  assistants: AssistantSummary[];
  now: number;
  part?: string;
}) {
  if (!items.length) return null;
  const hasJobs = items.some((item) => item.kind === "job");
  return (
    <HomeSec
      part={part}
      title={t("继续上次")}
      aside={hasJobs ? <button type="button" className="hs-link" onClick={() => openJobs()}>{t("任务记录")}</button> : undefined}
    >
      <div className="hs-resume-list">
        {items.map((item) => (
          <ResumeRow key={item.id} item={item} assistants={assistants} now={now} />
        ))}
      </div>
    </HomeSec>
  );
}

/** 闲时首页的一条动态预览：纯只读预览，不触发 seenFeed、不改未读数、不直接拉起外链；点击跳到动态页定位到对应完整内容。 */
export function FeedPreviewCard({ item, now }: { item: HomeFeedPreviewItem; now: number }) {
  const { post, assistant } = item;
  const when = fmtWhen(post.at, new Date(now));
  const thumb = post.image ? appUrl(post.image) : post.link?.image;
  const linkLabel = post.link ? [post.link.site, post.link.title].filter(Boolean).join(" · ") : "";
  return (
    <button
      type="button"
      className={`hs-feed-card${thumb ? " has-thumb" : ""}`}
      data-feed-preview={post.id}
      onClick={() => openFeed(post.id)}
    >
      <span className="hs-feed-head">
        <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={20} />
        <span className="hs-feed-who">{assistant.name}</span>
        {post.unread ? <span className="hf-new" role="img" aria-label={t("未查看")} /> : null}
        <span className="hs-time">{when}</span>
      </span>
      <span className="hs-feed-body">
        <span className="hs-feed-copy">
          <span className={`hs-feed-text${linkLabel ? " clamped-2" : ""}`}>{plainText(post.text)}</span>
          {linkLabel ? (
            <span className="hs-feed-src">
              <Icon name="globe" size={12} />
              <span className="hs-feed-src-text">{linkLabel}</span>
            </span>
          ) : null}
        </span>
        {thumb ? (
          <span className="hs-feed-thumb" aria-hidden="true">
            {post.image ? (
              <img src={appUrl(post.image)} alt="" loading="lazy" />
            ) : (
              <FeedLinkImage image={thumb} site={post.link?.site} />
            )}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** 闲时主区：动态预览（1–2 条助手最近发现的内容 + 「全部」入口）。 */
export function HomeFeedSection({
  items,
  now,
  part,
}: {
  items: HomeFeedPreviewItem[];
  now: number;
  part?: string;
}) {
  if (!items.length) return null;
  return (
    <HomeSec
      part={part}
      title={t("动态")}
      aside={<button type="button" className="hs-link" onClick={() => openFeed()}>{t("全部")}</button>}
    >
      <div className="hs-feed-list">
        {items.map((item) => (
          <FeedPreviewCard key={item.post.id} item={item} now={now} />
        ))}
      </div>
    </HomeSec>
  );
}

/** 首次使用（完全无历史）时的具体上手建议：点击只预填输入框，不自动发送、不覆盖已有草稿。 */
export function StarterSection({
  starters,
  onPick,
  part,
}: {
  starters: HomeStarter[];
  onPick: (starter: HomeStarter) => void;
  part?: string;
}) {
  if (!starters.length) return null;
  return (
    <HomeSec part={part} title={t("可以这样开始")}>
      <div className="hs-starters">
        {starters.map((starter) => (
          <button
            key={starter.id}
            type="button"
            className="hs-starter"
            data-starter={starter.id}
            onClick={() => onPick(starter)}
          >
            <span className="hs-starter-ic" aria-hidden="true">
              <Icon name={starter.icon} size={16} />
            </span>
            <span className="hs-starter-body">
              <span className="hs-starter-t">{starter.title}</span>
              <span className="hs-starter-p">{starter.prompt}</span>
            </span>
          </button>
        ))}
      </div>
    </HomeSec>
  );
}
