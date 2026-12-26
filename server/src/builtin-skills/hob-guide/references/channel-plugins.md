<!-- covers: settings/channels -->

# 写一个聊天平台的插件

## 是什么

想接的聊天软件没有现成插件时，写一个。插件只做两件事：说清这个平台会什么，把消息收进来、发出去。回复怎么拆、卡片怎么变成按钮或图片、话题、断线补发、配对、命令，都由 Hob 办，插件不用管，也不用改 Hob。

## 在哪

插件是一个文件夹，打成 zip 在「插件 → 市场」里「从 zip 安装插件或应用」。装好并启用以后，在「设置 → 渠道」里点「添加线路」就能看到这个平台。

## 怎么用

### 清单

`plugin.json` 里加 `channel`，其余和普通插件一样：

```json
{
  "name": "my-chat",
  "displayName": "我的聊天软件",
  "version": "1.0.0",
  "extensions": { "com.hob.plugins": {
    "icon": "icon.svg",
    "channel": {
      "setup": "1. 打开 [开发者后台](https://chat.example/dev)，新建一个机器人。\n2. 复制它的令牌，填到下面。",
      "config": [{ "key": "token", "title": "机器人令牌", "sensitive": true, "required": true }],
      "capabilities": { "maxText": 4000, "format": "markdown", "images": true, "files": true, "buttons": { "perRow": 3, "max": 20 }, "edit": true },
      "pairingUrl": "https://chat.example/{bot}?start={code}"
    }
  } }
}
```

- `setup`：要填的东西怎么弄到，Markdown，显示在输入框上面。写给第一次用的人：去哪个网页、点哪几下、哪一串要抄过来。
- `config`：加线路时要用户填的。`sensitive` 的加密存，不会发回界面。
- `capabilities`：只有 `maxText`（一条消息最多多少字）必填，其余没写就是不会，Hob 只发平台说了会的。只写 `maxText` 也能用全部卡片，用户靠回复编号来选。
- `pairingUrl`：平台支持「点开就带着一句话找机器人」时才写，配对时会变成二维码和按钮。

常用的能力：`format: "markdown"`、`maxBlocks`（一条最多几块，里面套的、列表每一项、表格每一行都算）、`images`、`imageRatio`（图片的高最多是宽的几倍还看得清，更长的卡片拆成几张图；聊天软件把长图缩得很小才写）、`mixed`（图片能和文字放在同一条里）、`caption`（单独成条的图片和文件能带说明，最多多少字）、`files`、`maxFile`（字节）、`buttons {perRow, max, confirm}`、`fields {kinds, max, dialog, options, prefill}`（输入项；`kinds` 是会哪几种：`choice` `choices` `toggle` `text` `number` `date` `time` `datetime`，`dialog` 是点了按钮再弹窗填，`options` 是所有选项加起来最多几个，`prefill` 是输入框里最多能先填好多少字，超了 Hob 换成按钮或网页）、`blocks`（自己会画哪些块：`list` `table` `code` `quote` `details` `divider` `thumb`）、`edit`、`threads`、`silent`、`commandsMenu`、`identity`（每条消息能换名字头像）。照平台文档如实写，写多了发不出去，写少了只是样子朴素一点。

### 工具

收发是插件 MCP 服务里的工具，在 `_meta["hob/channel"]` 里写它的角色。有哪个工具就会哪件事；这些工具不会给助手用。

