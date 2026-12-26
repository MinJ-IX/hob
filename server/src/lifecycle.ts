// 一个用户的整套服务怎么开始、怎么停。整个进程只有一份的东西（端口、锁、版本检查、网页更新）在 main.ts。
import { t } from "../../shared/i18n.ts";
import { retirePluginCards } from "./actions.ts";
import { letOthersRun } from "./bounds.ts";
import { closeDb } from "./db.ts";
import { detachRemote } from "./db-remote.ts";
import { stopBrowserUiMonitors } from "./desktop-browser-ui.ts";
import { hasActiveDesktopSessions } from "./desktop-tools.ts";
import { seedBuiltinVault, seedDefaultPlugins } from "./dev-team.ts";
import { installLiveActivity } from "./live-activity.ts";
import { stopLoginCaptures } from "./login-capture.ts";
import { stopPasskeySessions } from "./passkey.ts";
import type { HobRuntime } from "./runtime.ts";
import { stopSandbox } from "./sandbox/index.ts";
import { generalSkillsDir, syncGeneralIndex } from "./skills.ts";
import { releaseIdleTodosAtStartup } from "./todos.ts";

/** 接上次没做完的事，再把定时和后台功能开起来。应用要等端口开了再拉起（runtime.apps.resume）。 */
export async function startRuntime(runtime: HobRuntime): Promise<void> {
  seedBuiltinVault(runtime.plugins.store, id => retirePluginCards(runtime, id));
  seedDefaultPlugins(runtime.plugins.store);
  runtime.delegations.recovering = true;
  await runtime.desktop.start();
  // 通用技能目录里可能放着从别处来的技能：启动时给没登记的补上索引，之后改、删、回退都按索引走
  syncGeneralIndex(generalSkillsDir(runtime.home));
  runtime.jobs.recover(await runtime.store.jobsGently());
  runtime.desktopScreens.recover();
  runtime.delegations.recover();
  // 重启后插件那边挂着的请求没了：开着的表单卡作废（回调卡不靠它，照常能点）
  const restarted = t("服务已重启，这项确认已失效，请让助手重新发起。");
  for (const plugin of runtime.plugins.store.list()) retirePluginCards(runtime, plugin.id, restarted);
  await letOthersRun();
  runtime.groups.recoverHandovers();
  await runtime.router.recover();
  // 重启后没有在跑的一轮（且不在等待自动续跑），任务按中断、转交按中断处理过了：手上没活的待办这时候收起
  releaseIdleTodosAtStartup(runtime);
  // 有的渠道是插件带来的，等插件连上再开
  void runtime.plugins.start().catch(error => console.error("插件连接启动失败：", error))
    .then(() => runtime.channels.start()).catch(error => console.error("渠道启动失败：", error));
  runtime.routines.start();
  runtime.proactive.start();
  runtime.homeSuggestions.start();
  runtime.feed.start();
  runtime.jobs.startWatchdog();
  runtime.desktopEvents.restart();
  // 消耗统计第一次要扫一遍全部会话（几百 MB）：先异步跑起来，服务不等它
  runtime.usage.warmup();
  runtime.pluginUpdates.start();
  runtime.backup.start();
  runtime.cleanup.start();
  runtime.stopLiveActivity = installLiveActivity(runtime);
}

/**
 * 全部停下，停完不留定时器和子进程。
 * closeConnections 在服务停完、凭据落盘之前调：整个进程退出时在这里关端口。
 */
export async function stopRuntime(runtime: HobRuntime, options: { recordInterrupted: boolean; closeConnections?: () => Promise<void> }): Promise<void> {
  try {
    runtime.stopLiveActivity?.();
    runtime.tailscale.stop();
    runtime.backup.stop();
    runtime.cleanup.stop();
    runtime.usage.stop();
    runtime.desktopEvents.stop();
    runtime.desktop.close();
    runtime.desktopControl.dispose();
    stopPasskeySessions(runtime);
    stopBrowserUiMonitors(runtime);
    stopLoginCaptures(runtime);
    runtime.routines.stop();
    runtime.proactive.stop();
    runtime.homeSuggestions.stop();
    runtime.feed.stop();
    runtime.scriptTools.close();
    await runtime.apps.close();
    runtime.jobs.disposeAll();
    if (options.recordInterrupted) runtime.router.recordShutdownTurns();
    runtime.router.disposeAll();
    runtime.computers.close();
    await runtime.memory.close();
    await runtime.channels.stop();
    await runtime.pluginUpdates.stop();
    await runtime.providerPlugins.close();
    await runtime.plugins.close();
    await stopSandbox(runtime.home);
    // 放在最后：停的过程里还会写记录，Webhook 密钥要一直遮着
    runtime.webhooks.dispose();
    await options.closeConnections?.();
    await runtime.providers.beginShutdownAndDrain();
    await runtime.pi.settleCredentialWrites();
  } finally {
    // 前面哪一步出错都要把数据交完再关；PostgreSQL 连不上时改动留在本机，下次加载接着交
    await detachRemote(runtime.home).catch((error: unknown) => console.error("停下前没能把改动都存进 PostgreSQL，下次启动接着存：", error));
    closeDb(runtime.home);
  }
}

/**
 * 手上没有没做完的事，停掉再加载回来什么都不丢（一台服务器上的其他用户没人用时就停掉，见 user-pool.ts）。
 * 等用户答复的审批也算没做完：答复要交回正在等的那一轮。
 */
export function isIdle(runtime: HobRuntime): boolean {
  return !(
    runtime.router.working()
    || runtime.jobs.working()
    || runtime.channels.working()
    || runtime.routines.ticking
    || runtime.feed.running
    || runtime.homeSuggestions.running
    || runtime.backup.running
    || runtime.cleanup.isCleaning()
    || runtime.store.pendingApprovals().length
    || runtime.apps.list().some((app) => app.running)
    || runtime.avatarGen.view().runs.some((run) => run.status === "running")
    || runtime.avatarSeries.list().some((series) => series.design?.casting)
    || hasActiveDesktopSessions(runtime)
  );
}

/** 停着的时候，最早什么时候有定时的事要做；没有就是 undefined。 */
export function nextWake(runtime: HobRuntime): Date | undefined {
  const times = [
    ...runtime.store.routines().flatMap((routine) => runtime.routines.nextRuns(routine.id)),
    ...runtime.proactive.state().deferred.map((entry) => entry.dueAt),
    runtime.proactive.nextLookAt(),
    runtime.feed.nextRunAt(),
    runtime.backup.nextRunAt(),
  ].flatMap((at) => (at ? [new Date(at).getTime()] : [])).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)) : undefined;
}
