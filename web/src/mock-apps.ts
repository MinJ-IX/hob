// 演示数据：应用（票 326）。只在 ?mock=1 里用。
import { currentLocale } from "../../shared/i18n.ts";
import type { AppConfigView, AppLogLine, AppStats, AppSummary, AppUpdate } from "../../shared/types.ts";

/** 演示数据按界面语言出两份（打卡页有英文版，README 英文版截它）。 */
type Say = (zh: string, en: string) => string;

type When = (daysAgo: number, h: number, m?: number) => string;
type Ago = (minutes: number) => string;

/** 演示用的 Hob 域名：地址栏里显示它，不显示开发服务器的 localhost。 */
export const MOCK_HOST = "hob.example.com";
/** 演示用的应用端口：默认方式和 Hob 端口错开一个（见 docs/architecture.md「应用从哪个地址提供」）。 */
export const MOCK_APPS_PORT = 30149;
/** 演示应用地址的前缀：http://hob.example.com:30149 */
export const MOCK_APPS_BASE = `http://${MOCK_HOST}:${MOCK_APPS_PORT}`;

/** 子域名方式的演示地址：https://daka.apps.example.com/ */
export function mockSubdomainUrl(id: string): string {
  return `https://${id}.apps.example.com/`;
}

const BASE = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1d1d1f;--mute:#8a8a8e;--soft:#f2f2f4;--on:#1d1d1f;--on-fg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#1c1c1e;--fg:#f2f2f4;--mute:#8e8e93;--soft:#2c2c2e;--on:#f2f2f4;--on-fg:#1c1c1e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Noto Sans SC",sans-serif}
main{max-width:440px;margin:0 auto;padding:28px 20px 40px}h1{font-size:22px;margin:0}small,.mute{color:var(--mute);font-size:13px}
</style>`;

/** 打卡页：三件每天做的事，点一下记今天，下面是这个月的格子。界面是英文时页面也用英文（README 英文版截它）。 */
function dakaHtml(L: Say): string {
  const days = Array.from({ length: 30 }, (_, i) => i < 27 && ![4, 11, 12, 19].includes(i));
  const cells = days.map((on, i) => `<i class="${on ? "on" : ""}${i === 26 ? " today" : ""}"></i>`).join("");
  const habit = (name: string, streak: number, done: boolean) => `<button class="h${done ? " done" : ""}"><span><b>${name}</b><small>${L(`连续 ${streak} 天`, `${streak}-day streak`)}</small></span><em>${done ? "✓" : ""}</em></button>`;
  return `${BASE}<style>
.top{display:flex;align-items:baseline;justify-content:space-between}.big{font-size:44px;font-weight:700;margin:22px 0 2px;letter-spacing:-1px}
.list{display:grid;gap:10px;margin:26px 0}.h{display:flex;align-items:center;justify-content:space-between;width:100%;padding:14px 16px;border:0;border-radius:14px;background:var(--soft);color:inherit;font:inherit;text-align:left}
.h span{display:grid}.h em{width:28px;height:28px;border-radius:50%;background:var(--bg);display:grid;place-items:center;font-style:normal;font-weight:700}
.h.done em{background:var(--on);color:var(--on-fg)}.grid{display:grid;grid-template-columns:repeat(10,1fr);gap:6px;margin-top:10px}
.grid i{aspect-ratio:1;border-radius:6px;background:var(--soft)}.grid i.on{background:var(--on);opacity:.85}.grid i.today{outline:2px solid var(--on);outline-offset:2px}
</style><main><div class="top"><h1>${L("每日打卡", "Daily check-in")}</h1><small>${L("11 月", "November")}</small></div>
<div class="big">${L("23 天", "23 days")}</div><div class="mute">${L("这个月打了卡的日子", "days checked in this month")}</div>
<div class="list">${habit(L("跑步 3 公里", "Run 3 km"), 6, true)}${habit(L("读书 30 分钟", "Read 30 min"), 15, true)}${habit(L("十一点前睡", "Sleep by 11"), 2, false)}</div>
<small>${L("这个月", "This month")}</small><div class="grid">${cells}</div></main>`;
}

/** 家庭账本：这个月花了多少、按类分，记一笔的输入框。 */
function ledgerHtml(): string {
  const row = (name: string, amount: string, pct: number) => `<div class="r"><span>${name}</span><span class="bar"><i style="width:${pct}%"></i></span><b>${amount}</b></div>`;
  return `${BASE}<style>
