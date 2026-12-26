// 一个人能用多少，几个人共用一台服务器时才有。这里什么都不限；整个文件可以换成另一份实现，导出的名字不变。
// 拿到 home 就是拿到了用户，和 userDb(home) 一个用法。
import { staff } from "../../shared/service.ts";

/** 一个人各样东西的上限，没给的那几项不限 */
export interface Limits {
  /** 同时做几个任务 */
  jobs?: number;
  /** 沙箱的内存 */
  memoryMb?: number;
  /** false 是不给用云桌面 */
  desktop?: boolean;
  /** 别人提供的联网搜索每天几次 */
  searches?: number;
}

/** 有事找谁 */
export const admin = (): string => staff();

export const limitsOf = (_home: string): Limits => ({});
/** 能不能用自己的服务商和 Key */
export const ownKeysOf = (_home: string): boolean => true;
/** 这台服务器提不提供这个插件；开源版一律 true */
export const offersPlugin = (_home: string, _manifest: Record<string, unknown>): boolean => true;

/** 超了上限。message 是给用户看的一句话。 */
export class QuotaError extends Error {
  readonly code = "quota.exceeded";
  constructor(readonly limit: string, message: string) { super(message); }
}

/** 还能不能往里存东西：上传、开新任务、启动应用之前问。addBytes 是这次要存多大 */
export function checkDisk(_home: string, _addBytes = 0): void {}
/** 量一遍他的目录有多大 */
export async function measureDisk(_home: string): Promise<void> {}
/** 用自己的服务商和 Key 之前问 */
export function requireOwnKeys(_home: string): void {}
/** 再启动一个应用之前问 */
export function checkApps(_home: string, _running: number): void {}
