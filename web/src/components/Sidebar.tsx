// 左栏：搜索和回首页 + 置顶助手和群 + 首页各组（待确认 / 进行中 / 对话 / 最近任务 / 定时任务）。
// 收藏、知识库、插件、设置在竖栏底部「我」的菜单里；左栏只放对话列表。
// 置顶跟着整栏一起滚；置顶头像可以按住拖着换位置。
import { memo, useMemo } from "react";
import { createPortal } from "react-dom";
import type { Me } from "../../../shared/accounts.ts";
import { t } from "../../../shared/i18n.ts";
import { hasAccount } from "../account.ts";
import { conversations, pinList } from "../home.ts";
import { Icon, type IconName } from "../icons.tsx";
import { useRows } from "../motion.ts";
import { goHome, openFeed, openKnowledge, openApps, openPlugins, openSettings, openSettingsSection, openStars, setNotice, shallow, signOut, toggleSideCollapsed, useAppSelect, type State } from "../store.ts";
import { useHostedNews } from "../hosted.tsx";
import { cmdkShortcut, triggerCommandPalette } from "./CommandPalette.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { availableVersion } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";

const pickSidebar = (s: State) => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  approvals: s.approvals,
  delegations: s.delegations,
  sel: s.sel,
  gsel: s.gsel,
});

const pickRail = (s: State) => ({
  me: s.me,
  page: s.page,
  feedUnreadCount: s.feedUnreadCount,
  feed: s.feed,
  approvals: s.approvals,
  update: s.update,
  pluginUpdates: s.pluginUpdates,
  appUpdates: s.appUpdates,
  desktop: s.desktop,
});

