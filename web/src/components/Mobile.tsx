// 手机（宽 < 768px）：底部标签栏（首页、对话、动态、应用、我）的三个根页 + 右栏内容的整页。
import { memo, useMemo, useRef, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { useLayerMotion } from "../motion.ts";
import { conversations, pinList } from "../home.ts";
import { Icon, type IconName } from "../icons.tsx";
import { hasAccount } from "../account.ts";
import { hostedPage, useHostedNews } from "../hosted.tsx";
import { openKnowledge, openPlugins, openSettings, openSettingsSection, openStars, setMobileTab, shallow, useAppSelect, type MobileTab, type PanelPage, type State } from "../store.ts";
import { triggerCommandPalette } from "./CommandPalette.tsx";
import { PhoneHome } from "./PhoneHome.tsx";
import { FeedPage } from "./HomeBoard.tsx";
import { Apps } from "./Apps.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { Panel } from "./Panel.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, availableVersion } from "./SettingsParts.tsx";

/** 手机首页只关心这几位：切页（mobile/sel/gsel）变了不重画这一大片。 */
const pickList = (s: State) => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  approvals: s.approvals,
  delegations: s.delegations,
});

export const MobileList = memo(function MobileList() {
  const s = useAppSelect(pickList, shallow);
  const pins = useMemo(
    () => pinList(conversations(s.assistants, s.groups, s.approvals, s.assistantTopics, s.delegations), ""),
    [s.assistants, s.groups, s.approvals, s.assistantTopics, s.delegations],
  );
  const drag = usePinDrag(pins, false);
  const layout = pinLayout(pins.length);

  return (
    <>
      <div className="mhead">
        <h1 className="mtitle">{t("对话")}</h1>
        <span className="sp" />
        <button className="hob-icon-btn" title={t("搜索对话和消息")} aria-label={t("搜索对话和消息")} onClick={triggerCommandPalette}>
          <Icon name="search" size={19} />
        </button>
        <PlusButton size={21} />
      </div>
      <div className={`mpins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
        {drag.order.map((row) => (
          <div className={["pinslot", drag.className(row.id)].filter(Boolean).join(" ")} key={row.id} data-pin={row.id}>
            {row.kind === "assistant" ? (
              <Pin a={row.a} size={layout.size} drag={drag.target(row.id)} />
            ) : (
              <GroupPin g={row.g} size={layout.size} drag={drag.target(row.id)} />
            )}
          </div>
        ))}
      </div>
      <div className="mlist">
        <HomeSections size={36} />
      </div>
    </>
  );
});

/** 「我」：最上面是自己的账号（几个人一起用时才有），下面是电脑左栏底部那几项，照手机设置页的分组卡片排；插件和设置有新版本时带着小圆点。 */
export function MobileMe() {
  const s = useAppSelect((st: State) => ({ update: st.update, pluginUpdates: st.pluginUpdates, desktop: st.desktop, me: st.me }), shallow);
  const news = useHostedNews();
  const updateVersion = availableVersion(s.update);
  const desktopUpdate = s.desktop?.needsUpdate === true;
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const item = (icon: IconName, label: string, open: () => void, dot?: ReactNode) => (
    <button type="button" className="setitem" onClick={open}>
      <Icon name={icon} size={16} className="setitem-ic" />
      <span className="setitem-label">{label}{dot}</span>
      <Icon name="chev" size={15} className="setitem-chev" />
    </button>
  );
  return (
    <div className="mme">
      <div className="mhead"><h1 className="mtitle">{t("我")}</h1></div>
      <div className="setbody">
        {hasAccount(s.me) ? (
          <section className="set-mgroup">
            <div className="set-mgroup-card">
              <button type="button" className="setitem me-account" onClick={() => openSettingsSection("account")}>
                <Icon name="user" size={16} className="setitem-ic" />
                <span className="setitem-label"><strong>{s.me?.name}</strong>{s.me?.email ? <small>{s.me.email}</small> : null}</span>
                <Icon name="chev" size={15} className="setitem-chev" />
              </button>
            </div>
          </section>
        ) : null}
        <section className="set-mgroup">
          <div className="set-mgroup-card">
            {item("star", t("收藏"), openStars)}
            {item("archive", t("知识库"), openKnowledge)}
          </div>
        </section>
        <section className="set-mgroup">
          <div className="set-mgroup-card">
            {item("plugin", t("插件"), () => openPlugins(), pluginUpdateCount ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null)}
            {item("gear", t("设置"), openSettings, updateVersion || desktopUpdate ? <UpdateDot label={desktopUpdate && !updateVersion ? t("云桌面需要更新") : undefined} version={updateVersion ?? undefined} /> : null)}
            {hostedPage?.shown(s.me) ? item(hostedPage.icon, hostedPage.label(), () => openSettingsSection("support"), news ? <UpdateDot label={news} /> : null) : null}
          </div>
        </section>
      </div>
    </div>
  );
}

const pickTabBar = (s: State) => ({
  approvals: s.approvals,
  query: s.query,
  feedUnreadCount: s.feedUnreadCount,
  feed: s.feed,
  update: s.update,
  pluginUpdates: s.pluginUpdates,
});

/** 底部标签栏：首页带等你处理的件数（最显眼），动态写没看过的条数、「我」有新版本时带圆点。 */
const TabBar = memo(function TabBar({ tab }: { tab: MobileTab }) {
  const s = useAppSelect(pickTabBar, shallow);
  const news = useHostedNews();
  const waiting = useMemo(
    () => (s.query.trim() ? 0 : Object.values(s.approvals ?? {}).filter((a) => a.status === "pending" && a.source !== "job").length),
    [s.approvals, s.query],
  );
  const fresh = s.feedUnreadCount ?? s.feed.filter((post) => post.unread).length;
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const updates = Boolean(updateVersion) || pluginUpdateCount > 0 || Boolean(news);
  const meUpdateLabel = [
    updateVersion ? t("有新版本 {version}", { version: updateVersion }) : null,
    pluginUpdateCount ? t("{n} 个插件有新版本", { n: pluginUpdateCount }) : null,
    news,
  ].filter(Boolean).join(t("，")) || undefined;
  const tabs: { id: MobileTab; icon: IconName; label: string; ariaLabel?: string; badge?: ReactNode }[] = [
    { id: "home", icon: "home", label: t("首页"), badge: waiting ? <span className="tab-count needs">{waiting > 99 ? "99+" : waiting}</span> : null },
    { id: "chats", icon: "chat", label: t("对话") },
    { id: "feed", icon: "spark", label: t("动态"), badge: fresh ? <span className="tab-count">{fresh > 99 ? "99+" : fresh}</span> : null },
    { id: "apps", icon: "apps", label: t("应用") },
    { id: "me", icon: "user", label: t("我"), ariaLabel: meUpdateLabel ? `${t("我")}${t("，")}${meUpdateLabel}` : undefined, badge: updates ? <span className="tab-dot" aria-hidden="true" /> : null },
  ];
  return (
    <nav className="mtabs" aria-label={t("标签栏")}>
      {tabs.map((item) => (
        <button key={item.id} type="button" className={`mtab${tab === item.id ? " on" : ""}`} aria-current={tab === item.id ? "page" : undefined} aria-label={item.ariaLabel} onClick={() => setMobileTab(item.id)}>
          <span className="mtab-ic"><Icon name={item.icon} size={24} />{item.badge}</span>
          <span className="mtab-label">{item.label}</span>
        </button>
      ))}
    </nav>
  );
});

/** 手机的根页：三个标签各一页，切走的那页留着（滚动位置不丢），底部是标签栏。 */
export function MobileRoot() {
  const tab = useAppSelect((st: State) => st.mtab);
  return (
    <>
      <div className="mtabpage mhome" hidden={tab !== "home"}><PhoneHome active={tab === "home"} /></div>
      <div className="mtabpage" hidden={tab !== "chats"}><MobileList /></div>
      <div className="mtabpage mfeed" hidden={tab !== "feed"}><FeedPage active={tab === "feed"} /></div>
      <div className="mtabpage mapps" hidden={tab !== "apps"}>{tab === "apps" ? <Apps narrow tab /> : null}</div>
      <div className="mtabpage" hidden={tab !== "me"}><MobileMe /></div>
      <TabBar tab={tab} />
    </>
  );
}

export function Sheet({ leaving, page }: { leaving: boolean; page?: PanelPage | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayerMotion(ref, { kind: "sheet", leaving, enabled: !page });
  return (
    <div ref={ref} className={`mfull${leaving ? " leaving" : ""}`}>
      <Panel mobile page={page} leaving={leaving} />
    </div>
  );
}
