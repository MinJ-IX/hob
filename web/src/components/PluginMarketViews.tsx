import { useEffect, useState } from "react";
import { DEFAULT_APP_ICON, appIconTint } from "../../../shared/app-icons.ts";
import { t } from "../../../shared/i18n.ts";
import { pluginHooksOf } from "../../../shared/plugin-hooks.ts";
import type { AppConfigFieldView, AssistantSummary, CatalogAppItem, PluginCatalogView, PluginInstallProgress, ProviderHostStatusView } from "../../../shared/types.ts";
import { hasAccount } from "../account.ts";
import { Icon } from "../icons.tsx";
import { useApp } from "../store.ts";
import { appUrl } from "../base-url.ts";
import { AppConfigFieldInput, normalizeFieldValue, sortConfigEntries, validateConfigFieldDraft } from "./AppEnvFields.tsx";
import { PresetAppIcon } from "./AppIcon.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { PluginHooks } from "./PluginHooks.tsx";
import { Select } from "./Select.tsx";
import {
  formatBytesMb,
  formatSourceDisplay,
  hasProviderContribution,
  isUnofficialPlugin,
  needsOwnMachine,
  permissionMeta,
  pluginDescription,
  pluginDetailText,
  pluginName,
  pluginPermissions,
  pluginProviderSpecs,
  pluginPublisher,
  pluginReviewedVersion,
  pluginRiskNotice,
  pluginSourceUrl,
} from "./plugin-meta.ts";
import { PluginIcon } from "./Plugins.tsx";

export type CatalogPluginItem = PluginCatalogView["plugins"][number];

