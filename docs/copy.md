# 界面文字规范

界面、通知、错误提示、对话里系统生成的提示行、使用文档，一律用规范的书面中文：简洁、准确，不用口语词。助手的回复也按这个要求写（提示词里写明）。

## 原则

- 用书面词，不用口语词：「执行任务」不说「干活」，「确认」不说「拍板」，「受阻」不说「卡住」。
- 一句话说清用途，不解释实现。设置项的说明写「这一项决定什么」。
- 错误提示写清发生了什么、怎么处理：「保存失败：时区无效。」「无法连接到 Hob，请检查网络或确认服务已启动。」
- 动作用统一的动词：创建、保存、删除、运行、停止、查看、生成、分派、确认、取消。
- 不出现底座的名字（pi）。
- 不用破折号，不用感叹号，不加语气词。

## 术语

| 不要写 | 写成 |
|---|---|
| 干活（模型角色） | 任务执行 |
| 默认干活模型 | 默认任务模型 |
| 派活、派任务 | 分派任务 |
| 能派的模型 | 可分派的模型 |
| 定位（模型的一句话说明） | 用途说明 |
| 同时干活数 | 最大并行任务数 |
| 多久没动静算卡住 | 无响应判定时间 |
| 正在做 | 进行中的任务 |
| 现在没在干活 | 当前没有进行中的任务 |
| 看过程 | 查看详情 |
| 看（动作） | 查看 |
| 发（文件、消息） | 发送 |
| 开话题 / 开新话题 | 创建话题 / 创建新话题 |
| 工作记录（全部任务） | 任务记录 |
| 等你批 | 待确认 |
| 完成 | 已完成 |
| 卡住 | 受阻 |
| 规矩 | 规则 |
| 所有助手共用的规则 | 全局规则 |
| 全局 allow 规则 | 一律照做 |
| 要先问你 / 先问 | 执行前确认 / 需确认 |
| 直接做 | 直接执行 |
| 刚改 | 最近修改 |
| 需要我回答或做完时通知我 | Notify me when it needs an answer or finishes |
| 一句话职责 | 职责简介 |
| 关于你 | 个人信息 |
| 分出助手 / 分出去 | 创建专属助手 |
| 带走 N 段对话 | 迁移 N 段对话 |
| 定时 | 定时任务 |
| 到点了 | 开始本次运行（对话里那一行）；带检查脚本的写「检查到新内容」（它一直在按时检查，这一行是检查有了结果）；给模型的提示照旧写「已到执行时间」 |
| 要做什么 | 任务内容 |
| 什么时候 | 执行时间 |
| 试跑一次 | 立即运行 |
| 试一张 | 生成测试图片 |
| 发一条测试 | 发送测试通知 |
| 没建成 / 删不掉 / 没起来 | 创建失败 / 删除失败 / 启动失败 |
| 连不上 | 无法连接 |
| 用完了 / 满了 / 到上限了 | 已用完 / 已满 / 已达上限 |
| 今天的次数、明天恢复 | 今日次数、明日恢复 |
| 这个月的额度、下个月恢复 | 本月额度、1月5日恢复（写出哪一天） |
| 想加额度，找管理员 | 如需提升额度，请联系管理员（服务方的称呼用 `shared/service.ts` 的 `staff()`、`provided()`，不写死） |
| 给大家用 / 不给用 | 设为共用、可用 / 停止共用、不可用 |
| 关掉、停掉、删掉 | 关闭、停止、删除 |
| 登录着的设备、这台设备 | 已登录的设备、当前设备 |
| 过一会儿再试、等别人用完 | 请稍后再试 |
| 服务的主人 | 服务所有者 |
| 有新版本 · 刷新 | 有新版本，点击更新 |
| Skill / skills（功能名称） | 技能 |
| 搜索能力（设置分区） | 联网搜索 |
| 搜索供应商 / 搜索引擎服务 | 服务商 |
| 生图（设置分区、助手能力） | 图像生成 |
| 生图（一次动作） | 生成图片 |
| 聪明（程度、档位） | 智能（较强 / 强 / 最强） |
| 改文件 | 修改文件 |
| 工作（设置分区） | 任务 |
| 跑 / 读 / 写 / 改 / 搜 / 找 / 看（任务过程里的动作） | 运行 / 读取 / 写入 / 修改 / 搜索 / 查找 / 列出 |
| 事项 / 待办清单 / 拆出来的子任务 / 完成标准 / 检查结果 | 待办（一个会话一份，每项只有做什么和做到哪儿：未开始 / 进行中 / 已完成） |
| 头像系列（界面上的） | 头像（一套头像是形象 × 画风，分两行选） |
| 挂着的小程序 / 后台程序 | 应用（助手替你一直挂着的程序，带不带网页都叫应用） |
| 密码 / 口令（打开应用用的） | 访问密钥 |
| 后台功能（不用你开口、自己调模型的功能） | Background features |
| 推荐提问 / 首页推荐 | Follow-up suggestions / Home suggestions |
| 话题自动起名 | Auto-name topics |
| 头像标志物 | Avatar emblem |

