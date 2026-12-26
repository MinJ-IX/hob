import { Type } from "typebox";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import { t } from "../../shared/i18n.ts";
import type {
  ApprovalOption,
  BrowserHandoffApproval,
  BrowserNativeUiApproval,
  BrowserNativeUiFedCmAccount,
  BrowserPermissionName,
  FillLoginCandidate,
} from "../../shared/types.ts";
import { disconnectScreenBrowserRelays, pageFunction, parseBrowserOpenUrl } from "./desktop-tools.ts";
import { credentialCandidates } from "./login.ts";
import { passkeysAvailable } from "./passkey.ts";
import type { HobRuntime } from "./runtime.ts";

export const ALLOWED_BROWSER_PERMISSIONS = [
  "notifications",
  "geolocation",
  "camera",
  "microphone",
  "clipboard-read",
  "clipboard-write",
] as const satisfies readonly BrowserPermissionName[];

function permissionDisplayName(name: BrowserPermissionName): string {
  switch (name) {
    case "notifications": return t("通知");
    case "geolocation": return t("定位");
    case "camera": return t("摄像头");
    case "microphone": return t("麦克风");
    case "clipboard-read": return t("剪贴板读取");
    case "clipboard-write": return t("剪贴板写入");
  }
}

export interface FedCmDialogInfo {
  dialogId: string;
  dialogType: "AccountChooser" | "AutoReauthn" | "ConfirmIdpLogin" | "Error";
  title: string;
  subtitle?: string;
  accounts: BrowserNativeUiFedCmAccount[];
}

export interface HttpAuthChallengeInfo {
  url: string;
  origin: string;
  scheme: string;
  realm?: string;
  status: number;
}

export interface BrowserNativeUiSnapshot {
  pageUrl: string;
  origin?: string;
  fedcm?: FedCmDialogInfo;
  permissions?: Record<string, string>;
  mediaDevices?: { videoInputs: number; audioInputs: number };
  httpAuthChallenge?: HttpAuthChallengeInfo;
  authErrorPage?: boolean;
  permissionNotice?: string;
  passkeyHint?: string;
}

export interface BrowserUiApprovalSpec {
  title: string;
  detail: string;
  options: ApprovalOption[];
  recommended?: ApprovalOption["key"];
  browserUi?: BrowserNativeUiApproval;
  browserHandoff?: BrowserHandoffApproval;
  endTurn: string;
}

export const DESKTOP_BROWSER_UI_DESCRIPTION =
  "查看或处理云桌面浏览器原生界面（FedCM 联合登录、网页权限、HTTP 基本认证），或在需要用户亲手操作浏览器（过验证码、选账号、点允许、确认付款页等）时发出「在浏览器打开」交接卡。" +
  "action=handoff 发出「在浏览器打开」交接卡，用 task 写一句话说明要用户做什么，可带 url 和 screen，用户在云桌面点「完成」后交回继续；" +
  "inspect 查看当前页面是否有 FedCM 弹窗、已触发的 HTTP 401 认证、权限状态与失效提示、摄像头/麦克风设备数量与通行密钥提示；" +
  "request_fedcm / dismiss_fedcm / request_permission / request_http_auth 分别用于发起批准卡或关闭 FedCM 弹窗（批准卡是让用户知情并替用户点选的入口，并非技术安全边界，browser 工具的 `run-code` 仍可直接访问 CDP；无密码库匹配条目的 HTTP 401 会直接出交接卡请用户在云桌面亲手填并核实已离开 401）。" +
  "网站 JS 对话框和普通文件框仍用 browser 工具的 dialog-accept / upload；各原生界面与交接细节见技能「Hob 使用手册」（hob-guide）的云桌面与填写登录一篇。";

export const DESKTOP_BROWSER_UI_PARAMS = Type.Object({
  action: Type.Union(
    (["inspect", "handoff", "request_fedcm", "dismiss_fedcm", "request_permission", "request_http_auth"] as const).map((v) => Type.Literal(v)),
    { description: "操作：inspect / handoff / request_fedcm / dismiss_fedcm / request_permission / request_http_auth。" },
  ),
  task: Type.Optional(Type.String({ description: "action=handoff 必填：一句话写清要用户在浏览器里做什么（如「拖动滑块完成验证」「确认付款信息后点提交」）。" })),
  url: Type.Optional(Type.String({ description: "action=handoff 可选：点「在浏览器打开」时要在目标屏幕打开的 http(s) 网址。" })),
  screen: Type.Optional(Type.String({ description: "action=handoff 可选：目标屏幕 id，不填则用当前屏幕。" })),
  reason: Type.Optional(Type.String({ description: "为什么要执行此身份或权限操作（request_* 必填，一句话，显示在批准卡上）。" })),
  permissions: Type.Optional(
    Type.Array(
      Type.Union(ALLOWED_BROWSER_PERMISSIONS.map((name) => Type.Literal(name))),
      { description: "request_permission 要请求的权限名列表。", minItems: 1, maxItems: ALLOWED_BROWSER_PERMISSIONS.length },
    ),
  ),
  setting: Type.Optional(Type.Union([Type.Literal("granted"), Type.Literal("denied")], { description: "request_permission 目标状态，默认 granted。" })),
  origin: Type.Optional(Type.String({ description: "request_permission 的目标源（不填则取当前页面源）。" })),
});

let permissionHoldMsOverride: number | undefined;
let idleMonitorMsOverride: number | undefined;
const HANDOFF_DISCONNECT_REASON = "已交给用户在云桌面处理，等用户点「完成」后再继续。";

export function permissionHoldMs(): number {
  if (permissionHoldMsOverride !== undefined) return permissionHoldMsOverride;
  const value = Number(process.env.HOB_PERMISSION_HOLD_MS);
  return Number.isInteger(value) && value > 0 ? value : 15 * 60_000;
}

export function idleMonitorMs(): number {
  if (idleMonitorMsOverride !== undefined) return idleMonitorMsOverride;
  const value = Number(process.env.HOB_BROWSER_MONITOR_IDLE_MS);
  return Number.isInteger(value) && value > 0 ? value : 60_000;
}

export function permissionHoldMinutes(): number {
  return Math.max(1, Math.round(permissionHoldMs() / 60_000));
}

function originOfUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch { return undefined; }
}

export function formatPermissionNames(permissions: BrowserPermissionName[]): string {
  return permissions.map((p) => t("{label}（{name}）", { label: permissionDisplayName(p), name: p })).join(t("、"));
}

