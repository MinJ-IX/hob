import type { SharedModel, SignUp } from "../../shared/accounts.ts";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDoc, type DataDoc } from "./db.ts";
import { avatarSeriesDirName } from "../../shared/avatar-series.ts";
import { isValidTopicId } from "./place.ts";
import { hashPassword, isPasswordHash } from "./password.ts";
import type { ThinkingLevel } from "../../shared/types.ts";

export type { ThinkingLevel };

/**
 * 启动用的配置（HOB_HOME/config.json）。界面能改的东西都在 settings.json，
 * 这里只留启动项：端口、host、密码哈希和 cookie 签名密钥。模型在设置 → 模型里。
 */
export interface HobConfig {
  host: string;
  port: number;
  /** scrypt 哈希，见 password.ts；明文密码在首次启动时转成它 */
  passwordHash: string;
  cookieSecret: string;
  apps: AppsConfig;
  /** 有这一段就是多用户 */
  multiUser?: MultiUserConfig;
}

/** 多用户（见 docs/architecture.md「多用户」）。原来那个人成为主人，用 ownerEmail 和原来的密码登录。 */
export interface MultiUserConfig {
  /** 浏览器打开 Hob 用的地址，只有协议和主机，例如 https://hob.example.com */
  url: string;
  ownerEmail: string;
  /** 谁能注册，见 shared/accounts.ts；没写就是 closed。不认识的值原样留着，只有 open 算开放 */
  signUp?: SignUp;
  /** 主人的哪些模型给大家用（auth/sharing.ts） */
  sharedModels?: SharedModel[];
  /** 主人的联网搜索给没有自己配的人用（auth/shared-search.ts） */
  sharedSearch?: boolean;
  /** 主人的图像生成、知识库语义检索给没有自己配的人用（auth/shared-services.ts） */
  sharedImage?: boolean;
  sharedEmbedding?: boolean;
}

/**
 * 应用从哪个地址提供（见 docs/architecture.md「应用」）。port 不写 = Hob 端口 + 1（在 startHob 里算），false = 不开。
 * url 不写 = 按用户打开 Hob 的地址算（只在直连时成立）；带 {app} 时每个应用一个子域名。sameOrigin 时应用放在 Hob 的 /apps/<id>/ 下，port 和 url 不用。
 */
export interface AppsConfig {
  port?: number | false;
  url?: string;
  sameOrigin: boolean;
}

export const DEFAULT_CONFIG: Omit<HobConfig, "passwordHash" | "cookieSecret" | "apps"> = {
  host: "127.0.0.1",
  port: 30148,
};

export function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return expandHome(env.HOB_HOME?.trim() || join(homedir(), ".hob"));
}

/** HOB_HOME 的布局版本；layout.json 里有它说明已经是 v2 布局。 */
export const LAYOUT_VERSION = 2;

/** 配置、凭据和引擎内部状态：/api/files 和读文件工具整个挡住。 */
export function systemDir(home: string): string {
  return join(home, "system");
}

/** 删了能重建的东西（缩略图、GitHub 抓取缓存、模型单价表）。 */
export function cacheDir(home: string): string {
  return join(home, "cache");
}

/** 引擎目录（凭据、资源）：Hob 自己管，放在 HOB_HOME 里。 */
export function engineDir(home: string): string {
  return join(home, "system", "engine");
}

/** 记忆提供者的专属目录（HOB_HOME/system/<id>），各提供者隔离存放配置与状态。 */
export function memoryProviderDir(home: string, id: string): string {
  return join(systemDir(home), id);
}

/** 本地记忆插件的目录（插件在模块加载时就读这个环境变量）。 */
export function memoryDir(home: string): string {
  return memoryProviderDir(home, "memory");
}

/** Lore 连接的目录：Hob 自己的 config.json 在这里，不碰其他 Lore 客户端的那份。 */
export function loreDir(home: string): string {
  return memoryProviderDir(home, "lore");
}

/** Kioku 连接配置与迁移记录目录：Hob 自己的 config.json 在这里，不碰其他客户端的配置。 */
export function kiokuDir(home: string): string {
  return memoryProviderDir(home, "kioku");
}

/** 一个助手的目录。 */
export function assistantDir(home: string, id: string): string {
  return join(home, "assistants", id);
}

/** 用户在界面上传的应用图标：存在应用数据里，不写进应用目录（每个应用一张，文件名是应用 id 加扩展名）。 */
export function assistantAppIconsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "app-icons");
}

/** 每个应用独占的数据目录（HOB_APP_DATA）：重启、更新和回滚都保留。 */
export function assistantAppDataDir(home: string, assistantId: string, appId: string): string {
  return join(assistantDir(home, assistantId), "app-data", appId);
}

