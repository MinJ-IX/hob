// 设置页的导航项、快速筛选和 Escape 的逐级返回。页面和测试共用这里。
import { t, tIn } from "../../shared/i18n.ts";
import type { Me } from "../../shared/accounts.ts";
import type { DesktopView } from "../../shared/types.ts";
import type { IconName } from "./icons.tsx";
import { canHost, hasAccount } from "./account.ts";
import { hostedPage } from "./hosted.tsx";
import type { SettingsSection } from "./route.ts";

export const SECTION_GROUPS: { id: "basics" | "capabilities" | "workspace" | "usage"; items: SettingsSection[] }[] = [
  { id: "basics", items: ["account", "multi-user", "general", "appearance", "rules", "passwords", "channels", "remote-access", "push"] },
  { id: "capabilities", items: ["providers", "models", "memory", "image", "knowledge", "search"] },
  { id: "workspace", items: ["skills", "desktop", "computers", "apps", "work", "webhooks", "storage"] },
  { id: "usage", items: ["usage", "background", "support", "about"] },
];

export function sectionGroupLabel(id: (typeof SECTION_GROUPS)[number]["id"]): string {
  switch (id) {
    case "basics": return t("基础");
    case "capabilities": return t("模型与能力");
    case "workspace": return t("工作空间");
    case "usage": return t("用量与关于");
  }
}

export function sectionLabel(id: SettingsSection): string {
  switch (id) {
    case "account": return t("账号");
    case "multi-user": return t("多用户");
    case "general": return t("通用设置");
    case "appearance": return t("外观");
    case "rules": return t("规则");
    case "passwords": return tIn("设置", "密码");
    case "channels": return t("渠道");
    case "remote-access": return t("远程访问");
    case "providers": return t("服务商");
    case "models": return t("模型");
    case "memory": return t("记忆");
    case "image": return t("图像生成");
    case "knowledge": return t("知识库");
    case "search": return t("联网搜索");
    case "skills": return t("技能");
    case "desktop": return t("云桌面");
    case "computers": return t("电脑");
    case "apps": return t("应用");
    case "work": return t("任务");
    case "webhooks": return t("Webhook");
    case "storage": return t("存储与备份");
    case "usage": return t("消耗");
    case "background": return t("后台功能");
    case "push": return t("通知");
    case "support": return hostedPage?.label() ?? "";
    case "about": return t("关于");
  }
}

export function sectionIcon(id: SettingsSection): IconName {
  switch (id) {
    case "account": return "user";
    case "multi-user": return "users";
    case "general": return "gear";
    case "appearance": return "smile";
    case "rules": return "rule";
    case "passwords": return "lock";
    case "channels": return "chat";
    case "remote-access": return "globe";
    case "push": return "bell";
    case "providers": return "server";
    case "models": return "layers";
    case "memory": return "mem";
    case "image": return "image";
    case "knowledge": return "archive";
    case "search": return "globe";
    case "skills": return "book";
    case "desktop": return "monitor";
    case "computers": return "term";
    case "apps": return "apps";
    case "work": return "tasks";
    case "webhooks": return "key";
    case "storage": return "storage";
    case "usage": return "chart";
    case "background": return "spark";
    case "support": return hostedPage?.icon ?? "mail";
    case "about": return "info";
  }
}

/**
 * 分区里各项的标题：筛选时一起匹配。用 t() 取当前语言，中英文界面各搜各的；
 * 再带上常用的英文词，中文界面里搜 English 也能找到（和 PR 的做法一致）。
 */