.sum{display:flex;gap:10px;margin:22px 0}.sum div{flex:1;padding:14px;border-radius:14px;background:var(--soft)}.sum b{display:block;font-size:20px}
.r{display:grid;grid-template-columns:56px 1fr 72px;align-items:center;gap:10px;padding:8px 0}.r b{text-align:right;font-weight:600}
.bar{height:8px;border-radius:4px;background:var(--soft);overflow:hidden}.bar i{display:block;height:100%;background:var(--on);opacity:.8}
form{display:flex;gap:8px;margin-top:22px}input{flex:1;min-width:0;padding:11px 14px;border:0;border-radius:12px;background:var(--soft);color:inherit;font:inherit}
button{padding:0 16px;border:0;border-radius:12px;background:var(--on);color:var(--on-fg);font:inherit}
</style><main><h1>家庭账本</h1><div class="sum"><div><small>这个月花了</small><b>¥ 6,482</b></div><div><small>还能花</small><b>¥ 1,518</b></div></div>
${row("吃饭", "2,310", 82)}${row("房租水电", "2,150", 76)}${row("交通", "640", 23)}${row("孩子", "860", 31)}${row("其他", "522", 19)}
<form><input placeholder="晚饭 86"><button type="button">记一笔</button></form></main>`;
}

/** 出行计划：三天的安排，给同行的人看，不用登录。 */
function tripHtml(): string {
  const day = (title: string, items: string[]) => `<section><h2>${title}</h2>${items.map((item) => `<p>${item}</p>`).join("")}</section>`;
  return `${BASE}<style>
section{margin-top:24px}h2{font-size:15px;margin:0 0 8px}p{margin:0;padding:10px 14px;border-radius:12px;background:var(--soft)}p+p{margin-top:6px}
</style><main><h1>海边三天</h1><div class="mute">12 月 6 日 – 8 日 · 4 个人</div>
${day("周五", ["14:20 到站，打车去民宿，二十分钟", "晚饭在码头边，订了 18:30"])}
${day("周六", ["早上骑车绕湾，租车点九点开门", "下午退潮，去礁石那边看小螃蟹", "晚上自己做饭，菜单在群里"])}
${day("周日", ["睡到自然醒，十二点前退房", "16:05 的车回，提前半小时到站"])}</main>`;
}

/** 站点巡检（演示健康市场应用预览）。 */
function uptimeWatchHtml(L: Say): string {
  const row = (name: string, url: string, ms: string, ok = true) =>
    `<div class="row"><i class="${ok ? "ok" : "warn"}"></i><span><b>${name}</b><small>${url}</small></span><em>${ms}</em></div>`;
  return `${BASE}<style>
