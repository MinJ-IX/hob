// 对话流中的系统安全卡：市场应用安装确认卡（AppInstallCard）与应用敏感环境变量安全填写卡（AppEnvCard）。
// 沿用 simple-intelligent-ui 的 .hob-card.hc 外壳、表单字段（.hc-field / .hc-input-wrap）、折叠区（.hc-collapse）与 50/50 底栏（.hc-actions）。
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { t, tIn } from "../../../shared/i18n.ts";
import type {
  AppConfigFieldView,
  AppEnvCardSpec,
  AppInstallCardSpec,
  CardActionRequest,
  CardRecord,
} from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { Icon } from "../icons.tsx";
import { answerCard, openApp, useAppSelect } from "../store.ts";
import {
  isConfigValueEmpty,
  normalizeFieldValue,
  validateConfigFieldDraft,
} from "./AppEnvFields.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { FileField } from "./PluginDetail.tsx";
import { Select } from "./Select.tsx";

export interface AppActionCardProps {
  record: CardRecord;
  fresh: boolean;
  itemId?: string;
  onSubmit?: (request: CardActionRequest) => Promise<void> | void;
  bare?: boolean;
  readOnly?: boolean;
  className?: string;
}

export function submitFailureText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return error.message || t("卡片已提交，此次操作未提交");
    if (error.status === 0) return t("网络断了，请稍后重试");
    return error.message || t("提交失败，请稍后重试");
  }
  return error instanceof Error ? error.message : t("提交失败，请稍后重试");
}

export function wrapCard(
  body: ReactNode,
  opts: { bare: boolean; fresh: boolean; itemId?: string },
) {
  if (opts.bare) return body;
  return (
    <div className={`hov${opts.fresh ? " enter" : ""}`} data-item-id={opts.itemId}>
      {body}
    </div>
  );
}

