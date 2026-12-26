<!-- covers: plugin-hooks -->

# 插件自动运行（钩子）

## 是什么

插件平时等助手来调它的工具。有些事不该靠助手想起来：开工前补一段资料、危险的命令先过一道检查、一轮结束记一笔、有事等用户时发到别处。插件可以在清单里声明「钩子」，到了那个时刻由 Hob 直接叫它，助手不用做什么。

处理程序是插件自己 MCP 服务里的一个工具，所以进程、凭据、超时、日志都沿用插件已有的那一套。插件只在启用了它的助手身上运行，单聊、话题、群里的发言和后台任务都算。

## 在哪

- 用户看：插件详情页的「自动运行」一块，安装前和安装后都有，列出它会在什么时候运行、能做什么，最近一次失败的原因也写在那里。没有声明钩子的插件不显示这一块。
- 写插件的人：`plugin.json` 的 `extensions["com.hob.plugins"].hooks`。

## 怎么用

### 清单

```json
{
  "extensions": {
    "com.hob.plugins": {
      "hooks": [
        { "event": "turn.start", "service": "main", "tool": "add_context" },
        { "event": "tool.before", "match": ["bash", "write"], "service": "main", "tool": "check_command", "onError": "deny" },
        { "event": "job.end", "service": "main", "tool": "record" }
      ]
    }
  }
}
```

| 字段 | 说明 |
|---|---|
| `event` | 什么时候，见下表 |
| `service`、`tool` | `mcp.json` 里的服务名，和那个服务里的工具名 |
| `timeoutMs` | 等多久，默认 3000，最多 10000。弹卡片问用户的时间不算 |
| `match` | 只用于工具前后：只对这些工具名运行，不写就是所有工具。插件工具用 Hob 里的全名 |
| `onError` | 只用于 `tool.before`：检查失败（超时、报错、返回格式不对）时，`allow` 照常执行（默认），`deny` 不执行。安全检查类插件用 `deny` |
| `reply` | 只用于 `tool.after`：`true` 表示要接一段话给助手，Hob 会等它跑完；不写只通知，不耽误下一步 |
| `alsoTool` | 钩子用的工具默认不给助手看见；同一个工具也想让助手调用时写 `true` |

### 时机

| 事件 | 什么时候 | 自己的字段 | 能做什么 |
|---|---|---|---|
| `session.start` | 会话打开后的第一轮 | `reason`：`new` 全新、`resume` 重启后续上、`compacted` 压缩后 | 返回 `context` |
| `turn.start` | 一句话送给模型之前 | `from`：`user` 用户说的、`hob` Hob 送来的（任务做完、定时到点）；`text` | 返回 `context` |
| `tool.before` | 工具执行前，参数已经定了 | `tool.name`、`tool.args` | 返回 `decision` 和 `reason`；可以先弹卡片问用户 |
| `tool.after` | 工具执行后 | `tool`、`isError`、`result`（最多 4000 字） | 写了 `reply` 时返回 `context` |
| `turn.end` | 一轮结束 | `from`、`text`、`reply`、`outcome`：`done` / `error` / `stopped`、`error` | 只通知 |
| `job.start` | 任务开始 | `job.instruction` | 只通知 |
| `job.end` | 任务结束 | `job.status`、`job.summary`、`job.reason` | 只通知 |
| `compact.before` | 压缩对话之前 | 没有 | 只通知，但 Hob 会等它跑完再压 |
| `user.wait` | 有事等用户确认：提问、登录、要点的卡片 | `wait.id`、`wait.kind`：`question` / `login` / `card`、`wait.title`、`wait.detail`、`wait.options` | 只通知，同一张卡一次 |

工具收到的参数就是一个事件，除了上面这些字段，每次都有 `event`、`at`（时间）、`assistant`（`id`、`name`）、`place`（`kind` 是 `assistant` / `topic` / `group`，加 `id`），在任务里还有 `job`（`id`、`title`）。密钥在送出去之前已经打码。

### 返回

放在 `structuredContent` 里；没有就把第一段文字当 JSON 读。没有话要说时返回 `{}`。

- `context`：一段资料，最多 4000 字，超过的部分截掉。助手看到时标着来自哪个插件，用户的对话里不显示。
- `decision: "deny"` 加 `reason`：这次不执行，原因原样告诉助手，所以写清楚为什么、可以改成怎么做。

要先问用户的检查，在工具里用 MCP 的 `elicitation/create`：Hob 把它显示成卡片，用户答完再返回 `allow` 或 `deny`。

同一个时刻有几个插件都声明了，就一起跑，资料按插件 id 的顺序接起来；有一个拒绝就不执行。钩子自己不会再触发别的钩子。

### 调试

1. 装到 Hob 里（市场页的「从 zip 安装插件或应用」最快），清单写错会在安装时说明是哪一项。
2. 触发一次，再看插件详情页的「自动运行」：失败会写时间和原因，成功一次就消失。
3. 没有反应时按顺序看：插件启用了没有、分给这个助手没有、`match` 里的工具名对不对。
4. 服务自己的输出写到 stderr。超时最常见的原因是在钩子里等网络：能放到后面做的先返回，再慢慢做。

## 助手能代办什么

- 替用户写带钩子的插件：写好清单和服务，打成 zip，请用户到市场页安装。
- 安装、更新、停用插件由用户在界面上做。

## 常见情况

- **更新后要重新确认**：新版本多了钩子，或者改了钩子的时机、范围、失败时的做法，更新前会列出来请用户确认。
- **助手说某个命令被插件拦下了**：原因里写着是哪个插件。不想让它管，就在插件详情页停用，或者从助手的插件里去掉。
- **回复变慢**：开始前和工具执行前的钩子要等它返回。看「自动运行」里是不是在报超时。
