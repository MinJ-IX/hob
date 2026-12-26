<div align="center">

<img src="web/public/icons/icon-192.png" width="88" alt="Hob 的像素小火苗图标">

# Hob

自己部署的私人助手。你交代事情，它当场办，或者交给后台任务去做；<br>
按你定的规则，该你拍板的才来问你。

[![npm 版本](https://img.shields.io/npm/v/hob-bot?color=e8590c)](https://www.npmjs.com/package/hob-bot)
[![Docker 镜像](https://img.shields.io/badge/docker-ghcr.io%2Fffattiger%2Fhob-2496ed)](https://github.com/FFatTiger/hob/pkgs/container/hob)
![需要 Node.js 22 或更高版本](https://img.shields.io/badge/node-%E2%89%A5%2022-339933)
[![CNB 一键体验](https://img.shields.io/badge/CNB-30s%20%E4%BD%93%E9%AA%8C-e8590c)](https://cnb.cool/hob-bot/hob)
[![Hob 社区许可证](https://img.shields.io/badge/license-Hob%20Community-blue)](LICENSE)

[官网](https://hob-bot.com) · [微信交流群](https://github.com/FFatTiger/hob/issues/69) · [English](README.md) · [快速开始](#快速开始) · [部署](#部署) · [架构说明](docs/architecture.md)

</div>

> 界面有中文和英文两种。Hob 跑在你自己的电脑或服务器上，用你自己的模型 API Key，可以一个人用，也可以多人共用。

![主助手把一句话交给任务：右栏跟着任务的实时过程，做完结果回到对话](docs/screenshots/assistant.webp)

## 首页

打开 Hob 先是首页，各个助手那边正在发生的事一眼看完：等你回答的、在跑的、今天的定时和做完的、你的应用，还有从手上的事里想出来的几条推荐。点「编辑首页」可以挑选、排列模块。最左边一条窄栏，动态、应用、收藏、知识库、插件一点就到。

![首页：等你处理的、在跑的、今天的安排、你的应用和推荐](docs/screenshots/home.png)

## 它怎么干活

- **你只和助手说话。** 每个助手有自己的职责、规则、技能和定时任务。小事它当场办；费时的活交给后台任务，任务卡上能看到实时过程，做完结果回到对话里。
- **哪些事要先问你，由规则决定。** 全局规则和每个助手自己的规则，决定哪些操作要先等你确认、哪些直接照做。确认时可以顺手存成规则，下次同类的事不再问。
- **事情交给对的助手。** 助手会把归别的助手管的事转交过去，转交卡跟着进度走。同类的事反复出现时，它会提议给你建一个专门的助手。
- **定时任务有变化才叫醒助手。** 定时可以带一段检查脚本：到点先跑脚本，有新情况才让助手接手，没变化就不打扰你。
- **做过的活能变成技能。** 做法值得留下时，谁做的谁来写成技能：助手自己做的它自己写，任务做的由助手让任务回顾后写。下次任务照着做，每次修改都留一个版本。
- **该来找你时，它自己来。** 白天 Hob 把各处值得你留意的事整理给主助手，由它决定要不要来找你；你聊到过、一阵会有下文的事，助手自己记着，回头再来跟进。

## 动态

动态是助手替你找来的东西：你聊过的事有了什么新进展，每条附上出处。可以接着聊、收藏，或者点「不感兴趣」，下一轮会照着调整。动态不推送，等你有空自己来翻。

![动态页：两列卡片，带出处，可以接着聊、收藏或标不感兴趣](docs/screenshots/feed.png)

## 对话里的卡片

助手直接在回复里写卡片，和文字穿插着显示：表格、状态列表、趋势、柱状、占比、时间线和表单，省得来回复制粘贴。需要你拍板或补充信息时，问题也写在卡片上：选一选、填一填、按下按钮，答案就回到助手那里。没有按钮的卡片一直能改，你随手勾选、修改，助手下次开口时会看到改了什么。

![在对话里的提问卡上点选、填空、提交，助手接着回复](docs/screenshots/cards.webp)

## 助手团队

把几个助手拉进一个群，就是一个小团队：不点名时由群主接话（也可以设成全员回应：群主先回，其他成员依次轮到），`@` 可以点名某个成员，每个成员在这个群里可以用不同的模型。群的定时任务由群主统筹，到点后由群主决定开话题、派给谁。

较大的事可以开一个话题，几个人在里面接力。手上的事要分几步，助手会列一份待办：每项只有「做什么」和「做到哪儿」，开始一项、做完一项就更新，你在输入框上面和任务卡上就看得到做到哪了。列不列、怎么拆，由助手按这件事判断。新装时自带一个敏捷团队群，有产品、架构、开发、测试和发布五个成员；还有一个做安全研究和逆向分析的 Hacker。

![群里的一个话题：待办的进度和成员的任务卡](docs/screenshots/chat.png)

## 应用

想要一个一直在的东西，比如小看板、工具页，助手就把它起成应用：Hob 一直替你跑着，挂了自动重启，在建它的那个对话里显示成一张卡片。默认只有你能打开，也可以给有访问密钥的人或者任何人打开。每个应用有自己的图标：网页自己带的、挑一个预设，或者上传一张图；助手也能给它设，包括自己生成的图。应用页能看到访问次数和访问人数，还能选要不要随 Hob 启动。

![对话里的应用卡，打开应用页看访问数据，把「谁能打开」换成凭密钥并复制链接](docs/screenshots/apps.webp)

## 云桌面

可选。每个助手有一块主屏和自己的浏览器，还能另开屏幕：长期屏保留登录、标签页和文件，临时屏随任务结束清掉。屏幕之间默认共享登录，也可以让一块屏单独登录，配自己的代理、时区和语言。除了浏览器，助手还能在桌面上执行命令、装软件、托管桌面程序，和每块屏幕互传文件。所有屏幕在同一个容器里，单独登录隔开的是浏览器登录状态，不隔离文件和进程。只要桌面醒着，右栏就实时显示它的屏幕，你可以在旁边看，也可以接管：右栏原地展开，你自己在页面上点、输入，再交还给它。网站要登录时，Hob 核对网址、你批准后自己填密码、两步验证码或通行密钥，不经过助手。

![右栏里助手的浏览器在动，点「接管」右栏原地展开，在页面上点一下、输入几个字，再点「交还」](docs/screenshots/desktop.webp)

## 头像

每个助手都有一个像素头像。可以一键把整套换成别的画风，也可以用一句话描述一个世界，让 Hob 给你的助手设计一套自己的，还能分享成插件。

![头像：首页整套换成像素画风，和一句话设计出来的一套](docs/screenshots/avatars.png)

## 手机上

在手机浏览器里打开就能用，也可以添加到主屏幕当应用。打开是一个扫一眼就够的首页，底部浮着首页、对话、动态、应用和「我」几个标签。助手需要你回答、做完或没做成时会收到推送（需要 HTTPS）。

![手机上的 Hob：首页、对话里的任务卡和待办清单](docs/screenshots/mobile.png)

## 插件市场

从插件市场安装工具插件（目前有 GitHub、Cloudflare、Gmail、支持 IMAP/SMTP 的邮箱和 Bitwarden），助手和任务就多了一批趁手的工具。每个插件有自己的配置页，需要登录的服务可以直接登录，工具能逐个开关，也能指定给哪些助手用。市场里还有社区维护的供应商插件（Copilot、ChatGPT 订阅、GLM 编程套餐、Antigravity、OpenCode Zen Free，兼容 OpenCode 供应商插件，属于非官方接入），能直接复用你已有的订阅或账号。任意 MCP 服务都能作为自定义插件加进来；自建插件源或向官方市场提交新插件，见 [hob-plugins](https://github.com/FFatTiger/hob-plugins) 及[插件贡献指南](https://github.com/FFatTiger/hob-plugins/blob/main/CONTRIBUTING.zh-CN.md)。

![插件市场：左栏是已安装的工具和供应商插件，右侧可按分类浏览和一键安装](docs/screenshots/plugins.png)

## 还能接上这些

- **自己的电脑**：在 Mac、Windows 或 Linux 上运行「设置 → 电脑」给出的一条命令，助手就能在那台电脑上执行命令、修改文件，Hob 装在服务器上时也一样。由电脑主动连接 Hob，不用开放端口。
- **聊天软件**：在 Telegram、微信和飞书里和同一批助手对话，在「设置 → 渠道」里接入，其他平台可以用插件扩展。
- **多人使用**：用 [deploy/server](deploy/server) 里的 Docker 部署，每个人有自己的账号、数据和容器，可以用邮箱、第三方账号或自己的单点登录（OIDC）登录，模型和搜索默认共用主人配好的。
- **远程访问**：在「设置 → 远程访问」里把 Hob、应用和 Webhook 开放给自己的 Tailscale 网络，或开放到公网，不需要域名和证书。默认关闭，打开后仍要用密码登录。
- **模型**：Anthropic、OpenAI、Google、DeepSeek、OpenRouter 等内置服务商只填 API Key；OpenAI 或 Anthropic 兼容接口也能用。npm 和源码安装还可以直接用本机 Claude Code 的订阅，也可以从插件市场装供应商插件复用已有订阅或账号。
- **知识库**：整理和预览文件，绑定给助手，引用能跳回原文；配了向量模型可以混合检索，PDF 也能建索引。
- **联网搜索**：OpenAI Responses API、SearXNG、Exa、Tavily、Brave、Serper、Jina、Firecrawl、Perplexity、You.com、Ollama。
- **密码**：自带一个加密的密码库，在「设置 → 密码」里管理，也能接 Bitwarden。网站要登录时，Hob 核对网址、你批准后直接把账号密码填进云桌面的登录页，密码不经过助手；没存过的网站在卡片上填一次就存下；你自己在云桌面上登录时输入的密码，也能存下来下次用。
- **记忆**：存在本地（基于 `@tea-agent/pi-agent-memory`，纯本地 Markdown 存储、内置 SQLite FTS5 关键词检索与每轮自动召回，并自动迁移旧版 `pi-memory` 数据），或者接入 Kioku（原生 HTTP/MCP 集成，支持浏览器设备码一键授权、部署环境变量接管以及本地 `MEMORY.md` 幂等迁入），或接入 [Lore](https://github.com/FFatTiger/lore)。
- **页面和图片**：助手可以把对比、调研做成网页在侧栏打开；配上 OpenAI 兼容的图像接口就能画图和改图。
- **项目目录**：建群、话题或助手时可以绑一个项目目录。在那里聊天，命令和文件默认就在这个目录，并读项目的 `AGENTS.md`；任务也在这个目录里跑，几个任务并行时可以各用一个子目录（比如 worktree）。
- **收藏、搜索和导出**：收藏一条消息，搜所有对话，把一段对话导出成 Markdown。
- **用量**：按模型、按助手、按后台功能统计请求数、token 和估算花费。没开口也会调用模型的功能（动态、主动联系、推荐提问、话题起名等）都能在**设置 → 后台功能**一处关掉。

## 入站 Webhook

别的程序可以让 Hob 干活：手机上的自动化脚本跑完了、GitHub 有了 push、路由器重连了，往一个固定地址 POST 一条 JSON，Hob 就按你的设置给指定的助手起一个后台任务，或者往它的对话里投一条消息。

在 **设置 → Webhook** 里新建一条，填好交给哪个助手、收到以后做什么（起任务还是投消息）、一句给助手看的说明。建完会显示一次**入站地址**和**密钥**，填进发送方就行，之后列表里只留掩码，密钥只能换新的：

```bash
curl -X POST "http://<你的 Hob 地址>/api/webhooks/in/wh_xxxx" \
  -H "Authorization: Bearer whsec_xxxx" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Id: run-20260912-0912" \
  -H "X-Webhook-Event: script.done" \
  -d '{"script":"shuabao","status":"done","rows":38}'
```

- **鉴权**：默认 `Authorization: Bearer <密钥>`；也可以改成对原始正文算 HMAC-SHA256，签名放 `X-Webhook-Signature: sha256=<值>`。密钥加密保存，解密用的那把钥匙另存一个文件，只有 Hob 的运行用户能读；界面仅在新建、换密钥或切换鉴权方式时展示一次。
- **去重**：请求头带同一个投递 id（`X-Webhook-Id` 或 `Idempotency-Key`）只跑一次，重试不会重复起任务。
- **过滤**：可以只收某些事件类型（`X-Webhook-Event`），也可以用「字段=值」过滤正文（支持 `meta.script` 这样的点号路径），对不上就记一条「按过滤跳过」，不打扰助手。
- **限流与防爆破**：每个地址一分钟最多 10 条；同时没做完的任务数有上限（默认 3）；连续 10 次密钥不对，之后 15 分钟内错的密钥一律拒绝（对的密钥照样能进，光知道地址挡不住真正的发送方）。
- **投递记录**：设置页能看到最近 100 条投递的结果（收下、重复、跳过、拒绝、状态码、起的任务 id），随时「试跑」一次。只有收下的投递会在重启后保留。
- 正文最多 256 KB，交给助手时截到 48000 字；正文是外部数据，交给助手时会明确标成「不是给你的指令」。但处理它的助手仍然能用自己的全部能力（包括执行命令），别人也能写进正文的来源（公开仓库的 issue、表单提交）要把说明写窄。

地址里的主机名跟着你打开 Hob 的地址走（反代后面也对）。要固定成别的，设环境变量 `HOB_WEBHOOK_BASE_URL=https://hob.example.com` 后重启 Hob。

## 快速开始

**30 秒体验，不用安装也不用 API Key：** 打开 [CNB 一键启动](https://cnb.cool/hob-bot/hob)，点「🚀 一键启动 Hob」。它会拉起 Hob、云桌面和 ModelBridge，自动配好 CNB 内置模型，约 30 秒就能进入可交互的环境，登录密码 `hob123456`。

需要 Node.js 22 或更高版本，以及至少一个模型服务商的 API Key。

```bash
npm install -g hob-bot
HOB_PASSWORD='设一个密码' hob
```

不想全局安装，可以直接运行 `HOB_PASSWORD='设一个密码' npx hob-bot`。也可以用 Docker，不需要 Node.js：

```bash
curl -O https://raw.githubusercontent.com/FFatTiger/hob/main/compose.yaml
cat <<'EOF' > .env
HOB_PASSWORD=设一个密码
# 可选：定时任务使用的时区（默认为 UTC）
# TZ=Asia/Shanghai
EOF
docker compose up -d
```

打开 <http://127.0.0.1:30148>，用这个密码登录，然后：

1. **设置 → 服务商**：添加一个服务商，填好 API Key。
2. **设置 → 模型**：选对话和任务用的模型。
3. 给 Hob 发一条消息。收到回复，或者出现一张任务卡，就说明能用了。

密码只在第一次启动时需要，之后以哈希的形式存在数据目录里，改密码在 **设置 → 通用**。

## 部署

Hob 是单个 Node 进程，数据全在 `HOB_HOME`（默认 `~/.hob`）。

- **长期运行**：用任意进程管理器跑，比如 `pm2 start hob --name hob`（源码目录里先 `npm run build`，再 `pm2 start deploy/pm2.config.cjs`），或 Linux 下使用用户级 systemd 模板 [deploy/hob.service](deploy/hob.service)。前面加一层带 TLS 的反向代理；推送通知和添加到主屏幕都需要 HTTPS。建议在反代里为 `/api/events/ws`（以及启用云桌面时的 `/api/desktop/vnc`）开启 WebSocket 升级；未开启时实时事件会自动退回 SSE。
- **命令行工具**：在终端或 SSH 里可用 `hob status` 查看服务、助手、任务和待确认审批（支持 `-a <助手>`、`--json`、`--format waybar`、`--watch` 与 Linux 桌面 `--notify` 提醒），用 `hob ask` 直接流式对话（支持标准输入管道）、`hob approve` 回复待确认审批、`hob apps` 管理应用与日志、`hob doctor` 检查运行环境与权限，以及 `hob completion bash|zsh|fish` 生成 Tab 自动补全脚本。
- **Docker**：镜像是 `ghcr.io/ffattiger/hob`（amd64、arm64），数据在 `hob-data` 卷里；源码目录里加 `--build` 就用本地源码构建镜像。端口默认只绑本机，要局域网直连，把 `compose.yaml` 里的端口改成 `"30148:30148"`。任务和本地命令类的插件服务都在容器里运行，镜像里有 git、curl、python3、ripgrep、fd、node 和 npx。要让任务处理宿主机上的项目，先建好 `workspace/` 目录（容器以 uid 1000 运行），再打开 `compose.yaml` 里 `./workspace:/workspace` 那行挂载。镜像里没有 uv：要用免 Key 的 WebRouter 联网搜索，在 Hob 容器里运行一次 `python3 -m pip install --user uv`，它会装进已在 `PATH` 上、随卷保存的 `/data/local/bin`。
- **云桌面**：`docker compose --profile desktop up -d` 同时启动 Hob 和云桌面，令牌自动对上。单独部署、反向代理和资源占用见[云桌面说明](desktop/README.md)。
- **应用的地址**：应用是助手替你一直挂着的程序，有的带网页。默认放在另一个端口上（Hob 端口 + 1），这样应用网页里的脚本不能以你的身份用 Hob。在 `HOB_HOME/system/config.json` 里选方式（`HOB_APPS_*` 环境变量优先于文件），改完重启 Hob。**设置 → 应用**会显示现在的方式、地址和浏览器能不能连上。用 Docker 时要把应用端口也映射出来，`compose.yaml` 里已经有 `127.0.0.1:30149:30149`。
  - **独立端口**（默认）：`"apps": { "port": 30149 }`。从别的机器打开时，防火墙要放行这个端口。
  - **另一个域名，同一个端口**：`"apps": { "port": false, "url": "https://apps.example.com" }`。DNS 加一条指到 Hob，反向代理把这个域名转到 Hob 的端口并保留 Host；应用在 `/<应用 id>/` 下。
  - **子域名**：`"apps": { "port": false, "url": "https://{app}.apps.example.com" }`。需要泛域名 DNS（`*.apps.example.com`）和泛域名证书，泛域名只能用 DNS 验证签（Caddy 要用带 DNS 模块的版本，或者交给 Cloudflare 这类服务代管证书）。Cloudflare 的免费证书只覆盖 `*.example.com`，不覆盖 `*.apps.example.com`，所以写成 `https://{app}-apps.example.com` 也行。反向代理要保留 Host，Hob 靠它分应用。
  - **同源**：`"apps": { "sameOrigin": true }`。不用再配别的东西，但应用网页和 Hob 同源，应用网页里的脚本能以你的身份用 Hob。只在应用只有你自己用、网页里不显示外来内容时这样设置。
  - 从旧版 compose 升级：没映射 `30149` 时应用的地址浏览器连不上。应用卡和「设置 → 应用」会说明原因，加上那一行就好。
- **Claude 订阅**：npm 或源码安装时，先在本机装好 Claude Code 并执行 `claude auth login`，再到 **设置 → 服务商** 启用 Claude 订阅。用量算在你的订阅额度里；Hob 不读取、不保存 Claude 凭证，也不直接读写 Claude Code 的会话文件。会话文件仍由 Claude Code 自己写在 `~/.claude/projects/`；同一进程内可以由 Claude Code 续接，Hob 重启或历史改写后则用 SDK 重放 Hob 自己的历史，历史图片只保留文字占位，可能多花 token。Docker 镜像不支持。
- **备份和升级**：定时备份默认关闭；在 **设置 → 存储与备份** 先填好备份目标（本地目录含挂载的 NAS、SFTP/SSH、S3 兼容存储或 WebDAV，含自签名 HTTPS 证书指纹固定）和加密口令（建议下载「恢复说明」妥善保存口令）再开启每日定时加密备份，并可按类别勾选要备份和自动清理的数据。支持在界面按类别选择恢复（先打一份恢复前快照，暂存后重启生效），也可以在停机或迁移新机器时用命令行恢复：
  ```bash
  hob restore <备份文件或 URL> [--only conversations,knowledge,avatars,skills,apps,settings]
  ```
  从 1.5 之前的版本升级会自动迁移数据目录并留一份完整备份，细节和回退方法见 [1.5.0 发版说明](https://github.com/FFatTiger/hob/releases/tag/v1.5.0)；Docker 里回退用 `docker compose run --rm hob node bin/hob.mjs layout --restore`（先停掉 Hob）。
- **命令行**：`hob status` 看各个助手在做什么、待你确认的事和应用状态（`--watch` 持续刷新，`--format waybar` 给状态栏用，`--notify` 在 Linux 上弹桌面通知）；`hob doctor` 检查 Node、数据目录和本机工具。`hob --help` 列出所有命令和常用环境变量。systemd 用户级服务模板在 `deploy/hob.service`。

### 通过反向代理部署到子路径

同一份构建可以放在根目录或子路径。以 `https://console.example/hob/` 为例，在 Nginx 的 `http` 块定义 `map $http_upgrade $hob_connection { default upgrade; '' ''; }`，在处理该域名 HTTPS 的 `server` 块中加入以下配置。

```nginx
location = /hob { return 308 /hob/$is_args$args; }
location ^~ /hob/ {
    proxy_pass http://127.0.0.1:30148/;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /hob;
    proxy_set_header Origin $http_origin;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $hob_connection;
    proxy_buffering off;
}
```

- 308 补上尾斜杠并保留查询参数。浏览器会保留 `#` 后的路由。`proxy_pass` 末尾的 `/` 让代理只剥一次 `/hob`，例如 `/hob/api/events` 转到 `/api/events`。
- 保留外部 Host（含非默认端口），由可信代理覆盖上述转发头。根部署去掉前缀头。前缀只用 `[A-Za-z0-9._~/-]`，不支持 `..`、`//`、`%` 或非 ASCII 字符。若固定 Webhook 地址，须带前缀，如 `HOB_WEBHOOK_BASE_URL=https://console.example/hob`。
- `api/events/ws` 和 `api/desktop/vnc` 需要 WebSocket 升级和原始 Origin，`api/events` 的 SSE 要关闭缓冲。PWA 和推送需要 HTTPS。同源路径之间没有多租户 Cookie 或浏览器存储隔离，只与可信站点共用同一源。

## 配置

启动参数用环境变量（`HOB_HOME/system/config.json` 里也可以写 `host`、`port` 和初始 `password`，host 和 port 以环境变量为准），其余设置都在界面里，改完立即生效。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `HOB_HOME` | `~/.hob` | 数据目录 |
| `HOB_PORT` | `30148` | 端口 |
| `HOB_HOST` | `127.0.0.1` | 监听地址 |
| `HOB_PASSWORD` | — | 登录密码，只在第一次启动时需要 |
| `HOB_APPS_PORT` | `HOB_PORT + 1`（`30149`） | 应用使用的独立 HTTP 端口；设为 `off` 关闭 |
| `HOB_APPS_URL` | — | 应用的外部访问地址（如 `https://apps.example.com` 或 `https://{app}.apps.example.com`） |
| `HOB_APPS_SAME_ORIGIN` | `false` | 设为 `1` 或 `true` 时，在 Hob 同源的 `/apps/<id>/` 下提供应用 |
| `HOB_DESKTOP_URL`、`HOB_DESKTOP_TOKEN` 或 `HOB_DESKTOP_TOKEN_FILE` | — | 由部署指定云桌面，地址和令牌都有时覆盖界面里的设置 |
| `HOB_KIOKU_URL`、`HOB_KIOKU_API_KEY` 或 `HOB_KIOKU_API_KEY_FILE` | — | 由部署指定 Kioku 记忆服务（如 `http://127.0.0.1:18920` 或 `https://kioku.example.com`）；地址和密钥都有时覆盖界面设置并切为只读 |
| `HOB_LOCAL_PI_DIR`、`HOB_LOCAL_KIOKU_CONFIG_DIR`、`HOB_LOCAL_LORE_HOME` | `~/.pi/agent`、`~/.config/kioku`、`~/.lore` | 在设置里「从本机导入」时读取的目录 |
| `HOB_BACKUP_DIR`、`HOB_BACKUP_PASSWORD` | — | 可选的本地备份目录与加密口令；设置后覆盖界面配置并切为只读 |

`HOB_HOME` 按归属分成 `system/`（配置、密钥、引擎、记忆）、`assistants/<id>/`（每个助手的对话、定时、任务和文件）、`cache/`（删了能重建）和 `archive/`。Hob 只用这个目录：本机已有的 pi、Kioku、Lore 配置不会被自动读取，要用就在设置里主动导入（或通过部署环境变量显式指定）。

## 开发

```bash
git clone https://github.com/FFatTiger/hob.git
cd hob
npm install
npm run build && npm start   # 从源码运行，等同于 hob 命令
npm run dev:server   # 后端，改动自动重载，端口 30148
npm run dev:web      # 前端，/api 代理到 30148
npm test
npm run test:visual   # 界面截图对比（基准图在 web/test/visual/__screenshots__/），-- --update 重拍基准
npm run typecheck
```

前端地址加上 `?mock=1` 会改用浏览器里的模拟后端，不需要模型和服务端，README 里的截图和动图就是这样拍的（`scripts/readme-screenshots.mjs`、`scripts/readme-animations.mjs`）。

技术栈：Node 22 + TypeScript，Hono + WebSocket 实时事件（连不上时退回 SSE），Vite + React，CSS 全部手写；智能体引擎是进程内运行的 [pi](https://github.com/earendil-works/pi) SDK。设计、数据布局和工具列表见 [docs/architecture.md](docs/architecture.md)。

### 编写和贡献插件

官方工具插件（MCP）和兼容 OpenCode 的供应商插件统一维护在 [FFatTiger/hob-plugins](https://github.com/FFatTiger/hob-plugins)。贡献插件时，fork 该仓库并新建插件目录（`plugin.json` 配 `mcp.json`，或配锁死依赖的 `providers`、`package.json` 与 `bun.lock`），运行 `node scripts/build-index.mjs` 更新索引，在 Hob 里添加为自定义插件源实测通过后提 PR。完整字段规范和安全审核要求见[插件贡献指南](https://github.com/FFatTiger/hob-plugins/blob/main/CONTRIBUTING.zh-CN.md)。

## 许可证

[Hob 社区许可证](LICENSE)：Apache License 2.0，另加几条。

- **免费**：给自己、家里人或自己的组织用，可以改，商业用途也行；没改过的可以转发。
- **要商业授权**：把 Hob 作为托管服务提供给外面的人；分发改过的 Hob，或者包含 Hob 大部分代码的产品。为了提修改而公开的分支，以及不包含 Hob 代码的插件、应用、技能，不受影响。
- **贡献**：提交贡献就表示同意它可以按这份许可证、别的条款以及在商业产品里使用，也同意以后的版本可以改许可证。

已经按 MIT 发布的版本继续是 MIT。以[许可证原文](LICENSE)（英文）为准。内置的 noVNC 客户端使用 MPL-2.0 许可证，Playwright 使用 Apache-2.0。

本项目已链接并认可 [LINUX DO 社区](https://linux.do)。

欢迎加入[微信交流群](https://github.com/FFatTiger/hob/issues/69)一起交流使用经验、反馈问题或分享插件。