function sectionKeywords(id: SettingsSection): string {
  switch (id) {
    case "account":
      return [t("账号"), t("名字"), t("登录密码"), t("第三方登录"), t("绑定"), t("已登录的设备"), t("退出登录"), t("注销账号"), "Apple Google GitHub account password connect link devices sign out delete"].join(" ");
    case "multi-user":
      return [t("多用户"), t("用户"), t("开放注册"), t("共用"), "users members sign up register share oidc"].join(" ");
    case "general":
      return [t("时区"), t("网络代理"), t("不走代理的地址"), t("个人信息"), t("称呼"), t("语言"), t("其他"), t("登录密码"), "timezone proxy password"].join(" ");
    case "appearance":
      return [t("主题"), t("配色"), t("界面样式"), t("圆角"), t("平铺"), t("界面语言"), t("头像"), t("形象"), t("画风"), t("原画风"), "theme palette color layout rounded flat language avatar cast style"].join(" ");
    case "rules":
      return [t("全局规则"), t("添加规则"), "rules policy"].join(" ");
    case "passwords":
      return [tIn("设置", "密码"), t("两步验证码"), t("通行密钥"), t("最近删除"), t("导入"), t("导出"), t("其他密码管理器"), "passwords vault logins totp passkey bitwarden import export"].join(" ");
    case "channels":
      return [t("渠道"), t("线路"), t("添加线路"), t("配对"), t("Hob 地址"), "channels line telegram feishu lark discord bot pairing"].join(" ");
    case "remote-access":
      return [t("远程访问"), t("仅 Tailscale 网络"), t("公网"), "tailscale serve funnel remote https"].join(" ");
    case "push":
      return [t("本机推送"), t("已订阅的设备"), t("推送服务联系邮箱（选填）"), t("主动联系"), t("安静时段"), "push notification proactive quiet hours"].join(" ");
    case "providers":
      return [t("已配置的服务商"), t("添加服务商"), t("内置服务商"), t("兼容接口"), t("Claude 订阅（经本机 Claude Code）"), t("从本机导入"), "provider api key claude openai anthropic"].join(" ");
    case "models":
      return [t("默认模型"), t("任务的思考档"), t("后台功能"), t("辅助"), t("动态"), t("整理"), t("主动联系"), t("视图模型"), t("可用模型"), t("添加模型"), t("用途说明"), t("思考强度"), t("对话模型"), t("默认任务模型"), "model roster thinking background assist feed upkeep proactive vision"].join(" ");
    case "memory":
      return [t("本地记忆"), t("提供者"), t("部署方式"), t("服务地址"), t("Token"), t("API Key"), t("设备授权"), t("导入本地记忆"), t("本机配置"), "memory kioku lore device auth"].join(" ");
    case "image":
      return [t("图像生成"), t("生成方式"), t("服务地址"), t("模型名称"), t("默认尺寸"), "image openai"].join(" ");
    case "knowledge":
      return [t("知识库"), t("向量模型"), t("服务地址"), t("模型名称"), "knowledge embedding vector"].join(" ");
    case "search":
      return [t("联网搜索"), t("已启用"), t("其他服务商"), t("选择服务商"), t("服务商来源"), t("模型名称"), t("服务地址"), t("自定义搜索"), "search web searxng exa tavily brave custom"].join(" ");
    case "skills":
      return [t("技能"), t("Hob 的技能"), t("Lore 技能"), t("本机技能"), t("导入技能"), "skills claude codex"].join(" ");
    case "computers":
      return [t("电脑"), t("接入电脑"), t("工作目录"), "computer machine local connect terminal"].join(" ");
    case "desktop":
      return [t("云桌面"), t("启用"), t("连接"), t("地址"), t("令牌"), t("打开桌面"), "desktop vnc browser"].join(" ");
    case "apps":
      return [t("应用"), t("应用端口"), t("对外地址"), t("独立端口"), t("另一个域名"), t("子域名"), t("同源"), t("反向代理"), t("能不能连上"), "apps port domain subdomain reverse proxy"].join(" ");
    case "work":
      return [t("任务"), t("最大并行任务数"), t("无响应判定时间"), t("任务记录"), t("查看全部任务"), "jobs work timeout"].join(" ");
    case "webhooks":
      return [t("入站 Webhook"), t("触发器"), t("入站地址"), t("密钥"), t("投递记录"), t("签名"), t("事件类型"), t("试运行"), "webhook inbound trigger endpoint secret delivery hmac"].join(" ");
    case "storage":
      return [
        t("存储与备份"), t("存储空间"), t("磁盘"), t("占用"), t("对话和任务记录"), t("知识库"), t("头像和形象"), t("技能"), t("应用"), t("设置和密钥"),
        t("助手工作目录"), t("任务工作目录"), t("缓存"), t("迁移留下的旧备份"), t("自动清理"), t("保留天数"), t("工作目录合计上限"), t("磁盘剩余下限"), t("立即清理"),
        t("备份"), t("设置备份"), t("修改设置"), t("定时备份"), t("加密"), t("备份口令"), t("备份目标"), t("本地目录"), t("SFTP / SSH"), t("S3 兼容存储"), "WebDAV",
        t("恢复"), t("从备份文件恢复"), t("恢复说明"), t("立即备份"),
        "storage disk cleanup cache backups backup restore encrypt s3 sftp ssh webdav retention",
      ].join(" ");
    case "usage":
      return [t("消耗"), t("请求"), t("输入 token"), t("输出 token"), t("花费"), t("单价"), t("缓存命中"), "usage token cost"].join(" ");
    case "background":
      return [t("后台功能"), t("动态"), t("主动联系"), t("推荐提问"), t("首页推荐"), t("沉淀技能"), t("话题自动起名"), t("头像标志物"), t("记忆"), "background features feed proactive follow-up"].join(" ");
    case "support":
      return hostedPage?.search() ?? "";
    case "about":
      return [t("关于"), t("Hob 版本"), t("数据目录"), t("有新版本 {version}"), "GitHub about version"].join(" ");
  }
}

