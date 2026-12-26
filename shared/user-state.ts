// 跟着用户走的界面状态。浏览器和单机只有一份；服务端一个进程装多个用户时，按当前用户取（见 server/src/user-context.ts）。
import type { AvatarSeries, GeneratedAvatarCharacter } from "./avatar-series.ts";
import type { Face } from "./faces.ts";
import type { Locale } from "./i18n.ts";

export class UserState {
  locale: Locale = "zh-CN";
  faces: readonly Face[] = [];
  extraSeries: readonly AvatarSeries[] = [];
  generatedCharacters: readonly GeneratedAvatarCharacter[] = [];
  /** 要从输出里遮掉的密钥，由各处登记取值函数 */
  readonly secretProviders = new Set<() => Iterable<string>>();
}

const only = new UserState();
let read = (): UserState => only;

export function userState(): UserState {
  return read();
}

/** 服务端启动时换成按当前用户取。这里不能引 Node 模块，所以由外面塞进来。 */
export function setUserStateReader(reader: () => UserState): void {
  read = reader;
}
