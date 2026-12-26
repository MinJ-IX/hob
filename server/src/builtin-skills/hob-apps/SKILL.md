---
name: hob-apps
description: 写一个应用、改已有应用的程序，或者给应用换图标、换谁能打开之前读：端口、数据放哪、程序里怎么调你的工具、怎么确认它在干活、图标怎么做。
metadata:
  title: 做应用
  requires: exec
  # 2026-12-16 核过：补齐保留环境变量清单、$notify/$handoff 脱敏、网页安装/更新快照钉住、scriptToolList 白名单与安装失败清理密钥
  # 2026-12-16 核过：844c24c5 仅在 app-market.ts 缓存市场目录快照摘要，不影响写应用规范。
  # 2026-12-18 核过：应用 zip 导出、上传预览、确认安装与清单脱敏
  # 2026-12-21 核过：应用访问审批会使同会话的旧路由审批过期，应用操作说明不变。
  # 2026-12-22 核过：apps-tools.ts 的访问确认卡改走统一的出卡入口，用户刚发来新消息时先不出卡；写应用的规范不变。
  # 2026-12-22 核过：应用记录和密钥改存数据库，应用自己的数据目录 HOB_APP_DATA 和写法不变。
  # 2026-12-22 核过：应用和安装命令改从执行接口起进程，服务器版在用户自己的容器里跑；端口、数据目录、环境变量和写法不变。
  # 2026-12-22 核过：几个人共用一台服务器时，同时运行的应用可以有上限，到了启动会报错说明；写法不变。
  # 2026-12-22 核过：应用里调用工具时，插件的钩子也会先过一遍，拦下的照普通工具报错返回；写法不变。
  # 2026-12-22 核过：script-tools.ts 只改了工具服务没起来时下次再试，tools 的用法不变。
  # 2026-12-24 核过：app-cards.ts 只把算卡片版本号的函数给别的卡共用，应用的写法不变。
  # 2026-12-25 核过：app-publish.ts 只改了官方源是静态市场时发布仍指向 GitHub 仓库地址，应用的写法和发布流程不变。
  # 2026-12-25 核过：apps.ts 补了经 Tailscale 打开 Hob 时独立端口应用走 8443 的地址解析，应用的写法和工具不变。
  checked: 2026-12-25 17:05
  sources: server/src/apps-tools.ts server/src/apps.ts server/src/app-env.ts server/src/app-cards.ts server/src/search-market-apps.ts server/src/app-market.ts server/src/app-zip.ts server/src/app-publish.ts server/src/app-manifest.ts server/src/secret-scan.ts server/src/zip.ts server/src/app-icon.ts shared/app-icons.ts server/src/script-tools.ts
---

# 做应用

应用是 Hob 一直替用户跑着的程序（提供网页或后台服务），跑在 Hob 这边，也可以跑在用户接进来的电脑上；需要在云桌面容器的 X11 屏幕内持续运行的非浏览器 GUI 软件由 `desktop_app` 托管，与这里区分。这里写 Hob 应用要照着什么来、怎么启动和确认、谁能打开、图标怎么做。

## 程序怎么写

