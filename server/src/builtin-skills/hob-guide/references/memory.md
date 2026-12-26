<!-- covers: settings/memory, area:memory -->

# 记忆

## 是什么

Hob 的长期记忆让所有助手共用同一份记忆库：记住用户的背景、偏好、约定和重要事实，在后续对话与任务中自动参考。提供「本地记忆」、连接「Kioku」或「Lore」记忆服务，以及「关闭」四种方式。

## 在哪

- **记忆设置**：设置 → 记忆。
- **后台功能入口跳转**：设置 → 后台功能 → 底部「自动记忆 → 记忆设置」也可直接跳到设置 → 记忆。

## 怎么用

1. **选择提供者（设置 → 记忆）**：几个人一起用的服务器上，主人以外的人用本地记忆，这一页没有别的可选。以前就接好 Kioku 或 Lore 的继续有效，可以换回本地，换回以后不能再接。
   - **本地记忆**：无需外部服务，由 `@tea-agent/pi-agent-memory` 驱动并强制锁定为纯本地模式（不发起任何外呼网络请求），数据保存在 `HOB_HOME/system/memory` 的 `MEMORY.md` 及每日日志中，使用内置 SQLite FTS5 关键词检索与每轮自动召回（动态召回注入用户上下文以保持提示词缓存稳定，并关闭文件监听与后台自动沉淀/Dream：`PI_MEMORY_BACKEND=local`、`PI_MEMORY_RECALL_INJECT=user`、`PI_MEMORY_WATCH=0`、`PI_MEMORY_AUTO_CAPTURE=0`、`PI_MEMORY_AUTO_DREAM=0`、`PI_MEMORY_IMPORT_LEGACY=1`，同时屏蔽 `PI_MEMORY_EMBEDDING_*` / `PI_MEMORY_CAPTURE_EXTRACTOR_*` / `MEM0_*`）；首次加载时会自动幂等迁移旧版 `pi-memory` 数据并备份为 `MEMORY.pi-memory.bak`，点选保存即可启用。
   - **Kioku**：填写服务地址，然后点「通过浏览器授权登录」（设备授权）或展开「手动填写 API Key」，完成后点「测试连接」并保存启用。
     - 接好 Kioku 后，可从这里看到权限（读写/只读）、允许场域、版本、「在 Kioku 中管理记忆」入口，以及待整理记忆提醒。
     - 若本地 `MEMORY.md` 里已有记录，会出现「导入本地记忆 → 一键导入到 Kioku」，原本地文件只读保留，随时可切回。
     - 若部署时通过环境变量 `HOB_KIOKU_URL` 与 `HOB_KIOKU_API_KEY` 配置，界面会标记「由部署配置」并只读展示。
   - **Lore**：选择「Lore 云服务」（`https://api.loremem.com`）或「自部署」填写服务地址与 API Token，点「测试连接」并保存；下方「本机配置 → 从本机导入」可读取本机已有的 Lore 连接配置。
   - **关闭**：助手不使用长期记忆，也不在后台自动写入记忆。
2. **记忆写入与自动提取**：使用本地记忆时默认关闭插件后台自动沉淀（由助手按需显式调用本地记忆工具写入）；使用 Kioku 或 Lore 时，助手会在对话和任务中把值得保留的信息同步到记忆服务；长对话触发压缩前，Hob 也会向当前记忆提供者发一次压缩前通知（与压缩方式无关，智能压缩和基础压缩都发；本地记忆只提取用户本人明确表达长期要求的那一句记入当日日志，排除问句、转述与群内其他助手发言；Kioku 与 Lore 会收到压缩前事件，不支持、异常或超时时自动跳过、不阻塞压缩）；想完全停止时在「设置 → 记忆」切到「关闭」。

## 助手能代办什么

- **查看与切换提供者**：主助手可用 `show_settings` 查看当前记忆配置，并用 `update_settings`（`memory` 块）切换提供者（本地记忆 / Kioku / Lore / 关闭）或修改服务地址。
- **密钥处理**：需要填写 Kioku API Key 或 Lore API Token 时，助手调用 `request_secret` 让你在卡片上填，加密保存在本机，不经过聊天。
- **记忆操作**：使用本地记忆时，助手可用本地记忆工具进行检索、列举、读取、历史查询、写入、日志记录、更新和遗忘；接好 Kioku 时，助手可用 `kioku_boot`、`kioku_search`、`kioku_get`、`kioku_history`、`kioku_browse`、`kioku_create`、`kioku_update`、`kioku_delete` 等工具读写记忆；启用 Lore 时使用 Lore 工具与 Lore 技能。
- **只能界面做的事**：Kioku 的「通过浏览器授权登录」设备授权流程、Kioku「一键导入到 Kioku」、Lore「从本机导入」、以及被 `HOB_KIOKU_URL` / `HOB_KIOKU_API_KEY` 部署变量锁为只读时的修改。

## 常见情况

- **测试连接提示「公网地址必须使用 https」**：Kioku 和 Lore 出于安全考虑，明文 `http` 仅允许本机或局域网地址，公网地址需使用 `https`。
- **一键导入到 Kioku 按钮不可点**：提示「当前 Kioku API Key 为只读权限，无法写入，不能导入本地记忆」，需换用带写入权限的 Key 或重新授权。
- **提示「未找到可导入的配置」**：从本机导入 Lore 时，检查本机对应配置目录（默认 `~/.lore` 或 `HOB_LOCAL_LORE_HOME`）是否存在有效配置。
- **Kioku 浏览器授权过期或失败**：设备授权有超时时间，提示「授权已过期」或「授权已被拒绝」时重新点「通过浏览器授权登录」即可。
