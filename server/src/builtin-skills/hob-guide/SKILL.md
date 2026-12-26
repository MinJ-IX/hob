---
name: hob-guide
description: 用户问 Hob 自己的功能怎么用、在哪设置、某一版更新了什么，或者要你帮他调整、操作 Hob 本身（换模型、接服务商、开关功能、备份恢复、更新）之前读：每项功能是什么、在界面哪里、你能直接代办哪些。
metadata:
  title: Hob 使用手册
  # 2026-12-22 核过：临时云桌面屏幕原地转为长期屏幕（screen-promote）、启动窗口保护与文案统一；共享 Cookie 同步不带一次性反爬/WAF Cookie，屏幕有人看或自动化在用时暂停后台同步、空下来再合并
  # 2026-12-22 核过：加了聊天渠道和写渠道插件两篇
  # 2026-12-22 核过：结构化数据和对话搬进 system/hob.db，存储与备份、密钥保存位置的说法已改；其余功能的用法不变。
  # 2026-12-22 核过：命令、插件服务、文件读取改走执行接口（服务器版每人一个容器），界面和用法不变。
  # 2026-12-22 核过：服务器版每人一个云桌面，云桌面一篇已加
  # 2026-12-23 核过：新装第一次打开时取浏览器的时区（通用设置一篇已改）；右栏忙闲、状态行和首页建议只改显示，用法不变。
  # 2026-12-23 核过：加了接入自己的电脑一篇；工作目录可以选电脑上的文件夹
  # 2026-12-23 核过：存储与备份一篇加了数据目录换位置后路径自动更新
  # 2026-12-23 核过：加了管理员提供的图像生成和语义检索、能不能用自己的 Key（账号与多用户、搜索与生图、知识库、记忆几篇）
  # 2026-12-23 核过：注册方式加了「谁都能注册、凭邀请码开通」（账号与多用户一篇）
  # 2026-12-23 核过：几个人共用的服务器上，服务商页多了内置的那一家、三页改成只读显示、服务名称和客服的称呼（账号与多用户、搜索与生图、知识库、服务商与模型几篇）
  # 2026-12-23 核过：加了「给家人同事开账号」一篇（设置 → 多用户）
  # 2026-12-23 核过：托管服务才有的内容拿掉了（账号与多用户两篇），其余功能的用法不变
  # 2026-12-23 核过：登录页标语换成英文，手册没有写到，用法不变
  # 2026-12-23 核过：打开 Hob 和后台巡视时读得更少；恢复备份时，备份里带的任务工作目录和指向文件夹的链接会一起放回去。各篇的用法不变
  # 2026-12-23 核过：注册页上选填的邀请码挪到最后，手册没有写到，用法不变
  # 2026-12-23 核过：聊天渠道三篇逐句对照代码，改了配对码的位置、哪些不响铃、话题串能做什么、代理对谁有用、插件几个工具的参数
  # 2026-12-24 核过：内置的联网搜索在自己的服务商都失败时也用（搜索与生图一篇）；多用户时左下角是账号头像，设置在它的菜单里（首页与导航、通用两篇）
  # 2026-12-24 核过：账号页能绑定和解除第三方登录（账号一篇已加）
  # 2026-12-24 核过：外观一篇补了浏览器固定深浅时「跟随系统」不变的原因；这次改的卡片宽度、按钮和颜色手册里没有写到
  # 2026-12-24 核过：共用模型的额度改成按月算，搜索和图像次数还是按天（账号与多用户两篇已改）
  # 2026-12-24 核过：主助手能在对话里接入、改名、限定、移除电脑（接入自己的电脑一篇已改）
  # 2026-12-24 核过：主助手记规则后会被提醒哪些事有设置管着，规则一篇加了规则和设置的不同
  # 2026-12-24 核过：账号菜单里点自己的名字进账号（账号一篇已改）；对话列表多了未读条数
  # 2026-12-24 核过：主助手能在对话里接聊天渠道、改线路，线路能改名（聊天渠道两篇已改）
  # 2026-12-25 核过：状态行在想的时候只写「正在思考…」这类说法，和「查看过程」一条写的一致；多人服务器上的其他账号只从主助手开始，手册没有写到，用法不变
  # 2026-12-25 核过：多用户收简单了，注册只有开和关，没有邀请和额度，加人靠登录系统（账号与多用户两篇重写，搜索与生图、知识库、服务商、消耗、云桌面几篇去掉相关的话）
  # 2026-12-25 核过：群也能置顶、取消置顶，置顶存在服务器上（首页与导航一篇已改）
  # 2026-12-25 核过：在网页上编辑一条登录会保留它的其余网址，用法不变
  # 2026-12-25 核过：自带密码库数据搬进 system/hob.db（system/passwords.json 密文）、进程内运行、未加密备份默认排除，存储与备份一篇已改
  # 2026-12-25 核过：自带密码库界面移至「设置 → 密码」（云桌面与填写登录、插件与市场两篇已改）
  # 2026-12-25 核过：官方插件市场改为静态索引（format: 1）与签名校验、按需取包、无缓存退回 GitHub 仓库、多人服务器共用官方缓存与 offersPlugin 准入（插件与市场一篇已改）
  # 2026-12-25 核过：新增「远程访问」一篇（通过 Tailscale serve / funnel 开关远程访问与容器用法），接入电脑一篇补充 Hob 地址选择说明
  checked: 2026-12-25 18:47
  sources: server/src/router.ts server/src/approval-answer.ts server/src/proactive.ts server/src/proactive-tools.ts server/src/feed.ts server/src/feed-watch.ts server/src/jobs.ts shared/proactive.ts web/src/settings-nav.ts web/src/route.ts web/src/components/ web/src/run-steps.ts server/src/settings-areas.ts server/src/settings-tools.ts server/src/auth/multi-user.ts server/src/imports.ts server/src/oauth-policy.ts server/src/providers.ts server/src/pi.ts server/src/secrets.ts server/src/passwords.ts server/src/backup-archive.ts server/src/backup-restore.ts server/src/relocate.ts server/src/db-remote.ts server/src/file-mirror.ts server/src/storage-files.ts server/src/storage-cli.ts server/src/desktop-tools.ts server/src/desktop-agent-glow.ts server/src/desktop-browser-activity.ts server/src/desktop-browser-ui.ts server/src/desktop-screen-tools.ts server/src/desktop-files.ts server/src/desktop-windows.ts server/src/desktop-screens.ts server/src/desktop-browser-observe.ts server/src/login.ts server/src/login-flow.ts server/src/app-env.ts server/src/app-cards.ts server/src/search-market-apps.ts server/src/compaction/ server/src/memory/pre-compact.ts server/src/memory/providers/ server/src/desktop-proxy.ts shared/plugin-hooks.ts server/src/plugin-hooks.ts server/src/channels/ server/src/computers/ server/src/tailscale.ts server/src/hob-address.ts desktop/ server/src/plugin-sources.ts server/src/plugin-store.ts server/src/quota.ts server/src/search-plugins.ts