function formatFedCmAccountLabel(account: BrowserNativeUiFedCmAccount): string {
  const name = account.name.trim();
  const email = account.email.trim();
  if (name && email && name !== email) return `${name}（${email}）`;
  return name || email || account.accountId;
}

/** 解析 CDP FedCm.dialogShown 事件为结构化对象；缺必要字段时返回 undefined。 */
export function parseFedCmDialogShown(raw: unknown): FedCmDialogInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ev = raw as Record<string, unknown>;
  const dialogId = typeof ev.dialogId === "string" && ev.dialogId.trim() ? ev.dialogId : undefined;
  const rawType = typeof ev.dialogType === "string" ? ev.dialogType : "";
  const dialogType = (["AccountChooser", "AutoReauthn", "ConfirmIdpLogin", "Error"] as const).includes(rawType as any)
    ? (rawType as FedCmDialogInfo["dialogType"])
    : undefined;
  if (!dialogId || !dialogType) return undefined;
  const subtitle = typeof ev.subtitle === "string" && ev.subtitle.trim() ? ev.subtitle : undefined;
  const accounts: BrowserNativeUiFedCmAccount[] = (Array.isArray(ev.accounts) ? ev.accounts : [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((acc, index) => ({
      index,
      accountId: typeof acc.accountId === "string" ? acc.accountId : String(index),
      name: typeof acc.name === "string" ? acc.name : "",
      email: typeof acc.email === "string" ? acc.email : "",
      ...(typeof acc.idpConfigUrl === "string" && acc.idpConfigUrl ? { idpConfigUrl: acc.idpConfigUrl } : {}),
      ...(typeof acc.idpLoginUrl === "string" && acc.idpLoginUrl ? { idpLoginUrl: acc.idpLoginUrl } : {}),
      ...(typeof acc.loginState === "string" && acc.loginState ? { loginState: acc.loginState } : {}),
    }));
  return { dialogId, dialogType, title: typeof ev.title === "string" ? ev.title : "", ...(subtitle ? { subtitle } : {}), accounts };
}

/** 解析 HTTP 401/407 的 WWW-Authenticate 响应头（如 Basic realm="Portal"）。 */
export function parseWwwAuthenticateHeader(header: string | undefined): { scheme: string; realm?: string } {
  const raw = (header ?? "").trim();
  if (!raw) return { scheme: "basic" };
  const scheme = (/^([A-Za-z0-9_-]+)/.exec(raw)?.[1] || "basic").toLowerCase();
  const realmMatch = /realm\s*=\s*(?:"([^"]*)"|([^,\s]+))/i.exec(raw);
  const realm = (realmMatch?.[1] ?? realmMatch?.[2])?.trim() || undefined;
  return { scheme, ...(realm ? { realm } : {}) };
}

/** 核对当前打开的 FedCM 弹窗是否仍是出卡时的同一个 dialogId。 */
export function verifyFedCmDialogMatch(current: FedCmDialogInfo | undefined, expectedDialogId?: string): string | undefined {
  if (!current) return "当前页面上已经没有打开的 FedCM 弹窗了（可能已关闭或超时）。";
  if (expectedDialogId && current.dialogId !== expectedDialogId) return "弹窗已经换了，请重新看一下当前页面。";
  return undefined;
}

/** 把 FedCM 弹窗映射成 Hob 审批卡规格。 */
export function buildFedCmApprovalSpec(
  dialog: FedCmDialogInfo,
  pageUrl: string,
  reason: string,
  screenId?: string,
): BrowserUiApprovalSpec {
  const origin = originOfUrl(pageUrl) ?? pageUrl;
  const browserUi: BrowserNativeUiApproval = {
    kind: "fedcm",
    ...(screenId ? { screenId } : {}),
    origin,
    pageUrl,
    reason,
    fedcm: { dialogId: dialog.dialogId, dialogType: dialog.dialogType, title: dialog.title, ...(dialog.subtitle ? { subtitle: dialog.subtitle } : {}), accounts: dialog.accounts },
    state: "pending",
  };

  if (dialog.dialogType === "ConfirmIdpLogin") {
    return {
      title: t("确认浏览器联合登录：{origin}", { origin }),
      detail: t("{heading}。原因：{reason}。批准后 Hob 将点击继续以打开身份提供方登录页；也可以随时接管云桌面自己点。", {
        heading: dialog.title || t("浏览器弹出身份提供方登录确认框"),
        reason,
      }),
      options: [{ key: "A", label: t("继续打开身份提供方登录页") }, { key: "B", label: t("取消") }],
      recommended: "A",
      browserUi,
      endTurn: "已发出联合登录确认卡，等用户批准后由 Hob 处理该浏览器弹窗。",
    };
  }
  if (dialog.dialogType === "Error") {
    const heading = dialog.title || t("联合登录出错");
    return {
      title: t("浏览器联合登录提示：{origin}", { origin }),
      detail: dialog.subtitle
        ? t("{heading}（{subtitle}）。原因：{reason}。", { heading, subtitle: dialog.subtitle, reason })
        : t("{heading}。原因：{reason}。", { heading, reason }),
      options: [{ key: "A", label: t("关闭提示") }, { key: "B", label: t("保持打开（我自己在云桌面查看）") }],
      recommended: "A",
      browserUi,
      endTurn: "已发出联合登录错误提示卡，等用户决定是否关闭。",
    };
  }

  const options: ApprovalOption[] = dialog.accounts.length === 0
    ? [{ key: "A", label: t("关闭弹窗") }, { key: "B", label: t("保持打开（我自己在云桌面处理）") }]
    : dialog.accounts.length === 1
      ? [{ key: "A", label: t("使用 {account}", { account: formatFedCmAccountLabel(dialog.accounts[0]) }) }, { key: "B", label: t("取消") }]
      : [
          { key: "A", label: t("使用 {account}", { account: formatFedCmAccountLabel(dialog.accounts[0]) }) },
          { key: "B", label: t("使用 {account}", { account: formatFedCmAccountLabel(dialog.accounts[1]) }) },
          { key: "C", label: dialog.accounts.length > 2 ? t("取消（或我在云桌面里自选其他账号）") : t("取消") },
        ];
  const heading = dialog.title || t("浏览器弹出 FedCM 账号选择框");
  const detail = dialog.accounts.length
    ? t("{heading}。可选账号：{accounts}。原因：{reason}。批准后 Hob 代为选定该账号；你也可以直接接管云桌面自己点。", {
        heading,
        accounts: dialog.accounts.map((a, i) => `${i + 1}. ${formatFedCmAccountLabel(a)}`).join("；"),
        reason,
      })
    : t("{heading}。原因：{reason}。你可以关闭弹窗，或保持打开后自己在云桌面处理。", { heading, reason });
  return {
    title: t("选择联合登录账号：{origin}", { origin }),
    detail,
    options,
    ...(dialog.accounts.length ? { recommended: "A" as const } : {}),
    browserUi,
    endTurn: "已发出联合登录账号选择批准卡，等用户选定后由 Hob 完成浏览器 FedCM 选择。",
  };
}