| 角色 | 收到 | 返回 |
|---|---|---|
| `send`（必须有） | `line`、`message` | `{ id }`：平台上的消息编号。不是这条有问题、是平台现在不收（有的只让机器人回话，条数也有限）就返回 `{ later: "原因" }`：Hob 停下来，等用户下次开口，先回他，再补以前的 |
| `test` | `values` | `{ botName }`，或 `{ error }`。保存凭据以前 Hob 也会叫它，出错就不存，`error` 直接给用户看 |
| `edit` | `line`、`id`、`message` | |
| `draft` | `line`、`id`、`message?`、`messageId?` | 平台能边写边显示才写。回复还没开始写时，来的是助手正在做什么。同一个 `id` 大约每秒来一次，每次都是到目前为止的整条；草稿在平台上是一条真消息的，第一次返回 `{ id: 消息编号 }`，Hob 记着，以后每次放在 `messageId` 里带回来；会自己消失的不用返回。写完的那条走 `send`，带着 `message.draft` 等于这个 `id`：能原地换上就换上，返回的 `id` 还是草稿那条；换不上就照常另发，Hob 会再来拿掉草稿。没有 `message` 是不要了，拿掉 `messageId` 那条，Hob 重启过也会这样来收掉留下的。这个聊天里显示不了返回 `{ shown: false }`，Hob 改成写完几段发几段；没有这个工具的平台一直这样 |
| `webhook` | `line`、`request {method, path, query, headers, body}` | `{ status, headers?, body?, events? }` |
| `start`、`stop` | `line` | `start` 返回 `{ status: { state: "online", botName? } }` |
| `download` | `line`、`ref` | `{ data }`，base64；一个附件最多收 100 MB |
| `notice` | `line`、`callbackId`、`text?` | 按了按钮以后的气泡提示 |
| `typing` | `line`、`chat` | |
| `react` | `line`、`id`、`emoji` | 给用户的一条消息点表情。平台没有这个表情就报错，Hob 改成把表情当消息发 |
| `thread` | `line`、`action`（`create` `rename` `close` `reopen`）、`chat`、`title?` | `create` 返回 `{ threadId }` |
| `ensure-chat` | `line`、`request {title, topics, owner, existing?}` | `{ chatId }`，要专门建群或频道、或者要先打开自己的话题开关才写。`topics` 是这个对话分不分话题 |
| `commands` | `line`、`chatId`（空的是对所有聊天）、`commands`（每项 `{ name, description }`） | |
| `profile` | `line`、`profile {name}`：接的助手、群叫什么 | |
| `login-start`、`login-poll`、`login-submit`、`login-cancel` | 见下 | 要登录的平台才写 |

每次调用都带 `line`：`{ id, config, secrets, state, webhookUrl? }`。插件自己不用存东西，要记的（收到哪一条了）放进返回的 `state`，下次会带回来。出错就抛错，把平台说的原因写清楚；凭据会自动遮掉。没发出去的消息不用自己重发，Hob 会隔一阵再试。平台说收下了却没给消息编号，多半没有送到，也抛错。

