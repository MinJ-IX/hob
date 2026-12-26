// 托管服务才有的部分接在这里，开源版是空的。
import type { ReactNode } from "react";
import type { AuthInfo, Me } from "../../shared/accounts.ts";
import type { IconName } from "./icons.tsx";

/** 设置里多出来的一页，地址是 #/settings/support。label、search 用到时再取：语言会变 */
export interface HostedPage { label: () => string; icon: IconName; search: () => string; shown: (me: Me | null | undefined) => boolean; Section: () => ReactNode }
export const hostedPage: HostedPage | undefined = undefined;

/** 那一页有没有要看的，有就是圆点上的说明 */
export const useHostedNews = (): string | undefined => undefined;

/** 首页最上面的一条 */
export const HomeNotice = (): ReactNode => null;

/** 设置 → 账号里多出来的一块 */
export const AccountExtra = (): ReactNode => null;

/** 「消耗」页里多出来的一块 */
export const UsageExtra = (): ReactNode => null;

/** 知道了是哪台服务器、登录的是谁，叫一声 */
export const greet = (_: AuthInfo | Me | undefined): void => undefined;

/** 登录了、但还不能用时的整页（用 AccountLogin.tsx 的 LoginFrame 拼）；没有就是能用 */
export const holdPage = (_: Me): (() => ReactNode) | undefined => undefined;

/** shown：要不要给注册入口；start：一进来就停在注册页；link：入口上的字；field 是多出来的一格，first 时排在最前；before 是注册之前要做的事 */
export interface SignUpMore { shown: boolean; start: boolean; link?: string; note?: string; field: ReactNode; first: boolean; before: () => Promise<void> }
export const useSignUpMore = (_: AuthInfo): SignUpMore | undefined => undefined;