.top{display:flex;align-items:baseline;justify-content:space-between}.sum{display:flex;gap:10px;margin:20px 0}
.sum div{flex:1;padding:14px;border-radius:14px;background:var(--soft)}.sum b{display:block;font-size:22px;margin-top:2px}
.list{display:grid;gap:8px;margin-top:18px}.row{display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:12px;background:var(--soft)}
.row i{width:8px;height:8px;border-radius:50%;background:#34c759;flex:none}.row i.warn{background:#ff9f0a}
.row span{flex:1;min-width:0;display:grid}.row small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row em{font-style:normal;font-size:13px;color:var(--mute);font-variant-numeric:tabular-nums}
</style><main><div class="top"><h1>${L("站点巡检", "Uptime Watch")}</h1><small>${L("每 60 秒", "Every 60s")}</small></div>
<div class="sum"><div><small>${L("30 天可用率", "30d uptime")}</small><b>99.96%</b></div><div><small>${L("平均延迟", "Avg latency")}</small><b>84 ms</b></div></div>
<small>${L("巡检目标", "Endpoints")}</small>
<div class="list">
${row(L("主站 API", "Primary API"), "https://api.example.test/health", "62 ms")}
${row(L("文档站", "Docs site"), "https://docs.example.test/", "94 ms")}
${row(L("证书监控", "TLS expiry"), "api.example.test · 42d", "96 ms")}
</div></main>`;
}

/** 指标同步面板（演示带新版本更新必填项的市场应用预览）。 */
function metricSyncHtml(L: Say): string {
  const bar = (label: string, val: string, pct: number) =>
    `<div class="m"><span>${label}</span><span class="b"><i style="width:${pct}%"></i></span><b>${val}</b></div>`;
  return `${BASE}<style>
.card{margin-top:20px;padding:16px;border-radius:14px;background:var(--soft);display:grid;gap:12px}
.m{display:grid;grid-template-columns:82px 1fr 56px;align-items:center;gap:10px;font-size:14px}
.b{height:7px;border-radius:4px;background:var(--bg);overflow:hidden}.b i{display:block;height:100%;background:var(--on);opacity:.8}
.m b{text-align:right;font-variant-numeric:tabular-nums}
</style><main><h1>${L("指标同步", "Metric Sync")}</h1><div class="mute">${L("最近同步：3 分钟前 · v1.2.0", "Last sync: 3m ago · v1.2.0")}</div>
<div class="card">
${bar(L("构建通过率", "Build pass"), "98%", 98)}
${bar(L("接口成功率", "API OK"), "99.4%", 99)}
${bar(L("队列积压", "Queue depth"), "12%", 12)}
</div></main>`;
}

const PREVIEWS: Record<string, (L: Say) => string> = {
  daka: dakaHtml,
  ledger: ledgerHtml,
  trip: tripHtml,
  "uptime-watch": uptimeWatchHtml,
  "metric-sync": metricSyncHtml,
};

/** 带网页的演示应用打开时显示的整页 HTML。 */
export function mockAppHtml(id: string): string | undefined {
  const en = currentLocale() === "en";
  return PREVIEWS[id]?.((zh, english) => (en ? english : zh));
}

/** 加 &computers=1 时多两个跑在用户电脑上的：一台在线，一台离线（等它连上再起）。 */
export function demoComputerApps(at: When, L: Say = (zh) => zh): AppSummary[] {
  return [
    { id: "ink-level", name: L("打印机墨量", "Printer ink"), summary: L("书房那台打印机还剩多少墨，手机上随时能看。", "How much ink the study printer has left, readable from a phone."), assistantId: "house", status: "running", since: at(1, 21, 10), autostart: true, web: { access: "private" }, url: `${MOCK_APPS_BASE}/ink-level/`, visitsToday: 4, computer: { name: "studio", online: true }, icon: { kind: "preset", name: "monitor", color: "teal" } },
    { id: "chapter-words", name: L("章节字数", "Chapter words"), summary: L("按章数一遍稿子的字数，写到哪一章一眼看清。", "Counts the words in each chapter of the draft."), assistantId: "page", status: "running", since: at(3, 8, 40), autostart: true, web: { access: "private" }, computer: { name: "MacBook", online: false }, unavailable: L("电脑「MacBook」离线，恢复连接后会自动启动。", "MacBook is offline. The app starts again once it reconnects."), icon: { kind: "preset", name: "reading", color: "orange" } },
  ];
}

/** 演示应用：带网页的（一个公开、一个凭访问密钥），和只在后台跑的（运行中、已停止、出错各一个）。
 * 多话题场景另加一个在话题里建的（票 333：右栏按会话分）；「照片去重」是偶尔用一次的，不随 Hob 启动。 */
export function demoApps(at: When, ago: Ago, scene = "", L: Say = (zh) => zh): AppSummary[] {
  const idleDay = scene === "home-idle-day";
  const I = (zh: string, en: string) => (idleDay ? L(zh, en) : zh);
  return [
    { id: "daka", name: L("每日打卡", "Daily check-in"), summary: L("三件每天做的事，点一下记今天，月底看格子。", "Three things a day: tap to mark today, see the month as a grid."), assistantId: "hob", status: "running", since: at(3, 21, 40), autostart: true, web: { access: "private" }, url: `${MOCK_APPS_BASE}/daka/`, visitsToday: 4, icon: { kind: "image", url: "mock/app-icons/daka.svg" } },
    { id: "orders", name: I("小店订单", "Shop orders"), summary: "一直接着网店推来的订单，大单马上提醒你。", assistantId: "coin", status: "running", since: at(5, 10, 5), autostart: true, icon: { kind: "preset", name: "orders", color: "orange" } },
    { id: "trip", name: I("海边三天", "Coastal trip"), summary: "这趟出门的安排，同行的人打开就能看。", assistantId: "travel", status: "running", since: at(1, 18, 12), autostart: true, web: { access: "public" }, url: `${MOCK_APPS_BASE}/trip/`, visitsToday: 2, icon: { kind: "preset", name: "map", color: "teal" } },
    { id: "ledger", name: I("家庭账本", "Family ledger"), summary: "两个人一起记账，按类看这个月花了多少。", assistantId: "coin", status: "running", since: at(12, 9, 30), autostart: true, web: { access: "key" }, url: `${MOCK_APPS_BASE}/ledger/`, visitsToday: 1, icon: { kind: "image", url: "mock/app-icons/photo.png" } },
    // 地址打不开的例子：部署时应用端口没开放，列表和卡片上都不放一个点了打不开的链接
    { id: "stock", name: I("库存盘点", "Inventory check"), summary: "扫一件记一件，月底和货架对一遍。", assistantId: "hob", status: "running", since: at(6, 14, 30), autostart: true, web: { access: "private" }, unavailable: "应用端口 30149 没对外开放：compose 里只映射了 30148，外面连不上这个端口。" },
    // 群里建的：归那个群，右栏在群（和它的话题）里，每行带助手名
    { id: "nas-panel", name: I("状态板", "Status board"), summary: "存储、备份和下载任务一眼看完，有异常的标红。", assistantId: "house", status: "running", since: at(2, 9, 0), autostart: true, place: { groupId: "g-home" }, web: { access: "private" }, url: `${MOCK_APPS_BASE}/nas-panel/`, icon: { kind: "preset", name: "monitor", color: "slate" } },
    { id: "reading-notes", name: L("读书笔记", "Reading notes"), summary: L("记下在读的书和摘录，每周整理成清单。", "Track books you are reading and weekly highlights."), assistantId: "page", status: "running", since: at(4, 20, 15), autostart: true, web: { access: "private" }, url: `${MOCK_APPS_BASE}/reading-notes/`, visitsToday: 3, icon: { kind: "preset", name: "reading", color: "blue" } },
    { id: "news-digest", name: "订阅摘要", summary: "每小时把订阅的几个网站过一遍，挑出新文章。", assistantId: "bird", status: "failed", since: ago(40), autostart: true, icon: { kind: "preset", name: "reading", color: "purple" } },
    { id: "photo-dedupe", name: "照片去重", summary: "把相册里重复的照片挪进一个文件夹，等你过目再删。", assistantId: "house", status: "stopped", since: at(1, 2, 18), autostart: false },
    // 话题里建的：只在多话题场景里有，那边才有这个话题
    ...(scene.startsWith("assistant-topics") ? [{ id: "packlist", name: "打包清单", summary: "按房间列要装箱的东西，装好一箱点一下。", assistantId: "planner", status: "running", since: at(0, 9, 20), autostart: true, place: { topicId: "tp-move" }, web: { access: "private" }, url: `${MOCK_APPS_BASE}/packlist/` } as AppSummary] : []),
    // 首页改版对照场景：第 2 页补一个长名应用，一并验齐无地址、无访问、有访问与长标题对齐
    ...(scene === "home-idle-day" ? [{ id: "weekly-reading-digest", name: L("每周阅读与书摘整理清单", "Weekly reading & highlights digest"), summary: L("汇总每周新存的书摘与链接，方便周末集中回看。", "Collects weekly highlights and saved links for weekend review."), assistantId: "page", status: "running", since: at(3, 18, 0), autostart: true, web: { access: "private" }, url: `${MOCK_APPS_BASE}/weekly-reading-digest/`, visitsToday: 6, icon: { kind: "preset", name: "reading", color: "purple" } } as AppSummary] : []),
    // 环境变量配置演示场景：健康市场应用 + 缺必填停机应用 + 更新新增必填应用（配合 daka 本地自制应用覆盖全矩阵）
    ...(scene === "app-env-demo" || scene === "app-market-env-cards" || scene === "app-market-env-cards-dark" ? [
      {
        id: "uptime-watch",
        name: L("站点巡检", "Uptime Watch"),
        summary: L("周期探测接口可用性与证书到期日，异常时立刻转交助手排查。", "Monitors endpoint availability and TLS expiry, handing off outages immediately."),
        assistantId: "hob",
        status: "running",
        since: at(2, 10, 15),
        autostart: true,
        web: { access: "private" },
        url: `${MOCK_APPS_BASE}/uptime-watch/`,
        visitsToday: 7,
        icon: { kind: "preset", name: "monitor", color: "teal" },
        source: { sourceId: "official", sourceName: "Hob 官方", appId: "uptime-watch", version: "1.1.0", run: "node server.mjs" },
      } as AppSummary,
      {
        id: "metric-sync",
        name: L("指标同步", "Metric Sync"),
        summary: L("定时汇总服务运行指标并推送周报看板。", "Aggregates service metrics into a weekly status dashboard."),
        assistantId: "hob",
        status: "running",
        since: at(4, 15, 20),
        autostart: true,
        web: { access: "private" },
        url: `${MOCK_APPS_BASE}/metric-sync/`,
        visitsToday: 3,
        icon: { kind: "preset", name: "chart", color: "blue" },
        source: { sourceId: "official", sourceName: "Hob 官方", appId: "metric-sync", version: "1.2.0", previousVersion: "1.1.0", run: "node server.mjs" },
      } as AppSummary,
      {
        id: "alert-relay",
        name: L("告警中继", "Alert Relay"),
        summary: L("接收监控告警并按级别聚合转发到指定频道。", "Receives monitoring alerts and forwards grouped digests to target channels."),
        assistantId: "hob",
        status: "stopped",
        since: ago(18),
        autostart: true,
        web: { access: "private" },
        url: `${MOCK_APPS_BASE}/alert-relay/`,
        icon: { kind: "preset", name: "server", color: "orange" },
        source: { sourceId: "official", sourceName: "Hob 官方", appId: "alert-relay", version: "1.0.0", run: "node server.mjs" },
        missingConfig: ["API_TOKEN", "WEBHOOK_URL"],
      } as AppSummary,
    ] : []),
  ];
}

/** 演示应用的初始配置与自定义环境变量视图（绝不包含敏感明文）。 */
export function demoAppConfigs(scene = "", L: Say = (zh) => zh): Record<string, AppConfigView> {
  const base: Record<string, AppConfigView> = {
    daka: {
      appId: "daka",
      fields: [],
      missing: [],
      customEnv: [
        { key: "TZ", sensitive: false, value: "Asia/Shanghai" },
      ],
    },
  };
  if (scene === "app-env-demo" || scene === "app-market-env-cards" || scene === "app-market-env-cards-dark") {
    base["uptime-watch"] = {
      appId: "uptime-watch",
      fields: [
        {
          key: "TARGET_URLS",
          type: "string",
          title: L("巡检地址", "Target URLs"),
          description: L("多个接口用逗号分隔", "Comma-separated endpoint URLs"),
          required: true,
          value: "https://api.example.test/health,https://docs.example.test/",
        },
        {
          key: "API_TOKEN",
          type: "string",
          title: L("探测令牌", "Probe token"),
          description: L("用于访问受保护健康检查接口的 Bearer 令牌", "Bearer token for protected health endpoints"),
          required: true,
          sensitive: true,
          configured: true,
        },
        {
          key: "CHECK_INTERVAL",
          type: "number",
          title: L("巡检间隔（秒）", "Interval (sec)"),
          description: L("两次探测之间的等待秒数", "Seconds between probe runs"),
          default: 60,
          min: 10,
          max: 3600,
          value: 60,
        },
        {
          key: "NOTIFY_LEVEL",
          type: "string",
          title: L("告警级别", "Alert level"),
          options: ["all", "errors-only", "silent"],
          default: "errors-only",
          value: "errors-only",
        },
        {
          key: "VERIFY_TLS",
          type: "boolean",
          title: L("校验 TLS 证书", "Verify TLS certificate"),
          description: L("开启后会在证书临近过期时提前提醒", "Warn before certificates expire"),
          default: true,
          value: true,
        },
      ],
      missing: [],
      customEnv: [
        { key: "TZ", sensitive: false, value: "Asia/Shanghai" },
        { key: "WEBHOOK_SECRET", sensitive: true, configured: true },
      ],
    };
    base["metric-sync"] = {
      appId: "metric-sync",
      fields: [
        {
          key: "PROJECT_KEY",
          type: "string",
          title: L("项目标识", "Project key"),
          required: true,
          value: "core-services",
        },
        {
          key: "SYNC_MINUTES",
          type: "number",
          title: L("同步周期（分钟）", "Sync interval (min)"),
          default: 15,
          min: 5,
          max: 1440,
          value: 15,
        },
      ],
      missing: [],
      customEnv: [
        { key: "LOG_LEVEL", sensitive: false, value: "info" },
      ],
    };
    base["alert-relay"] = {
      appId: "alert-relay",
      fields: [
        {
          key: "API_TOKEN",
          type: "string",
          title: L("上游鉴权令牌", "Upstream API token"),
          description: L("告警平台颁发的访问密钥，将加密保存", "Access token issued by the alert platform (stored encrypted)"),
          required: true,
          sensitive: true,
          configured: false,
        },
        {
          key: "WEBHOOK_URL",
          type: "string",
          title: L("回调地址", "Webhook URL"),
          description: L("告警聚合后推送的目标地址", "Destination URL for aggregated alerts"),
          required: true,
        },
        {
          key: "RETRY_LIMIT",
          type: "number",
          title: L("最大重试次数", "Max retries"),
          default: 3,
          min: 0,
          max: 10,
          value: 3,
        },
      ],
      missing: ["API_TOKEN", "WEBHOOK_URL"],
      customEnv: [],
    };
  }
  return base;
}

/** 演示市场应用更新（含新版本新增必填配置项）。 */
export function demoAppUpdates(scene = "", L: Say = (zh) => zh): AppUpdate[] {
  if (scene !== "app-env-demo") return [];
  return [
    {
      id: "metric-sync",
      appId: "metric-sync",
      source: "official",
      current: "1.2.0",
      latest: "2.0.0",
      run: "node server.mjs",
      missingConfig: {
        SIGNING_SECRET: {
          type: "string",
          title: L("签名密钥", "Signing secret"),
          description: L("2.0 版本启用请求签名校验，需填写密钥", "v2.0 verifies request signatures using this secret"),
          required: true,
          sensitive: true,
        },
        REGION: {
          type: "string",
          title: L("上报区域", "Reporting region"),
          description: L("选择指标汇聚节点所在区域", "Select the aggregation region"),
          options: ["cn-east", "us-west", "eu-central"],
          required: true,
        },
      },
    },
  ];
}

/** 每个演示应用最近的输出。 */
export function demoAppLog(id: string, at: When, ago: Ago, L: Say = (zh) => zh): AppLogLine[] {
  const lines: Record<string, AppLogLine[]> = {
    daka: [
      { at: at(3, 21, 40), text: "listening on 127.0.0.1:30149" },
      { at: at(0, 7, 12), text: L("check-in: 跑步 3 公里", "check-in: Run 3 km") },
      { at: at(0, 8, 3), text: L("check-in: 读书 30 分钟", "check-in: Read 30 min") },
      { at: ago(26), text: "GET / 200" },
    ],
    orders: [
      { at: ago(140), text: "webhook 接上了，在 127.0.0.1:30149/orders 等推送" },
      { at: ago(96), text: "订单 #2141 ¥128，记下了" },
      { at: ago(52), text: "订单 #2142 ¥86，记下了" },
      { at: ago(18), text: "订单 #2143 ¥760，超过 500，已经提醒你" },
      { at: ago(5), text: "订单 #2144 ¥42，记下了" },
    ],
    trip: [
      { at: at(1, 18, 12), text: "listening on 127.0.0.1:30149" },
      { at: ago(180), text: "GET / 200" },
      { at: ago(42), text: "GET / 200" },
    ],
    ledger: [
      { at: at(12, 9, 30), text: "listening on 127.0.0.1:30149" },
      { at: ago(300), text: "add: 买菜 126" },
      { at: ago(90), text: "add: 加油 300" },
    ],
    stock: [
      { at: at(6, 14, 30), text: "listening on 127.0.0.1:30149" },
      { at: ago(240), text: "scan: 饮料柜 24 件" },
    ],
    "nas-panel": [
      { at: at(2, 9, 0), text: "listening on 127.0.0.1:30149" },
      { at: ago(300), text: "backup: photos 完成，用时 42 分钟" },
      { at: ago(80), text: "smart: disk 2 重映射扇区 +1，标红" },
    ],
    "reading-notes": [
      { at: at(4, 20, 15), text: "listening on 127.0.0.1:30149" },
      { at: ago(150), text: "note: 《设计心理学》第 4 章摘录已保存" },
      { at: ago(30), text: "GET / 200" },
    ],
    packlist: [
      { at: at(0, 9, 20), text: "listening on 127.0.0.1:30149" },
      { at: ago(35), text: "pack: 厨房 3 箱" },
      { at: ago(10), text: "pack: 书房 2 箱" },
    ],
    "news-digest": [
      { at: ago(160), text: "检查 6 个网站，新文章 4 篇" },
      { at: ago(100), text: "检查 6 个网站，新文章 1 篇" },
      { at: ago(41), text: "news.example.test: 连接超时（30 秒）", err: true },
      { at: ago(40), text: "重试 3 次都没连上，退出", err: true },
    ],
    "photo-dedupe": [
      { at: at(1, 0, 2), text: "开始扫描：12,480 张" },
      { at: at(1, 1, 30), text: "找到 312 张重复的，挪进「待删除」" },
      { at: at(1, 2, 18), text: "做完了，退出" },
    ],
    "uptime-watch": [
      { at: at(2, 10, 15), text: "listening on 127.0.0.1:30149" },
      { at: ago(12), text: "probe ok: api.example.test (62 ms), auth=[已隐藏]" },
      { at: ago(2), text: "probe ok: docs.example.test (94 ms)" },
    ],
    "metric-sync": [
      { at: at(4, 15, 20), text: "listening on 127.0.0.1:30149" },
      { at: ago(3), text: "sync ok: project=core-services (24 series)" },
    ],
    "alert-relay": [
      { at: ago(18), text: "暂未自动启动：缺少必填配置项（API_TOKEN、WEBHOOK_URL），请在应用页「环境变量」中补齐后启动。", err: true },
    ],
  };
  return lines[id] ?? [];
}

/** 最近 14 天的日期（最后一个是今天），演示数据的柱子用。 */
function mockDays(visits: number[], now = new Date()): { date: string; visits: number }[] {
  const pad = (value: number) => String(value).padStart(2, "0");
  return visits.map((count, index) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (visits.length - 1 - index));
    return { date: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`, visits: count };
  });
}

