// 应用环境变量共用组件：声明配置表单项（市场安装 / 应用运行页 / 更新弹窗共用）与应用运行页右侧「环境变量」面板。
import { useEffect, useMemo, useRef, useState } from "react";
import { MAX_ENV_VALUE_BYTES, isForbiddenAppEnvKey, isValidAppEnvKey } from "../../../shared/app-env.ts";
import { t } from "../../../shared/i18n.ts";
import type {
  AppConfigFieldState,
  AppConfigFieldView,
  AppConfigUpdateRequest,
  AppConfigValue,
  AppConfigView,
  AppCustomEnvInput,
  AppSummary,
} from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { saveAppConfig, setNotice } from "../store.ts";
import { Disclosure } from "./Disclosure.tsx";
import { FileField } from "./PluginDetail.tsx";
import { Select } from "./Select.tsx";

export function isConfigValueEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** 必填项置前，保留同类项原始声明顺序。 */
export function sortConfigEntries<T extends AppConfigFieldView>(entries: [string, T][]): [string, T][] {
  const req = entries.filter(([, field]) => field.required);
  const opt = entries.filter(([, field]) => !field.required);
  return [...req, ...opt];
}

function byteLengthUtf8(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 将界面表单草稿值规整为接口可接收的 AppConfigValue；空值返回 undefined。 */
export function normalizeFieldValue(field: AppConfigFieldView, raw: unknown): AppConfigValue | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (field.type === "boolean" && !field.multiple) {
    return typeof raw === "boolean" ? raw : undefined;
  }
  if (field.multiple) {
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? raw.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    if (!list.length) return undefined;
    if (field.type === "number") {
      return list.map((item) => Number(item));
    }
    if (field.type === "boolean") {
      return list.map((item) => (typeof item === "boolean" ? item : item === "true"));
    }
    return list.map(String);
  }
  if (field.type === "number") {
    if (raw === "") return undefined;
    const num = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(num) ? num : undefined;
  }
  const str = String(raw);
  return str === "" ? undefined : str;
}

/** 校验单个声明配置项（用于安装前、更新弹窗与保存前前端校验）。 */
export function validateConfigFieldDraft(
  field: AppConfigFieldView,
  raw: unknown,
  opts?: { configured?: boolean; clearing?: boolean },
): string | undefined {
  const isKeptSecret = Boolean(field.sensitive && opts?.configured && !opts?.clearing && isConfigValueEmpty(raw));
  if (isKeptSecret) return undefined;

  const effective = !isConfigValueEmpty(raw) ? raw : (!field.sensitive ? field.default : undefined);
  if (isConfigValueEmpty(effective)) {
    return field.required ? t("此项为必填") : undefined;
  }

  if (field.type === "number" && !field.multiple) {
    const num = typeof effective === "number" ? effective : Number(effective);
    if (!Number.isFinite(num)) return t("请填写有效数字");
    if (field.min !== undefined && num < field.min) return t("不能小于 {min}", { min: field.min });
    if (field.max !== undefined && num > field.max) return t("不能大于 {max}", { max: field.max });
  }
  if (typeof effective === "string") {
    if (effective.includes("\0")) return t("不能包含空字符");
    if (byteLengthUtf8(effective) > MAX_ENV_VALUE_BYTES) return t("不能超过 64 KB");
  }
  return undefined;
}

export interface AppConfigFieldInputProps {
  envKey: string;
  field: AppConfigFieldView;
  value: unknown;
  configured?: boolean;
  clearing?: boolean;
  onToggleClear?: () => void;
  clearActionLabel?: { clear: string; undo: string; pending: string };
  extraNote?: string;
  error?: string;
  mode: "install" | "edit";
  disabled?: boolean;
  onChange: (next: unknown) => void;
}

