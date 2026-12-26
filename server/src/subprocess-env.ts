// 统一子进程环境清洗：所有由 Hob 派生的子进程（bash、定时检查脚本、助手应用、stdio MCP 插件、命令取值、git 拉取等）
// 在启动前必须经过此处。HOB_ 开头的默认全部去掉（登录密码、云桌面令牌、主密钥、数据库地址……），只放行下面名单里的，
// 以后新加部署变量不会漏进用户的命令；各记忆提供者自己的变量由它们各自清洗，
// 并在显式启用 HOB_USER_TOOLS_DIR 时统一注入持久化用户工具目录环境变量与 PATH。
import { resolveHome } from "./config.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { stripUserToolsPath, userToolsEnvironment } from "./user-tools.ts";

/** 子进程用得到、又不是秘密的：目录、端口、下载地址，以及命令里再起 Hob 命令行时要认的位置。 */
const PASSED_HOB_VARS = /^HOB_(HOME|HOST|PORT|APPS_\w+|APP_DATA|USER_TOOLS_DIR|LOCAL_\w+|TOOLS_\w+|PLAYWRIGHT_CACHE_HOME|PW_TIMING|PLUGIN_OFFICIAL_URL|NPM_REGISTRY|BUN_\w+)$/;

export interface ScrubSubprocessEnvOptions {
  home?: string;
  userTools?: boolean;
}

/** 从子进程环境变量副本中移除 Hob 内部与已注册记忆提供者的敏感部署凭据，并按需接入持久化用户工具环境。 */
export function scrubSubprocessEnv(
  env: NodeJS.ProcessEnv,
  memory: MemoryRegistry = memoryRegistry,
  options?: ScrubSubprocessEnvOptions,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(result)) if (key.startsWith("HOB_") && !PASSED_HOB_VARS.test(key)) delete result[key];
  memory.scrubShellEnv(result);
  const home = options?.home ?? resolveHome(env);
  if (options?.userTools === false) {
    return stripUserToolsPath(result, home);
  }
  return userToolsEnvironment(result, home);
}
