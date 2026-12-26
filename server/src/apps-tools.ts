import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { computerPlace, parseComputerPlace, shownPath, type ComputerPlace } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import type { Approval, AppAccess } from "../../shared/types.ts";
import { newId } from "./ids.ts";
import { installMarketAppTool, requestAppSecretsTool, showAppEnvTool, updateAppEnvTool } from "./app-cards.ts";
import { AppMissingConfigError } from "./app-env.ts";
import { ICON_EXT, iconFromArg } from "./app-icon.ts";
import { hobRootsOf, locateAbsolute } from "./computers/session-tools.ts";
import { assistantFilesDir, assistantWorkDir } from "./config.ts";
import { boundKnowledge } from "./knowledge-tools.ts";
import { pluginCommandToolsForAssistant, pluginToolsForAssistant } from "./plugin-host.ts";
import { buildRouterTools } from "./router-tools.ts";
import { scriptToolList, type ScriptTool } from "./script-tools.ts";
import { hobBuiltinSkillFile } from "./skills.ts";
import { agoText } from "./time.ts";
import { expandHome, isInside, localCwd, validateWorkspaceCwd } from "./workspace.ts";
import type { AppRecord } from "./apps.ts";
import type { AppStats, Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { readInside } from "./sandbox/workspace.ts";

const STATUS_TEXT = { running: "运行中", stopped: "已停止", failed: "出错停下" } as const;

/** 应用来源在工具返回里的名字：本地 zip 安装的叫「本地安装」。 */
function sourceNameOf(source: { sourceId: string; sourceName?: string }): string {
  if (source.sourceId === "local") return "本地安装";
  return source.sourceName ?? source.sourceId;
}

/** 随不随 Hob 启动，工具返回里的一句。 */
function autostartText(rec: AppRecord): string {
  return rec.autostart ? "是，Hob 重启后会自动拉起来" : "否，Hob 重启后是已停止，要用时手动启动";
}

/** 随不随 Hob 启动，工具返回里单独的一句。 */
function autostartLine(rec: AppRecord): string {
  return rec.autostart ? "随 Hob 启动自动运行。" : "不随 Hob 启动（Hob 重启后要手动启动）。";
}

function ok(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const START_DESCRIPTION = `启动一个应用：一个由 Hob 一直替用户跑着的程序，进程退出了 Hob 会自己重启它。dir 是应用的目录，command 是在 dir 里启动它的命令，web 为 true 表示它有网页。改了代码或参数，传 app 填它的 id 重启。程序怎么写（端口、数据放哪、怎么调你的工具）、图标怎么做，在技能 hob-apps 里，写程序之前读一遍：${hobBuiltinSkillFile("hob-apps")}`;

const ACCESS_DESCRIPTION = "谁能打开：private 只有登录 Hob 的用户（默认），key 有访问密钥的人，public 任何拿到地址的人。换成 key 或 public 会请用户确认";

/** icon 参数怎么填：工具说明只写这个，不说什么时候值得生图（那个交给模型按情况判断）。 */
const ICON_DESCRIPTION = "应用的图标：一个预设图标的名字，或者一张图片的路径（应用目录里的相对路径，或者 generate_image 返回的绝对路径）。不填就用应用自带的图标，也没有时是通用的「应用」预设。预设有哪些、自己画和生图怎么选，见技能 hob-apps";
/** 工具返回里「谁能打开」的说法。 */
const WHO_CAN_OPEN: Record<AppAccess, string> = { private: "只有登录 Hob 的用户能打开", key: "有访问密钥的人能打开", public: "任何拿到地址的人都能打开，不用登录" };

const STOP_DESCRIPTION = "停掉一个应用，它不再运行，目录和设置都留着，之后可以用 start_app 再启动。";
/** 换图标：不改应用的运行状态。 */
const SET_ICON_DESCRIPTION = "换一个已有应用的图标，应用照常运行。用户在界面上选过的图标也会被换掉。";
const SHOW_DESCRIPTION = "不填 app 列出你的应用（主助手列出全部）：名字、id、状态、地址、谁能打开。填了 app 看一个应用：启动命令、目录、这次运行了多久、重启过几次、最近 50 行输出；再填 card 为 true，就把这个应用的卡片发到当前对话给用户。";
const DELETE_DESCRIPTION = "停掉并删除一个应用：它从列表里消失，地址打不开了。目录里的文件留着。";

/**
 * 应用的五个工具（助手和任务都有，前提是开着执行命令）。应用归属记助手和 place；
 * 任务里启动的，place 是任务所在的会话。cwd 是这个会话的工作目录，相对的 dir 按它算；
 * bound 是会话绑定的那台电脑上的目录，有它时 dir 说的是那边的，和文件工具一样。
 */
/**
 * 应用目录：会话工作目录下面的都可以。助手没绑定工作目录时，它的工作目录（assistants/<id>/work）本来就在数据目录里，
 * 应用放在那下面是正常用法；别处的照工作目录的规矩查（不能是数据目录或它的上级）。
 */
function appDir(raw: string, home: string, cwd: string, existing?: AppRecord, assistantId?: string): string {
  const target = resolve(cwd, expandHome(raw.trim()));
  if (raw.trim() && existsSync(target) && statSync(target).isDirectory()) {
    const real = realpathSync(target);
    if (isInside(realpathSync(cwd), real)) return target;
    if (existing && existsSync(existing.dir) && isInside(realpathSync(existing.dir), real)) return target;
    const ownerWork = assistantId ? assistantWorkDir(home, assistantId) : undefined;
    if (ownerWork && existsSync(ownerWork) && isInside(realpathSync(ownerWork), real)) return target;
  }
  return validateWorkspaceCwd(raw, home, { allowRelative: true, base: cwd });
}

export function appTools(
  runtime: HobRuntime,
  assistantId: string,
  place: Place | undefined,
  cwd: string,
  jobId?: string,
  bound?: ComputerPlace,
): ToolDefinition<any, any>[] {
  const { router, apps } = runtime;
  const canManage = (rec: AppRecord) => runtime.apps.manageable(assistantId).some((item) => item.id === rec.id);
  const owned = (given: unknown): AppRecord => {
    const id = typeof given === "string" ? given.trim() : "";
    const rec = id ? apps.get(id) : undefined;
    if (!rec) throw new Error(`没有这个应用：${id || "（没填 app）"}。用 show_app 看看你有哪些应用。`);
    if (!canManage(rec)) throw new Error(`应用「${rec.name}」（${rec.id}）不是这个助手的，不能由你操作。`);
    return rec;
  };
  const hobRoots = hobRootsOf(runtime, assistantId, place?.groupId ? runtime.store.group(place.groupId) : undefined);
  /** 在用户电脑上的，先问过那台电脑有没有这个文件夹 */
  const dirOf = async (raw: string, existing?: AppRecord): Promise<string> => {
    const { computer, path } = locateAbsolute({ ...(bound ? { bound } : {}), hobRoots }, raw.trim());
    if (!computer) return appDir(path, runtime.home, cwd, existing, assistantId);
    const dir = computerPlace(computer, posix.resolve(path));
    await runtime.computers.checkCwd(dir, assistantId);
    return dir;
  };
  const addressLine = (rec: AppRecord): string => {
    const address = apps.address(rec);
    return address.url ?? (rec.web ? `（${address.unavailable}）` : "（后台应用，没有网页）");
  };
  /** 助手自己怎么看：命令里直连程序；云桌面里用带登录的地址 */
  const tryLines = (rec: AppRecord): string[] => {
    const url = apps.assistantUrl(rec), on = parseComputerPlace(rec.dir)?.computer;
    return [
      ...(rec.web && rec.command && apps.alive(rec.id) ? [`${on ? `在 ${on} 上` : "本机"}试用：curl http://127.0.0.1:${apps.listens(rec.id)}/（直连程序，不用登录）。`] : []),
      ...(url ? [`你自己要在云桌面里打开看，用这个地址：${url}（带登录，10 分钟内能用一次，过期了用 show_app 再拿；不要发给用户）。`] : []),
    ];
  };
  /** 在用户电脑上的，数据放在哪和平时不一样，说一声 */
  const dataLine = (rec: AppRecord): string[] => {
    const on = parseComputerPlace(rec.dir)?.computer, data = on && runtime.computers.hub.link(on)?.info.data;
    return data ? [`数据目录（HOB_APP_DATA）：${on} 上的 ${shownPath(posix.join(data, rec.id))}`] : [];
  };
  const whoCanOpen = (rec: AppRecord) => ({ private: "只有登录 Hob 的用户", key: "有访问密钥的人", public: "任何拿到地址的人" })[rec.access];
  const isAccess = (value: unknown): value is AppAccess => value === "private" || value === "key" || value === "public";

  /** icon 参数落在哪个应用上：助手用 generate_image 生成的那张图允许，它不在应用目录里，要复制进应用数据。图在用户电脑上的，先取一份过来，也是复制进去。 */
  const iconArg = async (rec: Pick<AppRecord, "id" | "dir">, value: unknown) => {
    const text = typeof value === "string" ? value.trim() : "", on = parseComputerPlace(rec.dir);
    const at = ICON_EXT.test(text) ? locateAbsolute({ ...(on ? { bound: on } : {}), hobRoots }, text) : undefined;
    const file = at?.computer ? await runtime.computers.fetch(assistantId, { computer: at.computer, path: at.path }) : undefined;
    return iconFromArg(file ?? value, { dir: rec.dir, seed: rec.id, imagesDir: file ? dirname(file) : assistantFilesDir(runtime.home, assistantId, "images"), cwd });
  };

  /** 把图标存到记录上：图不在应用目录里的（生成的那张）读出来存进应用数据，不引用原路径。 */
  const applyIcon = (rec: AppRecord, arg: ReturnType<typeof iconFromArg>): void => {
    if (!arg.ok) throw new Error(arg.error);
    if ("image" in arg) apps.saveIconImage(rec, readInside(runtime.home, arg.image.file), arg.image.ext, "assistant");
    else apps.setIcon(rec, arg.choice);
  };

  const startApp = {
    name: "start_app",
    label: "启动应用",
    description: START_DESCRIPTION,
    parameters: Type.Object({
      name: Type.String({ description: "应用名，用户在列表和卡片上看到的，如「每日打卡」" }),
      summary: Type.String({ description: "一句话说它做什么" }),
      dir: Type.String({ description: `应用目录。相对路径按当前工作目录算${runtime.computers.usable(assistantId).length ? "；写「电脑 id:/绝对路径」就在用户的那台电脑上运行" : ""}` }),
      command: Type.Optional(Type.String({ description: "在 dir 里启动它的命令；只有静态网页时不填" })),
      web: Type.Optional(Type.Boolean({ description: "有没有网页" })),
      access: Type.Optional(Type.Union([Type.Literal("private"), Type.Literal("key"), Type.Literal("public")], { description: ACCESS_DESCRIPTION })),
      autostart: Type.Optional(Type.Boolean({ default: true, description: "Hob 重启后要不要自动把它拉起来，默认要。用户只是偶尔打开用一下、平时不用一直开着的，填 false" })),
      icon: Type.Optional(Type.String({ description: ICON_DESCRIPTION })),
      app: Type.Optional(Type.String({ description: "已有应用的 id：按新参数重启它" })),
    }),
    execute: async (_id: string, params: any) => {
      try {
        const name = String(params.name ?? "").trim();
        const summary = String(params.summary ?? "").trim();
        if (!name) throw new Error("应用名不能为空。");
        if (!summary) throw new Error("一句话说明不能为空。");
        const command = typeof params.command === "string" && params.command.trim() ? params.command.trim() : undefined;
        const web = params.web === true;
        if (!web && !command) throw new Error("没有网页也没有命令，应用没有东西可以跑。要么填 command，要么 web 填 true。");
        const existing = params.app !== undefined && params.app !== "" ? owned(params.app) : undefined;
        let dir: string;
        try { dir = await dirOf(String(params.dir ?? ""), existing); }
        catch (error) { throw new Error(`应用目录不对：${errorText(error)}`); }
        const on = parseComputerPlace(dir)?.computer;
        if (on && !command) throw new Error(`没有 command 的静态网页由 Hob 直接读目录里的文件，目录要在 Hob 这边。用 copy_files 把它从 ${on} 复制过来；一定要在 ${on} 上提供的，填 command 在那边起一个网页服务。`);
        if (web && !command && !existsSync(join(dir, "index.html"))) throw new Error(`静态网页的目录里没有 index.html：${dir}。首页要叫 index.html；需要后端的，填 command。`);

        const now = new Date().toISOString();
        const autostart = typeof params.autostart === "boolean" ? params.autostart : undefined;
        const source = existing?.source
          ? { ...existing.source, ...((dir !== existing.dir || command !== existing.command) ? { modified: true } : {}) }
          : undefined;
        const rec: AppRecord = existing
          ? { ...existing, name, summary, dir, command, web, ...(autostart === undefined ? {} : { autostart }), ...(source ? { source } : {}) }
          : { id: apps.uniqueId(name), name, summary, assistantId, ...(place ? { place } : {}), dir, command, web, access: "private", running: false, status: "stopped", since: now, autostart: autostart ?? true, createdAt: now };
        const icon = params.icon === undefined || params.icon === "" ? undefined : await iconArg(rec, params.icon);
        if (icon && !icon.ok) throw new Error(icon.error);
        if (existing) apps.stop(existing);
        // 用户在界面上设过的图标不会被助手重启应用时覆盖；助手没填 icon 时保持原样
        if (icon?.ok && rec.icon?.by !== "user") applyIcon(rec, icon);
        // 第一次启动落一张卡片到对话里；重启不再发（要在别的对话里给用户看，用 show_app 带 card）
        const firstCard = !rec.itemId;
        if (firstCard) rec.itemId = (await router.addItem(assistantId, { kind: "app", appId: rec.id }, place)).id;
        // 换回只有登录的用户不用确认；换成 key 或 public 只发确认卡，用户选了才改（卡片答完之前照旧）
        let asked: string | undefined;
        const access = params.access;
        if (isAccess(access)) {
          if (access === "private") rec.access = "private";
          else if (access !== rec.access) {
            // 确认卡没发出去也照样启动，访问范围不变，把原因告诉模型
            asked = await askAccess(runtime, rec, assistantId, place, access).then(
              () => `已请用户确认（${WHO_CAN_OPEN[access]}），确认之前${WHO_CAN_OPEN[rec.access]}`,
              (error) => `${WHO_CAN_OPEN[rec.access]}（改成${WHO_CAN_OPEN[access]}的确认卡没有发出：${errorText(error)}）`,
            );
          }
        }
        apps.save(rec);
        let child;
        try {
          child = await apps.run(rec);
        } catch (error) {
          if (error instanceof AppMissingConfigError) {
            return fail(`应用「${rec.name}」（${rec.id}）已登记但暂未启动，缺少 app.json 必填配置项（${error.missing.join("、")}）。非敏感项可用 update_app_env 填写，敏感项请用 request_app_secrets 发起安全配置卡，或请用户在应用页「环境变量」中补齐后启动，不要让用户在对话中发送密钥。`);
          }
          throw error;
        }
        const address = apps.address(rec);
        const who = asked ?? WHO_CAN_OPEN[rec.access];
        if (command && !child) return ok(`「${rec.name}」（${rec.id}）已登记，现在还没有运行：${apps.summary(rec).unavailable ?? "启动过程中又被停止或重新启动了。"}`, { app: rec.id });
        if (child && rec.web) {
          const up = await apps.waitReady(rec.id, child);
          if (!up) {
            const tail = apps.logs(rec.id).slice(-20).map((line) => line.text).join("\n");
            if (child.exitCode !== null || child.signalCode !== null) {
              return fail(`启动后 15 秒内 127.0.0.1:${apps.listens(rec.id)} 没有响应，进程已退出（退出码 ${child.exitCode ?? child.signalCode}）。最后 20 行输出：\n${tail || "（没有输出）"}\n程序要监听环境变量 PORT 给的端口。改好后用 start_app 带 app 重启。`);
            }
            return fail(`启动后 15 秒内 127.0.0.1:${apps.listens(rec.id)} 没有响应，进程还在跑。最后 20 行输出：\n${tail || "（没有输出）"}\n程序要监听环境变量 PORT 给的端口。用 show_app 看输出，改好后用 start_app 带 app 重启。`);
          }
        }
        const lines = [`已启动「${rec.name}」（${rec.id}），${rec.web ? `地址 ${addressLine(rec)}，${who}。` : "在后台一直跑，没有网页。"}${autostartLine(rec)}`];
        if (rec.access === "key") lines.push("带密钥的链接在 Hob 的应用页复制，发给要用的人。");
        if (address.unavailable) lines.push(`用户那边的地址还没配好：${address.unavailable}`);
        if (on) lines.push(`程序在 ${on} 上运行：那台电脑离线或断开时应用也停，${rec.autostart ? "连上以后自动再起来" : "连上以后要手动启动"}。`);
        lines.push(...dataLine(rec), ...tryLines(rec));
        lines.push(firstCard ? "对话里已经发了这个应用的卡片。" : "这次是重启，没有新发卡片：卡片还在第一次启动它的那个对话里。要在这个对话里给用户看卡片，用 show_app 带 app 和 card。");
        return ok(lines.join("\n"), { app: rec.id });
      } catch (error) {
        return fail(errorText(error));
      }
    },
  };

  const stopApp = {
    name: "stop_app",
    label: "停止应用",
    description: STOP_DESCRIPTION,
    parameters: Type.Object({ app: Type.String({ description: "应用 id" }) }),
    execute: async (_id: string, params: any) => {
      try {
        const rec = owned(params.app);
        apps.stop(rec);
        return ok(`已停止「${rec.name}」（${rec.id}），目录和设置都留着，之后可以用 start_app 再启动。`);
      } catch (error) { return fail(errorText(error)); }
    },
  };

  const showApp = {
    name: "show_app",
    label: "查看应用",
    description: SHOW_DESCRIPTION,
    parameters: Type.Object({
      app: Type.Optional(Type.String({ description: "应用 id；不填列出全部" })),
      card: Type.Optional(Type.Boolean({ description: "true：把这个应用的卡片发到当前对话，用户点卡片就能打开。要填 app" })),
    }),
    execute: async (_id: string, params: any) => {
      try {
        if (params.app === undefined || params.app === "") {
          const all = runtime.apps.manageable(assistantId);
          if (!all.length) return ok("还没有应用。");
          return ok(all.map((rec) => {
            const src = rec.source ? ` · 来自 ${sourceNameOf(rec.source)} v${rec.source.version}${rec.source.modified ? "（本地已改）" : ""}` : "";
            return `- ${rec.name}（${rec.id}）· ${apps.waitingFor(rec) ? `电脑 ${apps.waitingFor(rec)} 离线` : STATUS_TEXT[rec.status]} · ${addressLine(rec)} · 谁能打开：${whoCanOpen(rec)} · ${autostartLine(rec)}${src}`;
          }).join("\n"));
        }
        const rec = owned(params.app);
        if (params.card === true) await router.addItem(assistantId, { kind: "app", appId: rec.id }, place);
        const stats = apps.statsOf(rec);
        const runningFor = rec.status === "running" ? `这次运行了 ${Math.max(0, Math.round((Date.now() - Date.parse(rec.since)) / 60_000))} 分钟` : `${STATUS_TEXT[rec.status]}（${rec.since}）`;
        const out = apps.logs(rec.id).slice(-50).map((line) => line.text).join("\n");
        const sourceLine = rec.source ? [`来源：${sourceNameOf(rec.source)}（${rec.source.appId}）· 版本 ${rec.source.version}${rec.source.modified ? "（本地已改）" : ""}`] : [];
        const envView = apps.configView(rec);
        const envParts: string[] = [];
        if (envView.schemaError) {
          envParts.push(`app.json 配置解析有误（${envView.schemaError}）`);
        } else if (envView.fields.length) {
          const sensitiveSet = envView.fields.filter((f) => f.sensitive && f.configured).length;
          const details: string[] = [];
          if (sensitiveSet > 0) details.push(`${sensitiveSet} 项敏感已设置`);
          if (envView.missing.length > 0) details.push(`缺必填 ${envView.missing.length} 项：${envView.missing.join("、")}`);
          envParts.push(`应用配置 ${envView.fields.length} 项${details.length ? `（${details.join("，")}）` : ""}`);
        }
        if (envView.customEnv.length) {
          const customSecret = envView.customEnv.filter((c) => c.sensitive).length;
          envParts.push(`自定义 ${envView.customEnv.length} 项${customSecret ? `（含 ${customSecret} 项敏感）` : ""}`);
        }
        const envLine = envParts.length
          ? [`环境变量：${envParts.join("，")}；详情用 show_app_env`]
          : ["环境变量：未设置（详情或排查用 show_app_env）"];
        const missingLine = envView.missing.length
          ? [`缺少必填配置：${envView.missing.join("、")}（非敏感项用 update_app_env，敏感项用 request_app_secrets，或在应用页「环境变量」补齐）`]
          : [];
        return ok([
          `${rec.name}（${rec.id}）：${rec.summary}`,
          `状态：${apps.waitingFor(rec) ? `电脑 ${apps.waitingFor(rec)} 离线，等它连上再启动` : `${STATUS_TEXT[rec.status]}，${runningFor}`}`,
          `数据：${statsText(rec, stats, runtime.settings.settings.general.timezone)}`,
          ...sourceLine,
          ...envLine,
          ...missingLine,
          `目录：${rec.dir}`,
          ...dataLine(rec),
          `启动命令：${rec.command ?? "（静态网页，直接提供目录里的文件）"}`,
          `地址：${addressLine(rec)}，谁能打开：${whoCanOpen(rec)}`,
          ...(rec.running ? tryLines(rec) : []),
          `随 Hob 启动：${autostartText(rec)}`,
          `最近输出：\n${out || "（没有输出）"}`,
          ...(params.card === true ? ["这个应用的卡片已经发到这个对话。"] : []),
        ].join("\n"));
      } catch (error) { return fail(errorText(error)); }
    },
  };

  const setIconTool = {
    name: "set_app_icon",
    label: "换应用图标",
    description: SET_ICON_DESCRIPTION,
    parameters: Type.Object({
      app: Type.String({ description: "应用 id" }),
      icon: Type.String({ description: ICON_DESCRIPTION }),
    }),
    execute: async (_id: string, params: any) => {
      try {
        const rec = owned(params.app);
        applyIcon(rec, await iconArg(rec, params.icon));
        return ok(`已换「${rec.name}」（${rec.id}）的图标，应用照常运行。`);
      } catch (error) { return fail(errorText(error)); }
    },
  };

  const deleteApp = {
    name: "delete_app",
    label: "删除应用",
    description: DELETE_DESCRIPTION,
    parameters: Type.Object({ app: Type.String({ description: "应用 id" }) }),
    execute: async (_id: string, params: any) => {
      try {
        const rec = owned(params.app);
        apps.remove(rec);
        return ok(`已删除「${rec.name}」（${rec.id}）。它从列表里消失，地址打不开了，目录里的文件留着。`);
      } catch (error) { return fail(errorText(error)); }
    },
  };

  return [
    startApp,
    stopApp,
    showApp,
    setIconTool,
    deleteApp,
    installMarketAppTool(runtime, assistantId, place, jobId),
    showAppEnvTool(runtime, assistantId),
    updateAppEnvTool(runtime, assistantId),
    requestAppSecretsTool(runtime, assistantId, place, jobId),
  ].map((tool) => tool as unknown as ToolDefinition<any, any>);
}

/**
 * show_app 的一行数据（给模型看）：访问、请求、出错、最近一次访问、7 天重启。只写事实，不加评价。
 * 后台应用没有网页，也就没有访问和请求。
 */
function statsText(rec: AppRecord, stats: AppStats, timezone: string): string {
  const parts: string[] = [];
  if (rec.web) {
    parts.push(stats.week.visits
      ? `最近 7 天 ${stats.week.visits} 次访问、${stats.week.visitors} 个人，今天 ${stats.today.visits} 次`
      : "还没有人访问");
    if (stats.lastVisitAt) parts.push(`最近一次访问 ${agoText(timezone, new Date(stats.lastVisitAt))}`);
    if (stats.month.requests) parts.push(stats.month.errors ? `30 天里请求 ${stats.month.requests} 次，出错 ${stats.month.errors} 次` : `30 天里请求 ${stats.month.requests} 次`);
  }
  parts.push(`7 天里重启过 ${stats.restartsWeek} 次`);
  return parts.join("；");
}

/** 换成 key 或 public 要用户确认：一张选择卡，选 A 才改；卡片答完之前应用照旧。 */
async function askAccess(runtime: HobRuntime, rec: AppRecord, assistantId: string, place: Place | undefined, access: AppAccess): Promise<void> {
  const open = access === "public";
  const approval: Approval = {
    id: newId("q-"),
    assistantId,
    title: open ? t("公开应用「{name}」吗？", { name: rec.name }) : t("让有访问密钥的人打开「{name}」吗？", { name: rec.name }),
    detail: open
      ? t("公开以后，拿到地址的人都能打开，不用登录，所以应用里不要有你不想给别人看的东西。你选之前它还是只有登录的用户能打开。")
      : t("有访问密钥的人不用登录 Hob 就能打开。Hob 会生成一个访问密钥，你把带密钥的链接发给要用的人，没有密钥的人打不开；所以应用里不要有你不想给他们看的东西。你选之前它还是只有登录的用户能打开。"),
    options: [
      { key: "A", label: open ? t("公开") : t("生成访问密钥") },
      { key: "B", label: open ? t("先不公开") : t("先不用") },
    ],
    source: "router",
    status: "pending",
    createdAt: new Date().toISOString(),
    app: { id: rec.id, access },
    ...(place?.groupId ? { groupId: place.groupId } : {}),
    ...(place?.topicId ? { topicId: place.topicId } : {}),
  };
  await runtime.router.presentApproval(approval);
}

/**
 * 应用里 tools.xxx() 能调的工具：和定时检查脚本一样的一批（scriptToolList 白名单），加上 $notify 和 $handoff。
 * 应用停掉或删掉，令牌作废（AppHost 负责）。
 */
export async function appScriptTools(runtime: HobRuntime, app: AppRecord): Promise<ScriptTool[]> {
  const builtin = buildRouterTools(runtime, app.assistantId, app.place, localCwd(app.dir));
  const reserved = new Set(builtin.map((tool) => tool.name));
  const plugins = pluginToolsForAssistant(runtime.plugins, app.assistantId, reserved);
  for (const tool of plugins) reserved.add(tool.name);
  const commands = pluginCommandToolsForAssistant(runtime.plugins, app.assistantId, reserved);
  const knowledge = !!(await boundKnowledge(runtime, app.assistantId)).length;
  const relay = (name: string, handoff: boolean): ScriptTool => ({
    name,
    label: name,
    description: handoff ? "把一句话交给助手处理" : "把一句话发到对话提醒用户",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (_id: string, params: any) => {
      runtime.apps.relay(app.id, String(params.text ?? ""), handoff);
      return ok("已收到");
    },
  }) as unknown as ScriptTool;
  return [...runtime.plugins.hooks.guardTools({ assistantId: app.assistantId, place: app.place }, scriptToolList(builtin, knowledge, plugins, commands)), relay("$notify", false), relay("$handoff", true)];
}