表里没有的词，按同样的标准选：正式软件产品的设置页、提示里会怎么写，就怎么写。

## 角标和点

界面上不写文字的小标记，只有下面几种含义，按要你动手的程度排：

| 意思 | 画法 | 用在哪 |
|---|---|---|
| 等你处理 | 橙色（`--accent`）实心。有件数写件数，没有件数写「?」 | 头像右下角、话题行、首页和「动态」的导航格、手机标签栏 |
| 有新东西没看 | 墨色（`--text`）实心。有件数写件数，没有件数写一个小圆点 | 列表行右边和置顶头像右上角的未读消息、未读动态、插件和设置的新版本 |
| 做完了没看 | 绿色（`--ok`）的对勾 | 头像右下角；置顶头像上已经有未读数字时不再挂 |
| 进行中 | 蓝（`--live`）的转圈或三个点，不写件数；灰色只留给排队、闲着 | 头像右下角、话题行、群成员行、群信息页的状态 |
| 出错 | 红色（`--danger`），只给受阻和失败 | 头像的「!」、应用失败、头像生成失败 |

- 同一件事在列表、竖栏、标签栏、头像上用同一种。
- 竖栏和标签栏有件数时写数字，没有件数时用点。
- 不再新加颜色，不新加别的含义（进行中的蓝 `--live` 单独一个变量，不跟主题强调色走）。带文字的「已连接」「出错」「进行中」这类状态标签不算角标。
- 鼠标悬停和读屏用完整的句子说明，比如「等你处理」「3 条未读」。

## English

### Principles

- Keep wording short and plain, using sentence case: `Add provider`, not `Add Provider`.
- Explain what happened and how to recover in errors, such as `Couldn't save: invalid time zone.` and `Can't connect to Hob. Check your network or make sure the server is running.`
- Use consistent action verbs: Create, Save, Delete, Run, Stop, View, Generate, Assign, Confirm, Cancel.
- Do not use exclamation marks or mention the engine name.
- Use an ellipsis for an active state, such as `Saving…`.
- Write natural English rather than translating word for word.

### Terms