/** 构造通用「在浏览器打开」交接卡规格。 */
export function buildBrowserHandoffSpec(
  task: string,
  options?: {
    url?: string;
    screenId?: string;
    verifyHttpAuthUrl?: string;
    browserUi?: BrowserNativeUiApproval;
  },
): BrowserUiApprovalSpec {
  const cleanTask = task.trim();
  const browserHandoff: BrowserHandoffApproval = {
    task: cleanTask,
    ...(options?.url ? { url: options.url } : {}),
    ...(options?.screenId ? { screenId: options.screenId } : {}),
    ...(options?.verifyHttpAuthUrl ? { verifyHttpAuthUrl: options.verifyHttpAuthUrl } : {}),
  };
  return {
    title: t("在浏览器打开"),
    detail: cleanTask,
    options: [{ key: "A", label: t("已完成") }],
    recommended: "A",
    ...(options?.browserUi ? { browserUi: options.browserUi } : {}),
    browserHandoff,
    endTurn: `已发出「在浏览器打开」交接卡（${cleanTask}），等用户在云桌面完成并点「完成」后再继续。`,
  };
}

/** 把网页权限授权请求映射成 Hob 审批卡规格。 */
export function buildPermissionApprovalSpec(
  origin: string,
  permissions: BrowserPermissionName[],
  setting: "granted" | "denied",
  reason: string,
  pageUrl?: string,
  screenId?: string,
): BrowserUiApprovalSpec {
  const unique = [...new Set(permissions)];
  const label = formatPermissionNames(unique);
  const minutes = permissionHoldMinutes();
  return {
    title: setting === "denied" ? t("拒绝网站权限：{origin}", { origin }) : t("允许网站权限：{origin}", { origin }),
    detail: setting === "denied"
      ? t("将 {origin} 的以下浏览器权限设为「拒绝」：{permissions}。原因：{reason}。该授权由当前浏览器会话持有，空闲约 {minutes} 分钟或浏览器断开后会失效。", { origin, permissions: label, reason, minutes })
      : t("将 {origin} 的以下浏览器权限设为「允许」：{permissions}。原因：{reason}。该授权由当前浏览器会话持有，空闲约 {minutes} 分钟或浏览器断开后会失效。", { origin, permissions: label, reason, minutes }),
    options: [
      { key: "A", label: setting === "denied" ? t("确认拒绝（{permissions}）", { permissions: label }) : t("允许（{permissions}）", { permissions: label }) },
      { key: "B", label: t("不修改权限") },
      { key: "C", label: t("我自己在云桌面处理") },
    ],
    recommended: "A",
    browserUi: { kind: "permission", ...(screenId ? { screenId } : {}), origin, ...(pageUrl ? { pageUrl } : {}), reason, permission: { permissions: unique, setting }, state: "pending" },
    endTurn: `已发出网页权限批准卡（${origin}：${label}），等用户批准后再通过浏览器协议设置。`,
  };
}

/** 把已触发 401 的 HTTP Basic/Digest 认证映射成 Hob 审批卡规格。 */
export function buildHttpAuthApprovalSpec(
  challenge: Omit<HttpAuthChallengeInfo, "status">,
  reason: string,
  candidates: FillLoginCandidate[],
  screenId?: string,
): BrowserUiApprovalSpec {
  const realmText = challenge.realm ? t("（区域：{realm}）", { realm: challenge.realm }) : "";
  const browserUi: BrowserNativeUiApproval = {
    kind: "http_auth",
    ...(screenId ? { screenId } : {}),
    origin: challenge.origin,
    pageUrl: challenge.url,
    reason,
    httpAuth: { url: challenge.url, scheme: challenge.scheme, ...(challenge.realm ? { realm: challenge.realm } : {}), ...(candidates.length ? { candidates } : {}) },
    state: "pending",
  };
  if (candidates.length === 0) {
    const task = challenge.realm
      ? t("在 {origin}（{realm}）填写 HTTP 认证用户名和密码", { origin: challenge.origin, realm: challenge.realm })
      : t("在 {origin} 填写 HTTP 认证用户名和密码", { origin: challenge.origin });
    return buildBrowserHandoffSpec(task, {
      url: challenge.url,
      screenId,
      verifyHttpAuthUrl: challenge.url,
      browserUi: { ...browserUi, state: "self" },
    });
  }
  const options: ApprovalOption[] = candidates.length === 1
    ? [{ key: "A", label: t("使用 {account} 认证", { account: candidates[0].username || candidates[0].name }) }, { key: "B", label: t("取消") }]
    : [
        { key: "A", label: t("使用 {account}（{provider}）", { account: candidates[0].username || candidates[0].name, provider: candidates[0].providerName }) },
        { key: "B", label: t("使用 {account}（{provider}）", { account: candidates[1].username || candidates[1].name, provider: candidates[1].providerName }) },
        { key: "C", label: t("取消") },
      ];
  const detail = candidates.length === 1
    ? t("{url} 需要 HTTP {scheme} 认证{realm}。原因：{reason}。密码库中找到账号「{account}」（{provider}），批准后 Hob 直接填入浏览器认证通道，密码不经过助手。", {
        url: challenge.url,
        scheme: challenge.scheme,
        realm: realmText,
        reason,
        account: candidates[0].username || candidates[0].name,
        provider: candidates[0].providerName,
      })
    : t("{url} 需要 HTTP {scheme} 认证{realm}。原因：{reason}。密码库中找到多个匹配账号，批准后 Hob 直接填入浏览器认证通道，密码不经过助手。", {
        url: challenge.url,
        scheme: challenge.scheme,
        realm: realmText,
        reason,
      });
  return {
    title: t("HTTP 认证登录：{origin}", { origin: challenge.origin }),
    detail,
    options,
    recommended: "A",
    browserUi,
    endTurn: `已发出 HTTP 认证批准卡（${challenge.origin}），等用户批准后由 Hob 完成浏览器认证。`,
  };
}