/** 从市场安装的应用代码目录（下面按版本号分目录，只保留当前版和上一个版本）。 */
export function assistantAppCodeDir(home: string, assistantId: string, appId: string): string {
  return join(assistantDir(home, assistantId), "app-code", appId);
}

/** 发布应用时按版本号导出的代码目录（HOB_HOME/assistants/<助手>/app-releases/<id>/<版本>/）。 */
export function assistantAppReleasesDir(home: string, assistantId: string, appId: string): string {
  return join(assistantDir(home, assistantId), "app-releases", appId);
}

/** 这个助手的任务目录。 */
export function assistantJobsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "jobs");
}

/** 这个助手自己的上传、生图、页面、截图。 */
export function assistantFilesDir(home: string, id: string, kind?: "uploads" | "images" | "pages" | "screenshots" | "sent" | "computers"): string {
  return kind ? join(assistantDir(home, id), "files", kind) : join(assistantDir(home, id), "files");
}

/** 助手自己跨轮保留的工作目录。 */
export function assistantWorkDir(home: string, id: string): string {
  return join(assistantDir(home, id), "work");
}

/** 群数据的根目录：一个群一个目录。 */
export function groupsDir(home: string): string {
  return join(home, "groups");
}

/** 一个群的目录：group.json、timeline.jsonl、state.json、members/、files/。 */
export function groupDir(home: string, gid: string): string {
  return join(groupsDir(home), gid);
}

/** 这个群里的文件（上传、生图这类产出）。 */
export function groupFilesDir(home: string, gid: string, kind?: "uploads" | "images"): string {
  return kind ? join(groupDir(home, gid), "files", kind) : join(groupDir(home, gid), "files");
}

/** 这个助手单聊里的待办。 */
export function assistantTodos(home: string, id: string): DataDoc {
  return dataDoc(home, `assistants/${id}/todos.json`);
}

/** 这个助手的话题根目录：一个话题一个目录。 */
export function assistantTopicsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "topics");
}

/** 一个助手话题的目录：topic.json、router.jsonl、state.json、todos.json、rule-overrides.json。 */
export function assistantTopicDir(home: string, id: string, tid: string): string {
  if (!isValidTopicId(tid)) throw new Error(`话题 id 无效：${tid}`);
  return join(assistantTopicsDir(home, id), tid);
}

/** 这个助手话题里的待办。 */
export function assistantTopicTodos(home: string, id: string, tid: string): DataDoc {
  return dataDoc(home, `assistants/${id}/topics/${tid}/todos.json`);
}

export function assistantTopicFile(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "topic.json");
}

export function assistantTopicStatePath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "state.json");
}

export function assistantTopicRuleOverridesPath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "rule-overrides.json");
}

/** 这个群（话题）的待办，群里的人共用。 */
export function groupTodos(home: string, gid: string): DataDoc {
  return dataDoc(home, `groups/${gid}/todos.json`);
}

/** 归档群的地方：一个群一个目录，目录名是 <gid>-<归档时间>。 */
export function archiveGroupsDir(home: string): string {
  return join(home, "archive", "groups");
}

/** 归档助手的地方：一个助手一个目录，目录名是 <id>-<归档时间>。 */
export function archiveAssistantsDir(home: string): string {
  return join(home, "archive", "assistants");
}

/**
 * 本机生成的头像角色：avatars/<系列 id>/<角色 id>.json 和同名图片；生成过程在 runs/ 下。
 * 自己设计的系列（user-…）的 series.json、参考图也在这个目录；插件系列的 id 里有「/」，目录名换成「__」，和插件分开。
 */
export function avatarsDir(home: string): string {
  return join(home, "avatars");
}

export function avatarSeriesDir(home: string, seriesId: string): string {
  return join(avatarsDir(home), avatarSeriesDirName(seriesId));
}

/** 自己做的头像：avatars/faces/<头像 id>.json。 */
export function facesDir(home: string): string {
  return join(avatarsDir(home), "faces");
}

/** v1 → v2 迁移记下的「旧路径 → 新路径」；会话文件里的老路径靠它解析。 */
export function movesFile(home: string): string {
  return join(systemDir(home), "moves.json");
}


export function layoutFile(home: string): string {
  return join(home, "layout.json");
}

const CONFIG_FILE = "config.json";
/** 搬进 settings.json 之后不再写回去的旧键。 */
export const LEGACY_MODEL_KEYS = ["routerModel", "routerThinking", "workerModel", "workerThinking"];


/** 里面有密码哈希和 cookieSecret：只给自己读写（和 secrets.json 一样 0600）。 */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** 读 HOB_HOME/system/config.json；首次启动时创建（cookieSecret 随机生成）。
 * 密码存哈希：文件里还是明文 password，或者用了 HOB_PASSWORD，就转成哈希写回。
 */
