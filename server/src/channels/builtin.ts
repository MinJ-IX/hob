// 内置的聊天平台。和插件是同一个接口，Hob 里没有按平台名写的分支。
import { feishuPlatform } from "./feishu.ts";
import { telegramPlatform } from "./telegram.ts";
import { weixinPlatform } from "./weixin.ts";
import type { ChannelPlatform } from "./types.ts";

export const BUILTIN_PLATFORMS: readonly ChannelPlatform[] = [telegramPlatform(), feishuPlatform(), weixinPlatform()];