/** 根据 playwright-cli 输出、已缓存的 FedCM 弹窗与权限失效通知，生成给助手的原生界面提示。 */
export function detectPlaywrightOutputNativeUiHints(
  stdout: string,
  fedcm?: FedCmDialogInfo,
  permissionNotice?: string,
): string | undefined {
  const hints: string[] = [];
  if (fedcm) {
    const accountText = fedcm.accounts.length
      ? `；可选账号：${fedcm.accounts.map((a, i) => `${i}: ${formatFedCmAccountLabel(a)}`).join("，")}`
      : "";
    hints.push(`检测到浏览器正在显示原生 FedCM 弹窗（类型=${fedcm.dialogType}，标题=「${fedcm.title || "联合登录"}」${accountText}）。DOM 快照看不到该弹窗，可调用 desktop_browser_ui(action="request_fedcm", reason="...") 让用户确认并代为点选，或用 action="dismiss_fedcm" 关闭。`);
  }
  if (permissionNotice) hints.push(permissionNotice);
  if (/ERR_INVALID_AUTH_CREDENTIALS/i.test(stdout)) {
    hints.push(`检测到 HTTP 基本/摘要认证失败（ERR_INVALID_AUTH_CREDENTIALS），浏览器原生认证弹窗无法由网页命令填写。可调用 desktop_browser_ui(action="request_http_auth", reason="...") 为当前 401 页面发起认证批准卡。`);
  }
  if (/Intercepted by Page\.setInterceptFileChooserDialog/i.test(stdout)) {
    hints.push(`检测到页面调用了新式 showOpenFilePicker()：Chromium 在 CDP 拦截模式下不支持给它传文件。请改用页面上的普通上传控件（<input type="file">），或说明限制交由用户处理。`);
  }
  if (/ENOENT:.*(?:stat|open)\s+['"](?:\/|[A-Za-z]:)/i.test(stdout)) {
    hints.push(`找不到这个文件：脚本里只读得到 Hob 这边的。传文件用 browser 工具的 upload 命令，云桌面里的文件写 desktop:/绝对路径，电脑上的写「电脑 id:/绝对路径」，会自动取过来。`);
  }
  if (/waiting for event "download"/.test(stdout)) {
    hints.push(`脚本里收不到 download 事件：下载的文件直接存进云桌面当前屏幕的 downloads/，可能已经在了，先去那里看。`);
  }
  return hints.length ? `\n[Hob 浏览器原生界面提示]\n${hints.map((h) => `- ${h}`).join("\n")}\n` : undefined;
}

/** 格式化 inspect 结果文本。 */
export function formatBrowserNativeUiState(snapshot: BrowserNativeUiSnapshot): string {
  const lines: string[] = [`当前页面：${snapshot.pageUrl || "（无页面）"}`];
  if (snapshot.fedcm) {
    const f = snapshot.fedcm;
    lines.push(`- 正在等待的 FedCM 弹窗：类型=${f.dialogType}，dialogId=${f.dialogId}，标题=「${f.title}」${f.subtitle ? `，副标题=「${f.subtitle}」` : ""}`);
    for (const acc of f.accounts) lines.push(`  - [${acc.index}] ${formatFedCmAccountLabel(acc)}（id=${acc.accountId}${acc.loginState ? `，状态=${acc.loginState}` : ""}）`);
    lines.push(`  处理方式：调用 desktop_browser_ui(action="request_fedcm", reason="...") 请用户批准，或 action="dismiss_fedcm" 关闭。`);
  } else {
    lines.push("- FedCM 弹窗：当前无正在等待的 FedCM 对话框。");
  }
  if (snapshot.permissionNotice) lines.push(`- 权限状态变动：${snapshot.permissionNotice}`);
  if (snapshot.permissions && Object.keys(snapshot.permissions).length) {
    lines.push(`- 当前站点权限：${Object.entries(snapshot.permissions).map(([k, v]) => `${k}=${v}`).join("，")}（需要修改时调用 desktop_browser_ui(action="request_permission", permissions=[...], reason="...") 请用户批准）。`);
  }
  if (snapshot.mediaDevices) {
    const { videoInputs, audioInputs } = snapshot.mediaDevices;
    lines.push(`- 容器媒体设备：摄像头=${videoInputs}，麦克风=${audioInputs}${videoInputs === 0 && audioInputs === 0 ? "（容器无物理音视频输入设备，getUserMedia 会报 NotFoundError）" : ""}。`);
  }
  if (snapshot.httpAuthChallenge) {
    const ch = snapshot.httpAuthChallenge;
    lines.push(`- HTTP 认证状态：已捕获 ${ch.url} 的 HTTP ${ch.status} ${ch.scheme} 认证挑战${ch.realm ? `（区域：${ch.realm}）` : ""}，可调用 desktop_browser_ui(action="request_http_auth", reason="...")。`);
  } else if (snapshot.authErrorPage) {
    lines.push(`- HTTP 认证状态：当前停在浏览器错误页（可能是 HTTP Basic/Digest 401 认证被拒），可调用 desktop_browser_ui(action="request_http_auth", reason="...")。`);
  }
  if (snapshot.passkeyHint) lines.push(`- 通行密钥提示：${snapshot.passkeyHint}`);
  return lines.join("\n");
}

/* ---------------- 每屏单连接持久 CDP 监控与权限持有（connectOverCDP） ---------------- */

type BrowserConnector = (runtime: HobRuntime, screenId: string) => Promise<Browser>;

const defaultBrowserConnector: BrowserConnector = async (runtime, screenId) => {
  await runtime.desktopScreens.ensureScreenReady(screenId, "browser");
  const connection = runtime.desktop.connection();
  const endpoint = new URL(`/cdp/${screenId}`, connection.url);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  return chromium.connectOverCDP(endpoint.toString(), { headers: { Authorization: `Bearer ${connection.token}` } });
};

let browserConnector: BrowserConnector = defaultBrowserConnector;

/** 仅用于单测注入假 Browser 或缩短权限过期/空闲回收计时。 */
export function setBrowserUiTestHooks(hooks?: { connector?: BrowserConnector; permissionHoldMs?: number; idleMonitorMs?: number }): void {
  browserConnector = hooks?.connector ?? defaultBrowserConnector;
  permissionHoldMsOverride = hooks?.permissionHoldMs;
  idleMonitorMsOverride = hooks?.idleMonitorMs;
}

class ScreenBrowserMonitor {
  private browser?: Browser;
  private browserCdp?: CDPSession;
  private opening?: Promise<void>;
  private readonly pageSessions = new Map<Page, CDPSession>();
  private readonly fedcmEnabled = new WeakSet<Page>();
  private readonly fedcmDeferred = new Set<Page>();
  private activeFedCm?: { dialog: FedCmDialogInfo; cdp: CDPSession; page: Page };
  private lastHttpAuth?: HttpAuthChallengeInfo & { page: Page };
  private activeGrants: Array<{ origin: string; permissions: BrowserPermissionName[]; setting: "granted" | "denied" }> = [];
  private permissionTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private unsubscribeControl?: () => void;
  private closed = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly screenId: string,
    private readonly onRemoved: () => void,
    private readonly onPermissionLost: (notice: string) => void,
  ) {
    if (typeof runtime.bus?.subscribe === "function") {
      this.unsubscribeControl = runtime.bus.subscribe((event) => {
        if (event.type === "desktop-control" && event.screen === this.screenId && event.taken) {
          this.close("disconnected");
        }
      });
    }
  }

  get cachedFedCm(): FedCmDialogInfo | undefined { return this.activeFedCm?.dialog; }
  get cachedHttpAuth(): HttpAuthChallengeInfo | undefined {
    if (!this.lastHttpAuth) return undefined;
    const { page: _p, ...rest } = this.lastHttpAuth;
    return rest;
  }
  get hasActivePermissionGrants(): boolean { return this.activeGrants.length > 0; }
  private get hasPendingNativeUi(): boolean { return Boolean(this.activeFedCm || this.lastHttpAuth); }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  touch(): void {
    this.clearIdleTimer();
    if (this.closed || this.hasActivePermissionGrants) return;
    const ms = this.hasPendingNativeUi ? Math.max(idleMonitorMs(), permissionHoldMs()) : idleMonitorMs();
    this.idleTimer = setTimeout(() => {
      if (!this.closed && !this.hasActivePermissionGrants) this.close();
    }, ms);
    this.idleTimer.unref?.();
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error("浏览器监控连接已关闭。");
    if (this.browser && this.browserCdp) {
      this.touch();
      return;
    }
    this.opening ??= this.openInternal().finally(() => { this.opening = undefined; });
    await this.opening;
    this.touch();
  }

  private async openInternal(): Promise<void> {
    const browser = await browserConnector(this.runtime, this.screenId);
    if (this.closed) { await browser.close().catch(() => {}); throw new Error("浏览器监控连接已关闭。"); }
    const browserCdp = await browser.newBrowserCDPSession();
    if (this.closed) { await browserCdp.detach().catch(() => {}); await browser.close().catch(() => {}); throw new Error("浏览器监控连接已关闭。"); }
    this.browser = browser;
    this.browserCdp = browserCdp;
    browser.on("disconnected", () => this.close("disconnected"));
    for (const ctx of browser.contexts()) {
      // 挂空 dialog 监听：阻止 Playwright connectOverCDP 在后台自动关闭 JS alert/confirm/prompt/beforeunload，避免与 playwright-cli dialog-accept 冲突
      ctx.on("dialog", () => {});
      ctx.on("page", (page) => { void this.attachPage(page).catch(() => {}); });
      for (const page of ctx.pages()) await this.attachPage(page).catch(() => {});
    }
  }

  /** 唯一调用 FedCm.enable 的防崩溃守卫（Chrome 159 多窗口未打开弹窗期间暂缓启用，关闭后重试）。 */
  private async hasUnopenedModalPopupWindow(): Promise<boolean> {
    if (!this.browserCdp) return false;
    try {
      const res = await this.browserCdp.send("Target.getTargets") as { targetInfos?: Array<{ type?: string; targetId?: string; url?: string; openerId?: string }> };
      const pages = (res.targetInfos ?? []).filter((t) => t.type === "page" && t.targetId && !String(t.url ?? "").startsWith("devtools://"));
      if (pages.length <= 1) return false;
      const windowIds = new Set<number>();
      let hasUnopened = false;
      for (const t of pages.slice(0, 6)) {
        const win = await this.browserCdp.send("Browser.getWindowForTarget", { targetId: t.targetId! }).catch(() => undefined) as { windowId?: number } | undefined;
        if (typeof win?.windowId === "number") windowIds.add(win.windowId);
        if (!t.openerId) hasUnopened = true;
      }
      return windowIds.size > 1 && hasUnopened;
    } catch { return false; }
  }

  private async tryEnableFedCm(page: Page, cdp: CDPSession): Promise<void> {
    if (this.closed || this.fedcmEnabled.has(page)) return;
    if (await this.hasUnopenedModalPopupWindow()) { this.fedcmDeferred.add(page); return; }
    this.fedcmDeferred.delete(page);
    await cdp.send("FedCm.enable", { disableRejectionDelay: false });
    this.fedcmEnabled.add(page);
  }

  private async retryDeferredFedCm(): Promise<void> {
    if (this.closed || !this.fedcmDeferred.size || await this.hasUnopenedModalPopupWindow()) return;
    for (const page of [...this.fedcmDeferred]) {
      const cdp = this.pageSessions.get(page);
      if (!cdp || page.isClosed()) { this.fedcmDeferred.delete(page); continue; }
      await this.tryEnableFedCm(page, cdp).catch(() => {});
    }
  }

  private async attachPage(page: Page): Promise<void> {
    if (this.closed || this.pageSessions.has(page) || page.isClosed()) return;
    const cdp = await page.context().newCDPSession(page);
    if (this.closed) { await cdp.detach().catch(() => {}); return; }
    this.pageSessions.set(page, cdp);
    page.on("dialog", () => {});

    cdp.on("FedCm.dialogShown", (raw: unknown) => {
      const parsed = parseFedCmDialogShown(raw);
      if (parsed) {
        this.activeFedCm = { dialog: parsed, cdp, page };
        this.touch();
      }
    });
    cdp.on("FedCm.dialogClosed", (raw: unknown) => {
      const id = (raw as { dialogId?: string })?.dialogId;
      if (!id || this.activeFedCm?.dialog.dialogId === id) {
        this.activeFedCm = undefined;
        this.touch();
      }
    });
    cdp.on("Network.responseReceived", (ev: any) => {
      const status = Number(ev?.response?.status);
      const url = typeof ev?.response?.url === "string" ? ev.response.url : "";
      if (String(ev?.type ?? "") !== "Document" || !url) return;
      if (status === 401 || status === 407) {
        const origin = originOfUrl(url);
        if (!origin) return;
        const headers = (ev.response?.headers ?? {}) as Record<string, string>;
        const key = Object.keys(headers).find((k) => k.toLowerCase() === "www-authenticate");
        const { scheme, realm } = parseWwwAuthenticateHeader(key ? headers[key] : undefined);
        this.lastHttpAuth = { url, origin, scheme, ...(realm ? { realm } : {}), status, page };
        this.touch();
      } else if (status >= 200 && status < 400 && this.lastHttpAuth?.page === page) {
        this.lastHttpAuth = undefined;
        this.touch();
      }
    });
    page.once("close", () => {
      this.pageSessions.delete(page);
      this.fedcmDeferred.delete(page);
      const cleared = this.activeFedCm?.page === page || this.lastHttpAuth?.page === page;
      if (this.activeFedCm?.page === page) this.activeFedCm = undefined;
      if (this.lastHttpAuth?.page === page) this.lastHttpAuth = undefined;
      if (cleared) this.touch();
      void this.retryDeferredFedCm();
    });

    await cdp.send("Network.enable").catch(() => {});
    await this.tryEnableFedCm(page, cdp).catch(() => {});
  }

  currentPage(): Page | undefined {
    const pages = this.browser?.contexts().flatMap((ctx) => ctx.pages()).filter((p) => !p.isClosed()) ?? [];
    if (!pages.length) return undefined;
    return this.activeFedCm?.page && !this.activeFedCm.page.isClosed() ? this.activeFedCm.page : pages[pages.length - 1];
  }

  async actOnFedCm(
    decision:
      | { action: "select"; accountId?: string; accountIndex?: number; expectedDialogId?: string }
      | { action: "confirm_idp_login"; expectedDialogId?: string }
      | { action: "dismiss"; expectedDialogId?: string },
  ): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
    await this.ensureConnected();
    await this.retryDeferredFedCm();
    const state = this.activeFedCm;
    const mismatch = verifyFedCmDialogMatch(state?.dialog, decision.expectedDialogId);
    if (mismatch || !state) return { ok: false, error: mismatch ?? "当前页面上已经没有打开的 FedCM 弹窗了。" };
    const { dialog, cdp } = state;

    if (decision.action === "dismiss") {
      await cdp.send("FedCm.dismissDialog", { dialogId: dialog.dialogId });
      if (this.activeFedCm?.dialog.dialogId === dialog.dialogId) {
        this.activeFedCm = undefined;
        this.touch();
      }
      return { ok: true, summary: `已关闭 FedCM 弹窗（${dialog.title || dialog.dialogType}）。` };
    }
    if (decision.action === "confirm_idp_login") {
      if (dialog.dialogType !== "ConfirmIdpLogin") return { ok: false, error: `当前 FedCM 弹窗类型已变为 ${dialog.dialogType}，不是身份提供方登录确认框。` };
      await cdp.send("FedCm.clickDialogButton", { dialogId: dialog.dialogId, dialogButton: "ConfirmIdpLoginContinue" });
      return { ok: true, summary: "已点击继续，浏览器正在打开身份提供方登录页。" };
    }
    const idx = decision.accountId ? dialog.accounts.findIndex((a) => a.accountId === decision.accountId) : (decision.accountIndex ?? 0);
    if (idx < 0 || idx >= dialog.accounts.length) return { ok: false, error: "批准的账号在当前 FedCM 弹窗列表中已找不到，请重新检查页面。" };
    await cdp.send("FedCm.selectAccount", { dialogId: dialog.dialogId, accountIndex: idx });
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true, summary: `已在浏览器 FedCM 弹窗中选择账号：${formatFedCmAccountLabel(dialog.accounts[idx])}。` };
  }

  async setPermissions(origin: string, permissions: BrowserPermissionName[], setting: "granted" | "denied"): Promise<{ applied: BrowserPermissionName[]; expiresInMinutes: number }> {
    await this.ensureConnected();
    if (!this.browserCdp) throw new Error("浏览器 CDP 会话未就绪。");
    for (const name of permissions) {
      await this.browserCdp.send("Browser.setPermission", { origin, permission: { name }, setting });
    }
    const holdMs = permissionHoldMs();
    this.activeGrants = [...this.activeGrants.filter((g) => g.origin !== origin), { origin, permissions, setting }];
    this.clearIdleTimer();
    if (this.permissionTimer) clearTimeout(this.permissionTimer);
    this.permissionTimer = setTimeout(() => this.close("expired"), holdMs);
    this.permissionTimer.unref?.();
    return { applied: permissions, expiresInMinutes: Math.max(1, Math.round(holdMs / 60_000)) };
  }

  close(lostReason?: "expired" | "disconnected"): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    if (this.unsubscribeControl) {
      this.unsubscribeControl();
      this.unsubscribeControl = undefined;
    }
    if (this.permissionTimer) clearTimeout(this.permissionTimer);
    this.permissionTimer = undefined;
    if (lostReason && this.activeGrants.length) {
      const summary = this.activeGrants.map((g) => `${g.origin}（${formatPermissionNames(g.permissions)}）`).join("；");
      this.onPermissionLost(
        lostReason === "expired"
          ? `先前授予的浏览器权限已到期释放：${summary}。如需继续使用请重新申请批准。`
          : `浏览器监控连接已断开，先前授予的浏览器权限已失效：${summary}。如需继续使用请重新申请批准。`,
      );
    }
    this.activeGrants = [];
    this.activeFedCm = undefined;
    this.lastHttpAuth = undefined;
    this.pageSessions.clear();
    this.fedcmDeferred.clear();
    const cdp = this.browserCdp;
    const browser = this.browser;
    this.browserCdp = undefined;
    this.browser = undefined;
    void cdp?.detach().catch(() => {});
    void browser?.close().catch(() => {});
    this.onRemoved();
  }
}

