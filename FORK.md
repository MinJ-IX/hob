# 二开说明（MinJ-IX fork）

本仓库是 [FFatTiger/hob](https://github.com/FFatTiger/hob) 的 fork，基线 v1.33.0。
上游代码保持原样，本 fork 的改动都在 `main`。

## 新增功能

### 1. 主动联系模型

入口：设置 → 模型 → 后台功能 → 主动联系

主动联系（巡检）那一轮可以用单独选的模型，不占对话主力模型；不选则跟随对话模型。

### 2. 视图模型

入口：设置 → 模型 → 视图模型

对话或任务模型不支持图片时，先把图片交给视图模型转成文字描述再交给主模型；覆盖对话附件、事件附件、read 读图、桌面截图、任务附件。未设置时保持原有行为。

### 3. 自定义联网搜索

入口：设置 → 联网搜索 → 添加自定义搜索

可接入任意第三方 HTTP 搜索接口：服务地址（支持 `{query}`、`{count}`）、GET/POST、请求体 JSON 模板、API Key 请求头、结果路径与字段映射；API Key 存在本机 secrets。

### 4. 浏览器模型（Jev）

入口：设置 → 模型 → 浏览器模型（Jev）

默认关闭，关闭时行为与原版一致。开启后桌面会话多出 `jev_browser` 工具：浏览器操作先由决策模型（SystemOne 格式）逐步决策（第一层），主模型垫底（第二层）。服务地址与模型可配，默认 `gemini-decision-1`，兼容 `/v1/systemone`、`/v1/decisions`、`/v1beta/decisions`。填表（TYPE_TEXT）不硬编码、不猜测：可另配 OpenAI 兼容文本模型，不配则用「后台功能 → 辅助」模型（跟随对话模型）。API Key 存本机 secrets，不回显。

v2 决策层：快照收全页交互元素（穿透 open shadow DOM 和同源 iframe），视口外、被遮挡、禁用分别标记（» / ⊘ / ⊗），排序后截断到 150 个；滚动不算页面变化；视口外元素点击前先滚入视口再重测遮挡；步数、决策次数、连续无变化、总时长（默认 180s，可传 `timeout_sec`）四个预算分开；BLOCKED 前自动下滚扫描最多 3 屏，内部页（chrome:// 等）直接返回 `internal_page`；DONE 可带确定性核对（url/text/element/value），不满足则继续；交回主模型的报告含每步耗时、置信度、结果和总耗时统计。

v2.1：同一动作（含 fill 文本、select 值，scroll 按方向）上次页面变化后已执行且无变化，再选中不执行并提示模型换目标，被提醒后仍选同一动作则以 `repeated_action` 停手，页面变化后重置；无进展阈值 12 → 5，滚动位置没变也计无进展；点击打开的新标签页（`target=_blank`）自动接管继续操作，旧页保留，慢加载最多等 1.2 秒；`recent_actions` 带 `outcome`。

### 5. 历史图片瘦身

入口：设置 → 模型 → 历史图片瘦身

默认关闭。开启后发请求前把历史消息里更早的图片换成文字占位 `[此处曾有一张图片，已省略]`，只保留最近几张（默认 3，可设 1–20）；会话记录本身不改，只改发给模型的那份。可选只对指定模型生效（不选 = 全部模型）。压缩和分支摘要请求不受影响。

## 对应 PR

- [#1 feat/proactive-model](https://github.com/MinJ-IX/hob/pull/1) —— 主动联系模型
- [#2 feat/vision-model](https://github.com/MinJ-IX/hob/pull/2) —— 视图模型
- [#3 feat/custom-search](https://github.com/MinJ-IX/hob/pull/3) —— 自定义联网搜索
- [#5 feat/browser-model](https://github.com/MinJ-IX/hob/pull/5) —— 浏览器模型（Jev）
- [#6 feat/image-prune](https://github.com/MinJ-IX/hob/pull/6) —— 历史图片瘦身
- [#7 feat/jev-v2](https://github.com/MinJ-IX/hob/pull/7) —— Jev v2 决策层
- [#8 feat/jev-v2.1](https://github.com/MinJ-IX/hob/pull/8) —— Jev v2.1 重复动作去重与新标签页接管

## 约定

- 一条功能一个 `feat/*` 分支，PR 合入本 fork 的 `main`；不给上游开 PR。
- 部署用 compose 从本仓库 `main` 源码 `docker build` 出镜像（如 `hob-fork:1.33.0`），`pull_policy: never`；数据在命名卷里，换镜像不动数据。
- 同步上游：`git fetch upstream && git merge upstream/main`，解决冲突后重新构建镜像。