export function AppConfigFieldInput({
  envKey,
  field,
  value,
  configured = false,
  clearing = false,
  onToggleClear,
  clearActionLabel,
  extraNote,
  error,
  mode,
  disabled = false,
  onChange,
}: AppConfigFieldInputProps) {
  const title = field.title?.trim() || envKey;
  const showSeparateKey = Boolean(field.title?.trim() && field.title.trim() !== envKey);
  const clearText = clearActionLabel?.clear ?? t("清空");
  const undoText = clearActionLabel?.undo ?? t("取消清空");
  const pendingText = clearActionLabel?.pending ?? t("保存后清空");

  const secretMeta = field.sensitive ? (
    <span className="app-env-field-meta">
      {mode === "edit" && configured ? (
        clearing ? (
          <>
            <span className="app-env-secret-tag clearing">{pendingText}</span>
            {onToggleClear ? (
              <button type="button" className="app-env-text-btn" disabled={disabled} onClick={onToggleClear}>
                {undoText}
              </button>
            ) : null}
          </>
        ) : (
          <>
            <span className="app-env-secret-tag">
              <Icon name="lock" size={12} />
              {t("已设置")}
            </span>
            {onToggleClear ? (
              <button type="button" className="app-env-text-btn" disabled={disabled} onClick={onToggleClear}>
                {clearText}
              </button>
            ) : null}
          </>
        )
      ) : (
        <span className="app-env-secret-tag">
          <Icon name="lock" size={12} />
          {t("加密保存")}
        </span>
      )}
    </span>
  ) : null;

  const labelHead = (
    <div className="app-env-field-head">
      <span className="app-env-field-title-wrap">
        <span className="app-env-field-title">
          {showSeparateKey ? title : <code className="app-env-code solo">{envKey}</code>}
          {field.required ? <span className="app-env-req" aria-hidden="true">*</span> : null}
        </span>
        {showSeparateKey ? <code className="app-env-code">{envKey}</code> : null}
      </span>
      {secretMeta}
    </div>
  );

  if (field.type === "boolean" && !field.multiple) {
    const checked = typeof value === "boolean" ? value : Boolean(field.default);
    return (
      <div className="app-env-field app-env-bool">
        <div className="app-env-bool-row">
          <div className="app-env-field-title-wrap">
            <span className="app-env-field-title">
              {showSeparateKey ? title : <code className="app-env-code solo">{envKey}</code>}
            </span>
            {showSeparateKey ? <code className="app-env-code">{envKey}</code> : null}
          </div>
          <button
            type="button"
            role="switch"
            aria-label={title}
            aria-checked={checked}
            disabled={disabled}
            className={`tog${checked ? "" : " off"}`}
            onClick={() => onChange(!checked)}
          />
        </div>
        {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
        {field.description ? <div className="app-env-desc">{field.description}</div> : null}
      </div>
    );
  }

  if (Array.isArray(field.options) && field.multiple) {
    const selected = Array.isArray(value) ? value : [];
    const toggle = (opt: string | number | boolean) => {
      const exists = selected.includes(opt);
      onChange(exists ? selected.filter((item) => item !== opt) : [...selected, opt]);
    };
    return (
      <div className="app-env-field">
        {labelHead}
        <div className="hob-chips app-env-multi" role="group" aria-label={title}>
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
        {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
        {field.description ? <div className="app-env-desc">{field.description}</div> : null}
      </div>
    );
  }

  if (Array.isArray(field.options)) {
    const strVal = value === undefined || value === null ? "" : String(value);
    const options = field.options.map((opt) => ({ value: String(opt), label: String(opt) }));
    return (
      <div className="app-env-field">
        {labelHead}
        <Select
          className={`field${error ? " invalid" : ""}`}
          aria-label={title}
          value={strVal}
          displayLabel={strVal || t("请选择")}
          disabled={disabled}
          onChange={(next) => {
            const matched = field.options!.find((opt) => String(opt) === next);
            onChange(matched !== undefined ? matched : next);
          }}
          options={options}
        />
        {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
        {field.description ? <div className="app-env-desc">{field.description}</div> : null}
      </div>
    );
  }

  if (field.type === "file") {
    return (
      <div className="app-env-field">
        {labelHead}
        <FileField configured={Boolean(configured && !clearing)} disabled={disabled} onChange={(text) => onChange(text)} />
        {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
        {field.description ? <div className="app-env-desc">{field.description}</div> : null}
        {extraNote ? <div className="app-env-desc">{extraNote}</div> : null}
      </div>
    );
  }

  if (field.multiple) {
    const textVal = Array.isArray(value) ? value.map(String).join(", ") : value === undefined || value === null ? "" : String(value);
    return (
      <label className="app-env-field">
        {labelHead}
        <input
          className={`field${error ? " invalid" : ""}`}
          type="text"
          disabled={disabled}
          value={textVal}
          placeholder={t("多项用逗号分隔")}
          onChange={(e) => onChange(e.target.value)}
        />
        {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
        {field.description ? <div className="app-env-desc">{field.description}</div> : null}
      </label>
    );
  }

  const displayVal = value === undefined || value === null ? "" : String(value);
  const inputType = field.sensitive ? "password" : field.type === "number" ? "number" : "text";
  const placeholder = field.sensitive
    ? (mode === "edit" && configured && !clearing
        ? t("已设置，留空不改")
        : field.required
          ? t("请输入（必填）")
          : t("选填"))
    : field.type === "directory"
      ? (field.default !== undefined ? String(field.default) : t("填写目录路径"))
      : field.default !== undefined
        ? String(field.default)
        : field.required
          ? t("请输入（必填）")
          : t("选填");

  return (
    <label className="app-env-field">
      {labelHead}
      <input
        className={`field${error ? " invalid" : ""}`}
        type={inputType}
        autoComplete={field.sensitive ? "new-password" : "off"}
        disabled={disabled}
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
      {error ? <div className="app-env-field-err" role="alert">{error}</div> : null}
      {field.description ? <div className="app-env-desc">{field.description}</div> : null}
      {extraNote ? <div className="app-env-desc">{extraNote}</div> : null}
    </label>
  );
}

interface CustomEnvRow {
  uid: string;
  key: string;
  sensitive: boolean;
  value: string;
  /** 原来就保存在服务端 */
  stored: boolean;
  /** 原来保存时就是敏感项（锁定键名与敏感开关，防止误改名或退回明文） */
  storedSensitive: boolean;
  conflictWithConfig?: boolean;
}

let customRowSeq = 0;
function nextCustomRowUid(): string {
  customRowSeq += 1;
  return `cenv-${customRowSeq}`;
}

function initialDraftFromView(config: AppConfigView): {
  values: Record<string, unknown>;
  customRows: CustomEnvRow[];
} {
  const values: Record<string, unknown> = {};
  for (const field of config.fields) {
    if (field.sensitive) {
      values[field.key] = "";
    } else if (field.value !== undefined) {
      values[field.key] = field.value;
    } else if (field.type === "boolean" && field.default !== undefined) {
      values[field.key] = field.default;
    } else {
      values[field.key] = "";
    }
  }
  const customRows: CustomEnvRow[] = config.customEnv.map((item) => ({
    uid: nextCustomRowUid(),
    key: item.key,
    sensitive: item.sensitive,
    value: item.sensitive ? "" : (item.value ?? ""),
    stored: true,
    storedSensitive: item.sensitive,
    conflictWithConfig: item.conflictWithConfig,
  }));
  return { values, customRows };
}

function sameDraftValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? "") === JSON.stringify(b ?? "");
}

export interface AppEnvPanelProps {
  app: AppSummary;
  config: AppConfigView | null;
  configError: string | null;
  focusMissingNonce: number;
  highlightMissing?: string[];
  onReload: () => void;
  onSavedRestarted: () => void;
}

/** 应用运行页右侧的「环境变量」分组：默认收起不挤掉数据与日志，缺必填项或配置出错时自动展开。 */
export function AppEnvPanel({
  app,
  config,
  configError,
  focusMissingNonce,
  highlightMissing,
  onReload,
  onSavedRestarted,
}: AppEnvPanelProps) {
  const cardRef = useRef<HTMLElement>(null);
  const initialMissing = (config?.missing.length ?? app.missingConfig?.length ?? 0) > 0;
  const [open, setOpen] = useState(initialMissing || Boolean(config?.schemaError));
  const [optOpen, setOptOpen] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [clearingKeys, setClearingKeys] = useState<Set<string>>(() => new Set());
  const [customRows, setCustomRows] = useState<CustomEnvRow[]>([]);
  const [showValidation, setShowValidation] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  const lastSyncedRef = useRef<{ appId: string; snapshot: string } | null>(null);

  // 切换应用时重置展开态与报错
  useEffect(() => {
    const needOpen = (app.missingConfig?.length ?? 0) > 0;
    setOpen(needOpen);
    setOptOpen(false);
    setShowValidation(false);
    setSaveError(null);
    setRestartError(null);
    setClearingKeys(new Set());
    lastSyncedRef.current = null;
  }, [app.id]);

  // 服务端 config 到达或更新时同步草稿
  useEffect(() => {
    if (!config || config.appId !== app.id) return;
    const snap = JSON.stringify(config);
    if (lastSyncedRef.current?.appId === app.id && lastSyncedRef.current.snapshot === snap) return;
    lastSyncedRef.current = { appId: app.id, snapshot: snap };
    const init = initialDraftFromView(config);
    setValues(init.values);
    setCustomRows(init.customRows);
    setClearingKeys(new Set());
    if (config.missing.length > 0 || config.schemaError) {
      setOpen(true);
    }
  }, [app.id, config]);

  // 点击顶栏「启动」触发缺项拦截时，自动展开、平滑滚动定位并标红缺项
  useEffect(() => {
    if (focusMissingNonce <= 0) return;
    setOpen(true);
    setShowValidation(true);
    requestAnimationFrame(() => {
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, [focusMissingNonce]);

  const sortedFields = useMemo(() => {
    if (!config) return { required: [] as AppConfigFieldState[], optional: [] as AppConfigFieldState[] };
    const required = config.fields.filter((f) => f.required);
    const optional = config.fields.filter((f) => !f.required);
    return { required, optional };
  }, [config]);

  const schemaKeysUpper = useMemo(() => {
    const set = new Set<string>();
    for (const f of config?.fields ?? []) set.add(f.key.toUpperCase());
    return set;
  }, [config]);

  // 实时计算脏状态
  const dirty = useMemo(() => {
    if (!config) return false;
    if (clearingKeys.size > 0) return true;
    for (const field of config.fields) {
      if (field.sensitive) {
        if (!isConfigValueEmpty(values[field.key])) return true;
      } else {
        const baseline = field.value !== undefined
          ? field.value
          : field.type === "boolean" && field.default !== undefined
            ? field.default
            : "";
        if (!sameDraftValue(values[field.key], baseline)) return true;
      }
    }
    if (customRows.length !== config.customEnv.length) return true;
    for (let i = 0; i < customRows.length; i++) {
      const row = customRows[i]!;
      const orig = config.customEnv[i];
      if (!orig) return true;
      if (row.key !== orig.key || row.sensitive !== orig.sensitive) return true;
      if (orig.sensitive) {
        if (row.value !== "") return true;
      } else if (row.value !== (orig.value ?? "")) {
        return true;
      }
    }
    return false;
  }, [config, values, clearingKeys, customRows]);

  // 逐项校验声明配置
  const fieldErrors = useMemo(() => {
    const map: Record<string, string> = {};
    if (!config) return map;
    for (const field of config.fields) {
      const err = validateConfigFieldDraft(field, values[field.key], {
        configured: field.configured,
        clearing: clearingKeys.has(field.key),
      });
      if (err) map[field.key] = err;
    }
    return map;
  }, [config, values, clearingKeys]);

  // 逐行校验自定义环境变量
  const customRowErrors = useMemo(() => {
    const map: Record<string, { keyErr?: string; valErr?: string }> = {};
    const seen = new Map<string, string>();
    for (const row of customRows) {
      const trimmed = row.key.trim();
      const entry: { keyErr?: string; valErr?: string } = {};
      if (!trimmed) {
        entry.keyErr = t("变量名不能为空");
      } else if (!isValidAppEnvKey(trimmed)) {
        entry.keyErr = t("仅支持字母、数字和下划线，且不能以数字开头");
      } else if (isForbiddenAppEnvKey(trimmed)) {
        entry.keyErr = t("系统保留变量，禁止设置");
      } else if (schemaKeysUpper.has(trimmed.toUpperCase()) || row.conflictWithConfig) {
        entry.keyErr = t("与上方应用配置同名，已失效，请删除");
      } else {
        const upper = trimmed.toUpperCase();
        const prev = seen.get(upper);
        if (prev) entry.keyErr = t("与 {key} 重名（不区分大小写）", { key: prev });
        else seen.set(upper, trimmed);
      }

      if (row.value.includes("\0")) {
        entry.valErr = t("不能包含空字符");
      } else if (byteLengthUtf8(row.value) > MAX_ENV_VALUE_BYTES) {
        entry.valErr = t("不能超过 64 KB");
      } else if (row.sensitive && !row.storedSensitive && row.value === "") {
        const origPlain = config?.customEnv.find((item) => item.key === trimmed && !item.sensitive);
        if (!origPlain || !origPlain.value) {
          entry.valErr = t("敏感变量必须填写非空值");
        }
      }
      if (entry.keyErr || entry.valErr) map[row.uid] = entry;
    }
    return map;
  }, [customRows, schemaKeysUpper, config]);

  const missingKeys = config ? config.missing : (app.missingConfig ?? []);
  const highlightSet = useMemo(() => new Set(highlightMissing ?? []), [highlightMissing]);
  const missingCount = missingKeys.length;
  const totalCount = config ? config.fields.length + config.customEnv.length : 0;

  const badge = missingCount > 0
    ? <span className="app-env-count-missing">{t("缺 {n} 项必填", { n: missingCount })}</span>
    : config?.schemaError
      ? <span className="app-env-count-missing">{t("配置有误")}</span>
      : config
        ? (totalCount > 0 ? t("{n} 项", { n: totalCount }) : t("未设置"))
        : "";

  const resetDraft = () => {
    if (!config) return;
    const init = initialDraftFromView(config);
    setValues(init.values);
    setCustomRows(init.customRows);
    setClearingKeys(new Set());
    setShowValidation(false);
    setSaveError(null);
    setRestartError(null);
  };

  const addCustomRow = () => {
    setCustomRows((prev) => [
      ...prev,
      { uid: nextCustomRowUid(), key: "", sensitive: false, value: "", stored: false, storedSensitive: false },
    ]);
    setSaveError(null);
  };

  const handleSave = async () => {
    if (!config || saving) return;
    setShowValidation(true);
    setSaveError(null);
    setRestartError(null);

    const invalidFieldKeys = Object.keys(fieldErrors);
    const invalidCustomIds = Object.keys(customRowErrors);
    if (invalidFieldKeys.length > 0 || invalidCustomIds.length > 0) {
      if (invalidFieldKeys.length > 0) {
        setSaveError(t("请先补齐或修正应用配置：{keys}", { keys: invalidFieldKeys.join("、") }));
      } else {
        setSaveError(t("请先修正下方标红的自定义环境变量。"));
      }
      return;
    }

    const configPatch: Record<string, AppConfigValue | null> = {};
    for (const field of config.fields) {
      if (field.sensitive) {
        if (clearingKeys.has(field.key)) {
          configPatch[field.key] = null;
        } else {
          const normalized = normalizeFieldValue(field, values[field.key]);
          if (normalized !== undefined) configPatch[field.key] = normalized;
        }
      } else {
        const baseline = field.value !== undefined
          ? field.value
          : field.type === "boolean" && field.default !== undefined
            ? field.default
            : "";
        if (!sameDraftValue(values[field.key], baseline)) {
          const normalized = normalizeFieldValue(field, values[field.key]);
          configPatch[field.key] = normalized === undefined ? null : normalized;
        }
      }
    }

    const customPayload: AppCustomEnvInput[] = customRows.map((row) => {
      const key = row.key.trim();
      if (row.storedSensitive && row.value === "") {
        return { key, sensitive: true };
      }
      if (row.sensitive && !row.storedSensitive && row.value === "") {
        // 普通项升级为敏感项且未改值：省略 value 让服务端迁移原明文值
        return { key, sensitive: true };
      }
      return { key, sensitive: row.sensitive, value: row.value };
    });

    const req: AppConfigUpdateRequest = {
      ...(Object.keys(configPatch).length > 0 ? { config: configPatch } : {}),
      customEnv: customPayload,
      restart: app.status === "running",
    };

    setSaving(true);
    try {
      const res = await saveAppConfig(app.id, req);
      lastSyncedRef.current = { appId: app.id, snapshot: JSON.stringify(res.config) };
      const next = initialDraftFromView(res.config);
      setValues(next.values);
      setCustomRows(next.customRows);
      setClearingKeys(new Set());
      setShowValidation(false);
      if (res.restartError) {
        setRestartError(res.restartError);
      } else if (res.restarted) {
        onSavedRestarted();
        setNotice(t("已保存并重启"));
      } else {
        setNotice(t("已保存"));
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const renderDeclaredField = (field: AppConfigFieldState) => {
    const clearing = clearingKeys.has(field.key);
    const shouldShowErr = showValidation || highlightSet.has(field.key);
    return (
      <AppConfigFieldInput
        key={field.key}
        envKey={field.key}
        field={field}
        value={values[field.key]}
        configured={field.configured}
        clearing={clearing}
        mode="edit"
        disabled={saving}
        error={shouldShowErr ? fieldErrors[field.key] : undefined}
        onToggleClear={
          field.sensitive && field.configured
            ? () => {
                setClearingKeys((prev) => {
                  const next = new Set(prev);
                  if (next.has(field.key)) next.delete(field.key);
                  else {
                    next.add(field.key);
                    setValues((cur) => ({ ...cur, [field.key]: "" }));
                  }
                  return next;
                });
                setSaveError(null);
              }
            : undefined
        }
        onChange={(nextVal) => {
          setValues((cur) => ({ ...cur, [field.key]: nextVal }));
          if (clearingKeys.has(field.key) && !isConfigValueEmpty(nextVal)) {
            setClearingKeys((prev) => {
              const next = new Set(prev);
              next.delete(field.key);
              return next;
            });
          }
          setSaveError(null);
        }}
      />
    );
  };

  const collapseOptional = sortedFields.required.length > 0 && sortedFields.optional.length > 3;
  const running = app.status === "running";

  return (
    <section ref={cardRef} className={`app-env-card${missingCount > 0 ? " has-missing" : ""}`}>
      <Disclosure
        className="app-env-disclosure"
        label={t("环境变量")}
        count={badge}
        open={open}
        onToggle={() => setOpen((v) => !v)}
      >
        <div className="app-env-body">
          {configError && !config ? (
            <div className="app-env-load-err">
              <div className="badline" role="alert">{configError}</div>
              <button type="button" className="hob-btn hob-btn-sm" onClick={onReload}>{t("重试")}</button>
            </div>
          ) : !config ? (
            <div className="app-env-loading">{t("正在读取环境变量…")}</div>
          ) : (
            <>
              {config.schemaError ? (
                <div className="badline" role="alert">
                  {t("app.json 配置声明有误：{error}", { error: config.schemaError })}
                </div>
              ) : null}

              {config.fields.length > 0 ? (
                <div className="app-env-sec">
                  <div className="app-env-sec-t">{t("应用配置")}</div>
                  <div className="app-env-fields">
                    {sortedFields.required.map(renderDeclaredField)}
                    {collapseOptional ? (
                      <Disclosure
                        className="app-env-opt-disclosure"
                        label={t("选填配置")}
                        count={t("{n} 项", { n: sortedFields.optional.length })}
                        open={optOpen}
                        onToggle={() => setOptOpen((v) => !v)}
                        keepMounted
                      >
                        <div className="app-env-fields app-env-opt-fields">
                          {sortedFields.optional.map(renderDeclaredField)}
                        </div>
                      </Disclosure>
                    ) : (
                      sortedFields.optional.map(renderDeclaredField)
                    )}
                  </div>
                </div>
              ) : null}

              <div className="app-env-sec">
                <div className="app-env-sec-t">{t("自定义环境变量")}</div>
                {customRows.length > 0 ? (
                  <div className="app-cenv-list">
                    {customRows.map((row) => {
                      const errs = customRowErrors[row.uid];
                      const showKeyErr = Boolean(row.conflictWithConfig || showValidation || (row.key.trim() !== "" && errs?.keyErr));
                      const showValErr = Boolean(showValidation && errs?.valErr);
                      const rowError = (showKeyErr ? errs?.keyErr : undefined) ?? (showValErr ? errs?.valErr : undefined);
                      return (
                        <div className="app-cenv-row" key={row.uid}>
                          <div className="app-cenv-head">
                            <input
                              className={`field app-cenv-key${showKeyErr && errs?.keyErr ? " invalid" : ""}`}
                              type="text"
                              value={row.key}
                              readOnly={row.storedSensitive}
                              disabled={saving}
                              spellCheck={false}
                              autoCapitalize="off"
                              autoCorrect="off"
                              placeholder={t("变量名，例如 API_BASE")}
                              aria-label={t("环境变量名")}
                              onChange={(e) => {
                                const nextKey = e.target.value;
                                setCustomRows((prev) =>
                                  prev.map((item) => (item.uid === row.uid ? { ...item, key: nextKey, conflictWithConfig: false } : item)),
                                );
                                setSaveError(null);
                              }}
                            />
                            <button
                              type="button"
                              className={`app-cenv-sec-btn${row.sensitive ? " on" : ""}`}
                              aria-pressed={row.sensitive}
                              disabled={row.storedSensitive || saving}
                              title={
                                row.storedSensitive
                                  ? t("已保存的敏感项不能转为明文，如需更改请删除重加")
                                  : row.sensitive
                                    ? t("敏感加密保存")
                                    : t("设为敏感加密保存")
                              }
                              onClick={() => {
                                if (row.storedSensitive) return;
                                setCustomRows((prev) =>
                                  prev.map((item) => (item.uid === row.uid ? { ...item, sensitive: !item.sensitive } : item)),
                                );
                                setSaveError(null);
                              }}
                            >
                              <Icon name="lock" size={13} />
                              <span>{t("敏感")}</span>
                            </button>
                            <button
                              type="button"
                              className="hob-icon-btn app-cenv-del"
                              title={t("删除")}
                              aria-label={t("删除环境变量")}
                              disabled={saving}
                              onClick={() => {
                                setCustomRows((prev) => prev.filter((item) => item.uid !== row.uid));
                                setSaveError(null);
                              }}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                          <div className="app-cenv-val-wrap">
                            <input
                              className={`field app-cenv-val${showValErr && errs?.valErr ? " invalid" : ""}`}
                              type={row.sensitive ? "password" : "text"}
                              autoComplete={row.sensitive ? "new-password" : "off"}
                              disabled={saving}
                              value={row.value}
                              placeholder={
                                row.storedSensitive
                                  ? t("已设置，留空不改")
                                  : row.sensitive
                                    ? t("输入敏感值（加密保存）")
                                    : t("输入变量值")
                              }
                              aria-label={t("环境变量值")}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                setCustomRows((prev) =>
                                  prev.map((item) => (item.uid === row.uid ? { ...item, value: nextVal } : item)),
                                );
                                setSaveError(null);
                              }}
                            />
                            {row.storedSensitive && !row.value ? (
                              <span className="app-cenv-set-tag">
                                <Icon name="lock" size={11} />
                                {t("已设置")}
                              </span>
                            ) : null}
                          </div>
                          {rowError ? <div className="app-env-field-err" role="alert">{rowError}</div> : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                <button type="button" className="app-cenv-add" disabled={saving} onClick={addCustomRow}>
                  <Icon name="plus" size={14} />
                  {t("添加环境变量")}
                </button>
              </div>

              {saveError ? <div className="badline" role="alert">{saveError}</div> : null}
              {restartError ? <div className="badline" role="alert">{restartError}</div> : null}

              <div className="app-env-actions">
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  disabled={saving || (!dirty && missingCount === 0)}
                  onClick={() => void handleSave()}
                >
                  {saving ? <Icon name="spin" size={14} className="spin" /> : null}
                  {running
                    ? (saving ? t("正在保存并重启…") : t("保存并重启"))
                    : (saving ? t("正在保存…") : t("保存"))}
                </button>
                {dirty && !saving ? (
                  <button type="button" className="hob-btn" onClick={resetDraft}>
                    {t("取消修改")}
                  </button>
                ) : null}
              </div>
            </>
          )}
        </div>
      </Disclosure>
    </section>
  );
}
