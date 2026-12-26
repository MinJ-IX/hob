import { t } from "./i18n.ts";
import { staff } from "./service.ts";

export const LOCAL_MEMORY_STREAM_MAX_BYTES = 64 * 1024 * 1024;
/** 与 Kioku 迁入原有上限一致，按 UTF-16 码元计数。 */
export const KIOKU_IMPORT_MAX_CHARS = 50_000;

export type LocalMemoryIssue =
  | "entry_too_large"
  | "memory_too_large"
  | "backup_too_large"
  | "memory_read_failed"
  | "marker_read_failed"
  | "backup_missing"
  | "backup_read_failed"
  | "backup_checksum_failed";

export interface LocalMemoryIssueInfo {
  incompleteCode?: LocalMemoryIssue;
  incompleteReason?: string;
}

/** API 保留可读的原因，界面按当前语言和错误码重新生成，不展示文件系统异常。 */
export function localMemoryIssueText(code?: LocalMemoryIssue): string {
  const limit = LOCAL_MEMORY_STREAM_MAX_BYTES / (1024 * 1024);
  switch (code) {
    case "entry_too_large":
      return t("有待导入的记忆超过单条 {max} 字符上限，已暂停导入。请先备份 MEMORY.md，再拆分长条目并刷新。", { max: KIOKU_IMPORT_MAX_CHARS });
    case "memory_too_large":
      return t("MEMORY.md 超过 {limit} MiB，无法导入。请先备份，再拆分文件并刷新。", { limit });
    case "backup_too_large":
      return t("旧版记忆备份超过 {limit} MiB，无法核对导入历史。请保留原备份，联系{admin}。", { limit, admin: staff() });
    case "memory_read_failed":
      return t("无法完整读取 MEMORY.md。请检查文件和读取权限后刷新。");
    case "marker_read_failed":
      return t("无法核对记忆升级记录，已暂停导入。请保留原文件和备份，检查升级记录和读取权限后刷新。");
    case "backup_missing":
      return t("缺少旧版记忆备份，无法核对已导入的记录。请找回与升级记录匹配的原始备份后刷新。");
    case "backup_read_failed":
      return t("无法完整读取旧版记忆备份。请保留原备份，检查读取权限后刷新。");
    case "backup_checksum_failed":
      return t("旧版记忆备份校验失败，已暂停导入。请保留现有文件，核对备份和升级记录是否匹配。");
    default:
      return t("无法核对本地记忆和导入历史。请保留原文件和备份，检查后刷新。");
  }
}
