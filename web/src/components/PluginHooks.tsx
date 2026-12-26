import { pluginHookDescription, pluginHookEventTitle, type PluginHookView } from "../../../shared/plugin-hooks.ts";
import { t } from "../../../shared/i18n.ts";
import { fmtWhen } from "../util.ts";

/** 插件会自己运行的时机：安装前的详情页和已安装的详情页都用；没有声明钩子的不出这一块。 */
export function PluginHooks({ hooks }: { hooks: PluginHookView[] }) {
  if (!hooks.length) return null;
  return <section className="plugin-section"><h2>{t("自动运行")} <span className="plugin-state">{t("Hob 在以下时机自动运行此插件")}</span></h2><div className="plugin-list">
    {hooks.map((hook, index) => <div className="plugin-tool plugin-hook" key={index}><div className="tool-info">
      <div className="tool-name">{pluginHookEventTitle(hook.event)}</div>
      <div className="tool-desc">{pluginHookDescription(hook)}</div>
      {hook.lastError ? <div className="plugin-tool-error">{t("上次运行失败（{time}）：{reason}", { time: fmtWhen(hook.lastError.at), reason: hook.lastError.reason })}</div> : null}
    </div></div>)}
  </div></section>;
}