export function PluginPreInstallDetail({
  item,
  sourceLabel,
  sourceSubtitle,
  error,
  busy,
  onBack,
  onInstall,
}: {
  item: CatalogPluginItem;
  sourceLabel: string;
  sourceSubtitle?: string;
  error?: string;
  busy?: boolean;
  onBack: () => void;
  onInstall: () => void;
}) {
  const name = pluginName(item.manifest, item.id);
  const hasProviders = hasProviderContribution(item.manifest, item.hasProviders);
  const unofficial = isUnofficialPlugin(item.manifest, item.hasProviders);
  const reviewed = pluginReviewedVersion(item.manifest, item.version);
  const publisher = pluginPublisher(item.manifest);
  const sourceUrl = pluginSourceUrl(item.manifest);
  const permissions = pluginPermissions(item.manifest, item.hasProviders);
  const shared = hasAccount(useApp().me);
  const description = pluginDetailText(item.manifest, pluginDescription(item.manifest, item.id));
  const subtitle = unofficial
    ? (item.source && item.source !== "official"
      ? `${sourceLabel} · ${t("非官方 · 社区维护 · 已审核版本 {version}", { version: reviewed })}`
      : t("非官方 · 社区维护 · 已审核版本 {version}", { version: reviewed }))
    : `${sourceLabel} · ${t("版本 {version}", { version: item.version })}`;

  return (
    <div className="plugin-content">
      <button type="button" className="plugin-link plugin-back-link" onClick={onBack}>
        <Icon name="left" size={15} />
        {t("返回插件")}
      </button>
      <div className="plugin-identity">
        <PluginIcon id={item.id} name={name} manifest={item.manifest} source={item.source} />
        <div className="plugin-identity-text">
          <div className="plugin-title">{name}</div>
          <div className="plugin-sub">{subtitle}</div>
          {item.source !== "official" && sourceSubtitle ? <div className="plugin-sub">{sourceSubtitle}</div> : null}
        </div>
      </div>
      {description ? <div className="plugin-sub">{description}</div> : null}

      {(unofficial || hasProviders) ? (
        <>
          <section className="plugin-section">
            <h2>{t("来源与审核")}</h2>
            <div className="plugin-list">
              {publisher ? (
                <div className="plugin-kv">
                  <span className="k">{t("维护者")}</span>
                  <span className="v">{publisher}</span>
                </div>
              ) : null}
              {sourceUrl ? (
                <div className="plugin-kv">
                  <span className="k">{t("来源")}</span>
                  <a className="v plugin-source-link" href={sourceUrl} target="_blank" rel="noreferrer">
                    {formatSourceDisplay(sourceUrl)}
                    <Icon name="out" size={13} />
                  </a>
                </div>
              ) : null}
              <div className="plugin-kv">
                <span className="k">{t("已审版本")}</span>
                <span className="v">{t("我们审过的版本 {version}（固定版本，不自动升级）", { version: reviewed })}</span>
              </div>
            </div>
          </section>

          {permissions.length > 0 ? (
            <section className="plugin-section">
              <h2>{t("功能")}</h2>
              <div className="plugin-list">
                {permissions.map((perm) => {
                  const meta = permissionMeta(perm, shared);
                  return (
                    <div className="plugin-cap" key={perm}>
                      <span className="plugin-cap-ic"><Icon name={meta.icon} size={15} /></span>
                      <div className="plugin-cap-main">
                        <div className="plugin-cap-title">{meta.title}</div>
                        {meta.desc ? <div className="plugin-cap-desc">{meta.desc}</div> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          <section className="plugin-connection warn plugin-risk-banner">
            <div className="plugin-warn-head">
              <Icon name="alert" size={15} />
              <span>{t("非官方接入风险提示")}</span>
            </div>
            <div className="plugin-connection-detail">{pluginRiskNotice(item.manifest, shared)}</div>
          </section>
        </>
      ) : null}

      {shared && needsOwnMachine(item.manifest, item.hasProviders) ? (
        <section className="plugin-connection warn">
          <div className="plugin-connection-detail">{t("此插件依赖本机程序或登录凭据。插件在服务器的隔离环境中运行，无法使用本地电脑上已安装的程序和已登录的账号，需在服务器上重新安装并登录；无法完成时，插件不可用。")}</div>
        </section>
      ) : null}

      <PluginHooks hooks={pluginHooksOf(item.manifest)} />

      {error ? <div className="badline" role="alert">{error}</div> : null}

      <div className="plugin-actions plugin-install-actions">
        <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={onInstall}>
          {busy ? <Icon name="spin" size={14} className="spin" /> : null}
          {hasProviders || unofficial ? t("安装并启用") : t("安装")}
        </button>
        <button type="button" className="hob-btn" disabled={busy} onClick={onBack}>
          {t("取消")}
        </button>
      </div>
    </div>
  );
}

export function PluginInstallView({
  item,
  progress,
  host,
  done,
  error,
  onBack,
  onOpenPlugin,
  onRetry,
}: {
  item: CatalogPluginItem;
  progress?: PluginInstallProgress;
  host?: ProviderHostStatusView;
  done: boolean;
  error?: string;
  onBack: () => void;
  onOpenPlugin: () => void;
  onRetry: () => void;
}) {
  const name = pluginName(item.manifest, item.id);
  const reviewed = pluginReviewedVersion(item.manifest, item.version);
  const specs = pluginProviderSpecs(item.manifest);
  const pkgLabel = specs[0] ? `${specs[0].package}@${specs[0].version}` : `${item.id}@${reviewed}`;
  const bunVersion = host?.bunVersion || "1.4.2";
  const stage = done ? "done" : progress?.stage ?? (host?.bunInstalled ? "installing_package" : "downloading_bun");
  const isError = Boolean(error) || stage === "error";

  const bunState: "waiting" | "active" | "done" =
    stage === "done" || stage === "installing_package" || stage === "verifying_package"
      ? "done"
      : stage === "downloading_bun" || stage === "verifying_bun" || stage === "extracting_bun"
        ? "active"
        : host?.bunInstalled
          ? "done"
          : "waiting";

  const pkgState: "waiting" | "active" | "done" =
    stage === "done"
      ? "done"
      : stage === "installing_package" || stage === "verifying_package"
        ? "active"
        : "waiting";

  const finishState: "waiting" | "active" | "done" = stage === "done" ? "done" : "waiting";

  const percent = typeof progress?.percent === "number"
    ? Math.max(0, Math.min(100, Math.round(progress.percent)))
    : progress?.downloadedBytes && progress?.totalBytes
      ? Math.max(0, Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)))
      : undefined;

  const bunMeta = bunState === "done"
    ? progress?.totalBytes
      ? t("{size} · 已校验", { size: formatBytesMb(progress.totalBytes) })
      : t("已就绪")
    : bunState === "active"
      ? stage === "verifying_bun"
        ? t("校验哈希中…")
        : stage === "extracting_bun"
          ? t("解压中…")
          : progress?.downloadedBytes !== undefined && progress?.totalBytes
            ? `${formatBytesMb(progress.downloadedBytes)} / ${formatBytesMb(progress.totalBytes)}${percent !== undefined ? ` · ${percent}%` : ""}`
            : percent !== undefined
              ? `${percent}%`
              : t("下载中…")
      : t("等待中");

  const pkgMeta = pkgState === "done"
    ? t("{version} · 已校验", { version: reviewed })
    : pkgState === "active"
      ? stage === "verifying_package"
        ? t("校验哈希中…")
        : t("安装中…")
      : t("等待中");

  const stepIcon = (state: "waiting" | "active" | "done") => {
    if (state === "done") return <span className="plugin-step-ic done"><Icon name="check" size={16} /></span>;
    if (state === "active") return <span className="plugin-step-ic active"><Icon name="spin" size={16} className={isError ? undefined : "spin"} /></span>;
    return <span className="plugin-step-ic"><Icon name="ring" size={15} /></span>;
  };

  const errMsg = error || progress?.error;

  return (
    <div className="plugin-content">
      <button type="button" className="plugin-link plugin-back-link" onClick={onBack}>
        <Icon name="left" size={15} />
        {t("返回插件")}
      </button>
      <div className="plugin-identity">
        <PluginIcon id={item.id} name={name} manifest={item.manifest} source={item.source} />
        <div className="plugin-identity-text">
          <div className="plugin-title">{name}</div>
          <div className="plugin-sub">{t("非官方 · 社区维护 · 已审核版本 {version}", { version: reviewed })}</div>
        </div>
      </div>
      <div className="plugin-sub">
        {done
          ? pluginDetailText(item.manifest, pluginDescription(item.manifest, item.id))
          : t("正在首次安装带模型的插件，完成后即可登录使用。")}
      </div>

      {done ? (
        <section className="plugin-connection">
          <div className="plugin-connection-top">
            <span className="plugin-state connected"><span className="plugin-state-dot" />{t("安装完成")}</span>
            <span className="plugin-connection-tools">{t("已校验并启用")}</span>
          </div>
        </section>
      ) : null}

      {isError && errMsg ? (
        <section className="plugin-connection bad">
          <div className="plugin-connection-top">
            <span className="plugin-state error"><span className="plugin-state-dot" />{t("安装失败")}</span>
          </div>
          <div className="plugin-connection-detail">{errMsg}</div>
        </section>
      ) : null}

      <section className="plugin-section">
        <h2>{done ? t("安装步骤") : t("安装进度")}</h2>
        <div className="plugin-list">
          <div className="plugin-step">
            {stepIcon(bunState)}
            <div className="plugin-step-body">
              <div className="plugin-step-top">
                <span>{t("下载运行环境（Bun {version}）", { version: bunVersion })}</span>
                <span className="meta">{bunMeta}</span>
              </div>
              {bunState === "active" && percent !== undefined ? (
                <div className="plugin-bar"><i style={{ width: `${percent}%` }} /></div>
              ) : null}
              {!done ? (
                <div className="plugin-step-sub">{t("所有带模型的插件共用同一份运行环境，后续安装不再重复下载。")}</div>
              ) : null}
            </div>
          </div>

          <div className="plugin-step">
            {stepIcon(pkgState)}
            <div className="plugin-step-body">
              <div className="plugin-step-top">
                <span>{t("安装插件包")}</span>
                <span className="meta">{pkgMeta}</span>
              </div>
              {!done ? (
                <div className="plugin-step-sub">{t("{pkg}（校验哈希）", { pkg: pkgLabel })}</div>
              ) : null}
            </div>
          </div>

          <div className="plugin-step">
            {stepIcon(finishState)}
            <div className="plugin-step-body">
              <div className="plugin-step-top">
                <span>{t("完成并启用")}</span>
                <span className="meta">{finishState === "done" ? t("就绪") : t("等待中")}</span>
              </div>
            </div>
          </div>
        </div>
        {done ? (
          <div className="plugin-note">
            {t("接下来登录你的 {name} 账号，模型会自动出现在「设置 → 服务商」和模型列表中。", { name })}
          </div>
        ) : null}
      </section>

      <div className="plugin-actions plugin-install-actions">
        {done ? (
          <>
            <button type="button" className="hob-btn hob-btn-primary" onClick={onOpenPlugin}>
              {t("前往登录")}
            </button>
            <button type="button" className="hob-btn" onClick={onBack}>
              {t("稍后再说")}
            </button>
          </>
        ) : isError ? (
          <>
            <button type="button" className="hob-btn hob-btn-primary" onClick={onRetry}>
              {t("重试")}
            </button>
            <button type="button" className="hob-btn" onClick={onBack}>
              {t("返回插件")}
            </button>
          </>
        ) : (
          <button type="button" className="hob-btn" onClick={onBack}>
            {t("取消安装")}
          </button>
        )}
      </div>
    </div>
  );
}

export function AppMarketIcon({ item, iconUrl }: { item: CatalogAppItem; iconUrl?: string }) {
  const [failed, setFailed] = useState(false);
  const src = iconUrl ?? (item.manifest?.icon
    ? appUrl(`api/market/apps/${encodeURIComponent(item.id)}/icon?source=${encodeURIComponent(item.source)}`)
    : "");
  if (src && !failed) {
    return (
      <div className="plugin-icon">
        <img alt="" src={src} onError={() => setFailed(true)} />
      </div>
    );
  }
  return <PresetAppIcon name={DEFAULT_APP_ICON} color={appIconTint(item.id)} size={46} />;
}

export function AppMarketCard({
  item,
  sourceLabel,
  onOpen,
}: {
  item: CatalogAppItem;
  sourceLabel: string;
  onOpen?: () => void;
}) {
  const name = item.manifest?.name || item.id;
  const kindLabel = item.manifest?.web ? t("带网页") : t("后台运行");
  const meta = [kindLabel, sourceLabel].filter(Boolean).join(" · ");
  const installedCount = item.installedAssistants.length;
  const requiredCount = Object.values(item.manifest?.config ?? {}).filter((field) => field.required).length;
  const head = (
    <>
      <AppMarketIcon item={item} />
      <div className="plugin-card-title">
        <div className="name">{name}</div>
        <div className="plugin-card-meta">{meta}</div>
      </div>
    </>
  );
  return (
    <div className={`plugin-card${onOpen ? " clickable" : ""}`}>
      <div className="plugin-card-head">
        {onOpen ? (
          <button type="button" className="plugin-card-open" onClick={onOpen}>
            {head}
          </button>
        ) : (
          <div className="plugin-card-open-static">{head}</div>
        )}
        {item.error ? null : installedCount > 0 ? (
          <span className="plugin-state">{t("已安装")}</span>
        ) : (
          <button
            type="button"
            className="hob-btn plugin-install"
            onClick={() => onOpen?.()}
          >
            {t("安装")}
          </button>
        )}
      </div>
      <div className="plugin-card-desc">{item.manifest?.description || ""}</div>
      {item.error ? <div className="badline">{item.error}</div> : null}
      <div className="plugin-card-foot">
        <span className="plugin-card-cats">
          {t("应用")} · v{item.version || "?"}
          {requiredCount > 0 ? ` · ${t("需配置 {n} 项", { n: requiredCount })}` : ""}
        </span>
        <span className="plugin-card-unoff">{item.official ? t("官方仓库") : t("第三方来源")}</span>
      </div>
    </div>
  );
}

export function AppMarketDetail({
  item,
  sourceLabel,
  assistants,
  busy,
  error,
  iconUrl,
  onBack,
  onInstall,
  backLabel,
}: {
  item: CatalogAppItem;
  sourceLabel: string;
  assistants: AssistantSummary[];
  busy?: boolean;
  error?: string;
  /** 本地 zip 上传预览时图标从暂存目录取；不填用市场图标的地址 */
  iconUrl?: string;
  onBack: () => void;
  onInstall: (opts: { assistantId: string; values: Record<string, unknown>; start: boolean }) => void;
  /** 顶上返回按钮的字：本地 zip 预览里是「取消」 */
  backLabel?: string;
}) {
  const m = item.manifest;
  const local = item.source === "local";
  const available = assistants.filter((a) => !item.installedAssistants.includes(a.id));
  const defaultAssistant = available.find((a) => a.primary)?.id ?? available[0]?.id ?? "";
  const [assistantId, setAssistantId] = useState(defaultAssistant);
  const [startAfter, setStartAfter] = useState(m.autostart);
  const [moreCfgOpen, setMoreCfgOpen] = useState(false);
  const [showValidation, setShowValidation] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const initialValues = () => {
    const initial: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(m.config ?? {})) {
      if (field.default !== undefined && !field.sensitive) initial[key] = field.default;
    }
    return initial;
  };
  const [values, setValues] = useState<Record<string, unknown>>(initialValues);

  useEffect(() => {
    setAssistantId(available.find((a) => a.primary)?.id ?? available[0]?.id ?? "");
    setStartAfter(m.autostart);
    setMoreCfgOpen(false);
    setShowValidation(false);
    setLocalError(null);
    setValues(initialValues());
  }, [item.id, item.source]);

  const configEntries = sortConfigEntries(Object.entries(m.config ?? {}) as [string, AppConfigFieldView][]);
  const totalCfg = configEntries.length;
  const reqCfg = configEntries.filter(([, f]) => f.required).length;
  const headCfg = configEntries.slice(0, 4);
  const restCfg = configEntries.slice(4);

  const fieldErrors: Record<string, string> = {};
  for (const [key, field] of configEntries) {
    const err = validateConfigFieldDraft(field, values[key]);
    if (err) fieldErrors[key] = err;
  }

  const handleInstallClick = () => {
    setShowValidation(true);
    const badKeys = Object.keys(fieldErrors);
    if (badKeys.length > 0) {
      setLocalError(t("请先补齐或修正必填配置：{keys}", { keys: badKeys.join("、") }));
      return;
    }
    setLocalError(null);
    const submitValues: Record<string, unknown> = {};
    for (const [key, field] of configEntries) {
      const normalized = normalizeFieldValue(field, values[key]);
      if (normalized !== undefined) submitValues[key] = normalized;
    }
    onInstall({ assistantId, values: submitValues, start: startAfter });
  };

  const renderConfigSummaryRow = ([key, field]: [string, AppConfigFieldView]) => {
    const title = field.title?.trim() || key;
    const showSeparateKey = Boolean(field.title?.trim() && field.title.trim() !== key);
    return (
      <div className="app-cfg-summary-row" key={key}>
        <div className="app-cfg-summary-main">
          <div className="app-cfg-summary-head">
            <span className="app-cfg-summary-title">
              {showSeparateKey ? title : <code className="app-env-code solo">{key}</code>}
            </span>
            {showSeparateKey ? <code className="app-env-code">{key}</code> : null}
          </div>
          {field.description ? <div className="app-cfg-summary-desc">{field.description}</div> : null}
        </div>
        <div className="app-cfg-summary-tags">
          <span className={field.required ? "app-cfg-req" : "app-cfg-opt"}>
            {field.required ? t("必填") : t("可选")}
          </span>
          {field.sensitive ? (
            <span className="app-cfg-secret">
              <Icon name="lock" size={12} />
              {t("敏感加密")}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="plugin-content">
      <button type="button" className="plugin-link plugin-back-link" onClick={onBack}>
        <Icon name="left" size={15} />
        {backLabel ?? t("返回市场")}
      </button>
      <div className="plugin-identity">
        <AppMarketIcon item={item} iconUrl={iconUrl} />
        <div className="plugin-identity-text">
          <div className="plugin-title">{m.name}</div>
          <div className="plugin-sub">
            {local
              ? `${sourceLabel} · ${t("版本 {version}", { version: item.version })} · ${m.license}`
              : `${sourceLabel} · ${item.official ? t("官方仓库") : t("第三方来源")} · ${t("版本 {version}", { version: item.version })} · ${m.license}`}
          </div>
        </div>
      </div>
      <div className="plugin-sub">{m.description}</div>

      <section className="plugin-section">
        <h2>{t("应用信息")}</h2>
        <div className="plugin-list">
          <div className="plugin-kv">
            <span className="k">{t("来源")}</span>
            <span className="v plugin-kv-col">
              <span>{sourceLabel}{local ? "" : `（${item.official ? t("官方仓库") : t("第三方来源")}）`}</span>
              {!local && !item.official && item.sourceSubtitle ? <span className="plugin-kv-sub">{item.sourceSubtitle}</span> : null}
            </span>
          </div>
          <div className="plugin-kv">
            <span className="k">{t("版本")}</span>
            <span className="v">{item.version}{m.minHobVersion ? ` · ${t("需要 Hob {version}+", { version: m.minHobVersion })}` : ""}</span>
          </div>
          <div className="plugin-kv">
            <span className="k">{t("运行方式")}</span>
            <span className="v">{m.web ? t("带网页") : t("后台运行")}</span>
          </div>
          <div className="plugin-kv plugin-kv-cmd">
            <span className="k">{t("启动命令")}</span>
            <span className="v"><code>{m.run ?? t("（静态网页）")}</code></span>
          </div>
          {m.setup ? (
            <div className="plugin-kv plugin-kv-cmd">
              <span className="k">{t("准备命令（setup）")}</span>
              <span className="v"><code>{m.setup}</code></span>
            </div>
          ) : null}
          {m.homepage ? (
            <div className="plugin-kv">
              <span className="k">{t("主页")}</span>
              <a className="v plugin-source-link" href={m.homepage} target="_blank" rel="noreferrer">
                {m.homepage}
                <Icon name="out" size={13} />
              </a>
            </div>
          ) : null}
          <div className="plugin-kv">
            <span className="k">{t("所需配置")}</span>
            <span className={`v${totalCfg === 0 ? " app-cfg-none" : ""}`}>
              {totalCfg === 0
                ? t("无需配置")
                : reqCfg > 0
                  ? t("共 {total} 项（{req} 项必填）", { total: totalCfg, req: reqCfg })
                  : t("共 {total} 项（均为可选）", { total: totalCfg })}
            </span>
          </div>
          {totalCfg > 0 ? (
            <div className="app-cfg-summary-list">
              {headCfg.map(renderConfigSummaryRow)}
              {restCfg.length > 0 ? (
                <Disclosure
                  className="app-cfg-summary-more"
                  label={t("其余配置项")}
                  count={t("{n} 项", { n: restCfg.length })}
                  open={moreCfgOpen}
                  onToggle={() => setMoreCfgOpen((v) => !v)}
                >
                  <div className="app-cfg-summary-rest">
                    {restCfg.map(renderConfigSummaryRow)}
                  </div>
                </Disclosure>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="plugin-connection warn plugin-risk-banner">
        <div className="plugin-warn-head">
          <Icon name="alert" size={15} />
          <span>{t("运行权限说明")}</span>
        </div>
        <div className="plugin-connection-detail">
          {t("应用和 Hob 以同一个系统用户运行，能读写这台机器上 Hob 能读写的文件，并能调用所在助手的工具。请仅安装可信来源的应用。")}
        </div>
      </section>

      <section className="plugin-section">
        <h2>{t("安装设置")}</h2>
        <div className="plugin-connection">
          <div className="plugin-config-form app-install-form">
            <div className="lbl">
              <div>{t("装到哪个助手下")}</div>
              <Select
                className="field"
                aria-label={t("装到哪个助手下")}
                value={assistantId}
                displayLabel={assistants.find((a) => a.id === assistantId)?.name ?? t("请选择")}
                onChange={setAssistantId}
                options={assistants.map((a) => {
                  const already = item.installedAssistants.includes(a.id);
                  return {
                    value: a.id,
                    label: `${a.name}${already ? `（${t("已安装")}）` : ""}`,
                    disabled: already,
                  };
                })}
              />
            </div>
            {configEntries.map(([key, field]) => (
              <AppConfigFieldInput
                key={key}
                envKey={key}
                field={field}
                value={values[key] ?? (field.sensitive ? "" : field.default ?? "")}
                mode="install"
                disabled={busy}
                error={showValidation ? fieldErrors[key] : undefined}
                onChange={(next) => {
                  setValues((cur) => ({ ...cur, [key]: next }));
                  setLocalError(null);
                }}
              />
            ))}
            <div className="lbl plugin-bool">
              <div className="plugin-bool-row">
                <span>{t("安装后立即启动")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-label={t("安装后立即启动")}
                  aria-checked={startAfter}
                  className={`tog${startAfter ? "" : " off"}`}
                  onClick={() => setStartAfter(!startAfter)}
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {(localError || error) ? <div className="badline" role="alert">{localError ?? error}</div> : null}

      <div className="plugin-actions plugin-install-actions">
        <button
          type="button"
          className="hob-btn hob-btn-primary"
          disabled={busy || !assistantId}
          onClick={handleInstallClick}
        >
          {busy ? <Icon name="spin" size={14} className="spin" /> : null}
          {!assistantId ? t("所有助手都已安装") : t("安装")}
        </button>
        <button type="button" className="hob-btn" disabled={busy} onClick={onBack}>
          {t("取消")}
        </button>
      </div>
    </div>
  );
}
