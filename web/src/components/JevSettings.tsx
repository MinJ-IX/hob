// 设置 → 模型 → 浏览器模型（Jev）：开关、端点 URL、模型名与 API Key。
// 关闭时后端不注册 jev_browser 工具，原有流程和提示词一字不变。
import { useEffect, useState } from "react";
import {
  JEV_DEFAULT_ENDPOINT_URL,
  JEV_DEFAULT_MODEL,
  defaultJevSettings,
  type JevSettingsView,
} from "../../../shared/jev.ts";
import { t } from "../../../shared/i18n.ts";
import { Group, SaveRow, Seg } from "./SettingsParts.tsx";
import { loadJev, saveJev } from "../store.ts";

export function JevSettings() {
  const [view, setView] = useState<JevSettingsView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [endpointUrl, setEndpointUrl] = useState(JEV_DEFAULT_ENDPOINT_URL);
  const [model, setModel] = useState(JEV_DEFAULT_MODEL);
  const [textEndpointUrl, setTextEndpointUrl] = useState("");
  const [textModel, setTextModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [textApiKey, setTextApiKey] = useState("");
  const [configured, setConfigured] = useState(false);
  const [textConfigured, setTextConfigured] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadJev().then((next) => {
      if (cancelled) return;
      setView(next);
      setEnabled(next.settings.enabled);
      setEndpointUrl(next.settings.endpointUrl || JEV_DEFAULT_ENDPOINT_URL);
      setModel(next.settings.model || JEV_DEFAULT_MODEL);
      setTextEndpointUrl(next.settings.textEndpointUrl ?? "");
      setTextModel(next.settings.textModel ?? "");
      setConfigured(next.keyConfigured);
      setTextConfigured(next.textKeyConfigured);
    }).catch((error: unknown) => {
      if (!cancelled) setMessage({ ok: false, text: t("读取设置失败：{error}", { error: error instanceof Error ? error.message : String(error) }) });
    });
    return () => { cancelled = true; };
  }, []);

  const current = view ?? { revision: 1, settings: defaultJevSettings(), keyConfigured: configured, textKeyConfigured: textConfigured };
  const save = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await saveJev(
        current.revision,
        { enabled, endpointUrl: endpointUrl.trim(), model: model.trim(), textEndpointUrl: textEndpointUrl.trim(), textModel: textModel.trim() },
        apiKey.trim() || undefined,
        textApiKey.trim() || undefined,
      );
      setView(saved);
      setEndpointUrl(saved.settings.endpointUrl);
      setModel(saved.settings.model);
      setTextEndpointUrl(saved.settings.textEndpointUrl);
      setTextModel(saved.settings.textModel);
      setConfigured(saved.keyConfigured);
      setTextConfigured(saved.textKeyConfigured);
      setApiKey("");
      setTextApiKey("");
      setMessage({ ok: true, text: t("已保存") });
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group>
      <div className="lbl">{t("浏览器模型（Jev）")}</div>
      <div className="note">{t("关闭时完全沿用原来的流程，主模型直接操作浏览器。开启后云桌面网页操作先交给 Jev 第一层小模型在页面里观察、选择并执行；它完成时由主模型核对页面，受阻、出错或用完步数时把已做步骤和当前页面交回主模型接着干。")}</div>
      <div className="lbl">{t("开关")}</div>
      <Seg
        items={[{ key: "off", label: t("关闭") }, { key: "on", label: t("开启") }]}
        value={enabled ? "on" : "off"}
        disabled={busy}
        onChange={(key) => { setEnabled(key === "on"); setMessage(null); }}
      />
      <div className="formcard">
        <div className="lbl">{t("端点 URL")}</div>
        <div className="field"><input inputMode="url" autoComplete="url" spellCheck={false} aria-label={t("端点 URL")} value={endpointUrl} onChange={(e) => { setEndpointUrl(e.target.value); setMessage(null); }} disabled={busy} placeholder={JEV_DEFAULT_ENDPOINT_URL} /></div>
        <div className="note">{t("TypeSafe SystemOne 兼容端点：填网关根地址会自动补 /v1/systemone，也可直接填 /v1beta/decisions 或 /v1/decisions。")}</div>
        <div className="lbl">{t("模型名称")}</div>
        <div className="field"><input aria-label={t("模型名称")} value={model} onChange={(e) => { setModel(e.target.value); setMessage(null); }} disabled={busy} placeholder={JEV_DEFAULT_MODEL} /></div>
        <div className="lbl">{t("API Key")}</div>
        <div className="field"><input aria-label="API Key" type="password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setMessage(null); }} disabled={busy} placeholder={configured ? t("已保存，留空不变") : t("请输入 API Key")} /></div>

        <div className="lbl">{t("文本模型（TYPE_TEXT）")}</div>
        <div className="note">{t("Jev 只做选择、不写文字；往输入框填字（TYPE_TEXT）需要一个文本小模型生成内容，返回 {\"text\":\"...\"}。下面两项都留空时复用「后台功能 → 辅助」文本模型（未配置则跟随对话模型）。")}</div>
        <div className="lbl">{t("文本模型端点 URL")}</div>
        <div className="field"><input inputMode="url" autoComplete="url" spellCheck={false} aria-label={t("文本模型端点 URL")} value={textEndpointUrl} onChange={(e) => { setTextEndpointUrl(e.target.value); setMessage(null); }} disabled={busy} placeholder="https://api.deepseek.com/v1/chat/completions" /></div>
        <div className="note">{t("OpenAI 兼容端点：填根地址自动补 /v1/chat/completions，也可直接填完整的 /chat/completions 地址。")}</div>
        <div className="lbl">{t("文本模型名称")}</div>
        <div className="field"><input aria-label={t("文本模型名称")} value={textModel} onChange={(e) => { setTextModel(e.target.value); setMessage(null); }} disabled={busy} placeholder="deepseek-chat" /></div>
        <div className="lbl">{t("文本模型 API Key")}</div>
        <div className="field"><input aria-label={t("文本模型 API Key")} type="password" value={textApiKey} onChange={(e) => { setTextApiKey(e.target.value); setMessage(null); }} disabled={busy} placeholder={textConfigured ? t("已保存，留空不变") : t("未单独设置时，同源端点复用决策模型的 API Key")} /></div>
        <SaveRow saved={message?.ok === true} error={message?.ok === false ? message.text : null}>
          <button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void save()}>{t("保存")}</button>
        </SaveRow>
      </div>
      <div className="note">{t("输入框填字（TYPE_TEXT）复用「后台功能 → 辅助」文本模型，未单独配置时跟随对话模型；决策请求会发到上面的端点并带上 API Key。")}</div>
    </Group>
  );
}
