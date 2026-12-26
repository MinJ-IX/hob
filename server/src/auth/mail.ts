// 账号邮件：验证邮箱、重设密码。没配 HOB_SMTP_URL 就没有它，注册不验证邮箱，重设链接由管理员转交。
import nodemailer from "nodemailer";
import { t } from "../../../shared/i18n.ts";

export interface Mailer {
  verifyEmail: (to: string, url: string) => Promise<void>;
  resetPassword: (to: string, url: string) => Promise<void>;
}

/** smtpUrl 例：smtps://user:pass@smtp.example.com；from 例：Hob <no-reply@example.com>。 */
export function smtpMailer(smtpUrl: string, from: string): Mailer {
  const transport = nodemailer.createTransport(smtpUrl);
  const send = async (to: string, subject: string, text: string) => { await transport.sendMail({ from, to, subject, text }); };
  return {
    verifyEmail: (to, url) => send(to, t("验证 Hob 邮箱"), t("请打开以下链接完成验证，链接一小时内有效：\n\n{url}\n\n如非本人注册，请忽略此邮件。", { url })),
    resetPassword: (to, url) => send(to, t("重设 Hob 密码"), t("请打开以下链接设置新密码，链接一小时内有效：\n\n{url}\n\n如非本人申请，请忽略此邮件，密码不会变更。", { url })),
  };
}
