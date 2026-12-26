// 设置 → 应用：应用从哪个地址提供（票 328）。只显示，不能改：在启动配置 config.json 里改，改完重启 Hob。
// 打开这一页先探一下应用地址（<应用地址>/.hob/ping），探不通就写出可能的原因和改法。
import { useEffect } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AppsMode, AppsSettings } from "../../../shared/types.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { loadAppsSettings, probeApps, setNotice, useApp } from "../store.ts";
import { ErrorState } from "./ErrorState.tsx";
import { Group, PageHead } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const MODE_LABEL: Record<AppsMode, () => string> = {
  port: () => t("独立端口"),
  domain: () => t("另一个域名"),
  subdomain: () => t("子域名"),
  same: () => t("同源"),
};

const CONFIG: Record<AppsMode, string> = {
  port: `{
  "host": "127.0.0.1",
  "port": 30148,
  "apps": {
    "port": 30149
  }
}`,
  domain: `{
  "host": "127.0.0.1",
  "port": 30148,
  "apps": {
    "port": false,
    "url": "https://apps.example.com"
  }
}`,
  subdomain: `{
  "host": "127.0.0.1",
  "port": 30148,
  "apps": {
    "port": false,
    "url": "https://{app}.apps.example.com"
  }
}`,
  same: `{
  "host": "127.0.0.1",
  "port": 30148,
  "apps": {
    "sameOrigin": true
  }
}`,
};

const caddyConfig = () => `apps.example.com {
	reverse_proxy 127.0.0.1:30148
}

# ${t("子域名方式：泛域名，证书要用 DNS 验证签")}
*.apps.example.com {
	reverse_proxy 127.0.0.1:30148
}`;

const nginxConfig = () => `server {
    listen 443 ssl;
    server_name apps.example.com;
    # ${t("子域名方式写 *.apps.example.com，证书要含泛域名")}

    location / {
        proxy_pass http://127.0.0.1:30148;
        # ${t("Hob 靠 Host 分应用，这一行不能少")}
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}`;

/** 一段可以复制的代码：标题、复制按钮、等宽正文。 */
function Code({ title, label, code }: { title: string; label?: string; code: string }) {
  const copy = () => void copyText(code).then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
  const copyLabel = t("复制：{title}", { title: label ?? title });
  return (
    <div className="group-card app-config">
      <div className="app-config-head">
        <span>{title}</span>
        <button className="hob-icon-btn" title={copyLabel} aria-label={copyLabel} onClick={copy}><Icon name="copy" size={14} /></button>
      </div>
      <pre className="mono">{code}</pre>
    </div>
  );
}

/** 探不通时列出的可能原因：只列这种方式下说得通的，端口用实际的，每条带上怎么改。 */
function causes(info: AppsSettings): string[] {
  const list: string[] = [];
  if (info.mode === "port" && info.port) {
    list.push(t("应用端口没有映射到外面：用 Docker 的，在 compose 里加上一行 127.0.0.1:{port}:{port}。", { port: info.port }));
    list.push(t("防火墙或安全组没放行 {port} 端口。", { port: info.port }));
  }
  if (info.mode === "domain" || info.mode === "subdomain") {
    list.push(t("DNS 没有指到 Hob，或者还没生效。"));
    list.push(t("反向代理没配这个域名，或者没保留 Host：照下面「反向代理」一段加上。"));
  }
  if (info.url?.startsWith("https:")) list.push(t("证书不对或者过期了，浏览器把 https 地址拦下了。"));
  return list;
}