const screenMonitors = new WeakMap<HobRuntime, Map<string, ScreenBrowserMonitor>>();
const lostPermissionNotices = new WeakMap<HobRuntime, Map<string, string>>();

function getOrCreateMonitor(runtime: HobRuntime, screenId: string): ScreenBrowserMonitor {
  let map = screenMonitors.get(runtime);
  if (!map) screenMonitors.set(runtime, map = new Map());
  let monitor = map.get(screenId);
  if (!monitor) {
    monitor = new ScreenBrowserMonitor(
      runtime,
      screenId,
      () => { if (screenMonitors.get(runtime)?.get(screenId) === monitor) screenMonitors.get(runtime)?.delete(screenId); },
      (notice) => {
        let notices = lostPermissionNotices.get(runtime);
        if (!notices) lostPermissionNotices.set(runtime, notices = new Map());
        notices.set(screenId, notice);
      },
    );
    map.set(screenId, monitor);
  }
  return monitor;
}

export function ensureScreenBrowserMonitor(runtime: HobRuntime, screenId: string): void {
  void getOrCreateMonitor(runtime, screenId).ensureConnected().catch(() => {});
}

export function readCachedScreenNativeUi(runtime: HobRuntime, screenId: string): { fedcm?: FedCmDialogInfo; permissionNotice?: string } {
  const fedcm = screenMonitors.get(runtime)?.get(screenId)?.cachedFedCm;
  const notices = lostPermissionNotices.get(runtime);
  const permissionNotice = notices?.get(screenId);
  if (permissionNotice) notices?.delete(screenId);
  return { ...(fedcm ? { fedcm } : {}), ...(permissionNotice ? { permissionNotice } : {}) };
}