export const Sidebar = memo(function Sidebar() {
  const s = useAppSelect(pickSidebar, shallow);
  const pins = useMemo(
    () => pinList(conversations(s.assistants, s.groups, s.approvals, s.assistantTopics, s.delegations), ""),
    [s.assistants, s.groups, s.approvals, s.assistantTopics, s.delegations],
  );
  const drag = usePinDrag(pins, false);
  const pinRows = useRows(drag.order, (row) => row.id);
  const layout = pinLayout(pins.length);

  return (
    <aside className="side">
      <div className="side-top">
        <button
          type="button"
          className="search"
          title={t("搜索对话和消息")}
          aria-label={t("搜索对话和消息")}
          onClick={triggerCommandPalette}
        >
          <Icon name="search" size={15} />
          <span className="search-text">{t("搜索")}</span>
          <kbd className="search-kbd">{cmdkShortcut()}</kbd>
        </button>
        {s.sel || s.gsel ? <button className="hob-icon-btn" title={t("收起左栏")} aria-label={t("收起左栏")} onClick={toggleSideCollapsed}><Icon name="panel" size={18} style={{ transform: "scaleX(-1)" }} /></button> : null}
        <PlusButton />
      </div>
      <div className="side-scroll">
        <div className={`pins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
          {pinRows.map((row) => (
            <div
              className={["srow", row.state === "still" ? "" : row.state, drag.className(row.item.id)].filter(Boolean).join(" ")}
              key={row.key}
              data-pin={row.key}
            >
              <div className="srowclip">
                {row.item.kind === "assistant" ? (
                  <Pin a={row.item.a} sel={row.item.id === s.sel} size={layout.size} drag={drag.target(row.item.id)} />
                ) : (
                  <GroupPin g={row.item.g} sel={row.item.id === s.gsel} size={layout.size} drag={drag.target(row.item.id)} />
                )}
              </div>
            </div>
          ))}
        </div>
        <HomeSections size={42} markSel />
      </div>
    </aside>
  );
});

/** 多用户时竖栏最底下是自己：看登录的是哪个账号，进设置和账号，退出登录。手机上在「我」页里。news 是设置里有什么新的，有就带圆点。 */
function AccountButton({ me, on, news }: { me: Me; on: boolean; news?: string }) {
  const menu = useMenu("left");
  const name = me.name || me.email || t("账号");
  const run = (go: () => void) => () => { menu.close(); go(); };
  return (
    <>
      <button type="button" className={`rail-me${on ? " on" : ""}`} title={name} aria-label={[t("账号：{name}", { name }), news].filter(Boolean).join(t("，"))} aria-haspopup="menu" aria-expanded={Boolean(menu.menu)} onClick={(e) => menu.toggle("account", e.currentTarget)}>
        <span className="me-face" aria-hidden="true">{[...name][0]!.toUpperCase()}{news ? <span className="rail-dot" /> : null}</span>
      </button>
      {menu.menu ? createPortal(
        <div className="amenu account-menu" role="menu" aria-label={t("账号")} ref={menu.box}>
          <button role="menuitem" className="account-menu-who" aria-label={[t("账号"), name, me.email !== name && me.email].filter(Boolean).join(t("，"))} onClick={run(() => openSettingsSection("account"))}>
            <span className="me-face" aria-hidden="true">{[...name][0]!.toUpperCase()}</span>
            <span><strong>{name}</strong><small>{me.email && me.email !== name ? me.email : t("账号")}</small></span>
          </button>
          <hr />
          <button role="menuitem" title={news} onClick={run(openSettings)}><Icon name="gear" size={18} />{t("设置")}{news ? <span className="me-new" role="img" aria-label={news} /> : null}</button>
          <button role="menuitem" onClick={run(() => void signOut().catch((error) => setNotice(error instanceof Error ? error.message : String(error))))}><Icon name="leave" size={18} />{t("退出登录")}</button>
        </div>, document.body) : null}
    </>
  );
}

/**
 * 最左边的一条竖栏：首页、动态、应用、收藏、知识库、插件，最底下设置；多用户时换成自己的头像，设置在它的菜单里。首页这一栏里就是对话：对话列表在左，选中的对话在右。
 * 这些整页打开时竖栏还在（fixed），整页让出它的宽度。手机标签栏放不下的几项在「我」页里。
 */
export const Rail = memo(function Rail({ fixed }: { fixed?: boolean }) {
  const s = useAppSelect(pickRail, shallow);
  const news = useHostedNews();
  // 「首页」管的就是对话这一栏：右边是首页或是某个对话，都算在首页上
  const home = s.page === "main";
  const fresh = s.feedUnreadCount ?? s.feed.filter((post) => post.unread).length;
  // 首页那格和手机标签栏一样，写等你处理的件数（审批、回答、登录）
  const waiting = useMemo(
    () => Object.values(s.approvals ?? {}).filter((a) => a.status === "pending" && a.source !== "job").length,
    [s.approvals],
  );
  const desktopUpdate = s.desktop?.needsUpdate === true;
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const appUpdateCount = (s.appUpdates ?? []).length;
  const appUpdateLabel = appUpdateCount ? t("{n} 个应用有新版本", { n: appUpdateCount }) : undefined;
  const pluginUpdateLabel = pluginUpdateCount ? t("{n} 个插件有新版本", { n: pluginUpdateCount }) : undefined;
  const settingsUpdateLabel = [
    updateVersion ? t("有新版本 {version}", { version: updateVersion }) : null,
    desktopUpdate ? t("云桌面需要更新") : null,
    news,
  ].filter(Boolean).join(t("，")) || undefined;
  const item = (cls: string, on: boolean, icon: IconName, label: string, run: () => void, badge?: { count: number; needs?: boolean } | "dot", dotLabel?: string) => (
    <button
      type="button"
      className={`rail-i ${cls}${on ? " on" : ""}`}
      onClick={run}
      aria-current={on ? "page" : undefined}
      aria-label={badge === "dot" && dotLabel ? `${label}${t("，")}${dotLabel}` : undefined}
    >
      <span className="rail-ic">
        <Icon name={icon} size={22} />
        {badge === "dot" ? <span className="rail-dot" aria-hidden="true" /> : badge ? <span className={`rail-n${badge.needs ? " needs" : ""}`}>{badge.count > 99 ? "99+" : badge.count}</span> : null}
      </span>
      <span className="rail-t">{label}</span>
    </button>
  );
  return (
    <nav className={`rail${fixed ? " fixed" : ""}`} aria-label={t("导航")}>
      {item("side-home", home, "home", t("首页"), () => goHome(), waiting ? { count: waiting, needs: true } : undefined)}
      {item("side-feed", s.page === "feed", "spark", t("动态"), openFeed, fresh ? { count: fresh } : undefined)}
      {item("rail-apps", s.page === "apps", "apps", t("应用"), openApps, appUpdateCount ? "dot" : undefined, appUpdateLabel)}
      {item("rail-stars", s.page === "stars", "star", t("收藏"), openStars)}
      {item("rail-knowledge", s.page === "knowledge", "archive", t("知识库"), openKnowledge)}
      {item("rail-plugins", s.page === "plugins", "plugin", t("插件"), () => openPlugins(), pluginUpdateCount ? "dot" : undefined, pluginUpdateLabel)}
      <span className="sp" />
      {s.me && hasAccount(s.me) ? <AccountButton me={s.me} on={s.page === "settings"} news={settingsUpdateLabel} />
        : item("rail-settings", s.page === "settings", "gear", t("设置"), openSettings, settingsUpdateLabel ? "dot" : undefined, settingsUpdateLabel)}
    </nav>
  );
});