export function AppsSettingsSection() {
  const s = useApp();
  const info = s.appsSettings;
  const probe = s.appsProbe;
  useEffect(() => { void probeApps(); }, []);
  const mode = info?.mode;

  return (
    <>
      <PageHead title={t("应用")} desc={t("应用的访问地址。此处仅供查看，如需修改，请编辑启动配置并重启 Hob。")} />

      {s.appsSettingsError && info ? <ErrorState size="compact" title={t("读取应用设置失败")} error={s.appsSettingsError} onRetry={() => void loadAppsSettings()} /> : null}

      {s.appsSettingsError && !info ? (
        <ErrorState title={t("应用设置加载失败")} error={s.appsSettingsError} onRetry={() => void loadAppsSettings()} />
      ) : !info ? (
        <DelayedSkeleton kind="detail" />
      ) : (
        <>
          <Group>
            <div className="group-card settings-card">
              <div className="mline">
                <span className="k">{t("现在的方式")}</span>
                <span className="vals">{mode ? MODE_LABEL[mode]() : "—"}</span>
              </div>
              <div className="mline">
                <span className="k">{t("应用端口")}</span>
                <span className="vals app-addr">{info.port ? String(info.port) : t("不开")}</span>
              </div>
              <div className="mline">
                <span className="k">{t("对外地址")}</span>
                <span className="vals app-addr app-addr-long">{info.url ?? t("尚未计算完成")}</span>
              </div>
            </div>
            {info.unavailable ? <div className="app-why">{info.unavailable}</div> : null}
            {info.portError ? <div className="app-why">{t("应用端口开启失败：{error}", { error: info.portError })}</div> : null}
          </Group>

          <Group>
            <div className="lbl">{t("能不能连上")}</div>
            {!info.probe ? (
              <div className="note">{t("暂无带网页的应用，创建后方可检测。")}</div>
            ) : (
              <>
                <div className="group-card settings-card">
                  <div className="mline">
                    <span className="k">{t("检测结果")}</span>
                    <span className="vals">
                      <span className={`app-probe ${probe ? (probe.ok ? "ok" : "bad") : ""}`}>
                        <i aria-hidden="true" />{probe === null ? t("正在检测…") : probe.ok ? t("能连上") : t("无法连接")}
                      </span>
                      <button className="hob-btn" onClick={() => void probeApps()}>{t("重新检测")}</button>
                    </span>
                  </div>
                  <div className="mline">
                    <span className="k">{t("探测地址")}</span>
                    <span className="vals app-addr app-addr-long">{info.probe}</span>
                  </div>
                </div>
                {probe && !probe.ok ? (
                  <>
                    <div className="note">{t("浏览器到不了应用地址：{error}", { error: probe.error ?? t("未知原因") })}</div>
                    <ul className="app-reasons">{causes(info).map((cause) => <li key={cause}>{cause}</li>)}</ul>
                  </>
                ) : null}
                <div className="note">{t("这里只看浏览器能不能连上应用的地址；应用本身在不在运行，看应用页。")}</div>
              </>
            )}
          </Group>
        </>
      )}

      <Group>
        <div className="lbl">{t("四种方式")}</div>
        <div className="note">{t("改完重启 Hob 才生效。环境变量 HOB_APPS_PORT、HOB_APPS_URL、HOB_APPS_SAME_ORIGIN 同样能设，优先于文件。")}</div>

        <div className="lbl sub">{t("独立端口")}{mode === "port" ? <span className="app-current">{t("现在用的方式")}</span> : null}</div>
        <div className="note">{t("应用地址是 Hob 的主机名加应用端口，按 /<应用 id>/ 分。要映射或放行这个端口。")}</div>
        <Code title="config.json" label={`${t("独立端口")} config.json`} code={CONFIG.port} />

        <div className="lbl sub">{t("另一个域名")}{mode === "domain" ? <span className="app-current">{t("现在用的方式")}</span> : null}</div>
        <div className="note">{t("DNS 加一条指到 Hob；反向代理把这个域名也转到 Hob 的端口，保留 Host。适合只能对外开一个端口的环境。")}</div>
        <Code title="config.json" label={`${t("另一个域名")} config.json`} code={CONFIG.domain} />

        <div className="lbl sub">{t("子域名")}{mode === "subdomain" ? <span className="app-current">{t("现在用的方式")}</span> : null}</div>
        <div className="note">{t("每个应用一个子域名，应用之间也隔开。需要泛域名 DNS 和泛域名证书（只能用 DNS 验证签），反向代理要保留 Host。")}</div>
        <Code title="config.json" label={`${t("子域名")} config.json`} code={CONFIG.subdomain} />

        <div className="lbl sub">{t("同源")}{mode === "same" ? <span className="app-current">{t("现在用的方式")}</span> : null}</div>
        <div className="note">{t("应用放在 Hob 自己的地址 /apps/<应用 id>/ 下，不用另开端口。不隔离。")}</div>
        <Code title="config.json" label={`${t("同源")} config.json`} code={CONFIG.same} />
        <div className="app-warn">{t("应用和 Hob 在同一个地址下：应用网页里的脚本能以你的身份使用 Hob。只在应用只有你自己用、网页里不显示外来内容时这样设置。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("反向代理")}</div>
        <div className="note">{t("另一个域名和子域名方式要反向代理到 Hob 的端口，并保留 Host：Hob 靠 Host 分应用。Caddy 默认保留。")}</div>
        <Code title="Caddyfile" code={caddyConfig()} />
        <Code title="nginx" code={nginxConfig()} />
      </Group>
    </>
  );
}