- 一个应用一个目录（start_app 的 dir），里面放代码。数据写到环境变量 HOB_APP_DATA 指向的目录：重启、改代码和更新都不会动它。
- 带网页的（web 为 true）：程序从环境变量 PORT 读端口，监听 127.0.0.1:$PORT。用户从 Hob 给的固定地址打开它，这个地址通常带一段路径前缀，所以网页里的链接和请求用相对路径（写 `api/list`，不写 `/api/list`）。
- 网页只有静态文件、不需要后端时不填 command，Hob 直接提供 dir 里的文件，index.html 是首页。
- 不带网页的不填 web，command 启动一个一直干活的进程。
- 进程退出了 Hob 会自己重启它；短时间里连着退出几次，会停在「出错」，你会收到消息和最后的输出。
- 需要外部密钥或可调参数时，从环境变量读取，并把它们声明在应用目录的 `app.json` `config` 里（密钥项标 `sensitive: true`，必填项标 `required: true`）。`PORT`、`HOB_*`、`PI_*`、`PATH`、`NODE_OPTIONS`、`LD_*`/`DYLD_*`、`npm_config_*`、`GIT_*`、`PYTHON*`、`PERL5*`、`RUBYOPT`、`LUA_INIT*`、`LESSOPEN`/`PAGER`/`EDITOR`/`VISUAL`、代理（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`）与证书（`NODE_EXTRA_CA_CERTS`/`SSL_CERT_*`）等系统保留或注入变量不能用作应用配置键。用户也可以在应用页「环境变量」中修改配置或添加自定义环境变量（敏感项加密保存，日志和 `$notify`/`$handoff` 转发自动脱敏）。

## 市场应用与环境变量工具

- **先找现成的再自写**：需要常见网页或后台应用时，先用 `search_market_apps` 查已配置市场源里有没有现成应用（查看来源、版本、是否已安装和 `app.json` 所需配置项）。
- **安装必须经用户确认**：查到合适应用后，用 `install_market_app` 发一张安装确认卡请用户确认并填写敏感项/证书或调整非敏感预填值；工具本身不会静默安装，也不能传入 `sensitive: true` 或 `type: "file"` 的值。
- **查看与配置已有应用环境变量**：
  - `show_app_env` 查看某个应用的声明配置、缺项与自定义环境变量清单（敏感项只显示是否已设置，不返回明文）。
  - `update_app_env` 直接增删改非敏感声明配置与非敏感自定义环境变量（运行中默认自动重启，未运行只保存不启动；不会覆盖或删除已有敏感项）。
  - `request_app_secrets` 发一张安全配置卡请用户在界面填写或清理敏感配置、敏感自定义环境变量或文件/证书（内容直入本机加密密钥库，不经过对话与助手上下文）。

## 导出与从 zip 安装

- 应用详情页可「导出成 zip」，复用发布的排除和密钥扫描：运行数据、`.env*`、依赖、日志、数据库、超大文件和目录外符号链接不进包；发现密钥会列出文件、行号和类别并停止导出。
- 没有 `app.json` 的助手自制应用会根据应用记录生成清单，版本默认是 `0.1.0`，命令中指向应用目录内的绝对路径会改成相对路径，目录外的路径会停止导出。清单中的敏感配置默认值会去掉，应用访问密钥和运行数据不会导出。
- 插件页的「从 zip 安装插件或应用」会自动识别应用包。先解压和校验并暂存预览，展示来源「本地文件」、命令、配置和权限提醒；确认前不运行命令、不登记应用，确认后才选择助手、配置、setup 和启动。取消或过期清理暂存，本地安装不从市场更新。


## 程序里调用你的工具

- 用 node 运行的 JS 里，全局对象 tools 就是你能用的工具，包括插件的：await tools.工具名({ 参数 })。应用里只提供可脚本化的本机/插件工具加上 `$notify`、`$handoff`，不含云桌面工具，也不含任何应用管理/市场安装/环境变量/设置/敏感填卡工具（如 `search_market_apps`、`install_market_app`、`show_app_env`、`update_app_env`、`request_app_secrets`、`start_app`、`stop_app`、`show_app`、`set_app_icon`、`delete_app` 等）；不确定有哪些用 `tools.$list()` 看。
- `tools.$notify({ text: 文字 })` 把一句话发到对话提醒用户；`tools.$handoff({ text: 文字 })` 把这件事交给你处理，程序自己定不了的事用它。
- 别的语言写的程序，向环境变量 HOB_TOOLS_URL 发 POST 调用同一批工具，包括 $notify 和 $handoff：请求头 `Authorization: Bearer $HOB_TOOLS_TOKEN`，JSON 请求体 `{ name, args }`，返回 `{ value }`；出错时状态码不是 2xx，返回 `{ error }`。

## 放在用户的电脑上跑

用户接进了自己的电脑时，应用可以放在那台上：start_app 的 dir 写成「电脑 id:/绝对路径」，command 就在那台电脑上执行，网页照样从 Hob 给的地址打开。程序要用那台电脑上的文件、装好的软件，或者只有那台连得到的网络（比如家里的设备），就放过去；用不到这些的放在 Hob 这边，电脑关着也照常运行。

- 程序的写法不变：端口读 PORT，数据写 HOB_APP_DATA，tools 照常能用。那边的数据目录在 `~/.hob-connect/data/` 下面，show_app 会写出完整路径。
- 一定要有 command：Hob 读不到那边的静态文件。只有静态网页的，在那边起一个网页服务，或者把文件复制到 Hob 这边。
- 环境变量是那台电脑登录以后的那一套，加上应用自己的配置；Hob 设置里的代理不带过去。
- 电脑离线时应用停着，不算出错，连上以后自动再起；autostart 为 false 的要手动启动。
- 先用命令和文件工具在那台电脑上把程序写好、试跑通，再用 start_app 启动。没有现成项目的，在用户的家目录里新建一个文件夹放代码，把位置告诉他；`~/.hob-connect` 是连接程序自己的目录，代码不放在那里。
- 导出成 zip 和发布到市场要读整份代码：先用 copy_files 复制到 Hob 这边，从那一份启动。

## 启动、确认、修改

- 用 start_app 启动。启动以后用 show_app 看它的状态和最近的输出；带网页的，请求一次它的页面和接口，看返回对不对；云桌面开着时，start_app 和 show_app 还会给一个带登录的地址，用云桌面的浏览器打开就看得到页面实际的样子；会定时干活的，等它干完一轮，看结果是不是你要的。确认它真的在照预期干活，再告诉用户。
- 改了代码或参数，start_app 传 app 填它的 id 重启。
- 如果 `app.json` 里有 `required: true` 的配置项还没填，`start_app` 会把应用登记为已停止并返回缺项键名。这时非敏感项可用 `update_app_env` 协助填写，敏感项用 `request_app_secrets` 发安全配置卡请用户填写，或引导用户在应用页「环境变量」里补齐后点启动，不要让用户在对话里发密钥。
- autostart 默认是 Hob 重启后自动拉起来；用户只是偶尔打开用一下的，填 false。

## 谁能打开

应用默认只有登录 Hob 的用户能打开。要让别人打开，用 start_app 的 access 请用户确认：给几个认识的人用选 key（带密钥的链接才打得开），任何人都能打开选 public。两种都会让 Hob 以外的人看到里面的内容。

用户答了确认卡以后，Hob 会把用户选了什么、应用现在的访问方式交回来：选了「先不用」就还是只有登录 Hob 的用户能打开；选了就按新的访问方式生效。选 key 时带密钥的链接在 Hob 的应用页复制，交回来的消息里不带密钥本身。

## 图标

图标是用户在应用列表、对话里的卡片和手机主屏幕上认出这个应用的样子。start_app 的 icon 可以填三种，set_app_icon 给已有的应用换，不用重启：

- **预设**：填一个名字，Hob 画成白色线条配一块底色。名字有：app 应用、money 记账/钱、checklist 清单/打卡、calendar 日历/日程、chart 图表/统计、inventory 库存/箱子、orders 订单/购物、map 地图/出行、photos 照片/相册、doc 文档/笔记、reading 阅读/订阅、monitor 监控/状态、server 服务器/机器、download 下载、music 音乐、video 视频、chat 聊天/消息、form 表单、tools 工具、home 家、health 健康、study 学习、weather 天气、clock 时钟/提醒、code 代码、game 游戏、links 链接/导航页、mail 邮件、people 联系/人员、palette 画图/设计。
- **自己画**：在应用目录里写一个 SVG 文件，icon 填它的相对路径（如 `icon.svg`）。画成一整块方形：自己带底色，图形简单、线条粗，缩得很小也认得出，画的是这个应用自己的主题。
- **生图**：icon 填 generate_image 返回的绝对路径。生图要花用户的钱，也要等一会儿。

怎么选：预设画的是一类用途，几个应用选了同一个预设，用户在列表里就分不出谁是谁；自己画一个不花钱，画的是这个应用自己的东西，最好认。应用有自己的主题时自己画；用途就是预设画的那一类、预设里正好有对得上的，用预设；用户想要一张更精致的图当图标时生图。
