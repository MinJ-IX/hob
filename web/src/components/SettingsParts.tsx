// 设置页的公共外壳：页头、分组、几选一的分段控件。设置里的各分栏共用，尺寸和间距照 docs/design/v2。
import type { CSSProperties, ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { UpdateCheck } from "../../../shared/types.ts";
import { Icon, type IconName } from "../icons.tsx";
import { PALETTE_SWATCHES, type Palette } from "../palette.ts";
import { copyText } from "../clipboard.ts";
import { closeSub, setNotice } from "../store.ts";

/** 有新版本时返回最新版本号，其余情况（最新、失败、未查）返回 null。 */
export function availableVersion(update: UpdateCheck | null | undefined): string | null {
  return update?.status === "available" ? update.latest : null;
}

/** 侧栏「设置」「插件」、设置导航「关于」及已安装插件列表上的新版本小圆点：和列表里「有新消息」的点一个画法。 */
export function UpdateDot({ version, label }: { version?: string; label?: string }) {
  const text = label ?? t("有新版本 {version}", { version: version ?? "" });
  return <span className="update-dot" title={text} role="img" aria-label={text} />;
}

export function PageHead({ title, desc, actions }: { title: string; desc?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="setintro">
      <div className="setintro-row">
        <div className="h">{title}</div>
        {actions}
      </div>
      {desc ? <div className="d">{desc}</div> : null}
    </div>
  );
}

/** 几选一：分段控件（一条底槽里几段，选中的那段抬起来）。 */
export function Seg<K extends string>({
  items,
  value,
  onChange,
  disabled,
  ariaLabel,
  ariaLabelledBy,
}: {
  items: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={ariaLabel} aria-labelledby={ariaLabelledBy} style={{ "--seg-count": items.length, "--seg-index": Math.max(0, items.findIndex((item) => item.key === value)) } as CSSProperties}>
      {items.map((item) => (
        <button
          type="button"
          key={item.key}
          role="radio"
          aria-checked={value === item.key}
          className={value === item.key ? "on" : undefined}
          onClick={() => onChange(item.key)}
          disabled={disabled}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/**
 * 配色：一排色卡，每张画两颗色点（浅色、深色各自的强调色）+ 名字。
 * 当前深浅模式下对应的那颗画得大一点，选中的那张描边，点一下立刻换（只改本机浏览器）。
 */
export function PalettePicker({
  items,
  value,
  dark,
  onChange,
  disabled,
  ariaLabel,
  ariaLabelledBy,
}: {
  items: { key: Palette; label: string }[];
  value: Palette;
  dark: boolean;
  onChange: (key: Palette) => void;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
}) {
  return (
    <div className="palettes" role="radiogroup" aria-label={ariaLabel} aria-labelledby={ariaLabelledBy}>
      {items.map((item) => {
        const swatch = PALETTE_SWATCHES.find((entry) => entry.id === item.key);
        const on = item.key === value;
        return (
          <button
            type="button"
            key={item.key}
            role="radio"
            aria-checked={on}
            className={on ? "palette on" : "palette"}
            onClick={() => onChange(item.key)}
            disabled={disabled}
          >
            <span className="palette-dots">
              <i className={dark ? undefined : "lead"} style={{ background: swatch?.light }} />
              <i className={dark ? "lead" : undefined} style={{ background: swatch?.dark }} />
            </span>
            <span className="palette-name">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 键值卡片里的外链行：整行可点，右端带外链箭头。 */
export function LinkRow({ icon, label, value, href }: { icon?: IconName; label: string; value: string; href: string }) {
  return (
    <a className="kvrow linkrow" href={href} target="_blank" rel="noreferrer">
      <span className="k kicon">
        {icon ? <Icon name={icon} size={14} /> : null}
        {label}
      </span>
      <span className="v">
        <span className="link">{value}</span>
        <Icon name="out" size={13} />
      </span>
    </a>
  );
}

/** 分栏里子页顶上的返回：桌面显示，手机由标题栏的返回按钮负责（.setpage.narrow 里隐藏）。 */
export function SubBack({ label }: { label?: string }) {
  const title = label ?? t("模型");
  return (
    <button className="subback" onClick={closeSub}>
      <Icon name="left" size={15} />
      {title}
    </button>
  );
}

/** 一组设置：组内 8px，组与组 24px。 */
export function Group({ children }: { children: ReactNode }) {
  return <div className="group">{children}</div>;
}

/** 保存行：lead 放在最左边（测试连接这类），成功/失败提示和保存按钮同一行。 */
export function SaveRow({
  saved,
  error,
  children,
  lead,
}: {
  saved: boolean;
  error: string | null;
  children: ReactNode;
  lead?: ReactNode;
}) {
  return (
    <div className="sfoot">
      {lead}
      {saved && !error ? <span className="okline">{t("已保存")}</span> : null}
      {error ? <span className="badline">{error}</span> : null}
      <span className="sp" />
      {children}
    </div>
  );
}

/** 整页左栏的头：左上角返回 Hob + 页名。设置、知识库、插件、收藏共用。 */
/** 整页左栏的页头。onBack 不给就没有返回键：那一页本身是竖栏上的一个去处（比如应用）。 */
export function SetNavHead({ title, onBack }: { title: string; onBack?: () => void }) {
  return <div className="setnav-head">
    {onBack ? (
      <button type="button" className="hob-icon-btn" title={t("返回 Hob")} aria-label={t("返回 Hob")} onClick={onBack}>
        <Icon name="left" size={17} />
      </button>
    ) : null}
    <span className="setnav-title">{title}</span>
  </div>;
}

export const copyCommand = (value: string): void => void copyText(value).then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));

/** 要用户拿到自己的终端里运行的一条命令，带复制 */
export function Command({ value, disabled }: { value: string; disabled?: boolean }) {
  return (
    <div className="wh-code-block">
      <div className="wh-code-head"><span>{t("终端命令")}</span><button type="button" className="hob-icon-btn" title={t("复制")} aria-label={t("复制")} disabled={disabled} onClick={() => copyCommand(value)}><Icon name="copy" size={14} /></button></div>
      <pre className="wh-code-pre">{value}</pre>
    </div>
  );
}
