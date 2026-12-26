<!-- covers: settings/remote-access, area:remote-access -->

# 远程访问

## 是什么

自己部署 Hob 时，默认只在本机或局域网里能打开。远程访问由 Hob 直接调用本机的 `tailscale` 命令，把 Hob 放到 `https://<机器名>.<网络名>.ts.net` 上，不需要自己买域名、申请证书或在路由器上开放端口。

- **关闭**：默认，只能通过现有地址打开 Hob。
- **仅 Tailscale 网络**（`serve`）：只有登录同一个 Tailscale 网络的设备能打开，适合个人手机、笔记本和要接入的电脑都在同一个 Tailscale 网络里的情况。
- **公网**（`funnel`）：公网上任何人都能打开这个地址的登录页（仍然需要登录密码）。同时在没有单独配置 `HOB_WEBHOOK_BASE_URL` 或渠道「Hob 的网址」时，入站 Webhook 和聊天渠道会默认用这个公网地址。
- 应用在默认的独立端口方式下运行时，Hob 会一并把应用端口暴露到 `https://<机器名>.<网络名>.ts.net:8443`；从 Tailscale 地址打开 Hob 时，应用的链接自动指向 8443 端口。
- 多用户服务器上的访问地址由管理员在启动配置里定死，不显示「远程访问」这一页。

## 在哪

「设置 → 远程访问」（位于「基础」组，渠道后面）：切换关闭 / 仅 Tailscale 网络 / 公网，复制访问地址，查看未安装、未连接、容器内或报错时的处理方式。

## 怎么用

1. 在运行 Hob 的电脑上安装并登录 Tailscale，确认已连接。
2. 打开「设置 → 远程访问」，选择「仅 Tailscale 网络」或「公网」，点击后立即生效；配置通过 `tailscale serve/funnel --bg` 保存在 Tailscale 侧，Hob 或机器重启后会在后台自动恢复。
3. 从非公网切换到「公网」前会再次确认，请确保 Hob 登录密码足够安全；如果当前浏览器正是通过这个 Tailscale 地址打开 Hob，点击「关闭」前也会再次确认。
4. **Docker / 容器里怎么用**：容器里通常调用不到宿主机的 `tailscale`，页面会直接给出需要在宿主机上运行的两条命令：
   - Hob 本体：`tailscale serve --bg --https=443 http://127.0.0.1:<Hob 端口>`
   - 应用端口：`tailscale serve --bg --https=8443 http://127.0.0.1:<应用端口>`（在容器里运行应用时，还需要给容器配置环境变量 `HOB_APPS_URL=https://<机器名>.<网络名>.ts.net:8443`，让 Hob 知道应用的外部地址）。

## 助手能代办什么

主助手在一对一主对话中可以代为查看和调整：

- `show_settings("remote-access")`：查看当前 Tailscale 状态（是否已安装、已连接、容器环境）、当前模式、地址以及最近一次失败原因。
- `update_settings("remote-access", { mode: "serve" | "funnel" | "off" })`：
  - 切到 `serve` 会直接生效并返回访问地址（或失败原因与解决办法）；
  - 切到 `funnel` 或 `off` 会先发出确认卡，用户同意后再执行。

## 常见情况

- **当前 Tailscale 网络尚未启用此功能**：Tailscale 后台还没为该网络开启 HTTPS / Serve / Funnel。点击错误提示里的「前往启用」按页面指引开启后，回到 Hob 点「重试」。
- **当前系统用户没有权限修改 Tailscale 设置**：Linux 上默认只有 root 能改 Tailscale serve 配置。按页面给出的命令运行 `sudo tailscale set --operator=<当前系统用户名>` 授权后重试。
- **443 或 8443 端口已被占用**：Hob 不会覆盖用户自己配好的 Tailscale serve 规则。先运行 `tailscale serve status` 看当前转发目标，清理或调整后再重试。8443 被占用时 Hob 本体仍可正常开启，但从 Tailscale 地址打开应用时会提示端口占用原因。
- **Tailscale 未连接**：确认运行 Hob 的电脑上 Tailscale 客户端已登录并连接，然后点「重新检查」。重启机器后若 Tailscale 启动较慢，Hob 会在后台等着，连上以后自动恢复。