`message`：`{ chat: { chatId, threadId? }, text, blocks, file?, buttons?, replyTo?, silent?, speaker?, draft? }`。一次 `send` 就是一条消息，长度已经拆好。平台不自己排版就发 `text`；想自己排版，照 `blocks` 写，每种块的形状见 [Hob 源码的 `types.ts`](https://github.com/FFatTiger/hob/blob/main/server/src/channels/types.ts)，`server/test/fixtures/channels/` 里有两个能跑的例子。只看的卡片到这里已经是一张图，不用找平台的卡片去对应；要操作的才用平台的按钮和输入项。`file.data` 是 base64。`buttons` 是一行行的 `{ label, token?, url?, style?, confirm? }`，把 `token` 原样放进平台的按钮里。

### 一件事从头到尾，平台要会什么

助手在做什么、任务和转交到哪了、要不要问用户、重启和断线以后怎么接上，都由 Hob 判断和写字，插件不用知道有这些事。平台多会一样，用户看到的就细一点：

| 平台会什么 | 用户看到的 | 不会的话 |
|---|---|---|
| `draft` | 回复的位置上先写着正在做哪一步，再一点点变成正文 | 写好几段先发几段；过一分钟没有回复，说一声还在处理 |
| `edit` | 任务、转交、交给群的事、应用各是一条跟着变的消息；卡片在别处答了也跟着变 | 开始时说一声，进度发 `/tasks` 看，结果由助手说 |
| `buttons` | 停止、打开、重新转交、选项都能点 | 选项回复编号；停止用 `/stop`、`/tasks` |
| `typing` | 正在输入 | 没有 |
| `react` | 助手点的表情贴在用户那句话上 | 把表情发出来 |
| `silent` | 进度、灰色提示不响铃 | 照常响 |
| `threads` | 每个话题一个串 | 一个聊天里用 `/topics` 切换 |

`edit` 和 `draft` 来得比较勤：任务刚开始时几秒改一次，之后越来越稀；草稿大约每秒一次。平台限制频率的，插件自己等到能发再返回，别直接报错：同一条连着五次改不成，Hob 当它被删了，不再改。

### 收消息

两种，看平台：

- **平台把消息推到网址上**（推荐）：写 `webhook` 工具，Hob 收到请求交给它，插件平时不用运行；多人共用的服务器上，没人用时那个人的服务会停掉，来了消息再起来。**先验签**，不对就返回 `{ "status": 401 }`：这个网址不看登录。返回的 `headers` 只有 `content-type` 会带出去。收到的放进 `events`。
- **只能自己连出去**：写 `start` 和 `stop`，清单里加 `"keepAlive": true`。收到时推通知 `notifications/hob/channel`，参数 `{ line: "<线路 id>", events, state?, status? }`。进程断了 Hob 会拉起来再叫一次 `start`；同一条线路再叫 `start` 就换成新的，别收两遍。

`events` 里每一条：

- 消息：`{ kind: "message", chat, private, from: { userId, name? }, messageId, text, files?: [{ ref, name }], replyTo? }`。`private` 是不是私聊，配对只认私聊。
- 按了按钮或填了输入项：`{ kind: "action", chat, from, messageId, token, values?, callbackId? }`，`messageId` 是带按钮的那条。
- 话题串变了：`{ kind: "thread", chat, action: "created" | "renamed" | "closed" | "reopened" | "deleted", title? }`。

机器人自己发的消息别当事件交回来。

### 要登录的平台

`login-start` 收到 `line`，返回 `{ sessionId, step }`；之后 Hob 每两秒叫一次 `login-poll {sessionId}`，用户填了东西叫 `login-submit {sessionId, values}`，都返回 `{ step }`。`step` 是：

- `{ kind: "qr", qrUrl, message? }`：`qrUrl` 是二维码的内容，界面来画。
- `{ kind: "code", message?, needsInput: { key, label } }`：要用户填一项。
- `{ kind: "done", secrets, state?, botName?, owner?: { userId, name?, chatId } }`：带了 `owner` 就不用配对。
- `{ kind: "error", message }`。

登录过期时报 `status: { state: "error", detail: "登录过期了，重新登录一次。" }`，用户会收到提醒。

### 试

1. 装上插件，设置 → 渠道 → 添加线路，选这个平台，先点「测试连接」。
2. 配对，选对话对象，说一句话。
3. 让助手发一张能选的卡，点一下；再发一张图、一段很长的话。
4. 让助手执行一个要跑几分钟的任务、把一件事转交给别的助手，看那条消息会不会跟着变，点「停止」有没有用。
5. 回复写到一半时停用再启用插件，看草稿有没有留下。
6. 改了插件，先卸载旧的，再装新的 zip。线路和凭据都还在，装好自己接上。

## 助手能代办什么

- 能执行命令的助手可以照这一篇写出插件、打好 zip 交给用户。写之前先查平台的官方文档，把一条消息的长度、按钮个数、能不能改消息这些限制抄准。
- 用户自己做：安装插件、在平台后台建机器人、填凭据、配对。凭据不要让用户发进对话。

## 常见情况

- **平台没出现在「添加线路」里**：插件停用了，或者清单里没写 `channel`。`channel` 写得不对时装不上，会说明哪一项不对。
- **线路出错「插件还没启动好」**：看插件页上服务的报错，多半是启动命令或依赖的问题。
- **按钮点了没反应**：`token` 要原样带回来，`messageId` 要是带按钮的那条消息的编号。
- **收到两遍**：同一条事件的 `messageId` 每次要一样，Hob 靠它去重；`start` 被再叫一次时，旧的那份要停掉。