export type SettingsNavItem = { id: SettingsSection; label: string; icon: IconName; keywords: string };
export type SettingsNavGroup = { id: string; label: string; items: SettingsNavItem[] };

/** 账号只在多用户时有；多用户那一页只有主人有；support 是托管服务多出来的那一页（hosted.tsx）；应用从哪个地址提供归服务器的管理员；云桌面，别的用户开通了才显示。 */
/** 图像生成、知识库、联网搜索：不能用自己的 Key、服务方也没提供的，没有东西可看（服务器算好了放在 me.can 里）。 */

export function sectionGroups(me?: Me | null, desktop?: DesktopView | null): SettingsNavGroup[] {
  const shown = (id: SettingsSection) => (
    id === "image" || id === "knowledge" || id === "search" ? me?.can?.[id] !== false
      : id === "account" ? hasAccount(me)
      : id === "multi-user" ? me?.can?.multiUser === true
      : id === "remote-access" ? !hasAccount(me)
      : id === "support" ? hostedPage?.shown(me) === true
      : canHost(me) || (id === "desktop" ? desktop?.managed?.allowed === true : id !== "apps")
  );
  return SECTION_GROUPS.map((group) => ({
    id: group.id,
    label: sectionGroupLabel(group.id),
    items: group.items.filter(shown).map((id) => ({ id, label: id === "storage" && !canHost(me) ? t("存储") : sectionLabel(id), icon: sectionIcon(id), keywords: sectionKeywords(id) })),
  }));
}

/** 分区名或分区里任一标题命中就留下这一项；组名命中时整组都留下。 */
export function filterSettings(groups: SettingsNavGroup[], query: string): SettingsNavGroup[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return groups;
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => `${group.label} ${item.label} ${item.keywords}`.toLocaleLowerCase().includes(needle)),
    }))
    .filter((group) => group.items.length > 0);
}

/** 筛选后要跳到的分区：第一个匹配项；没有匹配时 null。 */
export function firstMatchingSetting(groups: SettingsNavGroup[], query: string): SettingsSection | null {
  return filterSettings(groups, query)[0]?.items[0]?.id ?? null;
}

export type SettingsEscapeAction = "clear-search" | "close-sub" | "back-to-list" | "close-settings";

/** Escape 逐级返回：先清空搜索，再退出子页，手机回到列表，最后离开设置。 */
export function settingsEscapeAction(state: { query: string; hasSub: boolean; narrow: boolean; section: SettingsSection | null }): SettingsEscapeAction {
  if (state.query) return "clear-search";
  if (state.hasSub) return "close-sub";
  if (state.narrow && state.section) return "back-to-list";
  return "close-settings";
}

/** 仅可在启动配置/环境里修改、纯只读展示或暂需界面直接操作的分区，主助手不能直接改。 */
const READONLY_ASSISTANT_SECTIONS: ReadonlySet<SettingsSection> = new Set(["account", "multi-user", "passwords", "channels", "computers", "apps", "support", "about"]);

/** 填自己的服务地址和 Key 的几页：账号不能用自己的 Key 时只读。 */
export const isOwnKeySection = (section: SettingsSection | null | undefined): boolean => section === "providers" || section === "image" || section === "knowledge" || section === "search";

/** 主助手能否在对话里协助调整该设置分区（除 account、multi-user、channels、computers、apps、support、about 外的分区均可）。 */
export function isAssistantAdjustableSection(section: SettingsSection | null | undefined): section is SettingsSection {
  return Boolean(section && !READONLY_ASSISTANT_SECTIONS.has(section));
}

/** 从设置页跳转至主助手一对一主对话时的预填引导语。 */
export function settingsAskPrompt(options?: { section?: SettingsSection | null; query?: string }): string {
  const query = options?.query?.trim();
  if (query) return t("帮我找一下和「{query}」相关的设置，并按我的需要调整：", { query });
  if (isAssistantAdjustableSection(options?.section)) {
    return t("帮我调整「{section}」里的设置：", { section: sectionLabel(options.section) });
  }
  return t("帮我调整 Hob 的设置：");
}