---

应用、卡片、技能、脚本另读专门技能。

- 首页与导航：布局、搜索、收藏 `references/home-and-nav.md`
- 服务商与模型：服务商、导入、思考档 `references/models-and-providers.md`
- 助手：新建、职责、能力、归档 `references/assistants.md`
- 群与话题：建群、成员、发言、群技能 `references/groups-and-topics.md`
- 任务与交付：任务、待办、卡片、文件 `references/jobs-and-interactions.md`
- 定时任务：cron、提醒、检查脚本 `references/routines.md`
- Webhook：外部触发、投递记录 `references/webhooks.md`
- 规则：作用域规则、执行确认 `references/rules.md`
- 技能：作用域、版本、导入、沉淀 `references/skills.md`
- 记忆：本地、Kioku、Lore、导入 `references/memory.md`
- 知识库：上传分类、绑定、检索 `references/knowledge.md`
- 搜索与生图：联网搜索、抓取、生图 `references/search-and-image.md`
- 云桌面与登录：多屏、代理、文件、登录 `references/desktop-and-login.md`
- 接入自己的电脑：在对话里接入、从一台去接另外几台、绑定文件夹 `references/computers.md`
- 插件与市场：安装、MCP、服务商、市场源 `references/plugins-and-market.md`
- 插件自动运行：给插件写钩子、清单、返回、调试 `references/plugin-hooks.md`
- 应用：长期服务、网页、环境变量、市场 `references/apps.md`
- 聊天渠道：在对话里接入聊天软件，线路、配对、话题、命令 `references/channels.md`；自带的平台怎么建机器人 `references/channel-setup.md`；写一个新聊天平台的插件 `references/channel-plugins.md`
- 远程访问：通过 Tailscale serve / funnel 开关远程访问、容器用法 `references/remote-access.md`
- 动态与主动联系：动态、关注、主动准备与额度、反馈、安静时段 `references/feed-and-proactive.md`
- 外观与头像：主题配色、语言、头像 `references/appearance.md`
- 通知与主屏幕：推送、设备、主屏幕 `references/notifications-and-pwa.md`
- 消耗、清理与备份：花费、清理、备份恢复 `references/usage-storage-backup.md`
- 通用、密码与更新：时区、代理、改密、更新 `references/general-auth-about.md`
- 版本变化：每一版的新增、改动、升级和退回要注意的 `references/changelog.md`
- 给家人同事开账号：开放注册、登录系统、共用模型、停用 `references/multi-user.md`