/** 演示的访问数据：days 是最近 14 天每天的访问次数（最后一个是今天），今天和 7 天的合计从它算。 */
function mockStats(parts: {
  days: number[];
  monthVisits: number;
  visitors: [today: number, week: number, month: number];
  requests: [today: number, week: number, month: number];
  errors?: [week: number, month: number];
  restartsWeek?: number;
  lastVisitAt?: string;
}): AppStats {
  const today = parts.days.at(-1) ?? 0;
  const week = parts.days.slice(-7).reduce((sum, count) => sum + count, 0);
  const [todayPeople, weekPeople, monthPeople] = parts.visitors;
  const [todayRequests, weekRequests, monthRequests] = parts.requests;
  const [weekErrors = 0, monthErrors = 0] = parts.errors ?? [];
  return {
    today: { visits: today, visitors: todayPeople, requests: todayRequests, errors: 0 },
    week: { visits: week, visitors: weekPeople, requests: weekRequests, errors: weekErrors },
    month: { visits: parts.monthVisits, visitors: monthPeople, requests: monthRequests, errors: monthErrors },
    ...(parts.lastVisitAt ? { lastVisitAt: parts.lastVisitAt } : {}),
    days: mockDays(parts.days),
    restartsWeek: parts.restartsWeek ?? 0,
  };
}

