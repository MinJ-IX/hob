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

### 4. 主动压缩上下文

入口：执行过程抽屉 / 全屏页底部上下文条右侧「压缩上下文」按钮（助手单聊与助手话题）。

手动触发一次上下文压缩，不用等自动压缩：运行中、流式输出、排队中或已在压缩时返回 409；内容过少或压缩失败返回 422 并提示原因；成功后刷新上下文占用。自动压缩策略不变。

### 5. 压缩摘要截断续写（feat/compact-retry）

模型摘要撞输出上限被截断（stopReason=length）时，不再直接掉简版兕底：把已有部分带回上下文续写（最多 2 次，共 3 次调用），拼接成完整摘要；续写后仍截断才报截断错交上游走确定性兕底。摘要提示词同时加了硬约束：写到接近参考篇幅就必须收尾，避免撞上限。入口 `server/src/compaction/summary.ts`（`MAX_SUMMARY_CONTINUATION_ATTEMPTS`、`generateHobCompactionResult` 截断续写循环）。

## 对应 PR

- [#1 feat/proactive-model](https://github.com/MinJ-IX/hob/pull/1) —— 主动联系模型
- [#2 feat/vision-model](https://github.com/MinJ-IX/hob/pull/2) —— 视图模型
- [#3 feat/custom-search](https://github.com/MinJ-IX/hob/pull/3) —— 自定义联网搜索
- [#9 feat/manual-compact](https://github.com/MinJ-IX/hob/pull/9) —— 主动压缩上下文

## 约定

- 一条功能一个 `feat/*` 分支，PR 合入本 fork 的 `main`；不给上游开 PR。
- 部署用 compose 从本仓库 `main` 源码 `docker build` 出镜像（如 `hob-fork:1.33.0`），`pull_policy: never`；数据在命名卷里，换镜像不动数据。
- 同步上游：`git fetch upstream && git merge upstream/main`，解决冲突后重新构建镜像。