export function loadConfig(home: string, env: NodeJS.ProcessEnv = process.env): HobConfig {
  mkdirSync(systemDir(home), { recursive: true });
  // 对话、任务、引擎日志（MCP 服务发来的日志原样落盘）都在这里：只给本人读
  chmodSync(home, 0o700);
  const file = join(systemDir(home), CONFIG_FILE);
  let stored: Record<string, unknown> = {};
  if (existsSync(file)) {
    try { stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; }
    catch (error) { throw new Error(`读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  }
  const plain = typeof stored.password === "string" ? stored.password.trim() : "";
  const fromEnv = (env.HOB_PASSWORD ?? "").trim();
  const storedHash = typeof stored.passwordHash === "string" ? stored.passwordHash.trim() : "";
  const passwordHash = isPasswordHash(storedHash)
    ? storedHash
    : plain || fromEnv
      ? hashPassword(plain || fromEnv)
      : "";
  if (!passwordHash) {
    throw new Error(
      `没有设置密码：第一次启动请运行：\n  HOB_PASSWORD='你的密码' hob\n也可以在 ${file} 里填 password（启动后会转成哈希）。`,
    );
  }
  const needWrite = !isPasswordHash(storedHash) || !stored.cookieSecret || hasLegacyModelKeys(home);
  const config: HobConfig = {
    host: (env.HOB_HOST ?? (typeof stored.host === "string" ? stored.host : "") ?? "").trim() || DEFAULT_CONFIG.host,
    port: Number(stored.port) > 0 ? Number(stored.port) : DEFAULT_CONFIG.port,
    passwordHash,
    cookieSecret:
      typeof stored.cookieSecret === "string" && stored.cookieSecret ? stored.cookieSecret : randomBytes(32).toString("hex"),
    ...parseMultiUserAndApps(stored, env),
  };
  if (needWrite) writeConfig(home, config);
  return config;
}

function hasLegacyModelKeys(home: string): boolean {
  try {
    const stored = JSON.parse(readFileSync(join(systemDir(home), CONFIG_FILE), "utf8")) as Record<string, unknown>;
    return LEGACY_MODEL_KEYS.some((key) => key in stored);
  } catch {
    return false;
  }
}

/** 多用户和应用地址要一起看：多用户时应用地址里还要写明是谁的。 */
export function parseMultiUserAndApps(stored: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Pick<HobConfig, "apps" | "multiUser"> {
  const apps = parseAppsConfig(stored.apps, env);
  const file = (stored.multiUser && typeof stored.multiUser === "object" ? stored.multiUser : undefined) as Partial<MultiUserConfig> | undefined;
  const wanted = env.HOB_MULTI_USER?.trim();
  if (wanted ? !["1", "true"].includes(wanted) : !file) {
    if (apps.url?.includes("{user}")) throw new Error("apps.url 里的 {user} 仅在启用多用户时可用。");
    return { apps };
  }
  const url = (env.HOB_PUBLIC_URL?.trim() || file?.url || "").replace(/\/$/, "");
  const parsed = URL.parse(url);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.origin !== url) {
    throw new Error(`启用多用户需要填写浏览器访问 Hob 的地址（HOB_PUBLIC_URL，或 config.json 的 multiUser.url），仅包含协议和主机，例如 https://hob.example.com。当前值：${url || "未填写"}`);
  }
  const ownerEmail = (env.HOB_OWNER_EMAIL?.trim() || file?.ownerEmail || "").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) throw new Error(`启用多用户需要填写服务所有者的登录邮箱（HOB_OWNER_EMAIL，或 config.json 的 multiUser.ownerEmail）。当前值：${ownerEmail || "未填写"}`);
  if (apps.sameOrigin) throw new Error("多用户时应用不能和 Hob 用同一个地址（apps.sameOrigin）：应用将能读取其他用户的数据。请改用 apps.url，例如：https://{app}--{user}.apps.example.net");
  if (apps.url) checkMultiUserAppsUrl(apps.url, parsed.hostname);
  // 不认识的键原样留着，写回去时不丢
  const { sharedModels, sharedSearch, sharedImage, sharedEmbedding, ...kept } = file ?? {};
  return { apps: { ...apps, port: false }, multiUser: {
    ...kept, url, ownerEmail,
    ...(Array.isArray(sharedModels) ? { sharedModels } : {}),
    ...(typeof sharedSearch === "boolean" ? { sharedSearch } : {}),
    ...(typeof sharedImage === "boolean" ? { sharedImage } : {}),
    ...(typeof sharedEmbedding === "boolean" ? { sharedEmbedding } : {}),
  } };
}

/** 多用户时每个人的每个应用一个主机名，不能放在 Hob 自己的主机名上。 */
function checkMultiUserAppsUrl(url: string, hobHost: string): void {
  const hint = "写法例：https://{app}--{user}.apps.example.net";
  const host = url.replace(/^https?:\/\//, "").split("/")[0]!;
  if (url.split("{user}").length !== 2 || !host.includes("{user}") || !url.includes("{app}")) throw new Error(`多用户时 apps.url 的主机名必须包含 {app} 和 {user} 各一个。${hint}。当前值：${url}`);
  if (/\}\{/.test(host)) throw new Error(`apps.url 的 {app} 和 {user} 必须以 -- 或点分隔。${hint}。当前值：${url}`);
  if (host.replace(/:\d+$/, "").toLowerCase().endsWith(`.${hobHost}`)) throw new Error(`应用不能放在 Hob 自己主机名（${hobHost}）的子域名下，否则应用可以向 Hob 写入 Cookie。请更换域名。${hint}`);
}

/** apps 段：文件里的值，环境变量 HOB_APPS_* 优先；写错了就不启动，并说清哪一项、怎么写。 */
export function parseAppsConfig(stored: unknown, env: NodeJS.ProcessEnv = process.env): AppsConfig {
  const file = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  const envPort = env.HOB_APPS_PORT?.trim();
  const rawPort = envPort !== undefined && envPort !== "" ? envPort : file.port;
  let port: number | false | undefined;
  if (rawPort === undefined || rawPort === null || rawPort === "") port = undefined;
  else if (rawPort === false || rawPort === "off" || rawPort === "false") port = false;
  else if (/^\d+$/.test(String(rawPort)) && Number(rawPort) > 0 && Number(rawPort) < 65536) port = Number(rawPort);
  else throw new Error(`apps.port 要填 1–65535 的端口号，或 false（HOB_APPS_PORT 同理，填 off 关闭）。现在是：${String(rawPort)}`);
  const envSame = env.HOB_APPS_SAME_ORIGIN?.trim();
  const sameOrigin = envSame !== undefined && envSame !== "" ? ["1", "true"].includes(envSame) : file.sameOrigin === true;
  const url = (env.HOB_APPS_URL?.trim() || (typeof file.url === "string" ? file.url.trim() : "")) || undefined;
  if (sameOrigin) return { ...(port !== undefined ? { port } : {}), sameOrigin: true };
  if (url) checkAppsUrl(url.replace("{user}", "u"));
  return { ...(port !== undefined ? { port } : {}), ...(url ? { url } : {}), sameOrigin: false };
}

/** apps.url：http(s)，{app} 最多一个，且只能在主机名第一段里。 */
export function checkAppsUrl(url: string): void {
  const hint = "写法例：https://apps.example.com（固定地址）或 https://{app}.apps.example.com（每个应用一个子域名）";
  if (url.split("{app}").length > 2) throw new Error(`apps.url 里 {app} 只能出现一次。${hint}`);
  const probe = url.replace("{app}", "x");
  let parsed: URL;
  try { parsed = new URL(probe); } catch { throw new Error(`apps.url 不是合法的地址：${url}。${hint}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`apps.url 要以 http:// 或 https:// 开头：${url}。${hint}`);
  if (url.includes("{app}")) {
    const host = url.replace(/^https?:\/\//, "").split("/")[0]!;
    const at = host.indexOf("{app}");
    if (at < 0 || /[.:]/.test(host.slice(0, at))) throw new Error(`apps.url 的 {app} 必须在主机名第一段里，例如 https://{app}.apps.example.com。现在是：${url}`);
    if (url.replace(/^https?:\/\/[^/]*/, "").replace(/^\//, "") !== "") throw new Error(`apps.url 的 {app} 只能放在主机名里，路径部分要留空。现在是：${url}`);
  }
}

/** 只写已知字段：搬走的旧键（模型、theme、timezone、maxJobs…）不留在文件里。 */
export function writeConfig(home: string, config: HobConfig): void {
  mkdirSync(systemDir(home), { recursive: true });
  const out = {
    host: config.host,
    port: config.port,
    passwordHash: config.passwordHash,
    cookieSecret: config.cookieSecret,
    apps: config.apps,
    ...(config.multiUser ? { multiUser: config.multiUser } : {}),
  };
  writeAtomic(join(systemDir(home), CONFIG_FILE), `${JSON.stringify(out, null, 2)}\n`);
}

/** 改密码：写回 config.json。签名密钥一起换，已经登录的设备都要重新登录。 */
export function setPassword(home: string, config: HobConfig, password: string): HobConfig {
  const next: HobConfig = { ...config, passwordHash: hashPassword(password), cookieSecret: randomBytes(32).toString("hex") };
  writeConfig(home, next);
  return next;
}