const NO_VISITS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** 每个演示应用的访问和运行数据。打卡、出行计划、账本有人用；库存盘点刚做好还没人打开。 */
export function demoAppStats(id: string, ago: Ago): AppStats {
  switch (id) {
    case "daka":
      return mockStats({
        days: [3, 2, 4, 0, 5, 1, 3, 3, 4, 3, 5, 2, 2, 4],
        monthVisits: 88,
        visitors: [2, 5, 12],
        requests: [38, 214, 412],
        errors: [0, 2],
        restartsWeek: 1,
        lastVisitAt: ago(26),
      });
    case "trip":
      return mockStats({
        days: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 2],
        monthVisits: 6,
        visitors: [2, 4, 4],
        requests: [12, 24, 24],
        lastVisitAt: ago(42),
      });
    case "ledger":
      return mockStats({
        days: [1, 0, 2, 1, 0, 0, 1, 1, 0, 1, 0, 0, 1, 1],
        monthVisits: 31,
        visitors: [1, 2, 2],
        requests: [9, 44, 140],
        errors: [1, 1],
        restartsWeek: 0,
        lastVisitAt: ago(90),
      });
    case "stock":
      return mockStats({ days: NO_VISITS, monthVisits: 0, visitors: [0, 0, 0], requests: [0, 0, 0], restartsWeek: 1 });
    case "reading-notes":
      return mockStats({
        days: [1, 2, 0, 2, 1, 3, 2, 1, 2, 0, 1, 2, 1, 3],
        monthVisits: 42,
        visitors: [1, 2, 3],
        requests: [18, 84, 210],
        lastVisitAt: ago(30),
      });
    case "news-digest":
      return mockStats({ days: NO_VISITS, monthVisits: 0, visitors: [0, 0, 0], requests: [0, 0, 0], restartsWeek: 3 });
    case "uptime-watch":
      return mockStats({
        days: [4, 5, 6, 3, 5, 4, 6, 5, 7, 6, 5, 8, 6, 7],
        monthVisits: 132,
        visitors: [2, 4, 6],
        requests: [64, 340, 1280],
        restartsWeek: 0,
        lastVisitAt: ago(8),
      });
    case "metric-sync":
      return mockStats({
        days: [2, 1, 3, 2, 2, 1, 2, 3, 2, 1, 2, 3, 2, 3],
        monthVisits: 56,
        visitors: [1, 3, 5],
        requests: [22, 118, 420],
        restartsWeek: 1,
        lastVisitAt: ago(15),
      });
    default:
      return mockStats({ days: NO_VISITS, monthVisits: 0, visitors: [0, 0, 0], requests: [0, 0, 0] });
  }
}