| 中文 | English |
|---|---|
| 更多设置 | More settings |
| 邮箱 / 应用专用密码 | Email / App password |
| 插件 / 市场 / 已安装 | plugin / marketplace / installed |
| 配置（插件的一套独立配置） | configuration (an independent plugin configuration) |
| 连接 / 已连接 / 待配置 / 需要重新登录 / 重新连接 | connect / connected / setup required / sign in again / reconnect |
| 只读 / 会改动 / 回调地址 | read-only / makes changes / callback URL |
| 助手 / 主助手 | assistant / main assistant |
| 任务 / 任务卡 / 任务记录 | job / job card / job history |
| 应用 / 应用地址 / 应用端口 | app / app address / app port |
| 访问密钥（有密钥的人才能打开的应用） | access key |
| 转交 / 转交卡 | delegation / delegation card |
| 定时任务 / 立即运行 / 检查脚本 | schedule / Run now / check script |
| 规则 / 全局规则 | rule / global rules |
| 执行前确认 / 直接执行 | Ask first / Go ahead |
| 技能 / 沉淀技能 | skill / save as a skill |
| 通用技能 / 本群技能 / 你的技能 | shared skill / group skill / your skill |
| 职责简介 / 详细职责 | role / responsibilities |
| 补充提示词（助手） | Additional prompt |
| 头像系列 | Avatar style |
| 头像 | Avatar |
| 预设头像 | Preset avatar |
| 自定义头像 | Custom avatar |
| 形象 | Look |
| 画风 | Style |
| 原画风 | Original style |
| 现在的头像 / 原来的头像（详情页左边的那个） | Current avatar / Original avatar |
| 构思 / 构思表 | concept / concept table |
| 基准 / 全家福 | lead / lineup |
| 头像特征 / 标志物 / 代表色（助手设置里只在画头像时用的一项） | Avatar traits / Emblem / Color |
| 界面样式 / 圆角 / 平铺 | Layout style / Rounded / Flat |
| 外观（设置分区） | Appearance |
| 个人信息 | About you |
| 网络代理 | Network proxy |
| 不走代理的地址 | Bypass proxy for |
| 共用模型 / 额度（几个人共用一台服务器时） | shared models / quota |
| 群 / 群主 / 成员 | group / owner / member |
| 话题 | topic |
| 单会话 / 多话题 / 主对话 | Single conversation / Topics / Main conversation |
| 待办 / 一项待办 | To-dos / to-do item |

| 服务商 / 对话模型 / 任务模型 / 可分派的模型 / 用途说明 / 思考档 | provider / chat model / job model / assignable models / when to use / thinking level |
| 辅助 / 动态 / 整理（后台功能模型分类） | Assist / Feed / Upkeep |
| 压缩方式 / 智能压缩 / 基础压缩 | Compaction / Smart compaction / Basic compaction |
| 跟随对话模型 / 跟随任务执行模型 | Follow the chat model / Follow the job model |
| 知识库 / 记忆 / 联网搜索 / 图像生成 / 云桌面 / 页面 / 用量 / 通知 | knowledge base / memory / web search / image generation / cloud desktop / page / usage / notifications |
| 最大并行任务数 / 无响应判定时间 | max parallel jobs / stall timeout |
| 归档 / 收起（助手） | archive / hide |
| 排队中 / 进行中 / 等助手回复 / 已完成 / 受阻 / 失败 / 已停止 | Queued / In progress / Waiting for assistant / Done / Blocked / Failed / Stopped |
| 等你处理 / 已中断 / 已退回 / 已被你接手 | Waiting for you / Interrupted / Returned / Taken over by you |
| 未开始 / 等前面的 / 待开始 / 进行中 / 已完成 / 受阻 / 待你执行 | Not started / Waiting on earlier items / Ready / In progress / Done / Blocked / Your turn |
| 关闭 / 最低 / 低 / 中 / 高 / 很高 / 最高 | Off / Minimal / Low / Medium / High / Very high / Max |

### Badges and dots

Unlabelled markers on the interface mean only one of the following. They are ranked by how much they need from you:

| Meaning | Look | Where |
|---|---|---|
| Waiting for you | Solid accent color (`--accent`). Shows a count when there is one, otherwise `?`. | Avatar corner, topic rows, Home and Feed in the nav, mobile tab bar |
| New and unread | Solid green (`--ok`). Shows a count when there is one, otherwise a small dot. | Check mark on avatars, unread messages, unread feed items, plugin and app updates |
| In progress | Blue (`--live`): a spinner or three dots, never a count. Gray is only for queued or idle. | Avatar corner, topic rows, group member rows, group status |
| Error | Red (`--danger`), only for blocked and failed. | `!` on an avatar, failed apps, failed avatar generation |

- The same meaning uses the same marker in lists, the rail, the tab bar and on avatars.
- The rail and tab bar show numbers when there is a count, and dots when there is not.
- Do not add more colors or meanings (the in-progress blue `--live` has its own variable and does not follow the theme accent). Status labels with words ("Connected", "Error", "In progress") are not badges.
- Hover text and screen readers spell out the meaning, such as "Waiting for you" and "3 unread".