function focusFirstInvalidField(
  container: HTMLElement | null,
  keys: string[],
  errors: Record<string, string>,
) {
  if (!container) return;
  const firstKey = keys.find((key) => Boolean(errors[key]));
  if (!firstKey) return;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(firstKey) : firstKey.replace(/"/g, '\\"');
  const fieldEl = container.querySelector<HTMLElement>(`[data-env-key="${escaped}"]`);
  if (!fieldEl) return;
  const target = fieldEl.querySelector<HTMLElement>(
    'input:not([type="hidden"]):not(:disabled), .hc-select-button:not(:disabled), .hc-options button:not(:disabled), .plugin-file button:not(:disabled), textarea:not(:disabled), select:not(:disabled), button:not(.aac-clear-btn):not(:disabled)',
  );
  if (!target) return;
  target.focus({ preventScroll: true });
  const scroller = fieldEl.closest<HTMLElement>(".msgs, .mmsgs");
  if (scroller) {
    const chead = scroller.parentElement?.querySelector<HTMLElement>(".chead");
    const scrollerRect = scroller.getBoundingClientRect();
    const headerBottom = chead ? chead.getBoundingClientRect().bottom : scrollerRect.top;
    const topSafe = Math.max(scrollerRect.top, headerBottom) + 16;
    const bottomSafe = scrollerRect.bottom - 24;
    const fieldRect = fieldEl.getBoundingClientRect();
    if (fieldRect.top < topSafe) scroller.scrollTop -= topSafe - fieldRect.top;
    else if (fieldRect.bottom > bottomSafe) scroller.scrollTop += fieldRect.bottom - bottomSafe;
  } else {
    fieldEl.scrollIntoView?.({ block: "nearest" });
  }
}

interface CardConfigFieldProps {
  idPrefix: string;
  envKey: string;
  field: AppConfigFieldView;
  value: unknown;
  mode: "install" | "edit";
  configured?: boolean;
  clearing?: boolean;
  onToggleClear?: () => void;
  clearActionLabel?: { clear: string; undo: string; pending: string };
  error?: string;
  /** 说明显示在框下面 */
  hinted?: boolean;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}

/** 最后点进去的是哪一项，说明显示在它下面。离开输入框不收：一收，下面的按钮就往上跑，正要点的那一下会点空。 */
function useHintedField() {
  const [key, setKey] = useState<string>();
  const hint = (event: SyntheticEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    // 按钮按下去就算聚焦，也是等点完了再换
    if (event.type === "focus" && target.closest("button")) return;
    setKey((cur) => target.closest<HTMLElement>("[data-env-key]")?.dataset.envKey ?? cur);
  };
  return [key, { onFocus: hint, onClick: hint }] as const;
}

/** 对话卡片内的统一配置字段：只有名字和输入框。没填时说明写在框里，点进去移到框下面，填的时候也看得全；变量名在卡片的「详情」里。 */
function CardConfigField({
  idPrefix,
  envKey,
  field,
  value,
  mode,
  configured = false,
  clearing = false,
  onToggleClear,
  clearActionLabel,
  error,
  hinted = false,
  disabled = false,
  onChange,
}: CardConfigFieldProps) {
  const title = field.title?.trim() || envKey;
  const inputId = `${idPrefix}-${envKey}`;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const clearText = clearActionLabel?.clear ?? t("清空");
  const undoText = clearActionLabel?.undo ?? t("取消清空");
  const pendingText = clearActionLabel?.pending ?? t("保存后清空");

  const trailingAction =
    field.sensitive && mode === "edit" && configured && onToggleClear ? (
      <span className="aac-label-action">
        {clearing ? <span className="aac-clearing-tag">{pendingText}</span> : null}
        <button
          type="button"
          className="aac-clear-btn"
          disabled={disabled}
          onClick={onToggleClear}
        >
          {clearing ? undoText : clearText}
        </button>
      </span>
    ) : null;

  const notes = (
    <>
      {field.description ? <div id={hintId} className={`aac-hint${hinted ? " open" : ""}`}>{field.description}</div> : null}
      {error ? (
        <div id={errorId} className="hc-error" role="alert">
          <Icon name="alert" size={14} />
          <span>{error}</span>
        </div>
      ) : null}
    </>
  );

  const describedBy = [field.description && hintId, error && errorId].filter(Boolean).join(" ") || undefined;
  const isRequired = Boolean(field.required) || undefined;
  const isInvalid = error ? true : undefined;

  if (field.type === "boolean" && !field.multiple) {
    const checked = typeof value === "boolean" ? value : Boolean(field.default);
    return (
      <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        <label className="hc-checker" htmlFor={inputId}>
          <span>
            {title}
            {field.required ? <b aria-hidden="true">*</b> : null}
          </span>
          <input
            id={inputId}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            required={isRequired}
            aria-required={isRequired}
            aria-invalid={isInvalid}
            aria-describedby={describedBy}
            onChange={(e) => onChange(e.target.checked)}
          />
        </label>
        {notes}
      </div>
    );
  }

  const labelRow = (
    <div className="hc-label">
      <label htmlFor={inputId}>
        {title}
        {field.required ? <b aria-hidden="true">*</b> : null}
      </label>
      {trailingAction}
    </div>
  );

  if (Array.isArray(field.options) && field.multiple) {
    const selected = Array.isArray(value) ? value : [];
    const toggle = (opt: string | number | boolean) => {
      const exists = selected.includes(opt);
      onChange(exists ? selected.filter((item) => item !== opt) : [...selected, opt]);
    };
    return (
      <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        <div className="hc-label">
          <span>
            {title}
            {field.required ? <b aria-hidden="true">*</b> : null}
          </span>
        </div>
        <div
          className="hc-options"
          role="group"
          aria-label={title}
          aria-required={isRequired}
          aria-invalid={isInvalid}
          aria-describedby={describedBy}
        >
          {field.options.map((opt) => {
            const on = selected.includes(opt);
            return (
              <button
                key={String(opt)}
                type="button"
                className={`hob-chip${on ? " on" : ""}`}
                aria-pressed={on}
                disabled={disabled}
                onClick={() => toggle(opt)}
              >
                {String(opt)}
              </button>
            );
          })}
        </div>
        {notes}
      </div>
    );
  }

  if (Array.isArray(field.options)) {
    const strVal = value === undefined || value === null ? "" : String(value);
    const options = field.options.map((opt) => ({ value: String(opt), label: String(opt) }));
    return (
      <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        <div className="hc-label">
          <label htmlFor={inputId}>
            {title}
            {field.required ? <b aria-hidden="true">*</b> : null}
          </label>
        </div>
        <Select
          id={inputId}
          className="hc-select-button"
          aria-label={title}
          aria-required={isRequired}
          aria-invalid={isInvalid}
          aria-describedby={describedBy}
          value={strVal}
          displayLabel={strVal || t("请选择")}
          disabled={disabled}
          onChange={(next) => {
            const matched = field.options!.find((opt) => String(opt) === next);
            onChange(matched !== undefined ? matched : next);
          }}
          options={options}
        />
        {notes}
      </div>
    );
  }

  if (field.type === "file") {
    return (
      <div className={`hc-field aac-file-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        <div className="hc-label">
          <label htmlFor={inputId}>
            {title}
            {field.required ? <b aria-hidden="true">*</b> : null}
          </label>
          {trailingAction}
        </div>
        <FileField
          id={inputId}
          configured={Boolean(configured && !clearing)}
          disabled={disabled}
          aria-required={isRequired}
          aria-invalid={isInvalid}
          aria-describedby={describedBy}
          onChange={(text) => onChange(text)}
        />
        {notes}
      </div>
    );
  }

  if (field.multiple) {
    const textVal = Array.isArray(value) ? value.map(String).join(", ") : value === undefined || value === null ? "" : String(value);
    return (
      <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        {labelRow}
        <input
          id={inputId}
          className="hc-input"
          type="text"
          disabled={disabled}
          required={isRequired}
          aria-required={isRequired}
          aria-invalid={isInvalid}
          aria-describedby={describedBy}
          value={textVal}
          placeholder={t("多项用逗号分隔")}
          onChange={(e) => onChange(e.target.value)}
        />
        {notes}
      </div>
    );
  }

  const displayVal = value === undefined || value === null ? "" : String(value);

  if (field.sensitive) {
    const secretPlaceholder =
      mode === "edit" && configured
        ? clearing
          ? pendingText
          : t("已设置，留空不改")
        : field.description || t("加密保存在本机");
    return (
      <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
        {labelRow}
        <div className="hc-input-wrap aac-secret-wrap">
          <Icon name="lock" size={14} className="aac-secret-ic" />
          <input
            id={inputId}
            className="hc-input"
            type="password"
            autoComplete="new-password"
            disabled={disabled}
            required={isRequired && !(mode === "edit" && configured && !clearing)}
            aria-required={isRequired && !(mode === "edit" && configured && !clearing) ? true : undefined}
            aria-invalid={isInvalid}
            aria-describedby={describedBy}
            value={displayVal}
            placeholder={secretPlaceholder}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
        {notes}
      </div>
    );
  }

  const inputType = field.type === "number" ? "number" : "text";
  const placeholder = field.description ? field.description :
    field.type === "directory"
      ? (field.default !== undefined ? String(field.default) : t("填写目录路径"))
      : field.default !== undefined
        ? String(field.default)
        : field.required
          ? t("请输入")
          : t("选填");

  return (
    <div className={`hc-field${error ? " has-error" : ""}`} data-env-key={envKey}>
      {labelRow}
      <input
        id={inputId}
        className="hc-input"
        type={inputType}
        autoComplete="off"
        disabled={disabled}
        required={isRequired}
        aria-required={isRequired}
        aria-invalid={isInvalid}
        aria-describedby={describedBy}
        min={field.type === "number" && typeof field.min === "number" ? field.min : undefined}
        max={field.type === "number" && typeof field.max === "number" ? field.max : undefined}
        step={field.type === "number" ? "any" : undefined}
        value={displayVal}
        placeholder={placeholder}
        onChange={(e) => {
          const raw = e.target.value;
          if (field.type === "number") {
            onChange(raw === "" ? "" : Number.isFinite(Number(raw)) ? Number(raw) : raw);
          } else {
            onChange(raw);
          }
        }}
      />
      {notes}
    </div>
  );
}

/** 不影响填写的都收在这里：为什么要、从哪来、会运行什么、每个变量是什么。 */
function Details({ fields, children }: { fields: readonly { key: string; field: AppConfigFieldView; note?: string }[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure className="hc-collapse aac-details" label={t("详情")} open={open} onToggle={() => setOpen((v) => !v)}>
      <div className="hc-collapse-body aac-detail-list">
        {children}
        {fields.map(({ key, field, note }) => (
          <DetailRow key={key} label={field.title?.trim() || key}>
            <code className="aac-detail-keys">{key}</code>
            {[field.description, field.sensitive ? t("敏感项仅保存在本机，助手无法查看") : "", note].filter(Boolean).map((line) => <span className="aac-detail-sub" key={line}>{line}</span>)}
          </DetailRow>
        ))}
      </div>
    </Disclosure>
  );
}
function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="aac-detail-row"><span className="aac-detail-k">{label}</span><span className="aac-detail-v">{children}</span></div>;
}

// ============================================================================
// 卡片一：市场应用安装确认卡（AppInstallCard）
// ============================================================================

export function AppInstallCard({
  record,
  fresh,
  itemId,
  onSubmit,
  bare = false,
  readOnly = false,
  className = "",
}: AppActionCardProps) {
  const spec: AppInstallCardSpec = record.appInstall!;
  const assistant = useAppSelect((s) => s.assistants.find((a) => a.id === spec.assistantId));
  const installedLive = useAppSelect((s) =>
    spec.installedAppId ? s.apps.find((a) => a.id === spec.installedAppId) : undefined,
  );

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      if (field.sensitive) continue;
      if (spec.prefill && Object.hasOwn(spec.prefill, key)) init[key] = spec.prefill[key];
      else if (field.default !== undefined) init[key] = field.default;
    }
    return init;
  });
  const [startAfter, setStartAfter] = useState<boolean>(spec.defaultStart);
  const [showValidation, setShowValidation] = useState(false);
  const [focusErrorTick, setFocusErrorTick] = useState(0);
  const [hintedKey, hintEvents] = useHintedField();
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"install" | "cancel" | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // 切卡或新卡片 id 时重置本地草稿
  useEffect(() => {
    const init: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      if (field.sensitive) continue;
      if (spec.prefill && Object.hasOwn(spec.prefill, key)) init[key] = spec.prefill[key];
      else if (field.default !== undefined) init[key] = field.default;
    }
    setValues(init);
    setStartAfter(spec.defaultStart);
    setShowValidation(false);
    setLocalError(null);
    setSubmitting(null);
  }, [record.id]);

  const isDone = record.status !== "open";
  const isDisabledCard = isDone && (spec.outcome === "cancelled" || spec.outcome === "expired");
  const busy = Boolean(record.processing || submitting);
  const serverErrors = record.feedback?.errors ?? {};
  const serverToast = record.feedback?.toast?.content;
  const unavailableText = record.feedback?.unavailable || (spec.outcome === "expired" ? spec.resultSummary : undefined);

  const localFieldErrors: Record<string, string> = {};
  if (!isDone) {
    for (const { key, field } of spec.fields) {
      const err = validateConfigFieldDraft(field, values[key]);
      if (err) localFieldErrors[key] = err;
    }
  }

  const dispatchAction = async (kind: "install" | "cancel", request: CardActionRequest) => {
    if (busy || isDone || readOnly) return;
    setSubmitting(kind);
    setLocalError(null);
    try {
      if (onSubmit) {
        await onSubmit(request);
      } else {
        const res = await answerCard(record.id, request);
        if (!res.ok) setLocalError(submitFailureText(res.error));
      }
    } catch (error) {
      setLocalError(submitFailureText(error));
    } finally {
      setSubmitting(null);
    }
  };

  const handleInstall = () => {
    if (busy || isDone || readOnly) return;
    setShowValidation(true);
    if (Object.keys(localFieldErrors).length > 0) {
      setLocalError(t("请先补齐或修正标红的配置项"));
      setFocusErrorTick((n) => n + 1);
      return;
    }
    const config: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      const normalized = normalizeFieldValue(field, values[key]);
      if (normalized !== undefined) config[key] = normalized;
    }
    void dispatchAction("install", {
      action: { kind: "install", text: t("安装") },
      button_text: t("安装"),
      form_value: { config, start: startAfter },
    });
  };

  const handleCancel = () => {
    void dispatchAction("cancel", {
      action: { kind: "cancel", text: t("取消") },
      button_text: t("取消"),
    });
  };

  const mergedClassName = [
    "b",
    "q",
    "hob-card",
    "hc",
    "app-action-card",
    isDone ? "aac-done" : "",
    isDisabledCard ? "hc-disabled" : "",
    bare && fresh ? "enter" : "",
    className,
  ].filter(Boolean).join(" ");

  useEffect(() => {
    if (!focusErrorTick || isDone) return;
    const raf = requestAnimationFrame(() => {
      focusFirstInvalidField(
        cardRef.current,
        spec.fields.map((f) => f.key),
        localFieldErrors,
      );
    });
    return () => cancelAnimationFrame(raf);
  }, [focusErrorTick]);

  const cardBody = isDone ? (
    <div className={mergedClassName} data-app-card="install" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      {spec.outcome === "installed" ? (
        <div className="aac-compact">
          <span className="aac-compact-main ok">
            <Icon name="check" size={15} />
            <span>
              {spec.startedAfterInstall === false
                ? t("已安装 {name} v{version}（未启动）", { name: spec.appName, version: spec.version })
                : t("已安装 {name} v{version}", { name: spec.appName, version: spec.version })}
            </span>
          </span>
          {spec.installedAppId ? (
            <button
              type="button"
              className="aac-link"
              onClick={() => openApp(spec.installedAppId!, true)}
            >
              {tIn("应用", "打开")}
            </button>
          ) : null}
        </div>
      ) : spec.outcome === "failed" ? (
        <div className="aac-compact">
          <span className="aac-compact-main bad">
            <Icon name="alert" size={15} />
            <span>{t("{name}：{reason}", { name: spec.appName, reason: spec.resultSummary || t("安装未完成") })}</span>
          </span>
          {spec.installedAppId && installedLive ? (
            <button
              type="button"
              className="aac-link"
              onClick={() => openApp(spec.installedAppId!, true)}
            >
              {tIn("应用", "打开")}
            </button>
          ) : null}
        </div>
      ) : spec.outcome === "cancelled" ? (
        <div className="aac-compact">
          <span className="aac-compact-main muted">
            <span>{t("已取消安装 {name} v{version}", { name: spec.appName, version: spec.version })}</span>
          </span>
        </div>
      ) : (
        <div className="aac-compact" role="status">
          <span className="aac-compact-main muted">
            <Icon name="alert" size={14} />
            <span>{t("{name} · {reason}", { name: spec.appName, reason: unavailableText || t("本次安装确认已失效，请重新发起。") })}</span>
          </span>
        </div>
      )}
    </div>
  ) : (
    <div ref={cardRef} className={mergedClassName} data-app-card="install" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      <div className="hc-head">
        <div className="qt">
          {spec.appName}
          <span className="aac-ver">v{spec.version}</span>
        </div>
        <span className={`hc-badge ${spec.official ? "hc-badge-neutral" : "hc-badge-warning"}`}>
          {spec.official ? t("官方") : t("第三方")}
        </span>
      </div>

      <div className="hc-elements">
        {spec.fields.length > 0 ? (
          <div className="hc-form" {...hintEvents}>
            {spec.fields.map(({ key, field }) => (
              <CardConfigField
                key={key}
                hinted={hintedKey === key}
                idPrefix={record.id}
                envKey={key}
                field={field}
                value={values[key] ?? (field.sensitive ? "" : field.default ?? "")}
                mode="install"
                disabled={busy || readOnly}
                error={(showValidation ? localFieldErrors[key] : undefined) ?? serverErrors[key]}
                onChange={(next) => {
                  setValues((prev) => ({ ...prev, [key]: next }));
                  setLocalError(null);
                }}
              />
            ))}
          </div>
        ) : null}

        <label className="aac-check-inline">
          <input type="checkbox" checked={startAfter} disabled={busy || readOnly} onChange={(e) => setStartAfter(e.target.checked)} />
          <span>{t("安装后启动")}</span>
        </label>

        <Details fields={spec.fields}>
          {spec.description || spec.reason ? (
            <DetailRow label={t("用途")}>
              {spec.description ? <span>{spec.description}</span> : null}
              {spec.reason && spec.reason !== spec.description ? <span>{spec.reason}</span> : null}
            </DetailRow>
          ) : null}
          <DetailRow label={t("来源")}>
            <span>{spec.official ? t("官方仓库") : spec.sourceName}</span>
            {spec.sourceSubtitle || spec.sourceUrl ? <span className="aac-detail-sub">{spec.sourceSubtitle || spec.sourceUrl}</span> : null}
          </DetailRow>
          <DetailRow label={t("安装到")}>{assistant?.name ?? spec.assistantName}</DetailRow>
          {spec.setup ? <DetailRow label={t("准备命令")}><code className="aac-cmd">{spec.setup}</code></DetailRow> : null}
          <DetailRow label={t("启动命令")}>{spec.run ? <code className="aac-cmd">{spec.run}</code> : t("静态网页")}</DetailRow>
        </Details>

        {(localError || serverToast) ? (
          <div className="hc-error" role="alert">
            <Icon name="alert" size={14} />
            <span>{localError ?? serverToast}</span>
          </div>
        ) : null}

        {spec.official ? null : <p className="aac-risk">{t("应用以 Hob 的权限运行，可读写 Hob 有权访问的文件。")}</p>}

        <div className="hc-actions">
          <button
            type="button"
            className="hob-btn"
            disabled={busy || readOnly}
            onClick={handleCancel}
          >
            {t("取消")}
          </button>
          <button
            type="button"
            className="hob-btn hob-btn-primary"
            disabled={busy || readOnly}
            onClick={handleInstall}
          >
            {busy && submitting !== "cancel" ? <Icon name="spin" size={14} className="spin" /> : null}
            {busy && submitting !== "cancel" ? t("正在安装…") : t("安装")}
          </button>
        </div>
      </div>
    </div>
  );

  return wrapCard(cardBody, { bare, fresh, itemId });
}

// ============================================================================
// 卡片二：应用敏感环境变量安全填写卡（AppEnvCard）
// ============================================================================

export function AppEnvCard({
  record,
  fresh,
  itemId,
  onSubmit,
  bare = false,
  readOnly = false,
  className = "",
}: AppActionCardProps) {
  const spec: AppEnvCardSpec = record.appEnv!;
  const liveApp = useAppSelect((s) => s.apps.find((a) => a.id === spec.appId));

  const liveRunning = liveApp ? liveApp.status === "running" : spec.wasRunning;
  const liveStatus = liveApp?.status ?? (spec.wasRunning ? "running" : "stopped");

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (!item.field.sensitive) {
        if (item.currentValue !== undefined) init[item.key] = item.currentValue;
        else if (item.field.default !== undefined) init[item.key] = item.field.default;
      }
    }
    return init;
  });
  const [cleared, setCleared] = useState<Set<string>>(() => new Set());
  const [startAfterSave, setStartAfterSave] = useState<boolean>(spec.defaultStartAfterSave);
  const [showValidation, setShowValidation] = useState(false);
  const [focusErrorTick, setFocusErrorTick] = useState(0);
  const [hintedKey, hintEvents] = useHintedField();
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"save" | "cancel" | null>(null);
  const envCardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const init: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (!item.field.sensitive) {
        if (item.currentValue !== undefined) init[item.key] = item.currentValue;
        else if (item.field.default !== undefined) init[item.key] = item.field.default;
      }
    }
    setValues(init);
    setCleared(new Set());
    setStartAfterSave(spec.defaultStartAfterSave);
    setShowValidation(false);
    setLocalError(null);
    setSubmitting(null);
  }, [record.id]);

  const isDone = record.status !== "open";
  const isDisabledCard = isDone && (spec.outcome === "cancelled" || spec.outcome === "expired");
  const busy = Boolean(record.processing || submitting);
  const serverErrors = record.feedback?.errors ?? {};
  const serverToast = record.feedback?.toast?.content;
  const unavailableText = record.feedback?.unavailable || (spec.outcome === "expired" ? spec.resultSummary : undefined);

  const localFieldErrors: Record<string, string> = {};
  if (!isDone) {
    for (const item of spec.fields) {
      const isCleared = cleared.has(item.key);
      if (isCleared) {
        if (item.kind === "declared" && item.field.required && (liveRunning || startAfterSave)) {
          localFieldErrors[item.key] = t("此项为必填");
        }
        continue;
      }
      const err = validateConfigFieldDraft(item.field, values[item.key], {
        configured: item.configured,
        clearing: false,
      });
      if (err) localFieldErrors[item.key] = err;
    }
  }

  const dispatchAction = async (kind: "save" | "cancel", request: CardActionRequest) => {
    if (busy || isDone || readOnly) return;
    setSubmitting(kind);
    setLocalError(null);
    try {
      if (onSubmit) {
        await onSubmit(request);
      } else {
        const res = await answerCard(record.id, request);
        if (!res.ok) setLocalError(submitFailureText(res.error));
      }
    } catch (error) {
      setLocalError(submitFailureText(error));
    } finally {
      setSubmitting(null);
    }
  };

  const primaryLabel = liveRunning
    ? (busy && submitting !== "cancel" ? t("正在保存并重启…") : t("保存并重启"))
    : startAfterSave
      ? (busy && submitting !== "cancel" ? t("正在保存并启动…") : t("保存并启动"))
      : (busy && submitting !== "cancel" ? t("正在保存…") : t("保存"));

  const handleSave = () => {
    if (busy || isDone || readOnly) return;
    setShowValidation(true);
    if (Object.keys(localFieldErrors).length > 0) {
      setLocalError(t("请先补齐或修正标红的配置项"));
      setFocusErrorTick((n) => n + 1);
      return;
    }
    const submitValues: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (cleared.has(item.key)) continue;
      if (item.field.sensitive) {
        const raw = values[item.key];
        if (!isConfigValueEmpty(raw)) {
          const normalized = normalizeFieldValue(item.field, raw);
          if (normalized !== undefined) submitValues[item.key] = normalized;
        }
      } else {
        const normalized = normalizeFieldValue(item.field, values[item.key]);
        if (normalized !== undefined) submitValues[item.key] = normalized;
      }
    }
    const btnText = liveRunning ? t("保存并重启") : startAfterSave ? t("保存并启动") : t("保存");
    void dispatchAction("save", {
      action: { kind: "save", text: btnText },
      button_text: btnText,
      form_value: {
        values: submitValues,
        ...(cleared.size ? { cleared: [...cleared] } : {}),
        ...(!liveRunning ? { startAfterSave } : {}),
      },
    });
  };

  const handleCancel = () => {
    void dispatchAction("cancel", {
      action: { kind: "cancel", text: t("取消") },
      button_text: t("取消"),
    });
  };

  const statusText = liveStatus === "running"
    ? t("运行中")
    : liveStatus === "failed"
      ? t("出错")
      : t("已停止");

  const changedCount = (spec.frozenFields ?? []).filter(
    (item) => item.state === "saved" || item.state === "cleared",
  ).length;

  const savedSummaryText = (() => {
    if (spec.restartError) {
      return changedCount > 0
        ? t("已保存 {name}（改了 {n} 项），但重启未成功", { name: spec.appName, n: changedCount })
        : t("{name}：{reason}", { name: spec.appName, reason: spec.resultSummary || t("配置已保存，但重启未成功") });
    }
    if (spec.restarted) {
      return changedCount > 0
        ? t("已保存并重启 {name} · 改了 {n} 项", { name: spec.appName, n: changedCount })
        : t("已保存并重启 {name}", { name: spec.appName });
    }
    if (spec.started) {
      return changedCount > 0
        ? t("已保存并启动 {name} · 改了 {n} 项", { name: spec.appName, n: changedCount })
        : t("已保存并启动 {name}", { name: spec.appName });
    }
    return changedCount > 0
      ? t("已保存 {name} · 改了 {n} 项", { name: spec.appName, n: changedCount })
      : t("已保存 {name}", { name: spec.appName });
  })();

  const mergedClassName = [
    "b",
    "q",
    "hob-card",
    "hc",
    "app-action-card",
    isDone ? "aac-done" : "",
    isDisabledCard ? "hc-disabled" : "",
    bare && fresh ? "enter" : "",
    className,
  ].filter(Boolean).join(" ");

  useEffect(() => {
    if (!focusErrorTick || isDone) return;
    const raf = requestAnimationFrame(() => {
      focusFirstInvalidField(
        envCardRef.current,
        spec.fields.map((f) => f.key),
        localFieldErrors,
      );
    });
    return () => cancelAnimationFrame(raf);
  }, [focusErrorTick]);

  const cardBody = isDone ? (
    <div className={mergedClassName} data-app-card="env" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      {spec.outcome === "saved" ? (
        <>
          <div className="aac-compact">
            <span className={`aac-compact-main ${spec.restartError ? "warn" : "ok"}`}>
              <Icon name={spec.restartError ? "alert" : "check"} size={15} />
              <span>{savedSummaryText}</span>
            </span>
            {liveApp ? (
              <button
                type="button"
                className="aac-link"
                onClick={() => openApp(liveApp.id, true)}
              >
                {tIn("应用", "打开")}
              </button>
            ) : null}
          </div>
          {spec.restartError ? (
            <div className="aac-compact-sub" role="alert">{spec.restartError}</div>
          ) : null}
        </>
      ) : spec.outcome === "cancelled" ? (
        <div className="aac-compact">
          <span className="aac-compact-main muted">
            <span>{t("已取消配置 {name}", { name: spec.appName })}</span>
          </span>
        </div>
      ) : (
        <div className="aac-compact" role="status">
          <span className="aac-compact-main muted">
            <Icon name="alert" size={14} />
            <span>{t("{name} · {reason}", { name: spec.appName, reason: unavailableText || t("本次配置已失效，请重新发起。") })}</span>
          </span>
        </div>
      )}
    </div>
  ) : (
    <div ref={envCardRef} className={mergedClassName} data-app-card="env" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      <div className="hc-head">
        <div className="qt">{t("{name} · 环境变量", { name: spec.appName })}</div>
        <span className={`app-status aac-head-status ${liveStatus}`}>
          <i aria-hidden="true" />
          {statusText}
        </span>
      </div>

      <div className="hc-elements">
        <div className="hc-form" {...hintEvents}>
          {spec.fields.map((item) => {
            const isCleared = cleared.has(item.key);
            const isCustom = item.kind === "custom";
            return (
              <CardConfigField
                key={item.key}
                hinted={hintedKey === item.key}
                idPrefix={record.id}
                envKey={item.key}
                field={item.field}
                value={values[item.key] ?? (item.field.sensitive ? "" : item.currentValue ?? item.field.default ?? "")}
                configured={item.configured}
                clearing={isCleared}
                onToggleClear={
                  item.field.sensitive && item.configured
                    ? () => {
                        setCleared((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.key)) next.delete(item.key);
                          else {
                            next.add(item.key);
                            setValues((cur) => ({ ...cur, [item.key]: "" }));
                          }
                          return next;
                        });
                        setLocalError(null);
                      }
                    : undefined
                }
                clearActionLabel={
                  isCustom
                    ? { clear: t("删除"), undo: t("取消删除"), pending: t("保存后删除") }
                    : undefined
                }
                mode="edit"
                disabled={busy || readOnly}
                error={(showValidation ? localFieldErrors[item.key] : undefined) ?? serverErrors[item.key]}
                onChange={(next) => {
                  setValues((prev) => ({ ...prev, [item.key]: next }));
                  if (isCleared && !isConfigValueEmpty(next)) {
                    setCleared((prev) => {
                      const copy = new Set(prev);
                      copy.delete(item.key);
                      return copy;
                    });
                  }
                  setLocalError(null);
                }}
              />
            );
          })}
        </div>

        {!liveRunning ? (
          <label className="aac-check-inline">
            <input type="checkbox" checked={startAfterSave} disabled={busy || readOnly} onChange={(e) => setStartAfterSave(e.target.checked)} />
            <span>{t("保存后启动")}</span>
          </label>
        ) : null}

        <Details fields={spec.fields.map((item) => ({ key: item.key, field: item.field, ...(item.upgradingFromPlain ? { note: t("保存后将转为加密保存并替换原明文值") } : {}) }))}>
          {spec.reason ? <DetailRow label={t("用途")}>{spec.reason}</DetailRow> : null}
        </Details>

        {(localError || serverToast) ? (
          <div className="hc-error" role="alert">
            <Icon name="alert" size={14} />
            <span>{localError ?? serverToast}</span>
          </div>
        ) : null}

        <div className="hc-actions">
          <button
            type="button"
            className="hob-btn"
            disabled={busy || readOnly}
            onClick={handleCancel}
          >
            {t("取消")}
          </button>
          <button
            type="button"
            className="hob-btn hob-btn-primary"
            disabled={busy || readOnly}
            onClick={handleSave}
          >
            {busy && submitting !== "cancel" ? <Icon name="spin" size={14} className="spin" /> : null}
            {primaryLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return wrapCard(cardBody, { bare, fresh, itemId });
}