export function stopBrowserUiMonitors(runtime: HobRuntime): void {
  const map = screenMonitors.get(runtime);
  if (map) {
    const list = [...map.values()];
    map.clear();
    for (const monitor of list) monitor.close();
  }
  lostPermissionNotices.delete(runtime);
}

export function releaseIdleScreenBrowserMonitor(runtime: HobRuntime, screenId: string): void {
  const monitor = screenMonitors.get(runtime)?.get(screenId);
  if (monitor && !monitor.hasActivePermissionGrants) monitor.close();
}

export async function inspectBrowserNativeUi(runtime: HobRuntime, assistantId: string, screenId: string): Promise<BrowserNativeUiSnapshot> {
  const monitor = getOrCreateMonitor(runtime, screenId);
  await monitor.ensureConnected();
  const page = monitor.currentPage();
  const pageUrl = page?.url() ?? "";
  const origin = originOfUrl(pageUrl);
  const { fedcm, permissionNotice } = readCachedScreenNativeUi(runtime, screenId);
  const httpAuthChallenge = monitor.cachedHttpAuth;

  let permissions: Record<string, string> | undefined;
  let mediaDevices: { videoInputs: number; audioInputs: number } | undefined;
  if (page && origin) {
    try {
      const probed = await Promise.race([
        page.evaluate(pageFunction(async (permNames: string[]) => {
          const perms: Record<string, string> = {};
          for (const name of permNames) {
            try { perms[name] = (await navigator.permissions.query({ name: name as PermissionName })).state; }
            catch { perms[name] = "unsupported"; }
          }
          let videoInputs = 0, audioInputs = 0;
          try {
            const devs = await navigator.mediaDevices?.enumerateDevices?.();
            if (Array.isArray(devs)) {
              videoInputs = devs.filter((d) => d.kind === "videoinput").length;
              audioInputs = devs.filter((d) => d.kind === "audioinput").length;
            }
          } catch {}
          return { perms, mediaDevices: { videoInputs, audioInputs } };
        }), [...ALLOWED_BROWSER_PERMISSIONS]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
      if (probed) { permissions = probed.perms; mediaDevices = probed.mediaDevices; }
    } catch { /* 页面被原生模态框阻塞时照常返回已探信息 */ }
  }

  const passkeyHint = passkeysAvailable(runtime, assistantId)
    ? "若网站主动弹出了「插入安全密钥」系统框，Chromium 无法在弹框打开后中途注入虚拟认证器；请先取消/刷新页面，再调 login(action=passkey) 或 add_passkey 由 Hob 批准后预挂认证器，再点击网站按钮。"
    : "云桌面容器无物理安全密钥或蓝牙；若网站要求通行密钥，需在密码管理插件开启「使用通行密钥」并通过 login / add_passkey 预挂虚拟认证器。";

  monitor.touch();
  return {
    pageUrl,
    ...(origin ? { origin } : {}),
    ...(fedcm ? { fedcm } : {}),
    ...(permissions ? { permissions } : {}),
    ...(mediaDevices ? { mediaDevices } : {}),
    ...(httpAuthChallenge ? { httpAuthChallenge } : {}),
    ...(pageUrl.startsWith("chrome-error://") ? { authErrorPage: true } : {}),
    ...(permissionNotice ? { permissionNotice } : {}),
    passkeyHint,
  };
}

export async function applyFedCmDecision(
  runtime: HobRuntime,
  _assistantId: string,
  screenId: string,
  decision:
    | { action: "select"; accountId?: string; accountIndex?: number; expectedDialogId?: string }
    | { action: "confirm_idp_login"; expectedDialogId?: string }
    | { action: "dismiss"; expectedDialogId?: string },
): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
  try { return await getOrCreateMonitor(runtime, screenId).actOnFedCm(decision); }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

export async function applyBrowserPermissions(
  runtime: HobRuntime,
  _assistantId: string,
  screenId: string,
  origin: string,
  permissions: BrowserPermissionName[],
  setting: "granted" | "denied",
): Promise<{ ok: true; applied: BrowserPermissionName[]; expiresInMinutes: number } | { ok: false; error: string }> {
  const valid = [...new Set(permissions)].filter((p): p is BrowserPermissionName => (ALLOWED_BROWSER_PERMISSIONS as readonly string[]).includes(p));
  if (!valid.length) return { ok: false, error: "没有有效的权限名。" };
  const parsedOrigin = originOfUrl(origin);
  if (!parsedOrigin) return { ok: false, error: `无效的站点源：${origin}` };
  try { return { ok: true, ...(await getOrCreateMonitor(runtime, screenId).setPermissions(parsedOrigin, valid, setting)) }; }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

/** 统一处理当前 401 页面的 HTTP 认证：带 credentials 走 Fetch.continueWithAuth；不带则核实用户手填后已离开 401。 */
export async function handleHttpAuthOnCurrentPage(
  runtime: HobRuntime,
  screenId: string,
  targetUrl: string,
  credentials?: { username: string; password: string },
): Promise<{ ok: true; url: string; status: number } | { ok: false; error: string }> {
  const expectedOrigin = originOfUrl(targetUrl);
  if (!expectedOrigin) return { ok: false, error: `无效的网址：${targetUrl}` };
  try {
    const monitor = getOrCreateMonitor(runtime, screenId);
    await monitor.ensureConnected();
    const page = monitor.currentPage();
    if (!page) return { ok: false, error: "当前云桌面浏览器没有打开的页面。" };

    if (!credentials) {
      const currentUrl = page.url();
      if (currentUrl.startsWith("chrome-error://")) return { ok: false, error: "页面仍停留在浏览器错误页，尚未完成 HTTP 认证。" };
      if (monitor.cachedHttpAuth?.origin === expectedOrigin) return { ok: false, error: `页面仍处于 HTTP ${monitor.cachedHttpAuth.status} 认证状态，尚未通过认证。` };
      const navStatus = await page.evaluate(pageFunction(() => {
        const entry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        return typeof entry?.responseStatus === "number" ? entry.responseStatus : 0;
      })).catch(() => 0);
      if (navStatus === 401 || navStatus === 407) return { ok: false, error: `当前页面响应仍为 HTTP ${navStatus}，尚未通过认证。` };
      return { ok: true, url: currentUrl, status: navStatus || 200 };
    }

    const cdp = await page.context().newCDPSession(page);
    let supplied = 0;
    let rejectedAfterSupply = false;
    try {
      await cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] });
      cdp.on("Fetch.requestPaused", (ev: { requestId: string }) => { void cdp.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => {}); });
      cdp.on("Fetch.authRequired", (ev: any) => {
        const reqId = typeof ev?.requestId === "string" ? ev.requestId : undefined;
        if (!reqId) return;
        if (ev?.authChallenge?.origin === expectedOrigin && supplied === 0) {
          supplied += 1;
          void cdp.send("Fetch.continueWithAuth", { requestId: reqId, authChallengeResponse: { response: "ProvideCredentials", username: credentials.username, password: credentials.password } }).catch(() => {});
        } else {
          if (supplied > 0) rejectedAfterSupply = true;
          void cdp.send("Fetch.continueWithAuth", { requestId: reqId, authChallengeResponse: { response: "CancelAuth" } }).catch(() => {});
        }
      });
      const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
      const status = response?.status() ?? 0;
      if (rejectedAfterSupply || status === 401 || status === 407) return { ok: false, error: `网站拒绝了提供的 HTTP 认证凭据（HTTP ${status || 401}）。` };
      return { ok: true, url: page.url(), status };
    } finally {
      await cdp.send("Fetch.disable").catch(() => {});
      await cdp.detach().catch(() => {});
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type BrowserUiPrepareResult =
  | { kind: "message"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "approval"; spec: BrowserUiApprovalSpec };

export async function prepareDesktopBrowserUi(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  params: Record<string, unknown>,
  options?: { ownerJobId?: string },
): Promise<BrowserUiPrepareResult> {
  const action = typeof params.action === "string" ? params.action : "";
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";

  if (action === "handoff") {
    const task = (typeof params.task === "string" ? params.task.trim() : "") || reason;
    if (!task) return { kind: "failed", text: "请用 task 一句话写清要用户在浏览器里做什么。" };
    let targetUrl: string | undefined;
    if (params.url !== undefined && params.url !== null && params.url !== "") {
      targetUrl = parseBrowserOpenUrl(params.url);
      if (!targetUrl) return { kind: "failed", text: "url 必须是有效的 http:// 或 https:// 网址。" };
    }
    let targetScreenId = screenId;
    if (typeof params.screen === "string" && params.screen.trim()) {
      const requested = params.screen.trim();
      const meta = runtime.desktopScreens?.resolve(requested);
      if (!meta || meta.assistantId !== assistantId) {
        return { kind: "failed", text: `找不到属于当前助手的屏幕：${requested}` };
      }
      if (options?.ownerJobId && meta.kind === "ephemeral" && meta.owner?.kind === "job" && meta.owner.jobId !== options.ownerJobId) {
        return { kind: "failed", text: `当前任务无权使用其他任务的临时屏幕：${requested}` };
      }
      targetScreenId = meta.id;
    }
    releaseIdleScreenBrowserMonitor(runtime, targetScreenId);
    disconnectScreenBrowserRelays(runtime, targetScreenId, HANDOFF_DISCONNECT_REASON);
    return { kind: "approval", spec: buildBrowserHandoffSpec(task, { url: targetUrl, screenId: targetScreenId }) };
  }

  if (action === "inspect") return { kind: "message", text: formatBrowserNativeUiState(await inspectBrowserNativeUi(runtime, assistantId, screenId)) };
  if (action === "dismiss_fedcm") {
    const res = await applyFedCmDecision(runtime, assistantId, screenId, { action: "dismiss" });
    return res.ok ? { kind: "message", text: res.summary } : { kind: "failed", text: res.error };
  }
  if (!reason) return { kind: "failed", text: "请用 reason 一句话说明为什么要执行该操作。" };

  const snap = await inspectBrowserNativeUi(runtime, assistantId, screenId);
  if (action === "request_fedcm") {
    if (!snap.fedcm) return { kind: "failed", text: "当前页面没有正在等待的 FedCM 弹窗。先点击页面上的联合登录按钮，或用 action=inspect 核对页面状态。" };
    return { kind: "approval", spec: buildFedCmApprovalSpec(snap.fedcm, snap.pageUrl, reason, screenId) };
  }
  if (action === "request_permission") {
    const perms = (Array.isArray(params.permissions) ? params.permissions : []).filter(
      (p): p is BrowserPermissionName => typeof p === "string" && (ALLOWED_BROWSER_PERMISSIONS as readonly string[]).includes(p),
    );
    if (!perms.length) return { kind: "failed", text: `请传入有效的 permissions 列表（可选：${ALLOWED_BROWSER_PERMISSIONS.join(", ")}）。` };
    const targetOrigin = (typeof params.origin === "string" && originOfUrl(params.origin)) || snap.origin;
    if (!targetOrigin) return { kind: "failed", text: "当前页面没有有效的 http(s) 站点源，请先打开目标网页或传入 origin。" };
    return { kind: "approval", spec: buildPermissionApprovalSpec(targetOrigin, perms, params.setting === "denied" ? "denied" : "granted", reason, snap.pageUrl, screenId) };
  }
  if (action === "request_http_auth") {
    const challenge = snap.httpAuthChallenge;
    if (!challenge) {
      return {
        kind: "failed",
        text: snap.authErrorPage
          ? "当前停在浏览器错误页，但未捕获到 401 响应头；请重新打开目标页面后再调 request_http_auth。"
          : "当前打开的页面没有触发 HTTP 401/407 认证（为避免导走用户正在看的标签页，request_http_auth 不会主动跳转）。请先在浏览器打开目标页触发认证后再试。",
      };
    }
    const candidates = runtime.plugins.hasCredentialProvider(assistantId)
      ? await credentialCandidates(runtime, assistantId, challenge.url, undefined, challenge.url).catch(() => [])
      : [];
    return { kind: "approval", spec: buildHttpAuthApprovalSpec(challenge, reason, candidates, screenId) };
  }
  return { kind: "failed", text: `不支持的 action：${action}` };
}
