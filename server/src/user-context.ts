// 一个进程装多个用户时，「现在是在替谁做事」。
//
// 拿得到 runtime 或 home 的代码不需要它。它给拿不到的地方用：t() 要知道界面语言，shared 里的头像表，
// 以及自己读 process.env 的扩展和子进程。上下文顺着异步调用传下去；没进过上下文的代码（单机、命令行、测试）用默认的那份。
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { setUserStateReader, userState, UserState } from "../../shared/user-state.ts";

export interface UserContext {
  readonly state: UserState;
  /** 这个用户自己的环境变量；不写就是进程的那份 */
  readonly env?: NodeJS.ProcessEnv;
  /** 这台机器的主人：整个进程共用的东西（网络代理）按他的设置来 */
  readonly host?: boolean;
  /** 不是机器主人的，他的数据目录 */
  readonly guestHome?: string;
}

/** 单机的用户，也是进程启动、命令行和测试所在的上下文。 */
export const defaultUserContext: UserContext = { state: userState(), host: true };

/** 这台服务器自己的环境变量，不随用户变：数据库、文件存储的地址和主密钥从这里读，不能从 process.env 读（那是当前用户的）。 */
export const hostEnv: NodeJS.ProcessEnv = process.env;

const storage = new AsyncLocalStorage<UserContext>();

export function currentUserContext(): UserContext {
  return storage.getStore() ?? defaultUserContext;
}

export function runInUserContext<T>(context: UserContext, fn: () => T): T {
  return storage.run(context, fn);
}

setUserStateReader(() => currentUserContext().state);

const guestHomes = new Set<string>();

/**
 * 这个数据目录是不是机器主人的。能碰到整台机器的功能（任意目录、网络代理、本机的登录）只给他。
 * 看目录，不看当前上下文：上下文万一丢了会退回默认那份，也就是主人。
 */
export function isHostHome(home: string): boolean {
  return !guestHomes.has(resolve(home));
}

let envInstalled = false;

/**
 * 建一个有自己环境变量的上下文。
 *
 * 记忆扩展、引擎和它们起的子进程都是用到时才读 process.env，没有传参的口子；几个用户共用一份会读到别人的目录。
 * 所以从第一个这样的上下文起，process.env 换成按当前用户取值：在谁的上下文里，读写的就是谁的那份。
 */
export function createUserContext(env: NodeJS.ProcessEnv, options: { host?: boolean; guestHome?: string } = {}): UserContext {
  if (!envInstalled) {
    envInstalled = true;
    const real = process.env;
    const current = () => currentUserContext().env ?? real;
    process.env = new Proxy(real, {
      get: (_, key) => Reflect.get(current(), key),
      set: (_, key, value) => Reflect.set(current(), key, String(value)),
      has: (_, key) => Reflect.has(current(), key),
      deleteProperty: (_, key) => Reflect.deleteProperty(current(), key),
      ownKeys: () => Reflect.ownKeys(current()),
      getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(current(), key),
    });
  }
  if (options.guestHome) guestHomes.add(resolve(options.guestHome));
  return { state: new UserState(), env, ...options };
}
