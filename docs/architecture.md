# Hob 架构（v1，2026-10-31 定）

Hob 是常驻助手。你只跟助手说话；几步就能完成的事助手自己做，复杂或耗时的活交给后台任务，干完明说结果，只在要你拍板时才来找你。

## 两个来源合在一起

| 来源 | 拿来的东西 |
|---|---|
| Grok Bot | 助手 = 名字 + 职责 + **一条连续对话** + 自己的记忆和工作日志 + 定时任务；主助手（Hob）负责协调；审批在对话里做选择题；只在要批准时找你 |
| DeepSeek《Super-agent 设计探索》 | **Router 常驻只分派，Worker 隔离执行**；事件驱动（活干完推事件，不轮询对话）；Inline & Spill（大输出落盘，只把摘要带回对话）；Watchdog（卡住、崩溃、不汇报都要变成可见状态）；实验结论：只靠提示词让单会话去委派，5 次里 0 次委派，所以**委派必须是结构上的，不能靠提示词** |
| 其他常驻助手的教训 | 委派太绕；一轮结束就报"完成"；活在别处看不见；助手亲自干活把上下文撑爆（387MB 会话） |

由此得出 v1 的四条硬规则：

1. **助手对用户负责，任务对一件活负责。** 助手能执行命令、读取和修改文件，几步就能做完的事自己做；需要摸索、步骤多或耗时的事交给任务。技能归助手，助手能读技能、改正文。定位见 [助手和任务的定位](../.scratch/v2/design-assistant-and-task.md)。
2. **任务必须明说结果。** 任务会话（Worker）结束前必须调用 `report(outcome, summary)`，outcome ∈ 完成 / 卡住 / 等你批。一轮跑完没调用 = 系统追问一次，再不报就记为"卡住：没交代结果"。
3. **结果完整交回。** 事件带前 3,000 字和全文路径；Router 的工具大结果落盘，`read` 和 `show_assistant` 的结果保留全文（后者供助手完整查看说明）；压缩默认在接近上下文上限前按比例提前进行，也可以在设置里切成接近上限才压的基础方式（见下文）。
4. **任何时候都看得见。** 正在干的活在右栏“正在做”实时显示（读了什么、跑了什么），任务卡片点开能看完整过程。

提示词只写事实，见 AGENTS.md。

## 进程和底座

- 单个 Node 22 进程：`server/`（Hono + WebSocket 实时事件，连不上时退回 SSE）+ `web/`（Vite + React，构建后由 server 静态托管）。入口是 `server/src/boot.ts`，用 tsx 直接跑 TypeScript（`node --import tsx`）。tsx 的 esbuild 开着 keepNames，会给带名字的函数塞一个 `__name(...)` 调用；送进网页里执行的回调是按源码序列化的，页面里没有 `__name`。所以 Hob 的 `evaluate`、`evaluateAll` 一律包一层 `desktop-tools.ts` 的 `pageFunction`，它在源码外面补上 `__name`；`server/test/page-function-tsx.test.ts` 用 tsx 和真 Chrome 实跑核对，并检查 `server/src` 里每个 `evaluate` 都包了这一层。
- 底座是 pi SDK `@earendil-works/pi-coding-agent@1.10.0`（引擎），在进程内 `createAgentSession`。常规对话、任务与报错信息不暴露内部引擎实现，仅在用户主动选择「从本机导入」及 OAuth 失效引导重新登录时说明本机 `pi` 来源与独立副本边界。
  - 服务商和凭据全归 Hob 自己管：引擎目录是 `HOB_HOME/system/engine`（`authPath` 在这里，派生思考档配置 `modelsPath` 是 `HOB_HOME/system/engine/models.json`）；运行时不自动读取、同步或写回任何别的工具配置，仅在用户主动触发预览或提交导入时只读扫描 `HOB_LOCAL_PI_DIR` 并在 Hob 保存独立副本。
  - Hob 为每个 Router 和 Worker 会话显式设置 `cacheWarming: "streaming"`。1.5.1 的默认值改为 `idle`，只对模型声明了 prompt cache 生命周期且预计节省达到阈值的请求生效；Hob 同时维护许多可独立空闲的会话，idle 会在两轮之间额外发刷新请求，因此保留升级前只在活动运行期间预热的行为。
  - 启动时和每次服务商变动，把设置里的服务商套进引擎：内置服务商 `setRuntimeApiKey` / `removeRuntimeApiKey`，兼容接口 `registerProvider` / `unregisterProvider`。
  - Claude 订阅经内置的桥（`vendor/claude-bridge/`，上游 `pi-claude-bridge@0.13.3` 加 `HOB-PATCH.md` 里的补丁）走本机 Claude Code：只读引擎目录的 `claude-bridge.json`，普通请求和一次性调用（压缩摘要等）都按子进程参数传 `--safe-mode`，不碰 Hob 进程的环境变量；pi 渲染好的整份系统提示词接在 Claude Code 预设后面发出。`~/.claude` 只经 `claude` 程序使用：桥不直接读、写、裁剪、分叉、删除 Claude Code 的会话文件，进程内历史接得上就交给 Claude Code 自己续接，接不上（重启、改写、分叉）就用 SDK 重放 Hob 自己的历史（历史图片不重发、只留文字占位），代价是这类轮次多花 token。
  - 思考档也按 Hob 自己的设置写给引擎（见下文“思考档”）：兼容接口写进模型的 `thinkingLevelMap`，内置服务商写进 `HOB_HOME/system/engine/models.json` 的 `providers.<id>.modelOverrides`，写完 `refresh()` 一次让引擎重读。
  - 会话存在 Hob 的数据库里，不写 pi 的会话文件（见下文「数据库」）。
  - 不加载用户装的扩展、主题；`AGENTS.md` 只在会话绑定了工作目录时读那个目录根上的一份（见下文“工作目录”）；技能只加载下文指定的来源。使用自定义 `ResourceLoader`（见 pi 示例 `examples/sdk/12-full-control.ts`）。工具由 Hob 自己给。

### 一个进程装多个用户（`server/src/user-context.ts`、`lifecycle.ts`）

一个用户 = 一个数据目录 = 一个 `HobRuntime`。单机只有一个；服务器上同一个进程里可以有很多个（空闲的每个约 1 MB）。拿得到 `runtime` 或 `home` 的代码不用管别的用户，也不要加整个进程共用的可变状态。

拿不到 `runtime` 的地方靠「当前用户的上下文」（`AsyncLocalStorage`，顺着异步调用传下去）：

- **shared 里的状态**：界面语言、自己做的头像、头像系列、要遮掉的密钥，都放在 `shared/user-state.ts` 的 `UserState` 里，服务端按当前用户取，浏览器里只有一份。
- **环境变量**：记忆扩展、引擎和它们起的子进程用到时才读 `process.env`，没有传参的口子。`userContextFor(home)` 给用户建一份自己的（引擎和记忆的目录是他的，部署用的凭据去掉，「从本机导入」的目录指到不存在的地方），同时把 `process.env` 换成按当前用户取值。单机不走这条，`process.env` 还是原来的。
- **从外面进来的**要先 `runInUserContext(runtime.context, …)`：HTTP 请求在 `createApp` 里切，事件总线广播前切一次（连接断开这类回调跑在上下文外面）。一个用户的 `PiHost` 和 `createRuntime` 也要在他的上下文里建。
- **整台机器只有一份的**：网络代理（全局 dispatcher）按主人的设置（上下文的 `host`），别人的设置不起作用；Claude 订阅的桥（用的是这台机器自己的登录，状态是进程级的）只有单机能用，多用户时主人也不能用。

`startRuntime` / `stopRuntime` 是一个用户的启动和停止，停完不留定时器，整个能被回收；端口、锁、版本检查、网页更新监听是整个进程一份，在 `main.ts`。

### 多用户（`server/src/gateway.ts`、`user-pool.ts`、`auth/`）

`config.json` 有 `multiUser` 一段（或环境变量 `HOB_MULTI_USER=1`、`HOB_PUBLIC_URL`、`HOB_OWNER_EMAIL`）就是多用户，改完重启生效。没有沙箱不让打开：一个人的命令和应用能读到所有人的数据。原来那个人成为主人（账号 id 固定是 `owner`），数据还在 `HOB_HOME`，用填的邮箱和原来的密码登录；其他人在 `HOB_HOME/users/<id>/`，里面和单机的布局一样。

- **账号**（`auth/accounts.ts`）：用 better-auth，只在多用户时加载（多占约 60 MB）。库在 `HOB_HOME/system/accounts.db`；配了 `HOB_DATABASE_URL` 就放在同一个 PostgreSQL 里，第一次接上时把本机已有的账号搬过去（登录会话不搬，要重新登录一次）。里面有账号、会话、第三方绑定。只有机器的主人和普通用户两种，没有管理员；注册只有开和关，默认关。会话 30 天，用着会往后延；库里的令牌没有签名，光拿到库登不进来。配了 `HOB_SMTP_URL` 才验证邮箱、才能自己重设密码，没配时重设链接由主人转交；配了发信时主人点「重设密码」也只是把链接寄给本人，自己拿不到（拿到链接就能登录那个账号）。
- **谁能进来**（`auth/sign-up.ts`）：能用环境变量定，启动时读一次，写错了不启动并说明。`HOB_SIGN_UP=closed|open` 写了就以它为准，页面上改不了（`sign_up_fixed`）；没写看 `config.json` 的 `multiUser.signUp`，认不出的当成关。`HOB_ALLOWED_EMAILS` 是邮箱或域名的名单，上面的人注册关着也能进；只认确认过是本人的邮箱（第三方说验证过，或配了发信、点了验证邮件），不然谁都能冒填一个。`HOB_PASSWORD_LOGIN=0` 只留第三方登录，要先有一家会说明邮箱验证过没有的（苹果、谷歌、GitHub、OIDC），主人靠它认回自己的账号。从主人自己管的单点登录回来、又填了 `OIDC_TRUST_EMAIL` 的，也不看注册开没开（`Accounts.passes`）：手工加人就靠它，Hob 自己不建账号。
- **第三方登录**（`auth/providers.ts`）：填了哪家的环境变量就开哪家，登录页照着列。回调地址是 `<公开地址>/api/auth/callback/<apple|google|github|wechat|feishu|oidc>`，要在那一家的后台登记。

  | 哪家 | 环境变量（前面都有 `HOB_OAUTH_`） |
  |---|---|
  | 谷歌、GitHub、微信、飞书 | `GOOGLE_ID`、`GOOGLE_SECRET`，其他三家把 `GOOGLE` 换成 `GITHUB`、`WECHAT`、`FEISHU` |
  | 苹果 | `APPLE_ID`（Services ID）、`APPLE_TEAM_ID`、`APPLE_KEY_ID`、`APPLE_PRIVATE_KEY`（.p8 的内容，换行可以写成 `\n`）；iPhone 上用原生按钮再加 `APPLE_APP_ID`（App 的 Bundle ID） |
  | 公司的单点登录（OIDC） | `OIDC_ID`、`OIDC_SECRET`、`OIDC_ISSUER`，按钮上的名字 `OIDC_NAME`；是自己管的、邮箱都可信就填 `OIDC_TRUST_EMAIL=1` |

  漏填一项启动时就报缺哪个。邮箱和已有账号一样时，两边都验证过这个邮箱才并到一起；微信不给邮箱，飞书的邮箱是管理员导入的、本人没确认过，这两家只认用户编号，账号的邮箱是空的。自己管的单点登录多半不标邮箱验证过（Casdoor 后台加的人就是），不填 `OIDC_TRUST_EMAIL` 的话主人会被挡在外面。同一家里换了个人、用着同一个邮箱，不并进原来那个人的账号。注册关着时新来的人进不来，带着原因回登录页。第三方给的令牌只用来认人，不存。
- **绑定**（`GET /api/auth/links`，`POST`、`DELETE /api/auth/links/<哪家>`）：登录着把一家绑到自己的账号上，邮箱可以和账号的不一样；绑定和解除都要再输一次密码，没有密码的人不问；至少留一种能登录的。绑定走 better-auth 的 `link-social`，跳回 `/?linked=<哪家>`，网页打开账号页说结果，没成的原因在 `error` 里。只有说明邮箱验证过的几家能绑（`VOUCHES`）。那一家已经用于别的账号的，说「已用于另一个 Hob 账号」。`account` 表多两列：`email` 是那一家的邮箱（单点登录没有），`usedAt` 是上次用它登录；管理的人在 `MemberView.signIns` 里看到。
- **设置 → 多用户**（`auth/multi-user.ts`，接口 `/api/multi-user…`，形状是 `shared/accounts.ts` 的 `MultiUserView`）：给家人、同事用的服务器，主人在这一页开关注册、管人、定共用哪些模型和服务。只有主人的服务里装着它（`runtime.multiUser`），别人打过来是 404 `not_found`；接了别的实现时主人也没有。怎样才算数、先后做什么都在 `auth/manage.ts`，不成的抛 `ManageError(code)`，怎么跟人说由用它的地方写。这里不按人算用量，也没有上限：花的是主人的 Key，要限在服务商那边限。
- **接别的实现**：服务端 `server/src/hosted.ts`、网页 `web/src/hosted.tsx`、`server/src/quota.ts`、`shared/service.ts` 四个文件是空的或只有默认做法，打镜像时可以整个换掉，导出的名字不变。形状是 `gateway.ts` 的 `Hosted`，分四样：
  - `accounts`（`auth/accounts.ts` 的 `AccountsMore`）：一个 better-auth 插件（自己多出来的表、列和钩子都在里面，注册让不让进也归它）；`read` 把多出来的列读进 `Account`；`refuse(account)` 说登录了但现在还不能用的原因，挡在网关取他那份服务的地方，所以应用域名、Webhook、电脑、实时连接也都进不去，也不建数据目录；`starting`、`visited` 在他的服务要建起来、他来过时各叫一次。
  - `sharing`（`auth/sharing.ts` 的 `Sharing`）：给谁哪些模型、开不开放哪样服务；`relay` 包在每次请求模型外面，`run` 包在每次搜索、图像生成、语义检索外面。不接时是同一个文件里的 `ownerSharing`。
  - `extras`（`auth/routes.ts` 的 `AccountExtras`）：另外的接口，和 `/api/auth/info`、`/api/me` 里多带的几项。
  - `attach(inside)`：主人的服务加载好、还没放人进来时叫一次，`GatewayInside` 是它用得到的那些。
  `quota.ts` 是几句问话（`limitsOf(home)`、`checkDisk(home)`、`checkApps(home, n)`、`ownKeysOf(home)`、`requireOwnKeys(home)`），默认什么都不限；超了抛 `QuotaError`，接口回 402 `quota.exceeded`，任务超了是排队。`config.json` 的 `multiUser` 里不认识的键原样留着，另一边存的设置经过一次保存不会丢。网页那边 `hosted.tsx` 能多一页设置、在首页、账号、消耗和注册页里各多一块，或在登录以后先挡一页（`holdPage`）。
- **入口**（`gateway.ts`）：每个人的服务和单机一模一样，只认自己签的 Cookie。入口认出是谁以后，把请求带来的凭证整个换成他那份服务的 Cookie；没认出来的请求身上不会有任何一份服务的 Cookie，漏判了也只是「未登录」。改动请求的 `Origin` 必须是公开地址。
- **加载和释放**（`user-pool.ts`）：有人用、有事做时加载（约 0.1 秒），十分钟没人用、手上也没有没做完的事（`lifecycle.ts` 的 `isIdle`）就停掉。停之前把下一次有事的时间（`nextWake`）写进账号的 `wakeAt`，到点前加载回来；为定时加载的，过了点一分钟就停。加载着的人 `wakeAt` 是过去的时间，所以崩溃重启后会先加载他们、接上没做完的事。加一种后台的事时，两个函数都要认得它。主人一直加载着。
- **不登录就能进来的**，靠地址认是谁的：应用用主机名（`apps.url` 里要有 `{app}` 和 `{user}`，例如 `https://{app}--{user}.apps.example.net`，不能放在 Hob 主机名的子域名下），Webhook、聊天软件里打开的单张卡、聊天平台推来的消息分别是 `/u/<用户 id>` 后面接 `/api/webhooks/in/…`、`/api/card-view/<票>`、`/api/channels/hook/<线路 id>/…`，请求原样交给那个人的服务，验票和验签由它做（`gateway.ts` 的 `PUBLIC_ROUTES`）。私有应用只有它的主人能打开。
- **只有机器主人能用的**（`user-context.ts` 的 `isHostHome(home)`，看数据目录，不看当前上下文）：指定工作目录（`validateWorkspaceCwd`）、网络代理、云桌面怎么连、Claude Code、备份。后三样能读写机器上的任意目录、跑任意程序或从这台机器连出去，别的用户改会得到 403 `forbidden.host_setting`；检查写在 `settings-areas.ts` 的 `requireHost`，网页和助手的工具都经过它。网页按 `me.can.hostSettings` 把这几块收起来。加一项会影响整台机器的设置时，两边都要加。
- **替普通用户往外发请求**：地址多半是他填的（模型、插件、订阅、网页），所以只连公网和他自己的端口，不然能借 Hob 连到服务器的内网。`network-proxy.ts` 的 `guardGuestRequests` 在全局 dispatcher 上按当前上下文分开，用全局 `fetch` 的代码不用管这件事；连接池和主人分开，也不走主人设的代理。新代码往外连都用全局 `fetch`，不要直接用 `node:http`、`net` 或另起 `ssh`，那样绕过判断。连服务器自己的东西（文件存储）用 `runInUserContext(defaultUserContext, …)` 包起来。被拦的报 `PrivateAddressError`，用 `failureReason` 取原因给用户看。
- **一个人拖不垮大家**（`bounds.ts`）：所有人在同一个进程里，内存和主线程是共用的。① 别人写的内容（网页、订阅、用户填的正则）要用正则或循环去拆时，包在 `timed(毫秒, …)` 里，到点就断开，正则回溯也断得了；正文用 `readText(回应, 上限)` 收，不要先整个读下来再截。② 替普通用户收的回应由 `guardGuestRequests` 边收边数，一个人手上的加起来不超过 256 MB（`holding.max`），用全局 `fetch` 的代码不用管；只是流过去、不攒着的（转发应用）用 `relayFetch`。③ 进来的请求：没登录就能发的登录接口、应用密钥页收 64 KB，登录了的收 16 MB，上传另算、和 ② 一起数；一个人同时在等的请求和实时连接最多 300 个。④ 很小一份就能解开成很大的（PDF）在他自己的沙箱里拆，见 `knowledge.ts` 的 `extract`。加新的入口或解析时照着归类，攻击的例子在 `server/test/isolation.test.ts`。
- **两个人互相看不见**由 `server/test/isolation.test.ts` 守着：它自己列出全部接口，用一个人的身份带着另一个人的 id 挨个打，新加的接口不用另外登记。
- **踢下线和停用**：会话一结束，入口马上断开它开着的实时连接；停用会停掉他的服务，删号连数据目录一起删。
- **登录接口**单机和多用户同一套形状（`shared/accounts.ts`、`auth/single.ts`、`auth/routes.ts`），先问 `GET /api/auth/info` 是哪一种。App 用 `Authorization: Bearer`；注册、第三方登录和找回密码走系统的网页登录，跳回 `hob://auth` 带一次性的码，配上 App 手里的 verifier 换令牌。
- **限速**：多用户按客户端地址和邮箱两道，单机按地址。`X-Forwarded-For` 只在对端是本机或内网时才看（`auth/attempt-limit.ts`）。多用户的次数记在 `shared-kv.ts`，几个进程共用；登录会话始终在账号库里，不放那里。改密码后其他设备都要重新登录，单机也一样。
- **共用模型**（`auth/shared-models.ts`、`auth/sharing.ts`）：主人在自己的设置里配好服务商，从里面挑几个给大家用（存在 `config.json` 的 `multiUser.sharedModels`）。**主人配了什么就给什么**：没挑过就给他自己对话和任务用的那两个，由 `ownerSharing` 的 `relist` 在启动时、主人改了设置、每十分钟各算一次。别人那边多出一个服务商 `hob-shared`，只看得到模型的名字和一个不带服务商的编号（`shared/<模型>`），换上游时留着编号只换 `ref`，选着它的人不用动；每次调用交给主人的服务发，Key、地址和请求头都由那边填。真正是谁回的记在那条回答的 `responseModel` 里，接着聊时换回去，不然思考内容和缓存接不上。只能挑用 Key 接的：订阅登录的只许本人用。上游报错的原话写进服务端日志，像 Key 的长串先抹掉（`logUpstream`）；用的人看到的是换过的一句，仍认得出该重试还是该压缩。主人那边把共用着的模型删掉后，那一项留在单子里等换上游，编号不丢。直接撤掉一个（或者上游没了还没换）时，选着它的人自己修不了，所以都改用排在第一的那个：查模型走 `ModelCatalog.current`，发的时候走 `PiHost.model`，正在回答的在 `SharedModels.send` 里换，对话、任务、助手单独选的和后台小模型都从这三处过；对话里留一句「不再提供了，这里改用…」。设置里的选择不改写，放回来就还用原来的；只有他名单里的共用模型全撤了，才把现在这些加进名单、把全局默认换过去。以后新加的自动进每个人的名单，给过谁记在他设置里的 `models.sharedSeen`，自己移除的不再放回去；有自己的服务商、一个共用模型都没选的人不替他加。`note`、`scores` 是给共用模型写的用途，不存进他的设置，`ModelCatalog` 读名单时带上，他自己确认过的优先（`shared/model-note.ts` 的 `scoresOf`）。普通用户的 `GET /api/providers` 多一项 `given`，服务商页据此显示只读的那一家。一个都不剩时说「模型服务暂不可用」和找谁，不叫他去配（`noModelNote(home)`）。
- **共用搜索**（`auth/shared-search.ts`）：主人在自己的「设置 → 联网搜索」里配好、在「设置 → 多用户」里开着（存在 `multiUser.sharedSearch`，没动过就是开着），没有自己启用服务商的人就用主人的，启用了的在自己的都失败时用。`search.ts` 按 `home` 登记一份，`canSearch(home, …)` 问能不能搜，`WebSearch.search` 自己没有启用的、或者启用的都失败了就交给它，工具、动态、关注清单都不用另外判断。每次在主人的服务里发出去，结果里去掉是哪家搜到的；报错的原话用的人看不到，写进服务端日志。读网页不经过主人。
- **共用的图像生成和语义检索**（`auth/shared-services.ts`）：和共用搜索一个做法，主人的「设置 → 图像生成」「设置 → 知识库」配好、在「设置 → 多用户」里开着（存在 `multiUser.sharedImage`、`sharedEmbedding`），没有自己配的人就用主人的。他读到的设置里 `source` 是 `given`，只读出来、不存盘；语义检索另带一个记号，主人换了模型记号就变，各人的索引跟着重建。请求从主人那边发，报错的原话写进服务端日志，用的人看不到；提示词、尺寸不合要求的（400、422）把原因说给用户。
- **怎么称呼服务方**（`shared/service.ts`）：界面上写到「管理员」「管理员提供」的地方都用 `staff()`、`provided()`、`sharedName()`，不各处写死。
- **自己的 Key**（`quota.ts` 的 `ownKeysOf`，这里始终能用）：`SettingsStore` 有两份读法，`own` 是他自己存的，`settings` 是实际生效的。返回 false 时，生效的那份里没有他自己的服务商、搜索、图像生成和语义检索，插件带来的模型也不注册；选着自己模型的地方由 `ModelCatalog.current` 换成共用的第一个。存着的不动，放开就恢复。设置里那几页照样显示、只读：服务商页一直在，联网搜索、图像生成、知识库看 `Me.can` 里的 `search`、`image`、`knowledge`，自己配不了、服务方也没提供的才不显示。改设置都从 `own` 改起，不然会把生效的那份存回去。
- **收回主人手里的几项**（外接记忆、插件源、推送联系邮箱、插件的订阅登录）：只挡新改的，早先存下的照旧生效；外接记忆可以换回本地，插件源可以移除。
- **新用户的默认模型**（`Sharing.defaults`）：对话、任务、辅助、动态、整理各用哪个共用模型，跟主人现在选的一样，他选的没共用就用第一个。在第一次加进名单时写进他的设置，已经有的人不动。

### 工作目录（`server/src/workspace.ts`）

非主助手、群、群话题、助手话题可以在创建时绑一个项目目录（`cwd`），创建后不能改（不进入随时可改的话题覆盖层）。工作目录属于归属树里的「继承，上级定了就锁住」属性（见下文「核心对象 → 归属树」）：会话目录解析经 `resolveWorkspaceCwd(store, home, assistantId, place)` 委托给 `ownership.ts` 的 `resolveCwd`，建话题时的上级锁定检查走 `lockedByParent`：

- 群和群话题：群绑了，群和它所有话题都用群的，话题不能另绑；群没绑，话题创建时可以绑自己的；都没绑就是没绑定。成员助手自己的 `cwd` 在群里不生效。
- 助手和助手话题：非主助手绑了，主对话和所有助手话题都沿用助手的，话题不能另绑；助手没绑，话题创建时可以绑自己的；都没绑就是没绑定。主助手不支持绑定。
- 没绑定：会话照旧在 `assistants/<id>/work`，任务在自己的目录。

绑定后：会话的命令和文件工具默认在这个目录；会话打开时读一次目录根上的 `AGENTS.md`（没有就读 `CLAUDE.md`，最多 32,000 字），整个会话不变，保住提示词缓存；系统提示词写明绑定目录和助手自己的目录；派出的任务不填 `cwd` 就落在绑定目录，填了只能是它里面的子目录（`jobs.start` 按 `realpathSync` 检查 `isInside`，例如并行任务各用一份 worktree）。绑定目录不能是数据目录、它里面的目录或它的上级（`allowedWorkspaceDirs` 同时纳入助手话题的绑定目录供文件读取放行）；目录后来失效，会话回落到默认目录并在提示词里说明。

### 用户的程序在哪里跑（`server/src/sandbox/`）

助手的命令、应用、定时检查、插件服务、供应商宿主都从 `sandboxFor(home)` 起进程，`server/src` 里不另写 `child_process`。单机就是本机的子进程，行为和以前一样。配了 `HOB_SANDBOX_SOCKET` 是服务器版：每个用户一个容器，用到时开（约半秒），十分钟没有命令和应用在跑就停。

**三个角色**：Hob（`container.ts`）→ 沙箱服务（`service.ts`，唯一挂着 `docker.sock` 的进程）→ 容器里的 agent（`agent.ts`）。Hob 对沙箱服务只能说这几句话：给这个用户开一个、为什么停了、现在开着哪些、停掉这个用户的，云桌面也是这几句，另加量占用；镜像、挂载、权限、网络都写死在服务里。agent 从只读挂进去的 unix socket 往外连，服务把它和 Hob 接在一起，只搬字节。接上以后是一条 HTTP/2 连接，每个进程、每条端口连接一个流；连接断了，沙箱就结束。中间搬字节时一直读、不等另一头：HTTP/2 的两头都是自己没写完就不读，中间再等就会互相等死。

**隔离**：没有网卡；根目录只读；去掉全部特权；能用哪些系统调用照 Docker 官方最新的默认规则（`seccomp.json`，原样抄来的，自己带着，机器上的 Docker 旧一点也一样；云桌面也用它）；内存、CPU、进程数有上限（`HOB_SANDBOX_MEMORY_MB`、`_CPUS`、`_PIDS`，同时最多开几个是 `_MAX`）；`limitsOf(home).memoryMb` 给了这个人单独的内存上限的按它，下次开时生效。`HOB_SANDBOX_RUNTIME` 可以换成 gVisor 这类更强的隔离，对不认识的人开放注册之前要换；登记 runsc 用 `sudo runsc install -- --host-uds=open --allow-suid`（前一个让命令连得上 Hob，后一个让云桌面里的 `sudo` 能用）。Hob 自己的环境变量一个都不带进去，只带调用的地方另加的，和用户在设置里选的时区（`TZ`）。

**硬盘**：容器的根目录只读，用户的程序只能往数据盘写，但盘是大家和数据库共用的。沙箱服务每两秒看一次剩余空间（`disk-guard.ts`），低于线（`HOB_DISK_KEEP_GB`，默认整块盘的 5%，最少 3 GB、最多 10 GB）就停掉最近十秒写得最多的那个容器，还低再停下一个；没有人在大量写时谁也不停。比较时从剩余空间里减掉最近十秒写的：btrfs 上写进去约七秒后剩余空间才变。被停的人看得到原因，能马上重新打开去删文件，他的占用也会马上重量一次。

**上网**：容器里只有一个代理地址，转到沙箱服务里的 `egress.ts`，只连公网；解析完域名再判断，内网、本机和邮件端口一律拒绝。判断用的 `public-address.ts` 也给 Hob 自己发的请求用（见「多用户」里的「替普通用户往外发请求」）。`HOB_EGRESS_ALLOW`（CIDR，逗号分开）放行指定的网段。透明代理的网络里，域名会解析成 `198.18.0.0/15` 里的假地址，看不出真正连到哪：放行这一段的意思是「这里是这种网络」，这时用加密 DNS（`HOB_EGRESS_DOH`）问出真地址，判断和连接用的都是它，直接写假地址的一律不连。不认代理的程序上不了网。Hob 替某个用户在本机开着的端口（他应用的网页、他的模型转发）登记在 `openOwnPort`，替他发请求时公网以外只放行这些。端口号由用户的程序说了算的（比如登录回调），用 `sandboxFor(home).connect(port)` 连进他的容器，不要连 Hob 这边的本机端口：那可能是别人的应用。

**文件**：能写的目录（工作目录、应用的代码和数据、定时检查的目录）实际放在 `workspace/` 下，名字是原来的位置用 `~` 连起来，原来的位置是 Hob 建的链接；容器里只有 `workspace/`、`plugin-data/`、`local/`、`cache/tools`、`cache/playwright` 能写，`system/` 不挂。用户的程序能在能写的地方放链接，把 Hob 引到别人那里，所以这几类目录 Hob 自己**不写、不删、不整棵读**：

- 写、删、整个搬进搬出，用 `sandboxFor(home)` 的 `writeFile`、`remove`、`copyIn`、`copyOut` 和 `clearInSandbox`，由容器里的程序做。
- 读单个文件用 `workspace.ts` 的 `readInside`、`listInside`、`openChecked`：解开链接后必须还在这个用户自己的目录里，打开以后再核对打开的就是它。整棵扫的（备份、同步到存储桶）一层一层用 `scanDir`，从核对过的目录里列。
- 发文件给浏览器用 `streamChecked`，边读边发；整个读进内存的最多 100 MB。
- 容器送来的东西都有上限：用户的程序能冒充 agent，也能一直输出不换行，不能让一个人把大家的 Hob 撑爆。程序的输出按行收用 `pipeLines`。`copyOut` 拿出来的一份会先去掉指到外面的链接再交给别处读。
- 建工作目录用 `ensureWorkDir`，删用 `removeWorkDir`，助手归档以后用 `relinkWorkDirs`。

服务器版里插件没选过运行方式的按「闲置休眠」，不然一个常驻的服务会让容器一直开着。插件上次连上时有哪些工具记在 `cache/plugin-tools.json`，版本和配置没变，启动时就直接用，不为了问一遍工具去开容器。容器停了（服务重启、内存不够、后台停的）也一样：标成闲置，用到时再连，不去自动重连又把容器开起来。里面的程序自己起不来的，重试越隔越久，最长半小时一次，不然容器一直闲不下来；容器没开成的照旧最多隔半分钟问一次。测试用 `server/test/fixtures/local-sandbox.ts`：服务和两头都是真的，只把起容器换成在本机起 agent；隔离本身要在真的容器里验。

**Hob 自己这边起的程序**看得到所有人的数据，所以不能受用户的程序影响。启动时 `guardHostPrograms` 从 Hob 的环境里去掉指到数据目录的东西（PATH 最前面主人的工具目录、`PYTHONUSERBASE` 这些），并让 git 认不出任何仓库：第三方的库会在工作目录里跑它，而仓库的配置是用户写的。`server/src` 里直接起程序的文件登记在 `server/test/host-programs.test.ts`，每处写着理由，加新的先想能不能走 `runInSandbox`。读 GitHub 网页的库会把仓库下到 Hob 这边再读，服务器版不用它。

### 用户自己的电脑（`server/src/computers/`）

Hob 在服务器上时，用户可以把自己的电脑接进来，让命令和文件工具在那里执行。电脑上跑 `hob connect`，主动连 Hob 的 WebSocket，不需要公网地址。页面给的命令从这台 Hob 下载连接程序（`commands.ts`），不用装整个 Hob。

- 记录在 `system/computers.json`（`manager.ts`）：id 取自主机名，创建后不变；令牌只存哈希；`assistants` 是允许哪些助手用，没有就是全部。配对码只在内存里，十分钟、一次。连接在 `hub.ts`。
- **在对话里接入**（`setup-cards.ts`，工具 `connect_computer`、`connect_channel`）有两种卡，记录都是普通的 `CardRecord`：
  - 接入卡（`setup`）给用户自己动手的那一步：卡上是命令，配对码记着是哪张卡的，电脑配对、连上来时 `watchComputers` 改卡，连上了自动完成，结果作为一条事件交给助手。重新获取、取消、再发一张，旧的码都作废；码只在内存里，所以重启时把没配对的卡标成过期。聊天渠道的见「聊天渠道」一章。
  - 确认卡（`confirm`）给助手要动手、但得用户点头的事：卡上只存做哪一件和参数，点了由服务端照 `CONFIRMED` 去做，助手拿到的是结果。助手自己去运行命令时，用户同意以前配对码还不存在。设置项要确认的部分（移除电脑、删除线路、接管话题的线路）由 `update` 返回 `confirm`，工具据此发卡。
  - `card` 里另有一份通用写法，不认识这两个字段的客户端和聊天渠道照它显示。
- 地址写成「电脑 id:/绝对路径」（`shared/computers.ts`），和本机路径放在同一个 `cwd` 字符串里。`localCwd(cwd)` 取 Hob 这边的，在电脑上的没有。Windows 的 `C:\x` 在 Hob 这边一律是 `/C:/x`，所以路径运算照常用 posix 的，只有电脑那一头换回去；给模型和用户看时用 `shownPath`。
- 绑定只决定默认在哪：`session-tools.ts` 给 `bash`、`read`、`edit`、`write`、`grep`、`find`、`ls` 加一个 `computer` 参数，不填是绑定的那台，没绑定是 Hob 这边。路径在 Hob 数据目录或技能目录里的，一律是 Hob 这边。绑定了电脑的会话，引擎的 cwd 仍是助手（任务）自己的目录。
- 电脑离线就报错，任何一步都不退回到 Hob 这边执行。Hob 会话里的环境变量不带过去。
- **应用和检查脚本也能放在电脑上**：`AppRecord.dir` 写成电脑上的路径，`RoutineCheck.computer` 写电脑的 id，进程经 `link.spawn` 在那边起。
  - `service`（应用）让它自己的环境变量盖过电脑上的同名变量，连接程序要更新时也不等它跑完；`data`（应用或定时任务的编号）让那边给它一个目录 `~/.hob-connect/data/<地址>/<编号>`，写进 `HOB_APP_DATA`，检查脚本就在里面跑。移除电脑时这些目录留着。
  - `link.expose` 把工具服务的端口在那台电脑的 127.0.0.1 上也开一个，`tools` 的预加载直接写在 `NODE_OPTIONS` 里，不往那边放文件。
  - 应用监听那边的一个空端口，Hob 本机另开一个端口经 `link.connect` 转过去，`apps-serve.ts` 照常代理。`app.json` 每次启动时抄一份到 `app-manifests/`，配置项照它读；图标在设的时候取一份存进 `app-icons/`。没有命令的静态网页、导出和发布要 Hob 这边有代码，直接拒绝并说明怎么办。
  - 连接断开造成的退出（`child.lost`）不算出错：记录还是运行中，界面上显示电脑离线。`computers` 事件一来（连上、移除、改了谁能用），`AppHost.computersChanged` 接着起，或者停下。
  - 到执行时间时电脑离线，检查脚本跳过这一次，原因记在 `checks.away`，不往对话里提醒。
- 要发给用户、交给任务的文件，先由 `bringHere` 取一份到助手的附件目录（工作目录是用户的程序能写的，Hob 不往里写）；`copy_files` 两边各起一个 tar 接起来。
- 连接程序打成一个文件 `dist/web/connect.mjs`（`scripts/build-connect.mjs`，入口 `connect-file.ts`），连同文件工具约 3 MB，不带模型接口。Hob 在 `/connect.mjs` 提供下载，不看登录，里面只有公开的源码。电脑上每个 Hob 各放一份（`~/.hob-connect/<地址>/connect.mjs`）；连上时 Hob 报自己的版本和这个文件的哈希，不一样就下载、核对、试着起一次，等没有命令在跑时换上重连。外面有一个小进程看着（`program.ts` 的 `supervise`）：新的还没连上过就退出，换回旧的，那一份不再试。
- Windows 上不一样的都在 `windows.ts`：Hob 发来的 `bash -c` 换成 Git Bash 或 PowerShell 的写法；没有进程组，Git Bash 的命令带一个 `HOB_RUN` 标记，停的时候到它的 `/proc` 里按标记找全，PowerShell 的按父子关系停；登录时自动连接写在当前用户的注册表启动项里，后台那份开一条命名管道，用来查是不是在运行、让它停。测试只核换算，起命令、停命令、启动项要在真的 Windows 上试。
- 不看登录的接口只有两条：`POST /api/computers/pair`（配对码）和 `/api/computers/link` 的升级（令牌），多用户时前面带 `/u/<用户 id>`。连着的电脑会占住这个用户的服务，不会因为没人用而停掉。

### 每人一个云桌面（`sandbox/desktops.ts`、`desktop-docker.ts`、`desktop-link.ts`）

服务器版里每个人有自己的云桌面：现成的 `hob-desktop` 镜像（版本固定为 `REQUIRED_DESKTOP_VERSION`），由沙箱服务按需开，数据在这个人目录下的 `desktop/`，算进他占用的空间、归数据盘保护管、跟着备份（浏览器缓存不备份），删号时一起删。

- **Hob 这头**：`DesktopLink` 给每个人在本机开两个转发端口，用桌面的代码照旧拿一个地址和一个令牌去连（令牌是自动生成的，存在他的密钥里）。连第一个端口会把桌面叫起来，`DesktopService.request` 每次先 `wake()`；盯屏幕状态的后台连接走第二个端口，桌面没开就接不上，不会为它开着。地址和令牌不给界面和助手，`clientView()` 里是空的，`DesktopView.managed` 说能不能用、开着没有、名额用了几个。主人在设置里填了自己的地址，或者部署时配了 `HOB_DESKTOP_URL`，就用那个。
- **时区和语言**：开的时候带上这个人「通用设置」里的时区和界面语言，写进容器的 `TZ`、`DESKTOP_LANG`；沙箱服务认不出的当没说，用部署时定的。给某块屏幕单独设过的照旧按那块屏幕。
- **什么时候停**：没人连着、里面也没有屏幕开着，过十分钟就停；屏幕自己要闲十分钟才关，助手用过浏览器的还要先等那条连接断开，所以从最后一次使用算起约半小时，界面和说明书也这么写。名额（`HOB_DESKTOP_MAX`）满了时，闲了一分钟以上的先让出来。有屏幕设了「保持运行」的，Hob 启动时把桌面叫起来一次。
- **网络**：桌面里有 `sudo`，用户想装什么装什么，边界是容器。它有网卡，所以隔离靠装在它自己网络里的 nftables 规则（`desktopRules`）：出去只放公网和 `HOB_EGRESS_ALLOW`（假地址那一段除外），进来只收 6080。透明代理的网络里，桌面的 DNS 换成沙箱服务里的 `desktop-dns.ts`，答的是真地址，规则才看得出连到哪。Hob 装在内网时，自己的网址（`HOB_PUBLIC_URL`、`HOB_APPS_URL`）也是内网地址，桌面里就打不开自己做的应用，所以开桌面时把它解析到的「IP 加端口」单独放行（`ownDoors`）；端口要是这套服务自己开在宿主机上的才放，前面是别的反向代理时不放，那上面可能还有内网的别的站点。规则由一个只活一下的容器装，那个容器有 `NET_ADMIN`，桌面自己没有，里面的 root 改不了；桌面的入口先等规则装好才往下跑，装不上就不开。桌面默认用和沙箱一样的运行时，`HOB_DESKTOP_RUNTIME` 可以另外指定（`runc` 是普通容器）。gVisor 这类运行时自己收发网络帧，上面那份规则管不到，换成装在网卡出口上的一份（`desktopEgressRules`，内核 5.16 以上）：默认丢弃，只放 ARP 和该去的 IPv4。Docker 的 127.0.0.11 在里面用不了，域名一律问 `desktop-dns.ts`。每次开都在用户程序跑起来之前，从桌面里往沙箱服务和元数据地址各发一个包，丢弃计数数到了、沙箱服务没收到才开（`proveRules`）；服务启动时用 Hob 自己的镜像先走一遍，不通过就不提供桌面，原因显示在「设置 → 多用户」。和普通容器不一样的是：连内网地址超时而不是马上被拒绝，没有 IPv6，打开慢一些，同样的活大约多用一倍 CPU。两种桌面起好以后都删掉放行入口的那个文件，手动重启容器时它一直等着，不会没有规则地跑起来。
- **桌面说的话不能全信**：里面的 root 就是用户自己。普通请求经全局 `fetch`，已经限量；自己带 dispatcher 的请求用 `forGuest` 包一下；两条 WebSocket 对接用 `relay`，对面收得慢就先不读。
- **目录**：`desktop/` 里有桌面的 root 建的文件，Hob 读不了，量占用和删除都请沙箱服务起一个小容器做。

### 服务器版的部署（`deploy/server/`）

一份 compose 加一个脚本 `hob.sh`，给用的人看的说明在 `deploy/server/README.md`。部署文件打在镜像里（`/app/deploy/server`），装的时候从镜像里取，升级时换成新版带的，所以新版可以加服务、改配置。用户自己的改动只在 `.env` 和 `compose.override.yaml`。

- **网络**：数据库和 Redis 在一个上不了外网的网络里，只有 Hob 连得到；挂着 `docker.sock` 的沙箱服务单独一个网络，连不到数据库，和 Hob 只用一个卷里的 socket 说话。
- **证书**：Caddy 第一次见到一个主机名时才签，签之前问 `GET /api/tls-check?domain=`（`gateway.ts`），只有 Hob 自己和确实有的应用回 200。
- **备份**以 PostgreSQL 为准：先 `pg_dump`，再抄数据目录。文件总是先存好、记录才写，这个次序保证备份里的记录指到的文件都在，所以不用停机。各人的 `system/hob.db` 只是副本，不进备份；恢复时把数据目录里多出来的都删掉，加载每个人时再从数据库整份拉。不删的话，本机的会比恢复回来的数据库新，`syncWith` 会拒绝启动。
- **升级**：开着时先下镜像、抄一遍数据，停机后补抄变了的部分，再换版本。起不来就把数据库、数据目录、部署文件和版本一起换回去：新版可能已经迁移过数据，只换镜像不够。
- **演练**：`scripts/rehearse-server.sh <镜像>` 真的走一遍装、云桌面、突然断电、备份、升级、失败退回、恢复、换机器、从单机版搬来和从 S3 找回，约六分钟。改了部署文件、存储或沙箱以后跑一遍；CI 每次也跑。`PEOPLE=18 scripts/rehearse-server.sh <镜像> load` 让这么多人同时用，量每个服务占的内存和 CPU、旁边的人要等多久。
- **一台放多少人**（2026-12 在一台 8 核的 NAS 上用上面的 `load` 量的，假模型每 20 毫秒说一小段）：
  - 内存：整套服务起步约 430 MB，每多一个加载着的人约 10 MB，每个开着的沙箱约 66 MB 再加上里面的程序。人闲 10 分钟就卸下，沙箱闲 10 分钟就停。
  - CPU：18 个人同时听回答，`hob` 用 0.6 到 0.7 个核，平均每人约 0.035 个。收回答、存记录、推给网页都在一个进程的一个线程上，加核没有用，所以一个 `hob` 进程大约 25 个人同时听回答就到头了。这是推算，没有实测到那么多；真的模型每秒说得快慢不同，也会差一些。在线但没在听回答的人几乎不占 CPU。
  - 到了以后先多开几个 `hob` 进程，按人分：每个人只在一个进程里加载，他的数据在 PostgreSQL 和 S3，换进程时会拉过来。现在的部署还做不到，缺两样：把同一个人的请求总送到同一个进程的那一层（没有它，后加载的会把先加载的顶掉，来回抢）；每个进程要有自己的数据目录，因为 `system/hob.lock` 让一个目录只给一个进程用。
  - 每个人加载后头一次说话约占 0.2 秒 CPU，挤在同一刻时别人会跟着等：5 个人 1.3 秒，10 个人 2.0 秒，18 个人 3.9 秒。大头是记忆插件每个会话重新载入一遍，它载入时就认定了是谁的目录，不能几个人共用一份。

### 启动时的环境隔离（`server/src/boot.ts`）

引擎里有模块在加载时就算好目录（`getAgentDir()`：grep / find 的二进制缓存目录、任务 bash 的 PATH 前缀都从它来），传参管不到，只能先改环境变量再加载引擎。所以入口是 `boot.ts`：它只静态导入 node 内置模块和不碰引擎的小工具，定好环境后 `await import("./main.ts")`。

| 变量 | 启动时怎么处理 | 为什么 |
|---|---|---|
| `PI_CODING_AGENT_DIR` | 强制改成 `HOB_HOME/system/engine` | 引擎的 bin（rg / fd）、凭据、资源都在这里；否则会往用户自己的目录里下载和写文件 |
| `PI_MEMORY_DIR` | 强制改成 `HOB_HOME/system/memory` | 本地记忆适配器由 `memoryRegistry.applyBootEnv` 写入；插件在模块加载时就读它 |
| `LORE_HOME` | 强制改成 `HOB_HOME/system/lore` | Lore 适配器读写自己的连接配置 |
| `LORE_BASE_URL`、`LORE_API_TOKEN`、`API_TOKEN`、`LORE_CLIENT_TYPE`、`LORE_SKILLS_ENABLED` | 删掉 | 从 shell 继承的可能是用户别的客户端；Hob 只用自己的配置，也免得任务里的 bash 读到用户的 Token |
| `KIOKU_SERVER_URL`、`KIOKU_API_KEY`、`KIOKU_API_KEY_FILE`、`KIOKU_CONFIG_DIR` | 删掉（保留 `HOB_KIOKU_*` 供 Hob 部署态使用；任务/浏览器的子进程 shell 再经 `memoryRegistry.scrubShellEnv` 清洗 `HOB_KIOKU_*`） | 防止继承用户本机 Kioku 客户端凭据，同时避免子进程命令读到 Hob 部署密钥 |
| `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY`、`XAI_API_KEY`、`GROQ_API_KEY`、`MISTRAL_API_KEY`、`CLAUDECODE`、`CLAUDE_CODE_*` | 删掉（`CLAUDE_CODE_` 按前缀删） | 从启动终端继承的是用户别的客户端的模型凭据，任务里跑的命令能直接读到；Hob 的服务商 Key 只来自自己的 `secrets.json`，删掉后模型列表、服务商、任务都照常 |
| `HOB_LOCAL_PI_DIR`、`HOB_LOCAL_KIOKU_CONFIG_DIR`、`HOB_LOCAL_LORE_HOME` | 记下原值（原 `PI_CODING_AGENT_DIR` / `KIOKU_CONFIG_DIR` / `LORE_HOME`，没设就是 `~/.pi/agent`、`~/.config/kioku` 和 `~/.lore`；用户自己设了就尊重） | 「从本机导入」要读的目录，只记路径、不记密钥 |
| `HOB_MASTER_KEY` | 给数据库里的密钥加密的钥匙，任意一段够长的随机文字；不设就用 `system/master-key` 里自动生成的那把。不传给助手的命令 | 用 PostgreSQL 时要设上：换一台机器加载同一个用户，有同一把才读得出密钥 |
| `HOB_DATABASE_URL` | `postgres://用户:密码@主机:端口/库`；不设就只用本机的 SQLite。不传给助手的命令 | 服务器部署用：数据保存在 PostgreSQL，本机的 `hob.db` 是工作副本，见「数据库」 |
| `HOB_REDIS_URL` | `redis://…`；不设就放在进程里。不传给助手的命令 | 服务器部署用：几个 Hob 进程共用登录限速这类小数据（`shared-kv.ts`） |
| `HOB_S3_BUCKET`、`HOB_S3_ENDPOINT`、`HOB_S3_REGION`、`HOB_S3_ACCESS_KEY`、`HOB_S3_SECRET_KEY`、`HOB_S3_PREFIX` | S3 兼容的存储桶；不设桶名就只用本机磁盘。前缀默认 `hob`。两把钥匙不传给助手的命令 | 服务器部署用：用户的文件在存储桶里留一份，见「数据库」。要同时配 `HOB_DATABASE_URL` 和 `HOB_MASTER_KEY` |
| `HOB_USER_TOOLS_DIR` | 未设置、空值或 `off`/`false`/`0` 时完全关闭（宿主机零侵入，不改 `HOME` / `PATH`）；设为绝对路径（Docker 镜像默认 `/data/local`）时，启动在 `prepareHome` 后由 `user-tools.ts` 幂等建目录，子进程经 `scrubSubprocessEnv` 统一注入 `NPM_CONFIG_*`、`PYTHONUSERBASE`、`PIP_CACHE_DIR`、`UV_*`、`XDG_BIN_HOME`、`GOBIN`、`GOPATH`、`CARGO_HOME` 并将 `<dir>/bin`、`<dir>/cargo/bin` 去重前置到 `PATH`（不设 `HOME=/data` 或 `PIP_USER=1`）；外层 `scriptTools.environment` 保证 `engine/bin > 插件 bin > <dir>/bin > <dir>/cargo/bin > 系统 PATH`，内部 `plugin-sources` 的 `git clone` 与 `plugin-host` 的 `execSecret` 显式传 `{ userTools: false }` 剥离用户工具 `PATH` | 让容器内非 root `node` 用户安装的 CLI 工具跨重建持久保存且缓存可清理，同时不影响宿主机 npm 部署、Python `venv` 与内部安全命令 |

结果：任务里跑 pi 命令用的是 Hob 的引擎目录，子进程继承的是 Hob 的变量，没有任何外部客户端的凭据。
- 数据目录 `HOB_HOME`（默认 `~/.hob`），按归属放：系统的东西在 `system/`，能重建的在 `cache/`，助手自己的东西在 `assistants/<id>/`。
- 设置、档案、记录和全部对话都在数据库 `system/hob.db` 里（见下一节），键就是它们以前作为 JSON / JSONL 文件时的相对路径，所以下面照旧按路径写；磁盘上看不到这些 `.json` / `.jsonl`。哪些在库里以 `storage-map.ts` 为准，其余（工作目录、上传和生成的文件、技能、插件和应用的代码、图片、索引、引擎目录、`system/config.json`、`layout.json`）还是文件：

```
~/.hob/
  layout.json                {"version": 2}：有它说明已经是这个布局（迁移最后一步才写）
  rules.json                 全局规则 Rule[]（首次启动或升级时初始化；空数组保留）
  system/                    配置、凭据和引擎内部状态：/api/files 和读文件工具整个挡住
    hob.db                   数据库（0600；旁边的 -wal、-shm 是 SQLite 自己的）
    master-key               给数据库里的密钥加密的钥匙（0600）；设了 HOB_MASTER_KEY 就不用它
    config.json              启动项：端口、host、密码哈希、cookie 签名密钥、apps（应用端口、地址、同源）（0600）
    settings.json            界面可改的设置（主题、时区、网络代理、不走代理的地址、关于你、服务商、模型、并发、卡住判定、推送邮箱），带 revision，写入走 CAS
    secrets.json             密钥（在库里是密文），接口只写不读回：provider:<id>、imageApiKey
    passwords.json           自带密码库（在库里是密文，见 `server/src/passwords.ts`）：文件夹、登录、密码历史（最多 10 个）、最近删除（满 30 天清掉）、两步验证密钥、备注、通行密钥；旧版 `plugin-data/vault/` 首次使用时自动搬进库并备份到 `system/backup-vault-<时间>/`
    push.json                Web Push：VAPID 密钥 + 订阅设备（在库里是密文）
    proactive.json           主动联系：上次看过的时间、列过的条目和它们的指纹、今天真的说了几次、安静时段推迟的跟进投递
    background-usage.jsonl   后台功能单独调模型的用量：一行一次调用，带来源（推荐提问 / 首页推荐 / 话题起名 / 头像标志物）、助手、服务商、模型和 token
    suggestions.json        推荐提问：各助手主对话/话题/群的最近一轮那几句，重启后读回来
    home-suggestions.json   首页推荐：从事实清单和最近对话里想出来的胶囊，材料的指纹和结果
    seeded.json              首次启动建过的内置内容（devTeam: true = 敏捷团队已建）
    engine/                  引擎目录：auth.json、models.json、bin（rg / fd）、资源；旧 mcp.json 迁移后保留为 mcp.json.bak
    plugins.json             已装插件、来源、开关、助手范围、工具开关和非敏感配置
    kioku/                   Kioku 连接（config.json，格式 { base_url, api_key, server_profile? }，0700/0600 原子写）与 migrated-local.json（本地记忆迁入幂等记录）
    lore/                    Lore 连接（config.json，格式 { base_url, api_token }，0600、原子写）
    memory/                  本地记忆（捆绑的本地记忆插件）
    moves.json               数据目录现在在哪，和「旧路径 → 新路径」；会话里的老路径按最长前缀解析。启动时发现换了位置（搬进 Docker、换机器恢复备份），`relocate.ts` 把数据库各份记录里的完整路径改成新的；会话原文、用户自己的脚本不改
    migrations/v2-<时间>.log 迁移日志：每项搬了什么、归属怎么判的、改写和核对结果
  cache/                     删了能重建
    thumbs/                  对话图片的缩略图
    previews/                设置 → 图像生成「生成测试图片」生成的图
    github/                  GitHub 抓取缓存
    tools/                   包管理器下载缓存（npm / pip / uv；排除备份，按 cache 策略 30 天 / 5 GB 自动清理）
    usage-prices.json        models.dev 拉下来的模型单价和上次更新的时间（一天最多更新一次）
  local/                     持久化用户工具本体（Docker 经 HOB_USER_TOOLS_DIR=/data/local 启用：bin / lib / uv / go / cargo；排除备份、不参与定期清理、/api/files 拒绝读取）
  knowledge/                 知识库（几个助手共用）：entries.json、collections.json、blobs/、pages/、text/、index/
  feed/                      首页动态：posts.jsonl（动态和反应）、watch.json（关注清单和巡查状态）、candidates.jsonl（待判断的新东西，通常保留 3 天；来源冷却时保留到到期后 3 天）、state.json（每日一轮的时间）
  avatars/<系列 id>/          这一套里生成出来的图：<图 id>.json（带 face）+ .webp / .png；runs/ 下是生成过程 <run id>.json 和每次出图的原图
  avatars/casts/              314–317 的选角结果；318 启动迁移时读过一次，迁完删掉
  avatars/faces/<头像 id>.json  自己做的头像：名字、标志物、火苗里手上那件东西、哪个助手画的（shared/faces.ts）；从插件包装进来的还记着哪个插件、包里哪个头像（importedFrom）
  plugins/<id>/              已安装插件：plugin.json、mcp.json、图标和可选 skills/
  skills/                    全局技能（来源标签 hob）
  assistants/<id>/
    profile.json             Assistant（名字、职责、头像、置顶、通知、topics 模式开关…）
    instructions.archived.md  旧补充说明的存档（有内容时才有）
    rules.json               Rule[]   要先问你 / 规矩（多话题助手作为各话题的默认规则）
    worklog.jsonl            WorklogEntry 每行一条
    router.jsonl             该助手的主对话（单会话助手即唯一的对话；pi 的会话格式）
    state.json               主对话/单聊的未读位置
    todos.json               主对话/单聊的待办 TodoItem[]，按做的先后
    topics/<tid>/            多话题助手的独立话题（一个话题一个目录）
      topic.json             AssistantTopic（名字、自动起名标记、cwd、overrides、创建与关闭信息）
      router.jsonl           这个话题的独立对话（pi 的会话格式）
      state.json             这个话题的未读位置
      todos.json             这个话题的待办 TodoItem[]
      rule-overrides.json    RuleOverrides（本话题对助手规则的增改停覆盖）
      spill/                 这个话题里大工具结果的全文
    skills/                  本助手的技能（含 .history/、.archive/、skills.json），各话题共用
    spill/                   主对话/单聊里大工具结果的全文
    approvals.json           这个助手提的审批 Approval[]（含主对话、群和助手话题）
    apps.json                这个助手的应用 AppRecord[]（名字、目录、命令、谁能打开、访问密钥、所在会话 place、要不要随 Hob 启动、运行意图、用户或助手设过的图标、市场来源、非敏感配置 config、非敏感自定义环境变量 env 与发布记录 published）；进程输出只在内存里
    app-code/<应用 id>/<版本>/  从市场安装的应用代码目录，只保留当前版本和上一个版本（用于回滚）
    app-releases/<应用 id>/<版本>/  发布到市场前经扫描并由用户确认导出的干净代码目录（按版本保留）
    app-manifests/<应用 id>/ 代码在用户电脑上的应用：那边 app.json 的一份副本，启动时更新
    app-data/<应用 id>/      每个应用独占的持久数据目录（HOB_APP_DATA），第一次启动时建好，重启、更新、回滚和删除应用都保留
    app-icons/<应用 id>.<扩展名>  用户在界面上传的，或者助手交给 Hob 的那张图标（Hob 自己发这张图，不写进应用目录；用了默认或删掉应用时一起删）
    app-stats/<应用 id>.json  这个应用的访问和重启数据 AppDayStats[]（按天分桶，留 30 天；每分钟写一次）
    routines.json            这个助手的定时定义 Routine[]（topicId 指定到主对话或某个助手话题）
    routines/<rid>/          定时检查脚本的工作目录
    jobs/<jobId>/            这个助手的任务
      job.json               Job（groupId / topicId 记下开它的会话）
      worker.jsonl           任务会话（pi 的会话格式）
      report.md              完整报告（Spill）
      steps/                 过程里超长输出的全文
      work/                  默认工作目录（screenshots/ 在它下面）
    work/                  助手自己的工作目录，跨轮保留
    files/
      uploads/  images/  pages/             输入框上传、对话生图、历史展示页面（只读兼容）
  assistants/hob/drafts.json     Draft[]（新助手草稿，只有主助手会提议）
  assistants/hob/delegations.json Delegation[]（所有助手发起的委派记录，兼容旧数据）
  groups/<gid>/
    group.json                 Group（名字、负责什么、群主、成员、模型 default、memberModels 仅含 model）；话题的是另一个 groups/<tid>/，只存话题自己的字段与 overrides 原值（含 pinnedAt、cwd、关闭和交接信息）
    instructions.archived.md  旧补充说明的存档（有内容时才有）
    rules.json                 本群规则（作为各话题的默认规则）
    rule-overrides.json        仅群话题目录有：RuleOverrides（本话题对本群规则的增改停覆盖）
    routines.json              本群定时，groupId 指定归属的综合或话题
    routines/<rid>/            群定时检查脚本的工作目录
    skills/                    本群技能及其版本、归档，话题共用
    timeline.jsonl             群里的条目，追加写；同 id 后写的覆盖前面的
    state.json                 已读到哪条
    members/<aid>.jsonl        成员在这个群里的会话（pi 的会话格式）
    members/<aid>-spill/       这个群会话里大工具结果的全文
    files/uploads/             群里上传的文件
    todos.json                 这个会话（综合或话题）的待办 TodoItem[]，同一个话题里的成员共用一份
  archive/assistants/<id>-<时间>/  归档的助手：整个目录原样移到这里（档案、规则、主对话、topics/ 下各话题、定时、审批、任务、文件都跟着走）
  archive/groups/<gid>-<时间>/     归档的群：整个群目录原样移过来，各话题在它的 topics/<tid>/ 下
```

目录（路径具体到哪个助手）在 `server/src/config.ts` 里有一组 helper，迁移和恢复在 `server/src/layout.ts`。任务按 jobId 找目录：启动时扫一遍 `assistants/*/jobs/` 和 `archive/assistants/*/jobs/` 在内存里建映射，新建任务时登记，不另存索引文件（免得和实际目录对不上）。

### 数据库（`db.ts`、`storage-*.ts`、`session-log.ts`）

每个用户一个 SQLite 文件（Node 自带的 `node:sqlite`，WAL 模式），不用装、不用配。接口是同步的，写完就是写进去了。

- **两种数据**：整份的（`records` 表：设置、档案；审批、卡片、定时这类数组一条一行，改一条不重写整份）和按行追加的（`logs`、`log_lines` 表：对话、群时间线、工作记录、动态）。归档助手、归档群就是把目录前缀改一下，和搬文件夹在同一个事务里：文件搬不动，记录也不动。
- **怎么用**：`userDb(home)` 拿到这个用户的库；`read / write` 整份，`putItem / removeItem / items` 按条，`append / lines / chunk` 按行。模块要存新的数据，在 `storage-map.ts` 加一行路径，迁移、导出、备份就都认得它，不要再自己写 JSON 文件。
- **对话**：`SessionLog` 是一份会话的句柄。pi 只会读写文件，这里用它的内存会话，把写的那两个方法接到数据库上：每加一条写一行，压缩、分支、改上下文照旧由 pi 做。侧栏摘要、翻页、重启检查从末尾一段一段往回读，不把整份会话装进内存；扫全部历史（搜索、消耗）是一段一段读，段之间让别的请求先跑。看近况的（主动联系、首页推荐、动态）用 `router.recentItems` / `recentGroupItems`，只读到要看的那一天；先 `await warmRecent()` 一处一处读好，免得一口气占着主线程。`allItems` 会把整段对话读出来，只留给导出和找某一条。会话打开时，最近一次压缩以前的工具输出、图片这些大块内容不装进内存，读到那个字段再去库里取（`SessionLog.entries`）；开会话用 `openExistingGently`，分段读。没打开的会话加一条提示用 `appendCustom`，不用打开整段。
- **PostgreSQL**（`db-remote.ts`）：配了 `HOB_DATABASE_URL` 才有。读写照旧在本机的 `hob.db` 上，每次改动在同一个事务里再记一条到 `outbox` 表，后台按顺序补交，通常几毫秒就到；连不上时照常使用，恢复以后接着交，断电也不丢。加载用户前调 `attachRemote(home, 用户 id)`：本机没有或者旧了就整份拉下来，第一次接上就整份交过去。`hob_users` 记着这个用户归哪一份副本写（`writer`）、交到第几条（`seq`）：另一处加载同一个用户时换成新的那份，旧的再来补交会被拒绝并停止服务，没交上的几条另存成 `system/unsent-<时间>.json`。表里的 `data` 是 JSON 原文，密钥仍是密文。测试平时用内嵌的 PostgreSQL（pglite），填 `HOB_TEST_DATABASE_URL`、`HOB_TEST_REDIS_URL` 可以连真的再跑一遍。
- **文件存储**（`file-mirror.ts`）：配了 `HOB_S3_BUCKET` 才有。程序和命令照旧读写本机的文件，每分钟扫一遍、停掉用户时再扫一遍，变了的加密后传到存储桶；换一台机器加载这个用户时先照清单拉下来。对象按内容取名、只增不改，清单（`system/file-index.json`，在库里）最后才写，所以清单里有的一定传好了；不用的内容留 7 天再删。范围和「包含工作目录」的备份一样：不含 `cache/`、`node_modules` 这类能重建的。拉的时候有几个拿不到，照常启动，之后每一遍重试，不会当成被删掉。沙箱开着时补没拉到的文件，用户能写的目录里由沙箱里的程序放。
- **密钥**：`secrets.json`、`passwords.json`、`push.json`、`channels.json` 在库里是密文（AES-256-GCM），钥匙在 `system/master-key` 或环境变量 `HOB_MASTER_KEY`。只拿到 `hob.db` 看不到密钥和密码。
- **从旧版本升级**：启动时把磁盘上还在的 JSON / JSONL 搬进库：先看空间够不够，一份一个事务，写完读回来比对，一致才提交；全部搬完、确实落盘以后，才把旧文件挪进 `backup-json-<时间>/`（30 天后按「迁移留下的旧备份」清理）。对话逐字节照搬。`job.json` 这类坏一份不影响别的，跳过并说一声；`profile.json`、`settings.json` 这类坏了就停止启动，旧文件不动。搬到一半停下，旧文件都在原地，下次重新搬。
- **手工看和改**：`hob db export <目录>` 写成原来的文件（开着也能导），`hob db import <目录>` 读回来（要先停掉 Hob；导入前的内容会留一份）。直接往数据目录里放 JSON 不会生效：库里已经有的以库为准，启动日志里会说。

### 数据目录迁移（v1 → v2）

老布局是按「东西是什么」平铺（`jobs/`、`pages/`、`images/`、`uploads/` 各一个目录，几个 json 放在根上），v2 按归属放。启动时在设置引擎环境变量之前自动跑一次，旧数据不丢：

1. **要不要迁**：有 `layout.json` 且 `version: 2` 就跳过；根上没有老布局的东西就是全新安装，直接建好目录写 `layout.json`。
2. **空间**：可用空间不够「数据大小 + 64 MB 余量」就拒绝启动，报错写清需要多少、现在剩多少，数据一个字节不动。
3. **完整备份**：把整个 `HOB_HOME` 复制到 `HOB_HOME/backup-v1-<时间>/`（排除它自己），保留权限（0600 文件仍是 0600）、符号链接和修改时间；逐个文件核对大小和 sha256，对不上就删掉这份备份并拒绝启动。
4. **搬**：同盘用 `rename`；遇到 `EXDEV` 就复制、核对、再删原文件。
   - 任务的归属看 `job.json` 的 `assistantId`，审批和定时看记录里的 `assistantId`，定时工作目录看 `routines.json`。
   - 页面、图片、上传的归属：在各助手的 `router.jsonl` 和各任务的 `job.json` 里找它的完整路径，第一个提到它的助手就是主人；都没提到就归主助手。归属写进迁移日志。
   - 归档助手的东西（含它原来在根 `jobs/` 里的任务）进对应的归档目录；助手既不在了也没归档的（孤儿）进 `archive/assistants/<id>-orphan/`，日志里列出来，不丢。
5. **改写结构化 JSON**：只改 `job.json` 里的绝对路径（`cwd`、`reportPath`、`files`、`inputs`、`rounds[].reportPath`、`rounds[].files`）和 `knowledge/entries.json` 的 `path` / `sourceKey` / `versions[].path`，原子写。会话文件（`router.jsonl`、`worker.jsonl`、`report*.md`、`steps/*.txt`）是只追加的正文，一个字节都不改。
6. **写 `system/moves.json`（旧路径 → 新路径），最后写 `layout.json`**。
7. **断电恢复**：启动时看到有 `backup-v1-*` 却没有 `layout.json`，说明上次没迁完 —— 先从备份恢复（清掉除备份以外的东西再复制回来并核对），然后重新迁移。备份写完之后才写 `.hob-backup.json` 标记；没有标记的半份备份直接删掉重来（数据还没动过）。

老路径怎么活：会话和卡片里写的还是 v1 的绝对路径，`GET /api/files`、`/api/files/meta` 和助手的 `read` 工具（都走 `files.ts` 的 `lookupFile`）在路径不存在时按 `moves.json` 最长前缀换到新位置；界面打开旧链接、助手读旧路径、`send_file` 发老路径都靠这一层。换位置是悄悄的：工具结果和界面输出里不提示“已经搬到新位置”，迁移是 Hob 自己的事，不让模型和用户去适应。任务自己用 bash 读旧路径的读不到，这是接受的。

命令行入口：`npm run layout -- --dry-run` 只打印计划什么也不动，`npm run layout -- --restore` 从备份恢复成老布局。备份**不自动删**：确认新布局没问题后自己删 `backup-v1-*`（里面有整份凭据，删之前先想好）。降级要把数据整体退回老布局：旧版本不认识新布局，不能新旧版本同时写同一份数据。

## 核心对象（契约在 `shared/types.ts`，前后端共用，改它要两边一起改）

- **`Place`（会话地址，`server/src/place.ts`）**：`{ groupId?: string; topicId?: string }`，统一表达一件事属于哪个会话——都不填是助手的主对话（单会话助手即单聊），`groupId` 是群的综合或群话题，`topicId` 是助手自己的话题；两者不同时存在。`Job`、`Approval`、`CardRecord`、`Routine`、`DesktopScreenUser` 和相关实时事件都据此定位会话和回流；`Delegation` 另记 `fromTopicId` / `toTopicId`，`TopicHandover` 记 `fromTopicId`。
- **归属树（`server/src/ownership.ts`）**：统一表达「全局 → 助手 / 群 → 话题」的归属关系与配置继承。
  - **节点**：树根 `"global"`，以及四种可序列化对话节点 `OwnerNode`（带稳定字符串键）：助手（`assistant`，`a:<aid>`，单会话助手单聊或多话题助手主对话）、助手话题（`assistantTopic`，`at:<aid>:<tid>`，父节点为助手）、群（`group`，`g:<gid>`，群的综合）、群话题（`groupTopic`，`gt:<tid>`，父节点为群）。
  - **属性分类与生效规则**：

    | 类 | 规则 | 属性 |
    |---|---|---|
    | 继承，可覆盖 | 自己设了用自己的，没设往上找，一直找到全局或默认 | 助手话题模型（`topic` > `assistant` > `global`，对话与任务分别叠加）；群/群话题成员模型（六层，对话与任务共用：`topicMember` > `member` > `topic` > `group` > `assistant` > `global`）；群话题的回应方式（`replyMode`：`groupTopic` > `group` > 默认 `owner`） |
    | 继承，上级定了就锁住 | 上级设了，下级只能跟随；上级没设，下级可以自己设 | 工作目录（`cwd`，另有：只在创建时能设，之后不能改）；渠道（随时能改） |
    | 合并 | 上级的加本级的，本级可以改写、停用上级某条 | 规则（`own` / `changed` / `hidden` 有独立语义，由 `server/src/topic-config.ts` 负责，不硬塞进归属树） |
    | 在哪建归哪 | 用 `Place` 记出处，结果回到那里 | 定时、任务、应用、卡片、提问 |
    | 固定在一层 | 不往话题以外继承 | 技能、记忆、补充提示词、名字形象职责、能力开关、知识库、通知、插件（这些在助手上；群自己的技能在群上） |

  - **接口**：`nodeKey` / `parseNodeKey` / `sameNode` 做节点键互转；`nodeOf(assistantId, place, store)` 与 `placeOfNode(node)`（及 `groupNodeOf`）在会话地址与节点间互转（群节点不依赖助手）；`parentOf(node, store)`、`chainOf(node, store)` 从当前节点一路遍历到 `"global"`；解析结果统一为 `ResolvedValue<T>`（`{ value, source, inherited? }`，`source` 为生效节点或 `"global"` / `"default"`，`inherited` 为不算当前层时的值与来源），通用求值走 `resolveChain`；锁住类属性用 `lockedBy(node, prop, store)`（及建下级前的 `lockedByParent(parent, prop, store)`）返回锁住它的上级节点。工作目录（`workspace.ts`、建话题时的锁定检查）和群话题回应方式经此求值。模型的几层候选各自带成员维度和可用性过滤，仍在 `models.ts`（`groupModelPick`、`groupDefaultModelPick`、`assistantTopicModelPick`），返回同样的 `{ source, pick, inherited }`，层次照上表。
- **Assistant（助手）**：主助手 `id = "hob"` 唯一内置，首次启动自动创建；其余都是用户数据。首次启动另外带上「敏捷团队」：5 个收起的助手（产品负责人、架构师、开发、测试、发布）和一个默认群，只建一次，标记写在 `system/seeded.json`，用户删了、归档了都不补回来；多人服务器上只有主人带，其他账号只从主助手开始；这 5 个是 `hidden`（收起的助手），老用户已经占了同名 id（`po`、`dev`…）就换一个不冲突的，不覆盖原来的助手。`duty` 是职责简介，`dutyLong` 是详细职责；创建助手时从草稿复制，旧助手启动时从对应的已创建草稿幂等回填。`topics?: { enabledAt: Iso }` 是多话题模式的单向开关：存在即为多话题模式，缺失为单会话；只能开启不能关回，主助手不支持。`look?: { emblem?, error? }` 是头像特征（标志物），只在画头像时用、不进任何给模型的上下文（见下文“助手的头像特征”）。长期记忆不属于某个助手（见下文“记忆”）。
- **AssistantTopic（助手话题）**：多话题助手名下的独立会话（id 为 `tp-` + 6 位），记录 `id`、`assistantId`、`name`（最多 40 字）、`nameAuto`（未指定标题时自动生成，改名后去掉）、`cwd`（助手未绑定目录时可在创建时绑定）、`overrides`、`createdAt`、`createdBy`、`closedAt`、`closeNote`；主对话仍是原 `router.jsonl`。摘要类型 `AssistantTopicSummary` 附带 `last`、`unread`、`readAt`、`busy`、`activity`、`todos`、`suggestions`。
- **话题覆盖层（`TopicOverrides` / `RuleOverrides`）**：群话题和助手话题共用。`TopicOverrides` 存话题自己改过的配置：助手话题用 `models?: { conversation?: ModelPick; work?: ModelPick }`，群话题用 `models?: { default?: ModelPick }`、`memberModels?: Record<string, { model?: ModelPick }>`（每位成员单设一个模型，对话和任务共用）和 `replyMode?: GroupReplyMode`；未写的项跟随上级。`RuleOverrides`（存 `rule-overrides.json`）记录 `own: Rule[]`（仅本话题规则）、`changed`（对上级某条规则文字的覆盖）和 `hidden`（本话题停用的上级规则）。每条 `Rule` 只含 `id`、`text`、`changedAt`，是一行完整的话；读旧数据时把残留的 `mode` 就地拼成「执行前确认：…」或「直接执行：…」，下次保存写回新格式。
- **Group（群与群话题）**：群记录成员、群主、职责、`replyMode`、默认 `models`（`{ default?: ModelPick }`）、`memberModels`（`{ model?: ModelPick }`，每位成员对话和任务共用同一个模型）、`cwd`；读取老数据的 `conversation` / `work` 字段（`readGroupDefaultModel`、`readGroupMemberModel`），下次保存写回新格式；群话题是带 `parentId` 的 `Group`，文件只存话题自身字段及 `overrides` 原值，另带 `pinnedAt?: Iso`（进行中话题置顶时间，关闭与重开时清除）、`closedAt`、`closeNote`、`handover`。群自己也用 `pinnedAt` 置顶，在置顶区里的位置存 `pinOrder`，和助手的 `pinOrder` 同一条数轴。
- **助手的补充提示词**：`Assistant.instructions` 存在助手的 `profile.json`，用户通过资料面板或 PATCH 修改，主助手可用 `update_assistant` 修改任何助手，普通助手可修改自己；创建助手时草稿 `Draft.instructions` 原样带入。只去首尾空白，空字符串视为没有。原文紧接身份那几句、原样进入单聊、群和话题的系统提示词，不加标题和别的话；任务提示词也带所属助手的补充提示词；其他助手的名单不包含它。助手和草稿的补充提示词在重启时保留，旧群说明仍归档。
- **Item（对话条目）**：对话 = 有序的 Item 列表。用户消息、助手回复从 pi 会话的消息得出；卡片类（question / job / draft / note / file / card / topic）用 pi 的自定义条目 `customType: "hob.item"` 存在同一个 `router.jsonl` 里，**不进模型上下文**。其中 `{ kind: "topic", topicId }` 是群综合或多话题助手主对话里的话题卡；`forwardedFrom` 记转进话题的来源（`{ groupId, itemId }` 或 `{ assistantId, itemId? }`）。卡片的可变状态（审批是否已选、任务进度、草稿是否已建）在 approvals.json / jobs / drafts.json / cards.json 里，条目只存 id 引用，渲染时合并。历史搜索与收藏用 `ConversationRef`（`{ kind: "assistant" | "group" | "topic"; id: string }`）区分单聊/主对话、群/群话题和助手话题。老数据里还有 `todos` 条目（以前收起的一份待办），现在不再写入、界面也不显示。
- **卡片**：卡片正文是服务端校验过的声明式 JSON 子集，完整记录按助手或群写在 `cards.json`，时间线只保存 `{ kind: "card", cardId }`。主人有两种：助手卡记 `assistantId`，插件卡同时记插件、服务、回调工具和调起它的助手。助手卡允许展示或交互；交互卡操作后锁成 `done`，结果保存在卡片记录里（`result.fields` 存展示文字，`result.values` 在展示文字与控件原始值不同时保存原始选项值，敏感项仍只存打码值），并以 `[hob-event]` 系统消息回到原助手；界面展示时卡片保留原有内容并变为只读，标注已选与填写内容，结束未答的标「已结束」。插件卡的表单值只在一次回调调用的内存参数里经过 Hob，卡片记录、时间线、会话文件、模型消息、实时事件和日志都不写这些值；插件可以返回新卡整卡替换、toast、字段错误或文字事件，插件不可用时卡片保留并禁用操作；插件更新到新版本时，它更新前出的、还没处理的卡作废并写明原因（卡片内容是出卡时旧版定下的，字段和回调可能已经变了）。模型后续历史只接收一行标题和摘要（没有摘要时用「表单 N 项」或「表格 N 行」），不接收卡片 JSON。Hob 在飞书子集上加的扩展字段：`input` 的 `min_length`、`generate`（密码框旁的「生成」按钮）；`select_static` 的 `display`（`dropdown` 画成下拉、`chips` 画成圆角小块，不写时选项少画小块、多了画下拉）；`div` 的 `icon`（`file` / `doc` 画成文件行，`check` 画成结果行：勾 + 灰字）。`column_set` 每栏按 `weight` 分宽度。插件卡的来源行用插件自己在 `plugin.json` 里声明的图标，取不到用通用的插件图标。
- **Job（任务）**：一次隔离执行 = Hob 进程里的一个 Worker pi 会话（`cwd` 给了就在那个目录干，不给就用 `HOB_HOME/assistants/<助手id>/jobs/<id>/work`）。任务记录带干活用的 `model` / `thinking`、`usage`（token 和花费）、`durationMs`，以及归属字段 `groupId` / `topicId`；过程从 `worker.jsonl` 推导成 JobStep 列表（`server/src/transcript.ts`），实时动作走 `job_step` 事件。`assistantName` 记下建任务时的助手名，助手归档后任务详情照样显示。结束的任务可以接着做（续做）：上一轮结束时的状态、原因、用时存进 `rounds`，对话里再放一张带 `round`（第几轮）的任务卡。界面上同一个任务只显示最新一轮那张卡（`Items.tsx` 的 `visibleItems`），它跟着任务实时变；前几轮按 `rounds` 在任务详情里切换着看。
- **Approval（审批）**：选择题卡片，带 `groupId` / `topicId` 记明提卡的会话。来源可以是 Router（不阻塞，答案作为下一条用户消息回到提卡的会话）或旧数据中的 Worker 提问（新任务只向助手提问，不生成用户审批卡）。带 `always` 的选项（"以后这类直接…"）选中后自动写一条 `mode: "allow"` 的 Rule 到提卡的那一层（群话题或助手话题写话题覆盖层，群综合写群规则，单聊或主对话写助手规则），并在当前会话出一行"已记入 X 的规则 · …"。审批仍属于提问的助手；转交回合中助手提出的审批，也在主助手的委派卡内展示同一条审批，两处调用同一答复接口。
- **审批答完的答复去向**（`approval-answer.ts`）：交给发起它的地方。任务里问的叫醒等着的任务；任务已经不在了（Hob 重启后任务不会自己接着跑）就交回助手在的那个会话，答复不丢。其余回到提卡的会话（单聊、助手话题、群或群话题；转交回合里提的回到发起转交的助手）。两类系统审批（应用访问方式 `apps.ts` 的 `answerAccess`、应用发布 `app-publish.ts` 的 `answerAppReleaseApproval`）同样把用户选了什么、Hob 实际做了什么（访问方式改成什么、导出到哪、为什么作废）写进这条答复，后者的任务还在等时直接叫醒任务。同一张审批的答复按审批 id 生成 deliveryId 去重，重复点击、重启后重投都只进会话一次；应用访问密钥本身不进这条答复，只说在应用页复制带密钥的链接。
- **Routine（定时）**：cron 表达式或具体时间（`croner` 库），带 `groupId`（群综合或群话题）、`topicId`（助手话题）和 `pausedBy?: "topicClosed"`（见下文“定时”）。定时任务保存「要做的事」是谁写的（`instructionBy`：`"user"` 或助手 id）；到点时区分标明。
- **Draft（新助手草稿）**：提议创建助手时生成，可带 `cwd` 与 `topics?: boolean`（建成多话题助手）。点"创建"才真正建助手，在新助手对话开头写一行"X月X日 由 X 创建"。

## 应用（`apps.ts`、`app-env.ts`、`app-cards.ts`、`search-market-apps.ts`、`apps-serve.ts`、`apps-tools.ts`）

应用是 Hob 一直替用户跑着的程序，带网页或不带：退出了会重新拉起，Hob 重启后接着跑，用户看得到它的状态和输出，出错停下时助手会收到消息。它常常是从助手替用户办的长期的事里长出来的：用户把一件事长期交给助手，要办好它，助手不在对话里时也得有程序在跑，这个程序就做成应用；之后用户的想法变了、要添新能力，就在它上面接着改。它和定时任务的分别在于谁干活：定时任务到点叫醒助手，每次由助手判断；应用是程序自己一直干，遇到它定不了的事才用 `$handoff` 交给助手。只为手上这一步服务的进程照常在命令里跑，用完关掉。

- **运行**：`AppHost`（`runtime.apps`）用 `bash -c <command>` 在应用目录里起进程，环境由单一权威模块 `app-env.ts`（`buildAppProcessEnv`）与市场 `setup` 统一装配：宿主机清洗基座（`scrubSubprocessEnv`）→ 网络代理层 → 用户配置层（`app.json` 声明配置默认值、非敏感 `AppRecord.config` + 敏感 `secrets.json` `app:<id>:config:<key>`、以及所有应用通用的自定义环境变量 `AppRecord.env` + 敏感 `app:<id>:env:<key>` 原样字符串）→ Hob 运行期变量（`HOB_APP_DATA`、`PORT` 以及工具桥 `HOB_TOOLS_URL`/`HOB_TOOLS_TOKEN`/`NODE_OPTIONS`）。系统保留与危险变量统一维护在 `shared/app-env.ts`（大小写不敏感匹配 `PORT`、`HOB_*`、`PI_*`、`LD_*`、`DYLD_*`、`PATH`/`BASH_ENV`/`SHELL`/`LESSOPEN`/`PAGER`/`EDITOR`/`VISUAL`、`NODE_OPTIONS`/`NODE_EXTRA_CA_CERTS`/`SSL_CERT_*`、`PYTHON*`/`PERL5*`/`RUBYOPT`/`LUA_INIT*`、`npm_config_*`/`GIT_*`、代理变量 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及 `HOME`/`TMPDIR`/`XDG_*`），以 `resolveAppRuntimeEnv` 运行期装配出口的一次 `isAllowedAppEnvKey` 过滤为准，输入处调同一函数给出可读报错；敏感值按长度降序（`>= 4`，多行密钥每行 `>= 8`）脱敏为 `[已隐藏]`，不写入 `apps.json`，也不进入 `GET /api/apps/:id/config`、`AppSummary`、事件、工具返回、`$notify`/`$handoff` 转发消息或日志；删除应用时清理 `app:<id>:` 全前缀；发布导出前额外拦截源码中硬编码的当前应用敏感值字面量。**安全边界**：应用与 Hob 使用同一个系统用户运行，已安装的应用进程可以读取本机 `HOB_HOME` 里的文件（包括其他应用的密钥）；上述措施保证敏感值不进对话、不进模型上下文、不进日志，不提供应用进程之间的系统级隔离。输出保留最近 500 行。没有命令、只有 `index.html` 的静态网页，不起进程，由 Hob 直接提供目录里的文件。
  - **环境变量管理与启动门禁**：提供受登录保护的 `GET/PUT /api/apps/:id/config`（应用详情页「环境变量」卡片：无缺项默认收起、缺必填或配置出错自动展开；运行中保存默认重启并等待带网页应用 `waitReady`，超时保留已保存配置返回 `restartError`；未运行时只保存不启动）。`AppHost.run` 顶部统一校验 `app.json` 声明的 `required: true` 项，缺项抛 `AppMissingConfigError`：`POST /start` 与 `/restart` 返回 `400`（`/restart` 先校验不杀原进程），`start_app` 登记为 `stopped` 并引导用 `update_app_env` / `request_app_secrets` 或在应用页「环境变量」补齐（不让在对话发密钥），`resume()` 与崩溃重试跳过不进循环，`show_app` 附带轻摘要（声明配置数、敏感已设数、缺项键名与自定义变量数）。市场详情页前置展示「所需配置」清单并在卡片仅存在必填项时轻提示 `需配置 N 项`；市场更新检查（`AppUpdate.missingConfig`）检出新版本新增或不兼容必填项，在更新弹窗补填；更新和回滚全程保留自定义环境变量，升级成功时清理新版本不再声明的敏感项（升级中途失败自动回滚时会恢复；之后用户手动回滚到旧版本不会恢复已清理的旧密钥，需重新填写）。
  - **市场应用搜索与确认安装卡 / 环境变量工具三件套**（`search-market-apps.ts`、`app-cards.ts`）：
    - `search_market_apps` 对所有助手开放（含未开 `exec` 的助手，引导改由具备权限的助手或在市场页安装），查官方与第三方源（自动 `sources.open()`）、标注官方/第三方、兼容性、已安装/可更新/同名冲突与 `app.json.config` 字段清单（不含敏感值）。
    - `install_market_app` 只发系统安全卡（`CardRecord.appInstall`），不静默安装，参数拒绝 `sensitive: true` 与 `type: "file"` 键及保留环境变量名。发卡时对市场缓存目录树计算防 TOCTOU 快照（`computeAppDirSnapshot`：拒符号链接、单文件 >1MB、目录 >20MB，校验 `treeSha256`、`configDigest`、`version`、`run`、`setup`），该快照只在 `cards.json` 持久化并经 `publicCardRecord` 剥离不出端。用户点击「确认安装」后重新校验快照，有变动则拦截并作废卡片；用户填入的敏感值仅在内存中转写入 `secrets.json`，不写 `cards.json`、不进 `saveCardValues`（400 阻断）、不进事件总线与助手上下文（Router 走 `endTurn` + `deliverCardAnswer`，Worker 走 `waitForCard` + `resolveCardWait`，Worker 结束/取消时自动作废未决卡片）。网页端的 `POST /api/apps/install` 与 `POST /api/apps/:id/update` 复用同一份 `computeAppDirSnapshot`（通过 `appSnapshotDigest` 随目录项和 `AppUpdate` 下发摘要），提交时必须带上页面看到的版本与快照摘要，服务端核对不一致返回 `409` 并提示刷新页面。
    - `show_app_env`（只读脱敏清单）、`update_app_env`（非敏感增量增删改，保护已有敏感项不被覆盖/删除；运行中默认自动重启、未运行不启动）、`request_app_secrets`（要求至少含 1 个敏感项才允许发系统安全配置卡 `CardRecord.appEnv`，提交后原地定格为 `••••••` 掩码，删除应用或 Worker 结束自动作废未决卡）。
    - 应用脚本工具边界：`appScriptTools` 通过 `scriptToolList` 白名单只提供可脚本化的本机/插件工具加上 `$notify`、`$handoff`，不包含应用管理、市场、设置与填卡工具。
  - **别的语言怎么调工具**：node 跑的 JS 由 `script-tools-preload.mjs` 经 `NODE_OPTIONS` 注入 `tools` 全局对象（`tools.名字({ 参数 })`、`tools.$list()`）。别的语言写的程序不经过它，直接向 `HOB_TOOLS_URL` 发 POST：请求头 `Authorization: Bearer $HOB_TOOLS_TOKEN`，JSON 请求体 `{ name, args }`；成功时 `200` 和 `{ value }`，出错时非 2xx 和 `{ error }`。调的是同一批工具，包括 `$notify`、`$handoff`。`start_app` 的说明里写了这一句。
- **提示词**（`prompt.ts`）：助手开着执行命令时，系统提示词里的 `APPS_PROMPT_LINES` 五段讲应用是什么、什么时候从替用户办的事里长成应用、和定时任务的分工、做好要自己试一遍、`access` 三档。其中「## 应用」一节（`appSection`）列这个会话能管的应用，范围和 `show_app` 不填参数时一样（`AppHost.manageable`：主助手列全部助手的，其余助手列自己的，归档助手的不列；同一个判断只写在这里）——每行名字、id、一句话说明、带网页或没有网页、运行中 / 已停止 / 出错，不写运行了多久这类一直在变的东西，免得提示词缓存老失效；一个应用都没有时不出这一节，超过 20 个只列最近的 20 个，末尾写一句其余的用 `show_app` 看。任务的系统提示词（`buildWorkerPrompt`）也带同一份。任务那边另有一句 `APPS_WORKER_LINE`：交回结果以后还要接着跑的程序用 `start_app` 做成应用，只为这次任务服务的进程照常在命令里跑、交回前关掉，做成应用的自己试一遍并在 report 里写名字、做什么和地址。
- **守护**：进程退出就重启，2 秒、10 秒、60 秒退避（每次退出后等的时间）；10 分钟内第 4 次退出就停在「出错」，并以 `[hob-event]` 送到应用所在的会话（带最后 20 行输出）。`AppRecord.running` 记着用户想要它跑；关机杀掉子进程但不改这个意图。
- **归属**（`AppRecord.place`，`AppSummary.place`）：应用记着创建它的会话，和任务一样——`{}` 是助手的主对话，`{ topicId }` 是助手话题，`{ groupId }` 是群或群话题；卡片、`$notify` / `$handoff` 和出错事件都回到那里。右栏的「应用」页签按它分：助手主对话只列 `place` 为空的，话题只列 `place.topicId` 是它的，群列 `place.groupId` 是这个群的（综合连它的话题一起，每行带助手名）；没有应用时不出现页签。应用页（全部应用）一个应用一张卡片（排法照插件市场），卡片上写它在哪：助手名，话题里的加「· 话题名」，群里的写群名；左栏可以按助手筛（列出它的全部应用，含话题里的），也可以按群筛。群归档时（连它的话题一起），在里面建的应用归回建它的那个助手的主对话（`place` 清空、写盘、推 `app` 事件），照常运行；助手话题只会关闭、可以重新打开，应用留在话题里。
- **自动启动**（`AppRecord.autostart`，默认 `true`，旧记录没写时当作 `true`）：Hob 启动时只拉起 `running && autostart` 的应用；`autostart` 为假的记成「已停止」（`running` 置假并写盘），不算出错、不发事件，要用时在应用页点「启动」。用户在应用页切「Hob 启动时自动运行」（`PUT /api/apps/:id/autostart`），助手在 `start_app` 里填 `autostart`（不填时新建的用默认值，已有的保持原样）。出错后的自动重启（退避那一套）和它无关。
- **图标**（`app-icon.ts`，`AppSummary.icon`）：服务端算好，列表、打开的应用、对话里的卡片、右栏和首页都用它。顺序是用户或助手设过的（`AppRecord.icon`，`AppIconChoice`：一个预设，或者一张图片；`by` 记着谁设的）> 带网页的应用自己的图标 > 通用的「应用」预设。预设放在 `shared/app-icons.ts`（前后端共用）：30 个名字各对应一幅 24×24 的线条画（线宽和圆角跟 `web/src/icons.tsx` 一样，白色线条），底色从 8 个预设色里取，没指定时按应用 id 挑一个（`appIconTint`，同一个应用每次都一样）。自己带的图标按这个顺序找：应用目录里 `index.html` 的 `<link rel="apple-touch-icon">` / `<link rel="icon">` 指的文件、`manifest` 里 `sizes` 最大的那张（src 按 manifest 自己的目录算）、根目录的 `apple-touch-icon.png` / `favicon.png` / `favicon.svg` / `favicon.ico`。只认应用目录里的文件，路径按 `serveStatic` 的规矩检查、不许跑出目录；带后端（`command`）的应用读不到它运行时的页面，跳过这一步，不去请求它的端口。图片由 Hob 从 `GET /api/apps/:id/icon` 发（登录后才能取，`cache-control: private, max-age=31536000, immutable`），地址里带 `?v=<mtime>-<size>`，文件变了地址跟着变。用户上传的图、以及助手把 `generate_image` 生成的那张交过来的图都存在 `assistants/<id>/app-icons/`（后者复制进来，不引用原路径），不写进应用目录。
- **记录**：`assistants/<id>/apps.json`，只存元数据和意图。应用 id 全局唯一，小写字母、数字和连字符，≤63 字符，由名字推出，推不出来随机一个。老记录的 `public: true` 读进来记成 `access: "public"`，其余 `"private"`，下次保存就是新格式。
- **应用清单与市场应用**（`app-manifest.ts`、`app-market.ts`、`plugin-sources.ts`）：
  - **清单 `app.json`**：放在应用代码目录根上，包含 `id`（规则同 `APP_ID_RE`）、`version`（semver）、`name`、`description`、`icon`（可选相对路径，防止越界与符号链接）、`run`（纯静态网页且有 `index.html` 时可省）、`setup`（可选，安装和每次更新切换前在代码目录运行）、`web`、`autostart`、`config`（复用 `plugin-config.ts` 的 schema 与校验，敏感项存进 `secrets.json` 的 `app:<应用 id>:config:<键>`）、`minHobVersion`、`license`、`homepage`。
  - **来源与市场**：插件源的 `index.json` 除 `plugins` 外可带 `apps` 数组（`{ id, path, files }`，Git 仓库放在 `apps/<id>/`；只有 `plugins` 的旧索引照样能读）。插件页「市场」同时列出插件和应用并带「全部 / 插件 / 应用」筛选；应用安装前详情页展示全部清单命令与配置表单、照实标出是否为官方仓库，并显示固定的系统权限提醒。
  - **安装布局与隔离**：同一个应用 id 在同一个助手下只能装一份，不同助手可各装一份（通过 `uniqueId` 分开路由与密钥键名，各有独立的 `app-code` 与 `app-data`）。安装时代码复制到 `assistants/<助手>/app-code/<应用 id>/<版本>/`，先建 `app-data/<应用 id>/`、写入密钥并登记 `apps.json`（任一步落盘失败时回退已写密钥并清理代码目录，不留孤儿密钥），再跑 `setup`（失败停在「出错」并把输出记入应用日志），按 `autostart` 与用户选择启动；第一次启动时在所属助手主对话落应用卡并经 `router.remember` 写入一条 `[hob-event]`。
  - **更新与回滚**：`AppUpdateChecker` 随来源刷新比对版本号与快照摘要，有更高版本时在列表和详情页提示并推送 `app-updates` 事件（并在 `bootstrap` 返回），同时标出新版本的 `run` / `setup` 是否变化。更新时先把新版本复制到 `app-code/<id>/<新版本>/` 并跑 `setup`，成功后再停旧进程、切换目录并启动；若 `setup` 或启动失败，自动切回旧版本并拉起旧进程，数据目录全程不动。更新成功后仅保留上一个版本的代码目录，更早的删掉，并清理新版本不再声明的敏感项；详情页提供「回到上一个版本」并提示数据不会回退，旧版本被清理掉的敏感项回退后需重新填写。
  - **助手改动标记**：`show_app` 对市场应用列出其来源和版本；助手若通过 `start_app` 改动了该应用的 `dir` 或 `command`，记录上标 `modified: true`，后续市场更新需用户确认会覆盖本地改动。
- **导出与本地安装**（`app-zip.ts`、`app-publish.ts`、`secret-scan.ts`、`zip.ts`）：应用详情页的「导出成 zip」调用 `GET /api/apps/:id/export`，复用发布时的文件排除和密钥扫描；`HOB_APP_DATA`、`.env*`、`.git`、`node_modules`、日志/数据库、超大文件和目录外符号链接不进包，命中凭据文件或密钥就返回文件、行号和类别并阻止下载。根上没有 `app.json` 的助手自制应用会按 `AppRecord` 生成清单，启动命令中应用目录内的绝对路径改成相对路径，目录外路径会拒绝；清单中的敏感配置默认值也会脱敏。插件页「从 zip 安装插件或应用」共用 `POST /api/plugins/upload`：根上或唯一一级目录里只有 `app.json` 的按应用处理，只有 `plugin.json` 的照旧安装，两者都有或都没有则拒绝。应用 zip 先解压、校验路径/符号链接/大小和清单，暂存一小时供预览；预览展示来源「本地文件」、`run`/`setup`、完整配置和固定的同用户权限提醒，确认前不运行命令、不写 `apps.json`，确认后 `POST /api/apps/install-local` 用市场安装的复制、建数据目录、写配置、setup、启动和失败回退路径，来源记为 `local` 且不参与市场更新，取消或过期清掉暂存。
- **发布应用到市场**（`app-publish.ts`、`secret-scan.ts`）：
  - **触发与目标源**：打开的应用详情页支持点击「发布到市场」或「发布新版本」（原生应用，或被助手改过的市场应用即 `!source || source.modified`）。弹窗只列出支持发布的 Git 来源（`PluginSourceView.git`），区分官方仓库（`official`：提示准备 PR）和用户自己的仓库；`POST /api/apps/:id/publish` 派发带 `Job.appPublish` 的后台任务到所属助手（带用户备注与目标源信息），任务提示词引导助手按《贡献应用指南》准备 `app.json`、`HOB_APP_DATA` 数据分离、自测并用新版本重启应用，再调 `submit_app_release`（仅 `appPublish` 任务挂载）。
  - **校验、扫描与确认导出**：`submit_app_release` 依次校验：① `github` 插件已安装、已启用且已登录（未就绪直接停并告诉助手先装或引导登录）；② 代码根目录存在合法 `app.json` 且版本号严格高于已发布/已记录来源版本；③ 硬编码排除规则过滤文件（`HOB_APP_DATA` 子目录、`.env*`、`.git`、`node_modules`、`.venv`、`__pycache__`、`*.log`、`*.sqlite`、`*.db`、`> 5 MB` 的文件及指向代码目录外的符号链接）；④ 密钥扫描（规则与仓库 `validate-apps.mjs` 对齐，命中即硬性拒绝并返回命中位置）；⑤ 个人信息提示扫描（`HOB_HOME`、用户家目录、邮箱、内网/Tailscale IP，排除 `127.0.0.1` 等回环地址，命中记入警告但不拦截）。通过后对拟导出的文件计算快照哈希，发出 `Approval.appRelease` 确认卡展示文件清单、大小、排除统计和风险提示；用户点击「导出并发布」时再次核对全部文件哈希，若确认期间代码或 `app.json` 发生变动则直接使卡片失效（`expired`）并拒绝导出。核对通过后以原子替换写入 `assistants/<助手>/app-releases/<应用 id>/<版本>/`，再由工具按目标是自有源还是官方源返回真实可执行的 Git 提交 / 推分支 / PR 指引（只写已导出的事实与下一步命令，不编造推送结果）；用户取消则返回「用户取消了发布」。
  - **发布记录与界面状态**：任务以 `done` 结束且确认导出成功时，读取 `report` 的可选 `url` 参数（仅 `appPublish` 任务可用，缺省时从摘要正则兜底提取 `http(s)` 链接）写入 `AppRecord.published`（随 `AppSummary.published` 下发）。详情页据此显示「已发布 <版本> 到 <来源>」链接及「发布新版本」入口。
- **谁能打开**（`AppRecord.access`，`AppSummary.web.access` 同步）：三档。`private` 只有登录 Hob 的用户能打开；`key` 有访问密钥的人能打开；`public` 任何拿到地址的人都能打开。访问密钥（`AppRecord.key`，`randomBytes(24)` 的 base64url）在换成 `key` 时生成，换回别的档位留着，再换回来发出去的链接照样能用；「换一个密钥」让旧链接和已进来的访客全部失效。密钥不进 `AppSummary`、事件、工具返回和日志（模型的上下文会发给模型服务商），只有登录的用户从 `GET /api/apps/:id/key` 拿。
- **访问数据**（`app-stats.ts`）：转发给应用的请求记一次请求数，应用回 5xx 或者连不上记一次出错。打开页面的请求（GET，且带 `Sec-Fetch-Dest: document`；没有这个头时看 `Accept` 里有没有 `text/html`）记一次访问；页面里的接口、图片、脚本只算请求。访客按浏览器算：第一次来时 Hob 种一个 `hob-app-vid`（随机值，一年有效，Path 和 `hob-app-<id>` 一样，转发时和 `hob-app-*` 一起在两个方向剥掉），只存它的哈希，不存 IP 和 User-Agent；登录了 Hob 的用户也算一个访客。按设置时区分天存在 `assistants/<id>/app-stats/<应用 id>.json`：每天一个桶（`visits`、`requests`、`errors`、`restarts`、访客哈希（每天最多 5000 个，满了只加次数）和这一天最后一次访问的时间），留 30 天，更早的丢掉；内存里攒着每分钟写一次，Hob 正常退出时再写一次，删除应用时文件一起删。重启次数也记在这里，按天。
  - `GET /api/apps/:id/stats`（`AppStats`）：今天、最近 7 天、最近 30 天的访问次数、访问人数（按访客哈希跨天去重）、请求数和出错数，最近一次访问，最近 14 天每天的访问次数，7 天重启次数。
  - `AppSummary.visitsToday` 只在今天有访问时带，列表每行写「今天 N 次访问」；`show_app` 的返回里有一行数据（访问、人数、今天、请求、出错、最近一次访问、7 天重启）。运行了多久用 `since` 算，不另算在线占比。
- **工具**（助手和任务开着执行命令时有）：`start_app`（新建或按新参数重启，第一次启动在对话里落一张 `app` 卡片；重启不发，返回里如实写没发；可选参数 `icon` 设图标，填预设的名字或一张图片的路径）、`stop_app`、`show_app`（`card: true` 时把这个应用的卡片发到当前对话，用来在别的对话里给用户看已有的应用）、`set_app_icon`（换已有应用的图标，不重启；会换掉用户在界面上选的）、`delete_app`。`icon` 的图片可以是应用目录里的相对路径，也可以是 `generate_image` 刚生成的那张（它的绝对路径，落在 `assistants/<id>/files/images/` 里才认，按真实路径检查、跑出去的不认），后者复制进应用数据。`start_app` 重启时不覆盖用户在界面上设过的图标。目录按 `validateWorkspaceCwd` 检查（不能是数据目录或它的上级）。`access` 换成 `key` 或 `public` 不直接改，发一张选择卡（`Approval.app` 记着要换成的档位），卡上写清给谁看（有访问密钥的人 / 任何拿到地址的人），用户选了才改；换回 `private` 不用确认。工具返回写现在谁能打开，`key` 时说带密钥的链接在 Hob 的应用页复制。
- **应用发来的消息**：应用里 `tools.$notify(text)` 落一行提醒（前面标上应用名），`tools.$handoff(text)` 作为 `[hob-event]` 交给助手。转发前先用当前应用的敏感配置值脱敏（同日志脱敏规则），同一句 10 分钟内只送一次，每个应用每小时最多 20 条，超了落一行说明。
- **地址**（`config.json` 的 `apps`，环境变量 `HOB_APPS_PORT`（数字或 `off`）、`HOB_APPS_URL`、`HOB_APPS_SAME_ORIGIN=1` 优先）：
  - 默认独立端口：Hob 端口 + 1（`sameOrigin` 时应用走 Hob 自己的地址，`port` 不写就不开），`http://<打开 Hob 的主机名>:<端口>/<id>/`；
  - `apps.url` 固定地址：应用在它下面按 `/<id>/` 分；带 `{app}` 的（如 `https://{app}-apps.example.com`）每个应用一个子域名，id 从主机名第一段按模板前后缀取出；
  - `sameOrigin: true`：应用放在 Hob 的 `/apps/<id>/` 下（不隔离，设置页要写明）。
  - 启动时检查：`apps.url` 不是 http(s)、`{app}` 不在主机名第一段、应用端口和 Hob 端口相同，都不启动并报出原因；应用端口被占用时 Hob 照常启动，应用标成不可用（`AppSummary.unavailable`）。
  - 反代后面（请求带 `X-Forwarded-Proto: https`）又没配 `apps.url` 时不猜地址，地址处和 `start_app` 的返回都说明怎么配。
- **请求分流**（`appsResponse`，两个端口共用）：Host 对得上 `apps.url` 的归应用；应用端口上其余请求按 `/<id>/`；Hob 端口上只有 sameOrigin 的 `/apps/<id>/` 和 `/apps-auth` 归应用，其余是 Hob 的。应用的主机名上不提供 Hob 的页面和接口。应用页面里写了从根算起的地址（`fetch("/api/data")`）时，请求会跑出 `/<id>/`：这类请求按 Referer 认出是哪个应用的页面，307 带回它的前缀下（方法和请求体不变，登录在那里照常检查）。子域名方式没有前缀，不受影响；同源方式下根路径是 Hob 自己的，带不回去。
- **隔离（代码挡住的）**：转发前删掉请求里 Hob 的 cookie（`hob`、`hob-app-<id>` 和访问密钥的 `hob-app-key-<id>`），程序设的这几类 Set-Cookie 也删掉；私有应用的登录走一次跳转握手：应用源上没登录的跳到 Hob 的 `/apps-auth?app=…&next=…`，Hob 已登录就发 60 秒、只能用一次、绑定应用的令牌，跳到应用源的 `/.hob/auth`，换成自己的 `hob-app-<id>` cookie（签名、带过期）再跳回原页面；没登录 Hob 的先去 `/?next=…` 登录，登录页登录后回到握手。云桌面的浏览器没有登录 Hob，助手要看自己做的应用时，`start_app` 和 `show_app` 给它一个直接到 `/.hob/auth` 的地址（`assistantUrl`，令牌 10 分钟、一次）；这不多给权限，它本来就能直连程序。`/.hob/ping` 不要登录，允许 Hob 的源跨源读。
- **访问密钥**（`key` 档位的应用，在 `allowed` 那一档之外多一条路）：
  - **带密钥的链接**：地址带上 `?hob_key=<密钥>`（原来就有查询参数时跟在后面）。对得上就种一个这个应用自己的 cookie（`hob-app-key-<id>`，值是 HMAC(cookieSecret, 应用 id + 密钥)，HttpOnly、SameSite=Lax，https 时带 Secure，30 天；Path 按方式取：独立端口和另一个域名 `/<id>/`，子域名 `/`，同源 `/apps/<id>/`），再 302 回同一个地址并去掉 `hob_key`。换了密钥 HMAC 就对不上，旧 cookie 自然失效。对不上、或者应用不是 `key` 档位，也先去掉 `hob_key` 再走：应用程序收不到这个参数。
  - **填密钥**：没有有效 cookie 也没登录 Hob 的人，Hob 直接回一页填密钥的网页（`GET /.hob/key`，照登录页的样子，不引外部资源，不跳 Hob 的登录页）：应用名、一个输入框一个按钮，表单 POST 到 `<应用地址>/.hob/key`，对了种 cookie、跳回原来的页面（`next` 只认应用自己源上的地址），错了回到这一页写「密钥不对」。比较用 `timingSafeEqual`；同一个 IP 对同一个应用 10 分钟内错 10 次就回 429（过了反代按 `X-Forwarded-For` 分桶）。登录了 Hob 的用户照握手进来，不用填密钥：应用源先跳 Hob 的 `/apps-auth`，没登录的人由它跳回应用的 `/.hob/key`（Hob 的地址还不知道时应用源直接跳过去）。
  - `/.hob/key` 不转给应用；不是 `key` 档位的应用没有这一页。
- **Origin 检查**：Hob 的改动类 `/api` 请求和 WebSocket 握手，Origin 的主机不是 Hob 自己的（Host，或反代带的 `X-Forwarded-Host`）就 403；GET 不管。Vite 开发代理同样转发 `X-Forwarded-Host`。
- **界面**（`web/src/components/Apps.tsx`、`AppsSettings.tsx`，地址的显示和能不能嵌在 `web/src/app-url.ts`）：`GET /api/apps`、`GET /api/apps/settings`（`AppsSettings`：现在的方式、端口、对外地址、探测地址、算不出地址或端口没打开的原因）、`/api/apps/:id/log`、`/api/apps/:id/stats`，`POST /api/apps/:id/{start,stop,restart}`，`PUT /api/apps/:id/access`（body `{ access }`，用户在界面上自己改，不用确认卡），`GET /api/apps/:id/key`（`{ key, url }`，url 是带密钥的完整链接，只有登录的用户能调），`POST /api/apps/:id/key/reset`，`PUT /api/apps/:id/autostart`，`DELETE /api/apps/:id`；应用有变化推 `app` 事件，删掉推 `app_removed`。
  - 图标：`GET /api/apps/:id/icon` 是那张图片（地址由 `AppSummary.icon.url` 给）；`POST /api/apps/:id/icon` 是「换图标」用的，表单里 `kind` 是 `preset`（`name` 一个预设的名字、`color` 底色，认不出来时按应用 id 挑）、`image`（`file` 一张图，2 MB 以内，只收 PNG / JPG / WebP / GIF / SVG / AVIF）或 `default`（用默认）。用户设的记成 `by: "user"`，助手在 `start_app` 里填的 `icon` 不会覆盖它（`set_app_icon` 是明确要换，会换掉）。
  - 打开的应用里「谁能打开」是三段（只有我 / 有密钥的人 / 任何人）；选「有密钥的人」时下面多一组：复制带密钥的链接（复制后提示已复制）、密钥本身（等宽字、默认打码、点眼睛显示）、换一个密钥（先确认发出去的链接都会失效）。应用列表和对话里的应用卡上，「公开」和「凭密钥」都有标记。
  - 打开的应用最上面一行是「图标」（现在的图标和「换图标」），弹层里是预设图标网格（每个都画成最终的样子）、一行底色、上传一张图片和「用默认」；应用列表、右栏、首页应用模块和对话里的应用卡都用同一个小方块（`web/src/components/AppIcon.tsx`）：图片 `object-fit: cover` 填满圆角，预设是白色线条画在带色的方块上。
  - 应用列表（`#/apps`）、打开的应用、对话里的 `app` 卡片和助手资料欄的「应用」都用 `AppSummary.url` 显示和打开，不再写死 `/apps/<id>/`。
  - 地址打不开（`unavailable`，或者打开列表／设置页时探 `/.hob/ping` 探不通）时不放一个点了打不开的链接，也不嵌 iframe：按钮换成「地址打不开」，点了去设置 → 应用。
  - 嵌着打开时 iframe 带 `allow-scripts allow-forms allow-same-origin`：私有应用要用自己的 cookie 和 localStorage。应用地址和 Hob 不在同一个站点（主机名最后两段不同）时不嵌，改成新窗口打开，跳站的 iframe 里的 cookie 会被浏览器当第三方 cookie 拦掉。
  - 设置 → 应用只显示，不能改：现在的方式、应用端口、对外地址、探测结果和探不通时的可能原因，四种方式各一段 `config.json`，Caddy 和 nginx 各一段反代样例；同源方式一直显示那句提醒。
  - 打开的应用在地址和输出之间有一组「数据」（浅灰圆角底色，小标题灰字）：今天 / 7 天 / 30 天三列写访问次数和人数，下面一行小字写最近一次访问、请求数和出错数（出错为 0 时不写）、这次运行了多久、7 天重启次数，再下面是一条手写的 14 天访问柱状图（CSS，不加图表库）。没有数据时不画柱子，写「还没有人访问过」；没有网页的应用只显示运行数据。

## 归档助手

助手可以收起，也可以归档（`POST /api/assistants/:id/archive`）。归档不往主助手转任何东西。

- 拒绝：主助手（"主助手不能归档"）、助手不存在、这个助手还有进行中 / 排队 / 等待确认的任务（包括它在主对话、群或任意助手话题里派出的任务，统一按 `assistantId` 检查，提示"请等任务结束后再归档"）。
- 这个助手还没答复的审批（含话题里的）记为 `expired`，卡片不再挂着。`router.forget(id)` 一并关闭它的主对话、群会话和全部助手话题会话，清理内存缓存与推荐提问。
- 整个助手目录（档案、规则、主对话、`topics/` 下全部助手话题、技能、审批、定时、任务、上传和生图）用同盘 rename 移进 `HOB_HOME/archive/assistants/<id>-<时间>/`，不复制、不删除，任务、话题和文件都跟着助手走；它的定时（含话题定时）先停掉并从还在的助手的列表里拿掉（推 `routine_removed`），定义还留在归档目录里。`Job.assistantName` 补上当时的助手名，任务详情里不会因为助手不在了而报错。
- 然后推 `assistant_removed`：前端从列表移除，正看着它的切到主助手，草稿卡里指向它的"已创建 · 查看"变成"已归档"且不能再点。

## Router（对话层）

所有会话归属统一用 `Place { groupId?: string; topicId?: string }` 表达，会话键由 `sessionKey(assistantId, place)` 生成：单聊/主对话为 `<assistantId>`，群或群话题为 `<assistantId>@<gid>`，助手话题为 `<assistantId>@<tid>`。每个会话各有一个懒加载的 pi 会话句柄（空闲 30 分钟释放内存，下次用再从对应的 `.jsonl` 打开）。

- **多话题助手会话隔离与生命周期（`server/src/assistant-topics.ts`）**：
  - 单会话助手在设置里调用 `POST /api/assistants/:id/topic-mode` 单向转为多话题（无损、幂等，主助手拒绝）：原 `router.jsonl` 直接成为主对话并在末尾追加分隔提示「已开启多话题，这里是主对话」后释放会话句柄；`PATCH /api/assistants/:id` 忽略 `topics` 字段。
  - 每个助手话题使用独立的 `assistants/<id>/topics/<tid>/router.jsonl`、`state.json`、`todos.json`、`rule-overrides.json` 和 `spill/`，上下文、未读、待办和流式与主对话及其他话题互不干扰。
  - 创建话题未填标题时，首句生成临时标题并标 `nameAuto: true`，发第一条消息后后台用轻量模型生成不超过 12 字的标题（仅当仍为 `nameAuto` 时替换，用户或助手改名后清除 `nameAuto`）；开关是 设置 → 后台功能 → 话题自动起名，关着时不调模型。
  - 关闭话题后拒绝发消息（HTTP 400），同时暂停名下启用中的定时任务、清空话题待办，并把关闭结论通过 `router.remember` 写入主对话上下文（不触发主对话新一轮）。已关闭的助手话题收到任务结果、提问卡答案、转交结果或群话题结论时，由 `reopenForResult` 自动重开（并发共享同一次重开）并在时间线落一行说明后再投递事件。

- 对话压缩有两种方式（设置 → 模型 → 压缩方式，存在 `system/settings.json` 的 `models.compaction`，缺省与旧设置文件都是智能压缩；每次判断要不要压缩时现读当前设置，切换对已打开的会话立即生效，正在进行的压缩不受影响）：
  - **智能压缩**（默认）：按模型窗口比例提前触发（512K 以下窗口按有效输入窗口的 75%、512K 及以上 50%，触发前先用不调模型的方式瘦身旧工具结果，原文可用 `read_tool_output` 取回），Hob 自己生成摘要（优先用「整理」分类的模型，带找回指针和附加段，失败时确定性简版兜底），并对闲置会话做整理。
  - **基础压缩**：与引擎原生行为一致——上下文超过「窗口 − 16K」才压缩、按固定 2 万 token 保留最近对话、摘要写法和失败处理都用引擎自带的那套；不提前瘦身、不做闲置整理。「整理」模型只影响修复卡片，不影响基础压缩的摘要。压缩前通知记忆插件这一步与压缩方式无关，两种都保留。
- 智能压缩的闲置整理：会话最后一轮结束满 6 小时、当前上下文超过该模型的压缩触发线，且这份会话没有正在回复的回合、进行中的任务、转交或待答问题时，Router 会调用引擎的 `session.compact()` 整理一次。6 小时是代码常量，不进入设置；正在做事的会话不因这条规则压缩；选了基础压缩时这条整体停用。
- 每约 10 分钟检查一遍所有会话（单聊/主对话、各助手话题和各群成员的）。闲置满 6 小时的会话早已从内存释放，所以按会话最后写入的时间找：6 小时没动的打开检查一次，没再写过的只查一次；一个一个整理。这样整理发生在闲置期间，不让用户隔天的第一句话等它。重启后头 10 分钟内来的消息或事件打开会话时也先检查再处理。整理期间新来的消息等整理完成后进入同一会话，失败只记日志并继续处理。
- `compact()` 只追加引擎的压缩条目，`router.jsonl` 和群成员会话里的原始条目仍完整保留；界面条目和分页接口继续从完整会话记录推导，所以整理不改变聊天记录。

- 系统提示词：身份和回复规格、可用及未开的能力、事件信任边界、用户信息、全局规则和当前会话生效规则（话题里为合成后的规则）、记忆、定时，以及其他助手和群（仅 Hob；群只列群主和成员，不列话题）。每次开新一轮前重建，全局规则列在会话规则之前。
- 模型：按 `assistantForPlace` 解析当前会话生效的对话模型（单聊/主对话走助手 → 全局；助手话题走话题覆盖 → 助手 → 全局；群/群话题按成员走六层统一模型解析，见下文「群」；没选就没有，回复时出一条说明提示去配服务商）。
- 工具：Hob 自定义工具，以及引擎的 `read`、`bash`、`edit`、`write`。`read` 总是有，`bash` 受执行命令开关控制，`edit` / `write` 受修改文件开关控制；单聊、助手话题和群会话都一样。相对路径以当前会话解析后的工作目录（未绑定时为 `assistants/<id>/work/`）为准。

| 工具 | 作用 |
|---|---|
| `read` / `bash` / `edit` / `write` | 读取文件、执行命令、修改或写入文件；简单明确的事由助手自己做，复杂或耗时的事交给任务 |
| `start_job(title, note, files?, cwd?, expect_minutes?, after?)` | 开任务，立即返回 jobId；任务看到 `note` 和显式 `files` 的路径，对话里出任务卡片。`cwd` 指定工作目录，不能指定 Hob 数据目录；不填就用任务自己的目录。会话绑定了工作目录时，不填就用绑定目录，填的话只能是它里面的子目录。相对路径以当前工作目录为准；`after` 要等哪些任务做完 |
| `check_job(jobId)` | 查看任务状态、过程、结果和所用技能；主助手可看所有任务，其余助手只看自己的 |
| `update_todos(items)` | 列一份待办，整份替换：每项只有 `text` 和 `status`（todo / doing / done）。单聊/主对话存 `assistants/<id>/todos.json`，助手话题存 `assistants/<id>/topics/<tid>/todos.json`，群的综合和话题存 `groups/<gid>/todos.json`；同一份清单谁后写以谁为准。每轮开头把当前这份带给模型；全做完、清掉、话题关了、过时了的就收起（见下文「待办」） |
| `review_job(jobId, note?)` | 让已结束的原任务在自己的会话里回顾，任务用 `save_skill` 保存需要的技能；进度和结果显示在原任务上 |
| `reply_job(jobId, text)` / `stop_job(jobId)` | 给在跑的任务补话 / 停掉 |
| `ask_user(title, detail?, options[]?, questions[])` | 出选择题卡片（不阻塞）；`options` 最多 3 个，可标 `always`；一张卡问几个问题用 `questions`（每个问题 2 到 3 个选项，可标推荐哪个），用户答完答案一起回来 |
| `set_rule(text, scope?)` / `remove_rule(ruleId, scope?)` | 记下或删除一条一行文字规则；在群话题和助手话题里 `scope` 为必填二选一（`"topic"` 写或停用本话题规则覆盖层，`"group"` 或 `"assistant"` 写回或删自上级，仅当用户明确要求整个群或助手以后都这样时选）；综合、主对话和单聊没有 `scope`。主助手单聊多一个可选 `assistantId`，改那个助手的 |
| `create_routine` / `update_routine` / `delete_routine` | 改定时；在群话题或助手话题里创建的归该话题（记 `groupId` 或 `topicId`），修改/删除和列表返回写明所在会话。主助手单聊多一个可选 `assistantId` |
| `create_assistant(...)` | 所有助手都能用：存草稿、落助手卡，然后立刻按草稿建好（卡片直接是「已创建」）；建失败把原因返回，草稿留着让用户在卡上点。可选 `cwd`、`topics`（是否建成多话题助手）；助手管什么、不管什么写在 `dutyLong`（sprite 可填 custom + prop_art 自画一件道具） |
| `show_assistant(assistantId?, topic?, query?, page?)` | 所有助手都能用：不填 id 且不填 `topic` 列出全部助手（含收起的、按左栏顺序）；填 `assistantId` 看完整资料（多话题助手另列进行中的全部话题与最近关闭的 5 个话题）以及单聊/主对话消息；填 `topic` 查看指定话题的状态、工作目录与分页消息（只读；第 1 页是最近 20 条，省略 `assistantId` 时默认查当前助手自己的话题） |
| `update_assistant(...)` | 主助手可改别的助手资料（名字、职责、详细职责、模型、知识库、置顶、收起、通知），不改能力；普通助手只有不带 assistantId 的自我修改工具，只能改自己的名字、职责和详细职责；和 `PATCH /api/assistants/:id` 共用 `updateAssistant()`。换头像不在这里，用 `set_avatar` |
| `show_group(groupId?, query?, page?)` | 所有助手都能用：不填 id 列出全部群（群主、成员、进行中的话题数），填了看群或话题的详情和消息，带 query 在消息里找。每页 20 条 |
| `create_group(name, purpose, members, ownerId)` | 所有助手都能用：创建群 |
| `update_group(groupId, ...)` / `manage_topic(action, groupId?, topicId?, title?, note?)` | 仅 Hob：改群、开关重命名群话题 |
| `save_skill(name, from?, edits?, general?, assistantId?)` / `delete_skill(name, replaced_by?, assistantId?)` | 助手和任务都用 `save_skill` 从工作目录整份保存技能或替换已有文本；`general` 换范围，主助手单聊可指定 `assistantId`。删除会检查正在使用的任务；`replaced_by` 指定接替的技能 |
| `set_avatar(sprite?, color?, prop_art?, character?, generate?, assistant?)` | 换头像。`sprite`、`prop_art`、`color` 照 317，任何系列下都能用（换的是助手指向的头像，所有形象一起变）；`character` 是当前这一套里某张图的 id，换成那张图对应的头像；`generate: true` 新做一个自定义头像（空手，名字「{助手名}的头像」）、指过去、开始画它在当前这一套里的图。三个只能填一个，没填 / 填多个 / 图不在当前系列 / 没配图像生成都返回失败并说清怎么改。主助手可传 assistant 给其他助手换；成功后推 assistant 事件、写一行「已换头像」提醒。火苗下没有可挑的图，`character` 说清用 `sprite` |
| `overview(sinceHours = 24)` | 只读，各助手这段时间的工作日志、结束的任务、在跑的任务、未答审批（写早报/汇总用） |
| `message_assistant(assistantId, note, files?)` | 所有助手都能用：只把助手写的交接说明和显式文件交给另一个助手（默认落到对方主对话），创建持久化委派卡并在发起方会话显示转交记录，目标回合及关联任务结束后只向发起方原会话（含助手话题）回流一次结果，本轮结束；转交回合中不能再转交；普通助手不能转给主助手（主助手没法再往下转），要交给它用 `hand_back` |
| `message_group(groupId, title? / topic?, note, files?, cwd?)` | 所有助手都能用：只把助手写的交接说明和显式文件交给一个群。`title` 与 `topic` 二选一：填 `title` 在群里开新话题并由群主接手；填 `topic` 转到自己交给过这个群的已有话题（已关闭则重开且不恢复定时任务，并清空上次的 `handover.result` / `resultFiles` / `deliveredAt` 并刷新 `handover.at`，下次关闭再次送回结论与已交付文件），结论回到发起方原会话（含助手话题） |
| `open_topic(title? / topic?, note, files?, cwd?)` | 群主在综合里、或多话题助手在主对话里（话题内不注册，不嵌套）开新话题或转到已有话题（`title` 与 `topic` 二选一；已关闭则先重开）；只把交接说明和显式文件放进话题，新话题落话题卡、已有话题落提示行，本轮结束。上级未绑 `cwd` 且新建话题时可传 `cwd` |
| `close_topic(topic?, note)` | 群主在群里、或多话题助手在主对话/话题里关闭话题；`note` 必填。在话题里不填 `topic` 关自己并结束本轮，在综合/主对话里必须填 `topic` |
| `rename_topic(topic?, title)` | 多话题助手在主对话或话题里修改话题名（最多 40 字，清除 `nameAuto`）；在话题里不填 `topic` 改自己 |
| `hand_back(text, reason)` | 仅非主助手：别人转来的事交回发起方；用户直接找你的事交回 Hob，由它转给合适的助手；本轮结束 |
| `report_back(text, files?)` | 仅群话题会话里的群主和非主助手的单聊/助手话题（综合、群普通成员、主助手单聊无此工具）：把进展、结果或要上一层定的事交回代码确定的上一层（主助手交来的群话题回 `handover.by` 原会话，其他群话题回综合并叫醒群主，助手话题回主对话，非主助手单聊回最近一次把事转来的助手），在上一层时间线落可见条目并叫醒上一层（已关闭的上游话题自动重开），不关当前话题也不结束本轮 |
| `send_file(path)` | 把文件作为文件卡片发到对话；相对路径以当前工作目录为准。页面只读得到 Hob 自己的目录和任务工作目录，范围外的文件先复制到 `assistants/<id>/files/sent/` 再发；密钥类文件照样拒绝 |
| `generate_image(prompt, size?, refs?)` | 配置图像生成且助手能力开启时可直接生图，结果自动显示在对话 |
| `start_app(name, summary, dir, command?, web?, access?, autostart?, app?)` / `stop_app(app)` / `show_app(app?, card?)` / `delete_app(app)` | 应用：一直替用户跑着的程序（见下文「应用」）。助手和任务开着执行命令时都有；归属记助手和 `Place`，任务里启动的归任务所在的会话。`app` 填已有应用的 id 就是按新参数重启；第一次启动由代码在对话里落一张 `app` 卡片，重启不再发（要在当前对话出卡片用 `show_app` 带 `card`）；`access` 换成 `key` 或 `public` 只发确认卡（`Approval.app`），用户选了才改；`autostart` 是 Hob 重启后要不要自动拉起来（默认要），返回里写明现在随不随 Hob 启动 |
| `search_history(query, ...)` | 检索单聊/主对话、群/群话题和助手话题（`ConversationRef` 为 `topic`）的历史消息 |
| `web_search(query, depth?, max?)` / `web_fetch(url, raw?)` | 已启用联网搜索（或管理员提供了）时可直接搜索或读取网页，搜索服务商按设置的优先级使用 |

- 事件消息（任务结束、定时结果、别的助手回复、审批答案）以用户角色进入 Router 上下文，但前缀固定的标记 `[hob-event]`，**不渲染成用户气泡**。
- 事件那一轮可以不说话：模型回 `NO_REPLY`（`shared/no-reply.ts`）的那一段整段不给用户看，卡片、文件、提示行照常。其余文字和用户那一轮一样边写边推：事件那一轮常常一边汇报一边接着派任务、跑命令，攒到这一轮结束才出，用户就只能看着「正在思考」干等。流式开头还可能是 `NO_REPLY` 的几个字先不推，确定不是再连同攒的一起推，这个词不会闪一下。单聊/助手话题刷新后由 `walk` 按同样的分界（事件到下一条用户消息）推导，群里在 `GroupManager.settle` 里判断。什么时候回 `NO_REPLY` 由提示词讲、模型判断；这个词本身任何一轮都不显示。
- 对话按“同一次回复”分组：组内条目贴着，组间拉开。事件之后的第一条带 `lead`（由会话条目推导，实时推送的条目算法相同）；任务提问和文件先交给助手，助手决定如何呈现。
- 回复正文里的卡片写坏了（`server/src/card-repair.ts`）：一段回复写完时，卡片包把坏到用户看得出来的卡片标成 `degraded`（半截标签把卡片截断、字段按钮降成只读、组件原文露成了字；结尾漏 `</card>` 这类照原意显示的不算）。有的话这条回复带 `holdCards` 推出去（不落盘），界面把这几张画成还在写的样子；后台用这个助手的对话模型单独调一次（不进会话，用量算「对话」），只重写这几张，按原文位置换回去，前后的文字不动。换好后单聊和话题追加条目更新（`hob.item.update` 带 `text`），群里同一个 id 再写一行，然后照常建记录、推「等待你的操作」。重写只做一次，没修成就照宽松解析显示原文，写法问题照旧记给模型下一轮。用户按停或出错收尾的那一轮不修。界面上不出现修复的状态。
- 出卡片的工具（`start_job` / `ask_user` / `message_assistant` / `message_group`）的工具结果带 `terminate: true`：pi 在一批工具结果全部 terminate 时停止本批之后的模型请求，所以出了交互卡片这一轮就结构上结束，模型不会再补一句“卡在上面了”；同一批里混了别的工具（如 `set_rule`）就不提前结束，这是 pi 的规则。回复正文里写出的问题卡或快捷提问同样在执行路径挡住同一条消息里的工具调用并结束本轮（纯展示卡和活卡片不受影响）；历史会话里由旧工具 `send_card` 落下的卡片记录照旧兼容显示。`create_assistant` 出的助手卡不结束本轮：建好之后还要说一句建了什么。
- 所有助手的单聊和助手话题都有建助手、建群、查看助手、查看群、overview、转交助手和交给群的工具；主助手能管理其他助手、群和话题，普通助手只能用 update_assistant 改自己的名字、职责和详细职责。群会话工具名单保持现状。每次成功修改资料或群，按原有规则在对话和群里落提示。
- Router 正在回复时你又发消息 → `steer`；Router 空闲时来事件 → 直接开新一轮；忙时来事件 → 排在 Hob 自己的队列里，等这一轮结束再送（不交给引擎的 `followUp` 队列：那样正文在入队时就定死了）。
  - 事件的正文和「现在」那一块在真正送进会话时才生成。任务的事件（结果、提问、超时提醒）带任务的轮次：送的时候任务已经进了下一轮，就只说一句「第 N 轮的结果已经被第 N+1 轮取代，现在：……」；同一个任务排着好几条，只送最新一条。群会话同理，正文在那一轮开始时才取。
  - 排着的事件算这个会话在忙：完成通知、释放会话都等它们送完。点停止、看门狗叫停时先不送，停下来以后照常送；会话挂死被丢掉时，排着的事件换到重新打开的会话里送。
  - 任务收尾不等助手处理结果的那一轮跑完（事件发出去就继续收尾），否则助手在那一轮里 `reply_job` 同一个任务会和收尾互相等。

## 委派给其他助手

- **状态不撒谎（生命周期联动规则）**：交出去的一件事，再被转到别处接着办的部分，都算在原来那件事里。这些部分包括任务（`Delegation.jobIds`）、提问（`Delegation.approvalIds`）、再交给群的话题（`Delegation.topics`）、挪进去的话题（`moveToTopic` / `toTopicId`）。这些都结束了，原来那件才算结束；交给群的话题关闭时若仍有未结束任务，送回的结论里会附带每个任务当时的状态（`topicJobsLine`）。以后加新的交出去的方式，照这条规则接上。
- **用户在接手助手那里说话，不改变转交**：结果照常回到交出来的那边。代码不从「有没有说话」去猜用户是不是要自己办；用户真这么说了，接手助手会在回复里写明，随结果一起回去。只有一种情况这句话属于转交：接手助手正在等用户选，用户没点卡片、直接打字回应。提问照旧过期，读到这句话的一轮算在这次转交里（手上有别的一轮就等它结束），和点了卡片一样，做完才交回（`router.answerByTyping`、`delegations.answering`）。用户在接手助手那里停下的正是转交这一轮，等于停掉这次转交：连它派的任务一起停，标为已中断，发起方收到一句「用户停止了」；停的是别的一轮，转交照办。`takenOver` 是以前「一说话就算接手」留下的状态，只为显示旧记录。
- **模型偶尔出错不算没办完**：转交那一轮里模型服务报错，先等底座自己重试，重试成了接着算；整轮停下来（`agent_settled`）还没成，才标为受阻，交回去的话写明没有办完、原因和停下之前说过的。
- 原则是「能回去，不必回去」：自动回流（任务结果、转交结果、主助手交来话题关闭时的结论）保留；话题办到一半或转交结束后需要把进展交回上一层时，通过 `report_back` 交回并叫醒上一层，不加确认步骤、回执、必须闭环的检查或代码去重，用不用交由模型结合对话判断。
- 助手之间以发起方为中心记录委派关系：任何助手（含在助手话题内）都能直接转给别的助手或群，委派结果回到发起方的原会话（记在 `Delegation.fromTopicId` / `TopicHandover.fromTopicId`）；转交记录存入 `assistants/hob/delegations.json`，旧数据里的 `from: "hob"` 照常读取。
- 别的助手转交默认落到目标助手的主对话，目标对话立即显示转来消息，目标忙时排队处理；仅转交回合创建的任务和下游群话题关联到委派。转交附带的 `files` 持久化在委派记录上，进入目标助手事件输入（文本列路径；视觉模型额外内联缩放后的图片，图片读取遵守与 `/api/files` 相同的 `HOB_HOME` 与允许工作目录边界及敏感路径拦截），中断后重新转交（`POST /api/delegations/:id/retry`）一并保留原附件和 `fromTopicId`（旧记录缺 `files` 时回退查目标会话里的转来消息）。多话题目标助手在主对话处理转交回合时，若尚未在主对话派出进行中的关联任务、发出待答提问或通过 `message_group` 交给未结群话题，可用 `open_topic` 把这件转交挪进新话题或已有话题：`delegations.moveToTopic` 持久化 `toTopicId` 并清除主对话当前转交态，改为以 `router.relay` 在目标话题继续执行；后续任务、下游群话题和审批关联到该话题，最终结果从话题只向发起方回流一次。
- 接手助手在委派回合用 `message_group` 交给群时，新群话题（或再次转入的已有话题）以 `pending` 登记在委派的内部字段 `topics` 上，群未给出结论前原委派保持 `running` 不提前收尾；群话题关闭时一并收集话题中交付的文件、已完成图片及已完成任务产物（经 `checkSensitivePath` 过滤并按路径去重）存入 `handover.resultFiles`，经 `handoverResult` 送回接手助手的会话（按 `(handoverTopicId, handoverAt)` 去重；只要结论已写入会话，即便当轮模型调用异常仍视为已送达并触发 `topicEnded`）并触发 `resumeForTopic` 续跑当前委派（若投递失败未能进入 `turn_end`，清理当前转交态并按失败收口），将 `resultFiles` 合并进原委派的 `resultFiles`，待接手助手该轮（及后续任务、审批）全部完成后，再统一回流发起方一次（重启后按持久化快照补送同一批文件）；群被归档时标记该下游话题失败并把原委派收尾为 `stuck`；用户停掉原委派以后，后续群结论不再触发回流。
- Router 审批记在委派记录上，Worker 提问先交给目标助手处理。委派卡内的审批与目标对话引用同一审批，答复只提交一次。目标回合、所有关联任务和下游群话题结束且没有待答审批后，服务端汇总本次委派回合中 `send_file` / `generate_image` 交付的文件及关联任务产出的 `files`，同步写入 `pendingResult` 并在送达后写入 `reportedAt`，向发起方推一次包含回复、任务报告与交付文件的事件（发起方若是已关闭的助手话题，自动重开后再送）。转交回合调用 `hand_back` 时委派标为 `returned`、记录退回原因并回流发起方；不额外生成转来消息。用户直接找普通助手时，`hand_back` 把原话转给 Hob。重启时没有在跑任务、没有待答审批、也没有待结下游群话题的未完成委派标为已中断，可从卡片重新转交；仍有待结下游群话题的委派保持等待，重启补送群结论后继续收口。

## 群

用户和几个助手在一个长期的地方一起做事（效果和定下来的规则见 `.scratch/v2/design-groups.md`），数据在 `HOB_HOME/groups/<gid>/`（见上文的数据目录）。

- **成员**：一个或几个助手，收起的助手也能进群。同一位助手可以在几个群里，记忆全局共用，助手有自己的技能和规则，群也有自己的技能和规则；各群的对话分开。建群和改群都不接受空成员。
- **话题和综合**：一个群里同时办几件事时，每件事开一个话题，各走各的。群自己的那条时间线叫「综合」，用户和群主都能在综合里开话题。
  - 话题就是挂在群下面的群：带 `parentId` 的 `Group`，存在 `groups/<tid>/`，id 也是 `g-` 开头。时间线、成员各自的会话（`aid@tid`）、轮到谁、任务和提问卡回到哪、已读、事件都复用群的机制。
  - 话题的成员、群主、负责什么只在所属的群上存一份：`groups/<tid>/group.json` 只写 `id`、`parentId`、`name`、`overrides`、`cwd`、`createdAt`、`createdBy`、`pinnedAt`、`closedAt`、`closeNote`、`handover`，读的时候由 `Store.group(id)` 补上所属群的字段并经 `layerOverrides` 叠出视图，群改了话题跟着变。
  - 进行中的群话题支持置顶（`PATCH /api/groups/:id { pinned }` 写/清 `pinnedAt`，已关闭的话题拒绝置顶；关闭或重开时清除 `pinnedAt`）。二级页进行中话题按置顶时间降序排前，其余按最近活跃排。
  - 关了的话题不能再发消息，能重新打开；关闭时暂停名下定时任务（见下文「定时」），关闭说明在话题卡上。群归档时话题一起搬进 `archive/groups/<gid>-<时间>/topics/`。话题不用归档，用关闭。
  - **话题配置覆盖层（`server/src/topic-config.ts`，群话题和助手话题共用）**：
    - 各属性的继承、锁定、合并与固定归属规则统一见上文「核心对象 → 归属树」；本模块负责「合并」类的规则合成与覆盖层读写（`patchOverrides` / `layerOverrides`），工作目录和回应方式的生效解析走 `server/src/ownership.ts`，模型走 `server/src/models.ts`。
    - **规则层（`rule-overrides.json` + `effectiveRules`）**：`RuleOverrides` 记 `own`（本话题新增）、`changed`（覆盖上级某条规则的文字）和 `hidden`（本话题停用的上级规则）。合成顺序为未停用的上级规则（应用 `changed`）在前、`own` 在后；上级已删除规则在 `changed`/`hidden` 中的孤儿记录读取时忽略、写入时清理。支持单条恢复跟随（`resetTopicRule` 移除 `changed`/`hidden`）。话题内调 `set_rule` / `remove_rule` 须传 `scope`（`"topic"` 写或停用话题层，`"group"` 或 `"assistant"` 写回或删自上级）；提问卡（`ask_user`）带 `always` 的选项记成「直接执行：…」写进提卡的那一层（话题内写话题层，综合写群层，单聊/主对话写助手层），若该层已有「执行前确认：…」或同文字规则则原地替换。系统提示词和任务提示词均使用当前会话合成后的规则。
    - **模型层与老数据兼容（`overrides.models` / `overrides.memberModels` + `server/src/models.ts`）**：生效优先级见上文「核心对象 → 归属树」（`groupModelPick`、`groupDefaultModelPick`、`assistantTopicModelPick`、`assistantForPlace`；各层传 `null` 删除对应覆盖键以恢复跟随）。群和群话题中每位成员不再区分对话模型和任务模型，`Store.saveGroup` 写入时清理老字段 `conversation` / `work`，只写 `models.default` 与 `memberModels[*].model`；读取老数据时 `memberModels` 依次兜底 `model` → `work`，`models` 依次兜底 `default` → `conversation` → `work`。
    - **不固化继承值与老数据迁移**：`Store.saveGroup` 存群话题时只写话题自身字段与 `overrides` 原值，绝不把读视图里叠出的继承 `replyMode`/`models`/`memberModels` 固化回文件，因此改话题名、置顶或开关话题不会产生多余覆盖。启动时 `Store.migrateTopicOverrides()` 为尚无 `overrides` 键的旧群话题做一次幂等迁移（顶层 `replyMode` 与父群不同才迁入 `overrides.replyMode`，相同或缺失写 `{}` 并移除顶层 `replyMode`）。
  - **助手或助手话题交来的话题**：任何助手用 `message_group` 在群里开话题交给群主，话题上记着 `handover`（谁交的、什么时候；若从助手话题发起还记 `fromTopicId`）。转进去的第一条是交接说明和附带文件，`forwardedFrom` 记着来源，界面上方标明转来出处；给群主的交接事件和空结论报错都写明实际交接助手的名字。话题进行中，若非群主成员在非全员回应、非用户单独点名该成员的波次里正常发言结束且话题无未结任务、待答提问或其他忙碌成员，代码向群主送一条写事实的事件（「群成员已结束这一轮发言。」），由群主自行判断继续处理、关闭话题或回 `NO_REPLY`（用户叫停、成员仅回 `NO_REPLY`、成员本轮报错或已触发 `MAX_WAVE_TURNS` 停下时不触发）。交来的话题关的时候要写结论（`close_topic` 没写报错），关了会把结论与当时本话题已交付的文件、已完成图片和已完成任务产物（经 `checkSensitivePath` 过滤并按路径去重，排除失败/已停止任务与关闭后新增文件）一起写入 `handover.result` / `resultFiles` 并送回发起方原会话（若原助手话题已关闭则先自动重开；视觉模型图片内联走 `safeImageFiles`）：写了结论的带结论，用户在界面上没写结论关的说明这一点。先记下要送的话与文件快照再送，结论落入目标会话后记下 `deliveredAt`，重启补送没送到的同一批结论和文件；同一次关闭按 `(handoverTopicId, handoverAt)` 去重只送一次，通过 `message_group` 填 `topic` 再次转入并关闭时因刷新 `handover.at` 会送回新一次结论。
- **待办（所有会话通用）**：每个会话（单聊、群的综合、每个话题）一份待办，`TodoItem { text, status }`，`status` 只有 `todo`、`doing`、`done`。存在单聊的 `assistants/<id>/todos.json` 和群（综合、话题）的 `groups/<gid>/todos.json`。待办只归助手，任务没有：交给后台任务的一步就是助手那份里的一项。只有模型调 `update_todos` 改，每次传完整的一份整份替换，同一份谁后写以谁为准；不跟任务状态联动、不自动开任务。
  - **每轮带给模型**：会话里有待办时，这一轮的用户消息里带上「手上的待办 k/n，多久以前更新」和每项做到哪儿（`now.ts`，跟【现在】走同一条路）；没有就不带。还有没做完的项、距上次更新已经好几轮时，后面再接一句「这份待办已经 n 轮没更新了……」；轮数从这个会话的记录里数（上次更新以后的用户消息条数），提醒过以后要再过 `TODO_REMINDER_ROUNDS` 轮才再说。系统提示词里没有这一段（它每轮一样，缓存才命中）。收起的待办不进上下文，所以聊多久也只有当前这一份。
  - **有头有尾**：当前这份遇到这几种情况就清空——传进来的每一项都是 `done`（工具返回「待办 n/n，都做完了，已经清掉。」）、传空列表而原来还有没做完的（「待办清掉了。」）、话题关了还有没做完的、过时了（见下一条）、用 `message_assistant` 把整件事转给别的助手而这份还有没做完的（「已经清掉」；没做完的那几项另写进发给接手的助手的内容里）。收起的那些**不再写进时间线、不进对话**：对话里只放用户需要看的东西，清单是助手自己的进度。`TodoArchiveWhy` 和 `kind: "todos"` 条目 只为读老数据保留，不再写入，界面不显示（`Items.tsx` 直接返回 `null`）。转交时没替接手的助手写它的 `todos.json`。老数据（只有清单的 `todos.json`）照常读成当前那份，更新时间取文件时间。
  - **过时了就收起**：一轮结束时手上没有活、清单又对不上实际做到哪儿了，就收起。查的时机是两个——每一轮结束时（`agent_settled`，用户那一轮、事件那一轮都算）和服务启动时（`main.ts` 里任务和转交都按中断处理过以后）；清空后用和 `update_todos` 清掉时同一条路告诉界面。这个会话里还有下面任意一样就留着：跑着、排着或等着的任务（`busyHere`，状态取 running / queued / waiting）；从这个会话发出、还没结束的转交（running 或 waiting）；交给群、话题还没关的（`message_group` 开出来的话题，关话题才有结论回来）；还在等用户回答的提问卡；群会话里别的成员还在这个会话里跑着一轮（`busyMembers`）。都没有时看清单还对不对得上（`todosCurrent`，从会话记录里看）：最后一次更新以后没有再往前走，就留着，刚列好、还没开始做的清单因此不会一转眼就没；更新以后又调了别的工具、收到了任务或转交的结果却没再更新，或者只剩正在做的那一项、而回复本身就是那一步，就当模型忘了打勾，收起。用户又说了话、定时任务或 Webhook 来了以后，做的事不一定和清单有关，不拿来判断，由模型看着每轮带的那份决定清不清。一轮因为调用模型失败结束时不清，留到下一轮；下一轮正常结束再按同样的规则查。逻辑在 `todos.ts` 的 `todosBusy` / `todosCurrent` / `releaseIdleTodos` / `releaseIdleTodosAtStartup`。不另起定时器，也没有按时间的兜底。
  - **界面只显示进度**：会话输入框上方一条（正在做的那项、`k/n`、细进度条，点开只读清单），左栏话题行一个 `k/n` 小标签。老数据里时间线那些 `kind: "todos"` 条目不再显示。以前的 `projects/` 老文件不读也不删，时间线里老的 `kind: "project"` 条目不显示。
- **话题的接口**：`GET /api/groups` 返回群和话题（话题带 `parentId`、`overrides`、`pinnedAt` 和 `todos`）；`GET /api/groups/:id/profile` 返回合成规则、`hiddenRules`、`replyMode` 来源、群/话题默认模型与各成员生效模型；`POST /api/groups/:gid/topics {title, cwd?}` 开话题；`POST /api/groups/:tid/close {note?}` 关闭；`POST /api/groups/:tid/reopen` 重新打开；关闭后 `POST /api/groups/:tid/messages` 回 400。`POST /api/groups` 和 `PATCH /api/groups/:id` 忽略传入的旧 `workflow` 字段并保留文件原值；群话题支持改名、`pinned`、`replyMode`、`models` 和 `{ rule }`（写话题覆盖层），成员/群主/职责随父群不可单独改。
- **每个成员一份群会话**：会话键是 `<assistantId>@<gid>`（话题是 `@<tid>`），单聊还是 `assistantId`。文件分别落在 `groups/<gid>/members/<aid>.jsonl` 和 `assistants/<aid>/router.jsonl`，上下文互不搅扰。群会话的工具包括做事和沟通用的工具，以及管理本群规则、定时和技能的工具；主助手在群里还可管理助手、群和话题，改其他助手的规则、定时和技能在单聊里做。系统提示词把「一对一」那段换成群里的规矩，群主在综合里能开话题、多一段开话题的说明。话题会话在群那段后面接一句「这里是群「…」的话题「…」」，群名写所属的群。云桌面一个助手只有一个屏幕，单聊和它的群会话共用一个。
- **卡片和结果都留在群里**：`start_job`、`ask_user`、`send_file`、`generate_image` 以及回复正文里写出的交互卡片进群的时间线（发言人是这个成员），任务卡、提问卡和助手卡带 `groupId`（历史 `send_card` 记录照旧兼容）；插件卡也记录调起它的成员。任务结果、任务提问、超时提醒、沉淀结果作为事件送进派它的成员在这个群里的会话，由它在群里说，回复里 @ 了别人照常接力。审批答案和助手卡答案也回到群会话。群归档了、或者成员已经被移出，卡片和事件落回单聊，不报错。群里派的任务带的是这一轮的来由（见下面「交接」）。
- **谁说话由代码定**：用户的消息 @ 了谁、引用谁的消息，就轮到谁；都没有就轮到群主（`replyMode === "all"` 时其余成员随后按顺序回应）。用户发新消息时，只把本次收件人（点名/引用的成员、默认群主，或全员模式无点名时的全部成员）在这个群里挂着的待答 Router 问题卡标为 `expired`，其他成员仍在等用户答复的问题卡不受影响。成员的回复里 @ 了别的成员，接着轮到他们（被 @ 的本人不算）。没轮到的成员不调模型。同一成员同时被叫两次就排队；排到时它上次之后已经没有新条目（前面那一轮已经带上了要给的），这一轮就不跑、不调模型。一条用户消息引出的助手回合超过 20 个就停，时间线里留一行「群里接力太多次，先停在这里」，并给群主发一个事件。事件送进群会话时也算新的一串回合。
- **用户中途说话插进正在跑的那一轮**：轮到的成员在这个群里正说着（它的群会话在流式），新条目用 `steer` 插进那一轮，不另排一轮；会话刚好跑完（不在流式）就照原来的路子排队。事件那一轮的输入先列它还没见过的群条目、再写 `[hob-event]`，排队期间用户说的话这一轮就看得到。
- **一轮的输入**：这个群时间线里它上次说完以后的条目，按「名字：内容」一行行列出，最后是叫到它的那条；卡片写成一句事实，其中成员发的 `file` 带文件路径，`image` 按状态写明路径、生成中或失败及错误原因，且与用户附件一并作为本轮附件传给后续成员（图片按模型视觉能力和文件安全边界内联）。给到哪一条记在 `state.json` 的 `seen`（只调了工具没说话的回合也不重复给）。单聊那套转交接管和「过期待答提问」不跑（那是单聊的）。
- **交接**：一件事从一个会话交给下一个会话（定时 → 综合 → 话题 → 任务）时，带什么、归谁、给对方看什么，各只有一处定义：
  - **来由**：群里的时间线仍记录用户消息和定时到点记录，供群内轮转使用；交接工具不再从时间线或 Router 推测来由。定时到点记录的全文仍记在记录的 `request` 上，界面不显示。交接内容只来自调用工具时助手填写的 `note` 和显式传入的 `files`。
  - **出处**：任务和提问卡属于开它的会话（`Place`：`groupId` 或 `topicId`，都没有就是单聊/主对话），结果回到那里。给模型看的地方，不是这个会话开的都写明在哪（`origin.ts` 的 `sessionOrigin`：单聊、主对话、综合、话题「…」、群「…」、群「…」的话题「…」）。每条消息前的【现在】（`now.ts` 的 `nowBlock`）按用户在这个会话页面上看得到的范围列出正在发生的状态，只写事实并带上可直接拿去查的 id：
    - **综合**：列出综合和本群所有话题里**全部成员**的状态——本会话「正在回复」（其他成员）、「进行中」「等用户选」「最近结束」，本群话题的「别处进行中」「别处等用户选」，以及有动态（正在回复、未完成待办 `k/n`）的进行中话题「话题动态」（带话题 id）；非本助手执行的任务或发出的提问标明成员名；排队中设了前置依赖的写明等待的任务 id；其他成员处于 `waiting` 的任务写「等某成员回复」。不列别的群和单聊。
    - **群话题**：只列**这个话题**里全部成员的「正在回复」「进行中」「等用户选」「最近结束」，不列综合和别的话题。
    - **单聊 / 主对话 / 助手话题**：只列这个助手自己的任务和待确认提问，不出现别的助手的任务；「转交中」在 `waiting` 时标明「等用户确认」；「交给群的」（由 `openHandedOverTopics` 与 `router.hasPendingWork`、`todosBusy` 共用）附带目标话题 id；多话题助手主对话另附「话题动态」，列出下属进行中话题的正在回复、未完成待办 `k/n` 以及来自各话题的转交（带话题 id）。
    - `check_job`、`reply_job`、`stop_job` 碰到别处开的任务，返回和停止原因里带出处。
  - **原样的事实**：给模型看的任务过程（`jobProcessLines`）用命令原文，不用界面的摘要（`commandSummary` 会删掉开头的 `cd`）。指定了 `cwd` 的任务，提示词里同时写指定的目录和任务自己的目录。
  - **交接时带什么**：每个交接工具都把助手写的交接说明和显式附件交给下一处，不自动附带用户消息、引用、最近对话或当前轮的附件。`note` 必填且不能为空，说明里按需写清：要办成什么、背景、用户的要求（引用用户原话）、先问用户的事。`message_assistant`、`message_group`、`open_topic` 和 `report_back` 的 `files` 会拦截敏感路径（`checkSensitivePath`）；Router 在事件、单聊和群会话内联图片前统一经 `lookupFile` 校验目录边界与真实路径，不读取 `HOB_HOME` 和允许工作目录之外或敏感目录下的图片。

    | 交接工具 | 说明 | 附件 |
    |---|---|---|
    | `start_job` | 必填 `note` | 只有 `files` 参数 |
    | `message_assistant` | 必填 `note` | 只有 `files` 参数 |
    | `message_group` | 必填 `note` | 只有 `files` 参数 |
    | 群主 / 多话题助手主对话 `open_topic` | 必填 `note` | 只有 `files` 参数 |
    | `report_back` | 必填 `text` | 只有 `files` 参数 |

    以后新加的交接点照这一节办。
- **条目**：`GroupItem` 在 `Item` 上加发言人，id 是 `g-<序号>`（按群递增）；流式时先写一条 `streaming` 的条目，说完按同一个 id 再写一行完整正文，读的时候后者覆盖前者；卡片状态变了也按同一个 id 再写一行。进程重启时看到的 `streaming` 条目不续，收尾后补一行「服务重启，这一轮中断了」。
- **事件**：`group`（群或话题新建、变化，带 `last` / `unread` / `busy` / `todos`）、`group_removed`（群和它的每个话题各发一次）、`group-item`、`group-delta`、`group-activity`。`busy` 是正在说话或有任务在跑的成员。
- 归档助手时从它所在的群里移出（群主换剩下的第一个成员）；群里没人了就一起归档。群会话的用量记在对应助手名下的「对话」里。

## Worker（任务层）


- 每个 local Job 一个独立 pi 会话，cwd 默认 `HOB_HOME/assistants/<助手id>/jobs/<jobId>/work`（启动时建好；`start_job` 显式给了 cwd 才用给的）。产出文件约定放在这个目录，读可以读任何地方；工作目录是约定，不是强制边界，v1 不拦截命令和文件写入。要给用户看的文件用 `report` 的 files 交回（落盘后 `/api/files` 能读）。
- 工具：任务结果写成 report 的 Markdown，必要的产物文件放进 files，怎么展示给用户由助手决定；启用联网搜索时有 `web_search`、`web_fetch`；pi 内置 `read, bash, edit, write, grep, find, ls`（内置工具自带截断并把完整输出写进临时文件 = Spill），加 Hob 的 `report(outcome, result, files?)`、`ask_user(title, detail?, options[])`（阻塞等助手回复，助手自行回答或询问用户后用 `reply_job` 回复）；云桌面开启时提供 `desktop_screen`（回顾态除外）与登录交接工具，开启执行能力（`abilities.exec`）时另提供 `browser`、`desktop_window`、`desktop_screenshot`、`desktop_action`、`desktop_app`；命令和文件工具在哪里执行见「命令、文件、浏览器在哪里执行」；主助手的任务（定时就是它）另有只读的 `overview(sinceHours = 24)`，用来写早报/汇总；配了图像生成且该助手开着图像生成时再加 `generate_image(prompt, size?, refs?)`（见下文“图像生成”）。
- 系统提示词：任务身份和目录、交付与如实报告、用户信息、当前会话生效的规则（全局规则 + 所属群/群话题或助手/助手话题合成后的规则）、记忆；确认事项通过 `ask_user` 询问，结果通过 `report` 提交。
- 模型：按任务所属 `Place` 经 `assistantForPlace` 解析生效的模型（群话题走六层统一解析、助手话题走三层任务模型，没选则退到默认模型，还没有就用模型列表里第一个可用的，思考 `high`）。群里的 `start_job` 能指派成员，各成员不填时用的模型不同，所以模型参数说明逐个列出每位成员在这里生效的模型和思考档（单聊只有自己，照旧在可选模型里标「（默认）」）；派给成员后的工具结果写明实际用的模型，以及它是指定的还是该成员的模型。
- 并发：同时最多 `settings.work.maxJobs`（默认 2）个任务，多的排队（状态 `queued`），改设置立即生效。
- 预计用时：派任务时可由助手估计，未填和续做均为 10 分钟；定时任务取最近最多 5 次已完成用时的中位数，没记录则为 10 分钟。从本轮开始运行计时，任务等待助手回答不计入；达到预计时间先把提醒送进任务会话，让任务整理并用 `report` 交结果；达到预计的 2、4、8……倍时才通知所属助手。通知附最近 10 条过程，不附指令。
- 任务用 `ask_user` 提问后，问题送到所属助手的会话；助手收到这条提问的那一轮（或之后的某一轮）结束时，如果没有用 `reply_job` 接住，也没有留下 Router 的用户确认或登录卡，就把任务结束为 `stuck`，原因是「提问没有得到答复：问题」。提问卡标为 `expired`，结束事件照常送回助手。助手转问用户时任务继续等；用户答卡后下一轮助手仍未接住，照同一规则结束。单聊、群会话和转交给别的助手的任务都按任务实际回流的会话判断；问题没送到会话时直接结束为受阻，并写清投递失败。
- 活动流：从 Worker 的工具事件生成 ActivityLine（`读 路径` / `跑 命令` / `改 路径` / `搜 模式`），统计 reads / commands / edits，实时推给前端，Job 里保留最近 200 行。
- report 的 summary 进卡片和 Router 事件（≤ 600 字）；完整的最后一条回复和 summary 写 `report.md`。
- 看门狗和工具时限：单聊、群、话题使用 `settings.work.routerStallMinutes`（默认 6 分钟），任务使用 `settings.work.jobStallMinutes`（默认 15 分钟）。一次工具调用到时后中止该调用，把已有输出和中止原因交回模型，继续这一轮；命令显式传了 `timeout` 时按它指定的秒数等待。工具运行期间不按模型无响应计时，任务的工具输出也算活动。模型请求在时限内没有事件时中止该请求并用原上下文重试一次，状态行显示「模型没有响应，正在重试」；再无响应才停下对话并提示可重新发送，或把任务记为 `stuck`，原因是「模型没有响应」。工具等待用户答复时暂停本次工具计时，答复或取消等待后继续计算剩余时间；任务提问和登录交接在等答复时可以一直等。
- Watchdog：
  - 一轮结束没 report → 自动追问一次，再不报 → `stuck`（"没交代结果"）；
  - 进程重启时还在 running/queued/waiting 的 Job → `failed`（"Hob 重启，任务中断"）。

## 定时（`server/src/routines.ts`）

- **归属与到点投递**：每个 `Routine` 归属于创建它的会话——`groupId` 指向群的综合或群话题，`topicId` 指向助手话题，两者不同时存在，都没填则归助手主对话/单聊。
  - 单聊/主对话定时到点先给所属助手主对话送事件；带 `topicId` 的定时到点直接送进对应助手话题（在话题里落定时提示行并触发话题回合），任务结果回到该话题。
  - 群和群话题定时由群主负责，到点在目标综合或群话题留下记录并交给群主处理（不再将已关闭话题的定时改发综合），检查脚本的 `notify` 输出直接发送；群主变化时定时跟随变更。
  - 个人定时（含助手话题）创建后不可更改归属；群定时只能在同一个群的综合与未关闭话题之间移动。`update_routine` / `delete_routine` 返回中写明各定时所在会话。
- **话题关闭暂停与重开恢复**：
  - 群话题或助手话题关闭时，名下启用中的定时自动暂停（`active: false`，写 `pausedBy: "topicClosed"`）；用户自己手动暂停的定时不写 `pausedBy`。
  - 话题重新打开时，只恢复 `!active && pausedBy === "topicClosed"` 的定时，不覆盖用户手动暂停的项；若用户在话题关闭期间显式修改 `active: false`，会清掉 `pausedBy` 使其重开时不再自动恢复。重开恢复时若所有执行时间均已过去，按 `stopReason: "finished"` 停止。
  - 话题关闭期间到点直接跳过，且拒绝新建、手动启用（`active: true`）或立即运行（`runNow`）。

## 后台功能（`shared/background.ts`、`server/src/background-usage.ts`）

用户没开口、Hob 自己在后台调用模型的功能都归到设置 → 后台功能一处，一行一个开关：动态、主动联系、推荐提问、首页推荐、任务结束提示沉淀技能、话题自动起名、新建助手时选头像标志物、头像自动生成（记忆自动记那一行只跳到记忆设置）。`settings.general.background`（`BackgroundSettings`）存这五个新开关，旧设置缺的字段按开补；旧数据里 `models.suggest === null`（以前用推荐模型兼做开关）迁成推荐提问关，并把当时跟着停的首页推荐、话题起名一起记成关；模型设置里的推荐模型只管用哪个模型。

- **在调用模型之前判断**：`FeedService.runRound`、`ProactiveService.look`、`Router.generateSuggestionsFor`、`HomeSuggestionsService.refresh`、`AssistantTopicsService.autoName`、`AssistantLookManager.writeInBackground`、`assistantJobResultEvent` 的沉淀提示各查自己那一项；关掉以后不排、不起会话、不发请求，不是调了再丢结果。动态关掉时 `runRound` 直接返回，不再出现「这一轮不要发」那种轮次。设置页上手动点「让模型写」或任务详情里手动回顾是用户自己开口，不受这些开关影响。
- **关掉时已有的结果**：推荐提问和首页推荐清空不显示（切开关时立即清并写回文件，重启后关着也不显示）；动态已经发出去的保留；沉淀提示关掉后结果里不再带那一句。
- **花费**：`system/background-usage.jsonl` 一行一次单独调用的用量，推荐提问、首页推荐、话题起名、头像标志物写这里；动态每一轮的会话文件（`assistants/<id>/feed/*.jsonl`）算「动态」；主动联系是主对话里带 `proactive` 标记的一轮，按事件标记从对话里分出来。设置里每行右侧写最近 7 天的花费（没有调用就不写），消耗页有「按来源」一节（见下文“消耗”）。

## 主动联系（`server/src/proactive.ts`）

- **设置**：`settings.general.proactive`（`ProactiveSettings`）：`enabled`、`intervalMinutes`（30 / 60 / 120 / 240 分钟）、`dailyLimit`（1 / 2 / 3 / 5，0 = 不限）、`quietStart` / `quietEnd`。默认开、每小时一次、每天最多 3 次、安静时段 22:00–08:00；旧设置缺这一节时按默认补上，老版本存的 `times` 读的时候丢掉、用默认间隔。设置 → 后台功能 → 主动联系里改（开着时开关下面展开这几项），保存后立即重排。
- **主动看一眼**：按 `intervalMinutes` 起 cron，整点对齐（30 分钟是每个整点和半点，2 / 4 小时从 0 点起每隔几个小时），按 `general.timezone` 算。范围是所有助手主对话/单聊、进行中的助手话题、群的综合和进行中的群话题。事实清单有六类：没做完的待办（带多久没动）、在等用户回答/确认的卡片和任务（带等了多久）、受阻或失败且用户还没看到的任务、今天和明天要到点的单次定时和跟进、上次主动看之后定时检查命中的、问过用户超过半天没回的对话。每条都带所在对话。清单为空就不调用模型。
  - 这一轮要不要跳过：在安静时段里直接跳过（不推迟、不补送，结束后的第一轮自然把攒下的列出来）；用户最近 15 分钟内在任何对话（单聊、话题、群）里发过消息也跳过，清单里的条目不记成列过，下一轮照样列；当天真的说出了话的次数到了 `dailyLimit`，剩下的轮次不收集、不调用模型。模型回 `NO_REPLY` 或报错的一轮不算次数，按 `general.timezone` 的日历日算。
  - 有新的就作为 `[hob-event]` 送进主助手主对话，模型判断是否值得说、可以回 `NO_REPLY`。列过的条目记一个指纹：状态，加上跨过的时间档（等待和没动分半天 / 一天 / 三天 / 一周，截止分明天 / 今天）。指纹没变的不再列（5 小时变 6 小时不算变），变了才列并写明上次列出时的样子；条目本身不在时（待办做完、卡片答了、任务结束且用户看过了）记录删掉。只要这一轮把它送给了模型就算列过，不管模型最后说没说。
- **安静时段**：只推迟助手自己设的跟进：到点时若在安静时段内，记一条推迟记录，到安静时段结束再送；同一条已经排着就不重复记。推迟记录持久化在 `system/proactive.json`，启动时补送还没到的和已经到点的。主动看一眼在安静时段内直接跳过；用户自己在界面上设的定时、任务结果和对话里的回复不推迟。
- **助手自己设的跟进**：用现有单次定时，`instructionBy` 是助手 id、`once: true`；不新增对象。定时列表、对话时间线照旧显示，列表里多一个「跟进」标记。什么时候设由系统提示词讲，代码只按 `instructionBy` 和 `once` 认定。

## 首页推荐（`server/src/home-suggestions.ts`）

- **是什么**：首页输入框下面（手机上「向 Hob 说明需求」下面）那排胶囊。先放这里从手上的事里想出来的推荐，再补各助手最近一轮的推荐提问（`AssistantSummary.suggestions`，一个助手一句、最近说过话的在前）；不够也不再按职责拼「帮我看看…」。只有完全新的用户（哪个助手都没说过话）才用主助手的通用例子；凑不满四颗就少放。点一颗就是把那句话原样发给那个助手（进它的主对话），所以每颗都带 `assistantId`。
- **材料**：主动联系那张事实清单（`collectFacts`，每条带所属助手、在哪个对话、现在什么样），加上各助手主对话和进行中的话题最后 6 句（每句截到 240 字，只看最近 7 天说过的，最多 8 段对话）。清单空、对话也没有可说的，就不调模型、不出推荐，已有的推荐清掉。
- **生成**：后台每 30 分钟看一次，刚加载完等 20 秒再看第一次（这时显示上次存下的）；不看安静时段，也不占主动联系每天说几句话的名额。材料和模型的 ref 一起算指纹，指纹没变不调模型（重启后照样不回退）。用推荐提问那个模型（`followUpPick`；模型只管用哪个，开关是 设置 → 后台功能 → 首页推荐，关着时 `refresh` 不跑、已有推荐清空）。一次纯生成，系统提示词 `HOME_SUGGESTIONS_SYSTEM_PROMPT`（和 `FOLLOW_UP_SYSTEM_PROMPT` 放在一起，同一套道理：为什么短、什么时候不给、不替用户编事实和拍板、用用户的语言；另讲首页的不同：用户还没进任何对话，在看全局，推荐要指向一件具体的事而不是一个领域）。模型回一个 JSON 数组，每项 `{assistantId, text}`；代码挡掉材料里没有的助手、超过 `HOME_MAX_SUGGESTION_WIDTH`（34 显示宽度，约 15 个汉字或 34 个字母；对话里的推荐提问仍是 24）的、重复的，最多留 4 条。
- **存储和推送**：结果和指纹在 `system/home-suggestions.json`，原子写，启动时读回；换了就推 `home-suggestions` 事件（换整份），bootstrap 里也带 `homeSuggestions`，前端 store 合并。已经归档的助手提出的不再显示。
- **推荐提问也落盘**：对话里的推荐提问（Router 的 `generateSuggestionsFor`）存在 `system/suggestions.json`，启动时读回；用户发消息、这一轮开始跑照旧清掉，并写回文件。

## 首页动态（`server/src/feed.ts`）

- **设置**：`settings.general.feed`（`FeedSettings`）：`enabled`、`dailyLimit`（3 / 5 / 10）。默认开、每天最多 5 条；旧设置缺这一节时按默认补上。设置 → 后台功能 → 动态里改（开着时开关下面展开条数和每日搜索预算），保存后立即重排；下方仅保留一行跳到动态页关注清单的入口（没有关注项时写明还没有）。关掉以后巡查、判断、每日一轮都不跑，动态页和已有的关注清单照常显示。
- **关注清单的界面位置（`GET /api/feed/watch`，前后端共用 `FeedWatchList`）**：
  - **动态页顶部入口**：有关注项时显示「正在关注 · N 项」（有失败项时接「，其中 M 项最近查不到」），动态关着时也显示；点开进入动态页下层的完整清单（`#/feed/watch`，手机侧滑和返回键经 `history.ts` 的 `layers()` 退回动态页），按助手分组，支持取消关注和恢复暂停，写明类型、目标、why 和最近查到新东西的时间或失败原因与时间（`failedAt`）。
  - **右栏助手信息**：和「定时任务」「技能」并排一行「关注 N 项」（该助手没有关注项时不显示；群信息和话题信息里不加），点开是子面板（`kind === "watch"`），只列这个助手的关注项。
- **存储**：动态本身和用户反应在 `HOB_HOME/feed/posts.jsonl`，一行一条：`id`、`assistantId`、`at`、`text`、可选的链接块、`reaction`（`less`）、`seen`、`chats`，以及外部内容的 `source: { kind, target }`（旧 GitHub 动态可从链接识别来源）。关注清单在 `HOB_HOME/feed/watch.json`，按助手分：`id`、`kind`（`github` / `rss` / `page` / `search`）、`target`、`why`、`createdAt`，以及巡查状态 `checkedAt`、`seen`（见过的指纹，最多 200 个）、`error`、`failedAt`、`foundAt`（最近一次查到新东西）和 page 的 `snapshot`（上次正文）。待判断的新东西在 `HOB_HOME/feed/candidates.jsonl`，一行一条，通常超过 3 天没判断就丢掉；同来源未发出的候选在 7 天冷却期内保留到冷却结束后 3 天（包括上次发布前已入队的候选），多条合并为一份周更新，单条沿用原题。收藏不另存，读 `system/stars.json` 里 `conversation.kind === "feed"` 的条目；`unread` 由 `seen` 反推。每日一轮和判断会话的记录在 `assistants/<id>/feed/<时间>.jsonl` / `<时间>-judge.jsonl`，不进对话、不进任务列表。
- **关注清单**：每个助手最多 12 项，同一个助手里同一个目标只留一项；`why` 不能为空；`github` 的 target 要 `owner/repo`，`rss` 和 `page` 要完整的 http(s) 地址。每日一轮的工具 `set_watch(items)` 用 `{kind, target, why}` 数组整份替换这个助手的清单；已有同一目标保留原来的 `id`、`createdAt` 和巡查状态，不当成新项重新记基线；格式不对时返回哪一项错在哪、怎么改。每日一轮的事实里带当前清单，每项附上次查到新东西、在报错还是「一直没查到新东西」。
- **巡查**：`server/src/feed.ts` 自己的 15 分钟节拍（`7,22,37,52 * * * *`），不借主动联系的间隔。`github` 和 `rss` 每 30 分钟、`page` 每 2 小时查一次，都是直接请求对方的网站，不花任何服务商的额度。`search` 要花搜索服务商的额度，不定死间隔，按每天的搜索预算（`feed.searchBudget`，设置 → 后台功能 → 动态，10 / 30 / 60 / 120，默认 30，所有助手合计）摊开：一天醒着的 15 分钟格子平均分预算，每一拍能搜「到现在为止该用掉的 − 今天已经用掉的」次，最久没查的搜索词先查，轮流来；同一个词至少隔 1 小时；安静时段不搜。今天搜了几次记在 `feed/state.json` 的 `searches`，每日一轮的 `web_search` 也计入同一个预算。`github` 抓 `https://github.com/<owner>/<repo>/releases.atom` 按 RSS 处理，不走 API；`rss` 用自己写的 RSS 2.0 / Atom 解析（`server/src/feed-watch.ts`，不加 XML 依赖）；`page` 直接请求网页取正文（不走 Exa、Tavily 这类抓取服务），去掉空白后算哈希；`search` 用 `WebSearch.search`，启用了 SearXNG 就只用它，否则只用第一个启用的服务商。第一次查只把现有内容记成基线，不产生候选。出错用公用 `failureReason`（`server/src/failure-reason.ts`：`fetch failed` 取 `cause` 的错误码和说明，超时写「请求超时」，状态码错误保留状态码）记进这一项的 `error`（原始原因给助手看）和 `failedAt`，等到下一个间隔（搜索词是下一次轮到）再查，不每一拍都重试；界面上按错误类型转成给用户看的说明（超时/连接重置/DNS 查不到 → 「连不上，可能是网络一时不稳，下次会再试」，404 → 「地址找不到，可能写错了或者已经删了，可以在对话里让助手改」，其余 → 「没查到：<原因>」）并附 `failedAt`。每个关注项一次巡查最多追加一个候选：多个版本合并计数，注明最早与最新标题，按 `Date.parse` 的实际时间选择最新版本链接，日期缺失或无效时退回发现时间；摘要从单独保存的最新原始摘要重建，再附其它完整标题，兼容旧聚合记录。摘要在存储与判断入口都截到 4,000 字符（其它标题最多占 1,500 字符），给判断足够线索，也避免整份 changelog 挤占上下文。候选带助手、关注项、标题、链接、日期、摘要和发现时间。
- **判断**：巡查完，有新东西的助手各起一个判断会话，一次最多带 5 条，按关注项轮流取：每项先取一条，再取第二条，多的留到下一次；暂停、7 天间隔和 GitHub 当日上限挡下的项暂不进判断。安静时段里不跑，攒到结束后的第一拍；当天发满也不跑，新东西继续攒着。模型用 `models.suggest`，没设就用这个助手的任务模型，思考档用低档。工具是 `post_feed` 和 `web_fetch`，不给 `web_search`。事实包括现在几点、今天还能发几条、每条新东西和对应的关注项（`kind`、`target`、`why`）、这个助手最近 10 条动态和反应、今天别的助手发过的动态、最近 24 小时主动联系发给用户的话。一次判断最多发 2 条。离上一条动态不到 30 分钟时这一拍不起判断（开了也发不出去），候选留着等下一拍。判断完这一批从候选里删掉；被间隔、当日总额度或来源上限挡住时未发出的候选留着，已成功发出的在队列再次合并前移除。判断会话的系统提示词解释版本更新的用户价值和一天内容的多样性，后面接和每日一轮相同的身份、职责、用户信息、规则和记忆（`profilePrompt`）。
- **每日一轮**：跟着巡查的 15 分钟节拍走，一次最多起一个到期的助手，规则照旧（每个最近 7 天和用户说过话的助手每天最多一轮，先排最久没轮的）。安静时段结束后的第一拍只巡查和判断，不起每日一轮；当天所有助手发满 `dailyLimit` 条后不再起。每日一轮一次最多发 2 条（`post_feed` 里挡），给判断留额度。轮过的助手记在 `HOB_HOME/feed/state.json`，失败也算一轮。
- **动态这一轮**：独立后台会话，用这个助手的任务模型（`jobModel`）。系统提示词是票 342 设计 8 的原文，加上关注清单与清单外探索的说明，再加助手的身份、职责、用户信息、规则和本地记忆。带给模型的事实由代码整理：用户最近 14 天对这个助手的原话（太长截掉最早的）、这个助手最近 30 条动态和每条的反应（不感兴趣 / 收藏了 / 拿去聊过 / 看过没反应 / 还没看）、现在几点、今天还能发几条、当前关注清单、今天别的助手发过的动态、最近 24 小时主动联系发给用户的话。工具是 `web_search`、`web_fetch`、`post_feed` 和 `set_watch`；没有可用的联网搜索时这一轮不跑。
- **发的时间**：判断里发出去的就是发现的时间，不再等整点。所有助手合计，两条动态之间至少隔 30 分钟，`addPost` 里挡，挡住时告诉模型现在不能发、几点之后可以；同一个会话里接着发的第二条不算（每日一轮和判断各自最多 2 条）。离上一条不到 30 分钟时，判断和每日一轮这一拍都不开会话，每日一轮也不记成今天轮过。`post_feed` 的 `{text, url?, candidateId?（判断时必填）, watchId?（每日一轮来自清单时填写）}`：来源 id 经工具校验并记到发布记录，已知 GitHub 地址和候选链接也由代码识别。链接块的网站名、标题和分享图由代码去取（`og:site_name` / `og:title` / `og:image`，退回 `title` 和域名），取不到就挡下并告诉模型原因；分享图由 Hob 取一次、缩小存进 `cache/thumbs`，给界面的是 `api/feed/<id>/cover`：用户的手机可能连不上原站，有的站图片地址过几天就失效；同一个网址 30 天内只发一次；同一来源目标 7 天内一条；GitHub 每天所有助手合计最多 2 条（首页和每日总额是全局的，按助手设上限仍会刷同一列）；当天发满也挡下。返回「已发出，今天还能发 N 条。」。
- **用户反应**：`POST /api/feed/:id/reaction {reaction: "less" | null}` 标不感兴趣或撤销；同一助手的同来源目标累计两条不感兴趣后置 `paused`，停止巡查与发布，模型事实和界面都显示暂停。撤销会重新计算 `lessCount`，不足两次自动恢复。`POST /api/feed/watch/:assistantId/:id/resume` 手动恢复，在 `watch.json` 的 `resumed` 中按助手、`kind` 和规范化目标匹配保存已有负反馈 id（`lessIds`），保留历史反馈但以后新累计两次才再次暂停；旧关注项上的 `resumedLessIds` 读取时迁入。整份替换清单、移除后重新加入和服务重启都保留恢复基线。`POST /api/feed/:id/seen {chat?}` 记看过（点「聊聊」时 `chat: true`，下一轮知道这条被拿去聊过）。收藏走现有 `/api/stars`，会话是 `{kind: "feed", id: 发这条的助手}`，`itemId` 是动态 id。反应变化和新动态都推 `feed` 实时事件，打开着的动态页重拉。
- **对话里的一句**：所有助手的系统提示词里都有 `FEED_LINE`：动态是什么、想多看或少看哪类用 `set_rule` 记规则、整个关掉或改条数去设置里调。

## 记忆（长期记忆，`server/src/memory/`）

记忆是所有助手共用的一份（关于用户的事实、偏好、约定），不属于某个助手；助手的职责写在职责和详细职责里，做事方式放在规则或技能里。

- **适配器架构（`MemoryProviderAdapter` + `MemoryRegistry` / `MemoryManager`）**：
  - 后端在 `server/src/memory/` 定义统一适配器接口（`types.ts`）、共享远程安全原语（`http-utils.ts`：公网禁明文 HTTP、禁 3xx 重定向跟随、防符号链接 0700/0600 原子写）、进程级注册表 `MemoryRegistry` 与运行时管理器 `MemoryManager`（`registry.ts`，挂载在 `runtime.memory`）。
  - 内置 4 个适配器（`server/src/memory/providers/{off,local,kioku,lore}.ts`）：**本地记忆**（`@tea-agent/pi-agent-memory`）、**Kioku**（原生 HTTP/MCP 集成，零外部依赖）、**Lore**（捆绑 Lore 的 pi 插件正式版）、**关闭**。核心引擎（`boot.ts`、`pi.ts`、`prompt.ts`、`router.ts`、`groups.ts`、`jobs.ts`、`router-activity.ts`、`transcript.ts`、`skills.ts`、`http.ts`）零提供者字面量硬编码，全部经 `MemoryRegistry` / `MemoryManager` 调度：环境隔离、扩展加载、工具放行与分类（`JobStep.toolCategory: "memory"`）、提示词段落、会话生命周期钩子（`onSessionOpen` / `getCustomTools` / `onBeforeTurn` / `onTurnEnd` / `onSessionCompacted` / `close`）及自注册 HTTP 路由均由适配器自描述。
  - 前端在 `web/src/components/memory/registry.ts` 维护对称的 `MEMORY_PROVIDER_PANELS` 注册表（`local` / `lore` / `kioku` / `off`，支持可选 `renderStatusExtra` 状态行扩展钩子），`Settings.tsx` 的 `MemorySection` 仅为 provider 无关薄外壳、`SkillsSection` 仅消费 `/api/skills` 返回的 `loreActive`/`loreError`；新增提供者时后端新增适配器、前端新增 Panel 并在注册表登记 1 行即可。
- **插件隔离与加载**：
  - `@tea-agent/pi-agent-memory` 在 `package.json` 中按精确版本锁定（与其余捆绑 Pi 扩展一致，并显式声明其 peer 依赖 `@sinclair/typebox`）；Lore 插件放在 `vendor/lore-pi-extension/`（用 `npm run update-lore -- <版本号>` 升级）。本地记忆与 Lore 扩展**绝不同时加载**（加载时断言）；Kioku 不加载外部扩展，而是由 `KiokuMemoryAdapter.getCustomTools` 注入无状态 `kioku_*` 工具（直连 `POST /v1/mcp`，支持 JSON / SSE 载荷）。
  - `PiHost` 通过 `DefaultResourceLoader` 只挂当前适配器的扩展入口（`noExtensions: true`）；本地记忆数据落在 `HOB_HOME/system/memory`（`PI_MEMORY_DIR`），并强制锁定为纯本地模式：`PI_MEMORY_BACKEND=local`、`PI_MEMORY_RECALL_INJECT=user`（仅将静态核心放入系统提示词，每轮动态召回与近期日志注入尾部用户上下文，保证多轮系统提示词字节稳定不破坏缓存）、`PI_MEMORY_WATCH=0`（避免长驻进程泄漏 `fs.watch` 与定时器）、`PI_MEMORY_AUTO_CAPTURE=0` 与 `PI_MEMORY_AUTO_DREAM=0`（关闭后台自动沉淀、预压缩拦截与 Dream 计划落盘，由助手按需显式调用工具写入）、`PI_MEMORY_IMPORT_LEGACY=1`（首次加载幂等迁移旧 `pi-memory` 格式并按原始字节备份 `MEMORY.pi-memory.bak`，失败不阻断）；同时显式清洗并中和 `PI_MEMORY_EMBEDDING_*`、`PI_MEMORY_CAPTURE_EXTRACTOR_*`、`MEM0_*` 环境变量及 `settings.json` 覆盖项，确保绝不触发外呼 HTTP。在未配置外部向量端点的纯本地模式下，`memory_search` 使用内置 **SQLite FTS5 关键词检索**（无 `node:sqlite` 时自动降级为文件扫描检索）。
- **缺省解析与 fail-closed**：
  - 用户未显式选择提供者（`providerExplicit === false`）时按优先级自动解析：部署环境变量接管的 Kioku > 已配置的 Lore > 已配置的 Kioku > 本地记忆（避免隐式 Lore 老用户在试用配置 Kioku 时被静默切走）；选过就按 `settings.json` 顶层的 `memory.provider`。
  - 选 Kioku 或 Lore 但连接未配好 → 接口 400（fail-closed），**绝不静默回退到本地记忆**；连不上也不回退，测试连接原样返回原因。
- **Kioku 特性**：
  - **配置来源与安全**：支持部署环境变量接管（同时设置 `HOB_KIOKU_URL` 与 `HOB_KIOKU_API_KEY` 或 `HOB_KIOKU_API_KEY_FILE`，此时前端设置卡呈只读态且写接口拒绝覆盖）与 UI 配置（`HOB_HOME/system/kioku/config.json`，0700/0600 原子写、禁符号链接、API Key 只写不读回，换地址清空旧 Key）。
  - **浏览器设备码授权**：Hob 服务端代理 `/v1/device/authorize` 与 `/v1/device/token`，`deviceCode` 与签发的明文 API Key 全程停留在服务端落盘并刷新 `/v1/whoami`，永不发给浏览器；前端复用共享组件 `DeviceCodeLoginCard`（`web/src/components/DeviceCodeCard.tsx`）。
  - **提示词缓存友好生命周期**：`onSessionOpen` 拉取 `/v1/boot` 后严格拆分稳态 `stablePrompt`（仅 `entries` + `omittedItems`，无动态时间戳）进系统提示词、近期 `episodes` 仅作为非 Worker 会话首轮 `initialContext` 注入；`onBeforeTurn` 调 `prompt.submit` 召回（短超时、失败静默降级、跳过无信号寒暄）；`onTurnEnd` 按 `sessionId` 串行上报，写操作或会话压缩后自动失效 Boot 缓存；按 `/v1/whoami` 返回的 `canWrite` / `canResolveCredentials` 裁剪工具与引导。
  - **本地记忆迁入**：仅读取 `HOB_HOME/system/memory/MEMORY.md`，经 `parseLocalMemoryEntries` 兼容旧时间戳格式与 `@tea-agent/pi-agent-memory` 新格式（按列表项拆条、剥离 `<!-- m:... -->` / `<!-- c:... -->` 元数据、排除 `status=superseded` 条目），再经 `kioku_create` 幂等迁入 Kioku；已迁条目 SHA-256 哈希记录在 `system/kioku/migrated-local.json`，原本地目录永久只读保留，随时可切回（单行旧条目经 legacy-import 转为列表项后剥离前缀与元数据可继续命中原哈希；多行旧条目若在 legacy-import 中被拆为多条列表项，其逐条哈希将不同于旧多行块哈希）。
- **Lore 连接与远程技能**：
  - 只读写 `HOB_HOME/system/lore/config.json`（0600、原子写、保留不认识的键），Token 只写不读；Lore 适配器声明 `skillsCapability`，仅当其激活时 `/api/skills` 才发现并展示 Lore 远程技能。
- **切换生效与界面展示**：
  - 新会话立即生效；空闲 Router 立刻释放，回复中的等本轮结束后释放，下一轮按新提供者重开。
  - 提示词里的「记忆」段落按当前适配器逐轮生成，关闭时不出；写记忆成功不在对话时间线产生噪音行；任务步骤图标直接消费后端 `JobStep.toolCategory === "memory"`，无前端正则硬编码。
- **后台功能里的那一行**：设置 → 后台功能里的「记忆自动记」一行只显示并提供跳到这一节，开关仍是这里的提供者选择。

## 技能

技能按「谁能用」分三档，一个助手看得到哪些只在一处算（`skills.ts` 的 `visibleSkills`）：

| 范围 | 谁能用 | 放在哪 |
|---|---|---|
| 通用 | 所有助手 | `HOB_HOME/skills`（能改的那一档）；Lore、本机 `~/.agents/skills` 和 Hob 自带的技能只读 |
| 本群 | 这个群的成员，在这个群里（含话题，用所属群的） | `groups/<群>/skills` |
| 助手自己 | 这个助手，单聊和它在的群里都能用 | `assistants/<id>/skills` |

**自带技能**（`server/src/builtin-skills/<名字>/SKILL.md`，随包发出，只读；其中 `browser` 只在云桌面开着、允许执行命令时有）：一个模块「决定要用以后怎么做」的详细内容写成一份，比如应用的端口和数据目录、卡片的组件写法。系统提示词和工具说明里只留模型第一时间要知道的：这个东西是什么、什么时候该用、为什么；工具说明里用一句话指到对应的技能（`hobBuiltinSkillFile(名字)` 给路径），用错时的报错也指过去。清单里一份技能占一行，正文用到时才读。frontmatter 的 `metadata.requires` 写一项能力（`exec`、`write`、`image`）时，没开这项能力的助手看不到它。`metadata.sources` 写这份技能讲的是哪些源文件，发版前 `npm run check:skills`（`scripts/check-skill-freshness.mjs`）列出源文件在技能之后又改过的那几份，逐份核对后才发。

同名时按本群 → 助手自己 → `HOB_HOME/skills` → Lore → `~/.agents/skills` 取第一份，被盖住的不出现；设置里停用的通用技能不出现（`settings.skills.disabled`，键是 `hob:名字` / `lore:名字` / `common:名字`）。本群和自己的技能停用后还在清单里（带 `enabled`），只是不加载、不进提示词，能改、能删、能重新开。

- **只读技能**：Lore 的技能库是所有 agent 共用的，本机 `~/.agents/skills` 是别的工具共用的，Hob 自带的随包发出。这些只能照着用；助手要改它们时，工具照实说它在哪、去哪改，或者让任务另存一份 Hob 的技能。
- **能改的三档同一套**：`skills.json` 记索引（版本、标题、时间、用量、开关），旧版在 `.history/<版本>`（最多 5 版），换范围时连同历史一起搬，删了移到 `.archive`。`HOB_HOME/skills` 也一样，所以助手能改、能删、能回退、能新建在这里。
- **导入格式的兼容**：`HOB_HOME/skills` 里可能放着从别处来的技能（目录名和 frontmatter 的 name 不同、说明超过 120 字、没有 `metadata.title`、顶层多几个文件）。启动时和导入后给没登记的目录补索引（第 1 版、标题取 `metadata.title` 没有就用名字、时间取 SKILL.md 的修改时间），目录名和 name 不同的把目录改名成 name（索引、版本历史、改删都对得上这个名字；已经有同名目录的跳过并记日志）。改正文、回退、沉淀改已有的，都原样保留 frontmatter（包括 Hob 不认识的字段）和目录里的其他文件。
- **给任务**：任务带上它能用的全部技能（任何一档），看得到名字、说明和位置，对得上才读正文（`Job.skillsUsed` 记下真正读过的；能改的那几档同时记用量）。任务这一轮、沉淀那一轮和续做都按开会话时启用的技能加载；只读的 Lore 那份由 Lore 插件发现，不重复给。引擎的默认技能目录与项目技能不加载。
- **给对话层**：提示词列出看得到的技能（本群、你的、通用能改的、通用只读的），带标题、版本、更新时间和文件路径，助手可读取并修改正文；「你手里有什么」不再单列通用技能。
- **定时任务**：到点交给助手或群主的材料来自定时任务本身和检查脚本输出。助手需要某类做法时，按任务提示词列出的可用技能自行选择。
- 一份技能读不了（比如 SKILL.md 坏了）只跳过那一份并记日志，其他技能照常可用。

设置页可从 pi、Claude Code、Codex 的本机技能目录复制到 Hob，限制大小并跳过越界链接；覆盖已存在的同名技能算一次新版本（旧的进历史）。设置页删除和助手删技能一样移到归档。

任务完成后不自动沉淀；助手判断事情定下来后，用 `review_job` 让原任务回顾，也可从任务详情手动触发。助手自己做成的事也可以直接用 `save_skill` 保存。新建默认归这个助手（群里归本群），`general: true` 存成通用；改已有技能时不填 `general` 就保留原范围。任务结束的结果事件里那句「可以用 review_job 回顾一遍」由 设置 → 后台功能 → 任务结束提示沉淀技能 控制，关掉后不再提醒，手动回顾照旧。

回顾是任务的又一轮：在任务自己的会话（`worker.jsonl`）接着发回顾消息，模型、思考档位、系统提示词和工具沿用原任务。任务在工作目录写好草稿，用 `save_skill` 整份保存或替换已有文本，每次调用校验后提交一个版本，保留最近五版并记录来源；一次回顾可以保存多份。任务状态、轮次和任务结果不变，过程和用量照常记录。保存时按调用顺序串行提交，同名只读技能不能修改。

回顾里的 `report` 记录结果；保存过技能记 `saved`，没有保存记 `empty`，两者都不叫醒助手。失败才通知助手。中途有人接着说时中断回顾并续做，已提交的版本保留，工作目录里的草稿留在原处；进程重启时回顾停止。助手和任务的 `edit` / `write` 不能直接改 Hob 数据，助手可写自己的工作目录和自己任务的工作目录，任务可写自己的工作目录；路径解析符号链接后检查。bash 不受这项限制。

校验规则分两种。改已有的技能只查底线：有 SKILL.md、`name` 和目录名对得上、有 `description`、没有符号链接、SKILL.md 20000 字以内、`scripts/` 和 `references/` 里的附件每个 200 KB 以内。新建的再加 Hob 自己的约定：目录名 `^[a-z0-9][a-z0-9-]{1,47}$`、`description` 120 字以内、`metadata.title`（不空，带不带引号都认）、顶层只能有 `SKILL.md`、`scripts/`、`references/`（和 `.history`）、附件最多 20 个。导入的技能多半不合 Hob 的格式，改它们时不能用 Hob 的约定把它们挡住。

回顾这一轮里 `ask_user` 不出卡片、不改任务状态，直接回一句「沉淀时不用问」。沉淀结果跟着那一轮记（`JobRound.sediment`），续做后前面的卡片各显示各的。

## 脚本中的工具

助手和任务的 bash、定时检查脚本执行时，Hob 通过 `HOB_TOOLS_URL` 和临时 `HOB_TOOLS_TOKEN` 指向仅监听本机的工具接口，在原有 `NODE_OPTIONS` 后追加 `--import` 预加载文件。预加载只定义 `globalThis.tools`；`await tools.$list()` 返回工具名、标签、说明和参数 schema，`await tools.工具名(参数)` 返回结构化内容（如果工具提供）或文本字符串，工具错误抛出原始错误。没有环境变量和凭据失效分别报明原因。凭据按助手会话里的命令、任务命令或单次定时检查签发，命令或检查结束以及会话释放时作废。

可调用搜索、网页读取、知识库检索和该助手启用的生图工具，按该助手实际可用能力过滤；对话专用工具不提供。另外加上这个助手能用的插件工具（`pluginToolsForAssistant`，按需搜索的插件工具在脚本里也能直接调）。对话调用只更新实时活动（正在做的那一行），不往对话里写行，任务调用写入任务活动，检查调用保存在检查历史。插件令牌不放进脚本环境；脚本和 Hob 同属一个系统用户，能读取的文件与以前相同，这不是新的隔离层。

## 插件和 MCP

插件采用 Agent Plugins 1.0 目录（`plugin.json`、`mcp.json`、可选 `skills/`）；Hob 的图标、发布者和分类在清单 `extensions.com.hob.plugins` 下。官方源默认是 `https://hob-bot.com/market/index.json`（由 `scripts/build-market.mjs` 从插件仓库生成静态市场目录），可用 `HOB_PLUGIN_OFFICIAL_URL` 替换；用户也可以添加其他 git 仓库或以 `.json` 结尾的 HTTP(S) 索引。新版静态市场（`index.json` 带 `format: 1`，`format` 大于认识的版本时报「需要更新 Hob」）带 `If-None-Match` / `If-Modified-Since` 条件请求，没变不重写；官方默认源必须用内置 `OFFICIAL_MARKET_KEYS` 校验 `index.json.sig`（Ed25519 base64 签名），签名不对或拉取失败时保留上次快照并报原因，只有在本地没有任何一份缓存时才退回原来的 GitHub 仓库 `https://github.com/FFatTiger/hob-plugins`。刷新 `format: 1` 市场只取索引、按内容哈希缓存的图标以及应用包，不下载插件包，把插件的 `plugin.json`、`mcp.json` 写进缓存目录供目录展示与更新检查；安装或更新插件之前再按需下载对应 zip 包，校验大小与 sha256、走 `readZip`（每文件 1 MB、每包 20 MB，拒绝越界路径、符号链接与重复文件）并核对包内 `plugin.json` 与索引一致后才交给安装流程。多人服务器上官方市场索引、图标与包通过 `OfficialMarketCache` 整台服务器共用一份缓存（位于宿主 `cache/plugin-sources/official/`，不按用户各拉一份也不开沙箱），自定义源仍各归各；`quota.ts` 预留 `offersPlugin(home, manifest)`（开源版一律 `true`），返回 `false` 时在市场列表和 `search_plugins` 中隐藏并在源安装、zip 安装、添加自定义 MCP 时拒绝，已安装的照常运行与更新。旧格式 JSON 源与 git 源仍照旧工作；源配置在 `system/plugin-sources.json`，最近一次成功的快照在 `cache/plugin-sources/<源 id>/`。打开市场时无缓存先等待拉取，有缓存先展示、超过一小时后台更新；失败保留快照并显示原因。禁止越界路径和符号链接，每文件最多 1 MB、每源最多 20 MB；坏插件单独显示原因，不能安装。git 和 HTTP 使用 Hob 的代理设置并设置超时。

插件内容在 `HOB_HOME/plugins/<id>/`，安装状态、源标识及源名、助手范围、工具开关和非敏感配置在 `system/plugins.json`；敏感配置和 OAuth 状态在 `system/secrets.json`，接口只返回是否填写。旧的 `official` 来源仍指官方源；更新从原来源取，源被移除后已安装插件仍可运行但不能更新。同 id 的不同来源分别列出，已安装其中一个时须先卸载才能安装另一个。`search_plugins` 在多源时报告每个结果的来源。

插件可以在 `extensions["com.hob.plugins"].profiles` 声明多套配置，值是 `{ "title": "邮箱" }`；未声明的插件继续使用单份 `plugin.config`。声明后，`system/plugins.json` 使用 `profiles: [{ id, name, config }]`，敏感值放在 `plugin:<id>:profile:<profile id>:config:<key>`，profile id 由 Hob 生成并保持不变。`${hob.profiles}` 在启动插件时替换成 JSON 字符串 `[{ "name": "工作邮箱", "config": { "EMAIL_ADDRESS": "…" } }]`，只包含必填项完整的配置；这类插件不能使用 OAuth，也不能引用 `${user_config.X}`。

插件声明 `userConfig`（`type: "file"` 的配置项在网页里选文件上传，存的是文件的文本内容，最大 64 KB，不是服务器上的路径）；MCP 配置中允许的位置用 `${user_config.KEY}` 引用，普通 `${VAR}` 自动推为必填敏感项。通用路径变量 `${hob.root}` 指 Hob 安装目录，`${hob.plugin_root}` 指已安装的插件目录，`${hob.plugin_data}` 指持久数据目录 `HOB_HOME/plugin-data/<id>`（按需创建）。必填项缺失时服务不连接。`mcp.json` 的服务条目除 MCP 通用字段（`command` / `args` / `env` / `cwd` / `url` / `headers` / `timeout` / `enabled`）外，还可以写 `singleConnection: true`：这个服务同一时间只能跑一份（见下文连接池）；以及 `startTimeout`（秒，默认 120），只管连接时的 `initialize` 冷启动，不挤占每次调用的 `timeout`（默认 15）；类型或范围不对在安装、更新和设置里都会报错说清是哪个服务的哪个字段。启动时将旧 `system/engine/mcp.json` 各服务迁移为自定义插件，完成后原文件改名为 `mcp.json.bak`；迁移失败保留原文件和原因。

「邮箱」插件从 Hob 安装目录的 `server/mcp/email.mjs` 启动自带的 Node MCP 服务；启动时将已安装邮箱插件的旧服务路径迁移到新位置。服务以 IMAP 和 SMTP 连接邮箱；保存的附件位于 `HOB_HOME/plugin-data/email/`。未填写服务器时依次查内置表、域名的 HTTPS 自动配置、Thunderbird 配置库、MX 对应的企业邮箱内置表，最后从 MX 主机逐段去掉前缀，在 Thunderbird 配置库里查剩余域名。识别结果按域名在服务进程内缓存；配置页的选填项收在「更多设置」里。

`PluginHost` 在进程内管理每个已启用服务的连接和状态，助手单聊、群会话和任务共享这些连接。一条连接同一时刻只跑一次工具调用：都在忙时新来的调用另开一条（stdio 再起一个进程，HTTP 再开一个会话），调用结束后放回池里复用，多出来的空闲连接一分钟后关掉。MCP 的 `elicitation/create` 请求不带父调用的 id，靠这个「一条连接一次调用」把确认请求对到发起它的那次调用，卡片因此进对的对话或任务；没有任何调用在进行时（插件空闲时乱发）回 `decline`。服务的状态、工具列表、OAuth 登录和配置打码仍每个服务一份，多开连接不另算。有的服务同一时间只能跑一份（独占浏览器配置、端口、锁文件，或把登录状态放在进程内存里），在 `mcp.json` 的服务条目里写 `singleConnection: true`：这类服务永远只开那一条连接，同时来的调用按先后排队，一个跑完再跑下一个，确定归属的方式不变（一条连接上还是只有一个调用）；排队时间不算进一次调用的 MCP 超时，排着的调用可以被取消（调用方放弃它就不再进插件）。没声明的照常多开。stdio 服务默认常驻（在 `system/plugins.json` 记 `runMode`，未写时按 `resident` 常驻算，不写迁移文件）：Hob 启动、插件装好/启用、改配置后主动拉起，进程退出按退避重连；用户可在插件详情页切为「闲置休眠」（`idle`），切回「常驻」立即拉起。设为闲置休眠的 stdio 服务连续 10 分钟没有工具调用会关闭本地进程并保留上次的工具列表，下次调用先等它连上（算启动时限，默认 120 秒，可由 `mcp.json` 的 `startTimeout` 改）再算本次调用的 `timeout`，启动超时单独报明等了多久及 stderr；声明 `extensions.com.hob.plugins.keepAlive: true` 的插件表示它不能休眠（界面不显示切换项，接口拒改，保持常驻），多开临时连接（1 分钟）和远程 MCP 不受影响。工具均从 `pluginToolsForAssistant` 按助手范围取得。助手还可用 `search_plugins` 查询插件市场及已安装的自定义插件：未安装、停用或未分配、缺配置或连接失败、已连接分别报告对应状态；后台任务没有此工具。工具名由插件 id 和服务工具名组成；插件超过 10 个工具时按需搜索（tool_search），否则直接提供；不给用户选。服务报错返回原因，结果经 pi-mcp 限制大小。设置变化重连服务并释放空闲会话，忙的会话在本轮后释放。OAuth 发现授权服务器，令牌保存在密钥文件，浏览器的 Origin 决定回调地址；需要重新授权时显示状态。旧 `/api/mcp*` 接口由 `/api/plugins*` 取代。

- **工具插件登录（`_meta["hob/login"]`）**：工具插件可在 MCP 服务中放置对模型不可见的工具（`_meta.ui.visibility: ["app"]`），并以 `_meta["hob/login"]` 标明用途：`status`（返回 `{ signedIn, optional?, account?, detail? }`，`detail` 支持 Markdown 链接；`optional: true` 表示不登录也能用，比如已经填了令牌，这时登录只是附加选项，不显示「未登录」，登录按钮变成一行里的文字按钮，按钮上的字可以用 `startLabel` 给）、`start`（返回 `{ kind: "device_code", url, userCode, expiresAt?, interval? }` 或 `{ kind: "done" }`）、`poll`（返回 `{ state: "pending" | "done" | "error", message? }`）、`logout`。令牌由插件自行存在 `${hob.plugin_data}`（建议 0600）并自行续期，Hob 不经手令牌。`PluginHost` 在服务连接后查询初始 `status` 并随 `PluginView.login` 暴露；HTTP 接口为 `GET /api/plugins/:id/login/status` 与 `POST /api/plugins/:id/login/{start,poll,logout}`，插件返回的报错原样透传。插件列表对声明登录但 `signedIn` 为 `false` 的插件显示「未登录」（与「待配置」并列）；详情页在配置项上方显示登录状态行，设备码登录直接复用供应商插件的 `DeviceCodeLoginCard`。
- **插件自带命令与 `hob/command`**：插件可在 `plugin.json` 的 `extensions["com.hob.plugins"].bin` 声明插件内的相对目录（禁止越界与符号链接）。从 git 源、JSON 源或随包目录安装时均确保命令目录内文件具备可执行权限。插件启用且分配给该助手时，该目录进入该助手单聊与群会话 `bash`、后台任务 `bash` 以及定时检查脚本的 `PATH`，顺序为 Hob 自带命令目录（`engineDir/bin`）→ 已启用且分配的插件命令目录（按安装顺序）→ 原有 `PATH`；停用或取消分配后下一条命令不再带入。插件令牌和配置不放进命令环境变量；命令需要向插件取凭据或调用内部能力时，使用这条命令的 `HOB_TOOLS_URL` 与临时 `HOB_TOOLS_TOKEN` 调脚本工具本地接口：标了 `_meta["hob/command"]: true` 的隐藏工具允许命令调用（不出现在 `tools.$list()` 中，对模型不可见），未标的隐藏工具命令也调不到；凭据在命令结束或会话释放时作废。
- **插件钩子**（`shared/plugin-hooks.ts`、`server/src/plugin-hooks.ts`）：插件在 `extensions["com.hob.plugins"].hooks` 声明固定时刻要被叫到的工具，处理程序是自己 MCP 服务的一个工具，默认对模型不可见（`alsoTool: true` 时照常给）。九个时机：`session.start`、`turn.start`、`tool.before`、`tool.after`、`turn.end`、`job.start`、`job.end`、`compact.before`、`user.wait`。会话里的时机做成 pi 扩展，打开会话时经 `hooks: { before, after }` 挂上，主对话、话题、群成员和任务的工作会话都一样；`before` 排在工具结果落盘前，插件收到原本的返回，`after` 排在落盘后，补的话不会被截掉。脚本里经 `tools.名字()` 调的工具不走会话，由 `guardTools` 包一层，同样先问后通知。`job.*` 和 `user.wait` 从事件总线听，任务问助手的问题先由助手答，不算等用户。`turn.start` 和 `session.start` 返回的 `context` 以隐藏的 `hob.plugin-context` 消息接在这一轮后面，不改动已经缓存的部分，没有钩子时提示词一字不变。`tool.before` 排在 Hob 自己的检查之后；可以经 `elicitation/create` 先弹卡片问用户，等用户的时间不算超时；`onError: "deny"` 时检查失败也不执行。同一时刻的钩子一起跑，默认 3 秒、最多 10 秒，失败就跳过，最近一次失败的原因留在内存里，插件详情页「自动运行」一块显示。送出去的内容先过 `redactDeep`。钩子计入插件的能力快照，更新后多了或改了要重新确认。
- **默认自带插件**：随 Hob 默认发布的官方插件由 `scripts/update-default-plugins.mjs` 从官方源拷入 `vendor/default-plugins/<id>/`（随 npm 包与 Docker 镜像一起分发，当前含 `github`）。启动时 `seedDefaultPlugins` 对列表中未记录且未安装同 id 插件的条目离线安装并启用，来源记为 `official`（后续照常从官方源检查更新）；状态写入 `system/seeded.json` 的 `plugins` 字段，用户卸载后记为 `uninstalled` 不再自动装回，已从任意来源安装同 id 插件时不改动。

## 带模型的插件

带模型的插件把「模型供应商」作为插件的一种贡献能力（兼容 OpenCode V1 函数式供应商插件及 Magpie 扩展），而不是单独的插件类型：同一个插件可以只带工具（`mcp.json`）、只带模型（`providers`），或两样都带，共用插件目录、配置和状态。

- **清单与元数据**：在 `plugin.json` 的 `extensions["com.hob.plugins"]` 下声明 `providers: [{ package, version, integrity, export?, defaultConfig? }]`（`integrity` 为 `sha512-…` SRI），同时可声明 `maintainer`、`sourceUrl`、`riskNotice`、`permissions`（如 `network`、`subprocess`、`local-auth`、`bun-runtime`）及 `categories`（带 `providers` 的插件在目录里自动带上 `providers` 分类和 `hasProviders: true`）。
- **权限变化重确认**：安装时记住已批准的清单能力（`approvedPermissions`、`approvedProviders`）；更新插件后若新增了权限或变更了供应商包名，自动停用插件并置 `needsApproval: true`、`capabilityChanges`，在用户调用 `POST /api/plugins/:id/approve` 确认前禁止启用。
- **按需下载 Bun 与包校验（`server/src/bun-runtime.ts`）**：首次安装带模型的插件时，按平台下载固定版本 Bun（`BUN_VERSION = 1.4.2`）到 `HOB_HOME/system/runtime/bun/<version>/bun`（不进备份和 S3，少了会重新下载），内置官方 `SHASUMS256.txt` 的 SHA-256 哈希，校验通过后再解压；没装这类插件时不下载。随后用该 Bun 在 `HOB_HOME/plugins/<id>/providers-runtime/` 下按固定版本安装 npm 包（`--ignore-scripts`），从 npm registry 下载对应 tarball 核对 `integrity`（SHA-512），不通过就回滚并报错。安装期间通过实时事件推送 `plugin-install` 进度。
- **共享 Bun 宿主进程（`server/src/provider-plugin-host.ts`、`server/src/provider-host.mjs`）**：所有启用的带模型插件共用一个 Bun 子进程，通过 stdio 上的行分隔 JSON-RPC 通信（请求/响应、流式 chunk、abort、反向回调）。首次用到才启动，之后一直运行、不因闲置退出：插件把对话会话放在宿主进程里，停掉后下一轮要整段重发、缓存全丢（设了 `HOB_PROVIDER_HOST_IDLE_MS` 才按这个毫秒数闲置退出），崩溃后标记 `crashed` 并在下次使用时自动重启。宿主子进程环境变量清掉 Hob 自身的密钥和 `HOB_PASSWORD`，只传每个插件自己的 `HOB_HOME/plugin-data/<id>`；插件代码仍以当前系统用户身份运行，不是沙箱隔离。
- **兼容面（OpenCode V1 + Magpie 扩展）**：支持插件导出的 `config`、`auth`（`methods`、`prompts`、`loader` 返回的 `baseURL`/`apiKey`/`headers`/`fetch`、`refresh`/`refreshLead`、`usage`、`single`、`cli`、`icon`、`keyless`）、`provider.models`、`chat.headers`；向插件提供 `client`（`auth.set`）、`directory`、`worktree`、`serverUrl` 和 `Bun`。
- **内部代理端点与模型注册（`server/src/provider-plugins.ts`）**：`ProviderPluginManager` 启动一个只监听 `127.0.0.1` 随机端口的 HTTP 服务，每次启动生成 32 字节随机令牌，拒绝缺少或错误 `Authorization: Bearer <token>` 及非本机来源的请求。每个已启用且有在用账号的插件供应商以 `plugin-<pluginId>`（单供应商）或 `plugin-<pluginId>-<providerId>` 注册进 pi 的 `ModelRegistry`（OpenAI Chat / OpenAI Responses / Anthropic Messages 三种协议），请求指向内部端点 `http://127.0.0.1:<port>/p/<pluginId>/<providerId>/*`，流式响应原样透传，浏览器/助手中止时一路 abort 到插件的 `fetch`；请求前按 `refreshLead` 自动刷新快过期的 OAuth 令牌，刷新失败标为 `expired`。
- **思考档映射**：插件模型声明的 `variants` 键（`minimal` / `low` / `medium` / `high` / `xhigh` / `max`）映射为 Hob 的思考档，与 `off` 组合；插件未声明 `variants` 时默认不提供思考档（仍可在模型思考档设置里自定义）。
- **凭据、多账号与模型缓存**：
  - 账号元数据、当前在用账号（`activeAccountId`）和按账号缓存的模型列表保存在 `HOB_HOME/system/provider-plugins.json`；拉取模型失败保留上次成功的模型列表并在 `modelsError` 写原因，不以空数组冒充成功。
  - 账号凭据（API Key 或 OAuth `access`/`refresh`/`expires`）按 `plugin:<pluginId>:provider:<providerId>:account:<accountId>` 存在 `HOB_HOME/system/secrets.json`（0600），不进日志、实时事件、对话或其它文件，只在需要时经内存传给宿主。
  - 一个供应商默认支持多账号登录并切换「在用」账号；插件声明 `single: true` 时覆盖唯一账号。
- **五种登录流程**：
  1. **填密钥 / 免登录**（`api` / `keyless`）：按需执行 `prompts`，提交后保存账号并拉取模型；`keyless` 免输入密钥。
  2. **设备码**（`device_code`）：从插件 `instructions` 提取用户码，前端展示网址与验证码，后台持续执行 `callback` 直到成功/取消/过期。
  3. **服务端轮询**（`server_poll`）：前端打开插件给出的授权网址，宿主后台轮询厂商接口直到成功。
  4. **本机回调粘贴**（`loopback_paste`）：检测授权链接里的 `localhost` / `127.0.0.1` 回调端口，浏览器与 Hob 不在同一台机器时，用户把浏览器最终停住的地址粘贴给服务端；服务端严格校验协议为 `http:`、主机为本机 loopback、端口属于本次登录会话允许的端口，在本机以 `redirect: "manual"` 单次回放 GET（绝不跟随跨主机跳转），拒绝一切其他地址。
  5. **本机客户端**（`local_cli`）：通过插件 `auth.cli` 检测跑 Hob 这台机器上 CLI 是否安装，支持触发插件自带的 `install()` 或展示手动安装说明。
- **HTTP 接口（均需登录 cookie；契约类型见 `shared/types.ts`）**：
  - `GET /api/plugins` → 除已有字段外，每个 `PluginView` 带 `hasProviders`、`providers`（清单项）、`providerStates`（`PluginProviderStateView[]`）、`maintainer`、`sourceUrl`、`riskNotice`、`permissions`、`needsApproval`、`capabilityChanges`；顶层额外返回 `providerHost: ProviderHostStatusView`。
  - `GET /api/providers` → 除 `providers` / `catalog` / `settings` / `models` 外，额外返回 `pluginProviders: PluginProviderSummary[]`，供设置 → 服务商页展示「来自插件 XXX」并跳回插件页；已登录插件的模型照常出现在 `models` 和 `GET /api/models`。
  - `GET /api/plugins/provider-host` → 返回 `ProviderHostStatusView`（`status`: `stopped | starting | running | crashed`，`bunVersion`、`bunInstalled`、`pid?`、`error?`、`idleMs`）。
  - `POST /api/plugins/:id/approve` → 确认更新后的权限/包变更并重新启用插件，返回 `PluginView`。
  - `GET /api/plugins/:id/providers?load=1` → 返回 `{ providers: PluginProviderStateView[], providerHost }`；默认返回缓存状态，带 `load=1` 按需启动宿主加载插件元信息和登录方法。
  - `POST /api/plugins/:id/providers/:providerId/models/refresh` `{ accountId? }` → 刷新指定（或在用）账号的模型列表，返回 `{ models, plugin }`。
  - `GET /api/plugins/:id/providers/:providerId/usage?accountId=` → 返回 `PluginProviderUsageView`（`plan?`、`windows[]`、`error?`；拿不到时返回 `error`，不伪造 0）。
  - `POST /api/plugins/:id/providers/:providerId/accounts/active` `{ accountId }` → 切换在用账号并同步引擎，返回 `PluginView`。
  - `DELETE /api/plugins/:id/providers/:providerId/accounts/:accountId` → 删除账号及对应 secrets 并同步引擎，返回 `PluginView`。
  - `POST /api/plugins/:id/providers/:providerId/auth/prompt` `{ methodIndex, inputs?, validateKey?, validateValue? }` → 取下一步交互表单（返回 `{ prompt }`）或校验字段（返回 `{ error }`）。
  - `POST /api/plugins/:id/providers/:providerId/auth/api-key` `{ methodIndex, key?, inputs?, accountId? }` → 填密钥或 `keyless` 启用，返回 `{ accountId, models, modelsError?, plugin }`。
  - `POST /api/plugins/:id/providers/:providerId/auth/start` `{ methodIndex, inputs?, accountId? }` → 启动 OAuth/设备码/本机回调/CLI 登录会话，返回 `PluginSignInSessionView`（含 `sessionId`、`kind`、`status`、`url?`、`userCode?`、`instructions?`、`allowPaste?`）。
  - `GET /api/plugins/:id/providers/:providerId/auth/session/:sessionId` → 查询登录会话当前状态（`PluginSignInSessionView`）。
  - `POST /api/plugins/:id/providers/:providerId/auth/paste` `{ sessionId, url }` → 提交 loopback 回调地址回放，返回 `{ ok: true, session }`。
  - `POST /api/plugins/:id/providers/:providerId/auth/code` `{ sessionId, code }` → 提交手工授权码，返回 `PluginSignInSessionView`。
  - `POST /api/plugins/:id/providers/:providerId/auth/cancel` `{ sessionId }` → 取消登录会话，返回 `PluginSignInSessionView`。
  - `GET /api/plugins/:id/providers/:providerId/cli` → 检测本机 CLI 安装状态，返回 `PluginCliStatusView`。
  - `POST /api/plugins/:id/providers/:providerId/cli/install` → 调用插件 `cli.install()` 安装本机 CLI，返回 `PluginCliStatusView`。
  - 聊天渠道：`GET /api/channels`（平台、线路、Hob 的网址；凭据只说填没填）、`POST /api/channels/test`、`POST /api/channels {platform, values, card?}`、`PATCH {values?, disabled?, name?}|DELETE /api/channels/:id`、`POST /api/channels/:id/pairing`（换配对码）、`DELETE /api/channels/:id/owner`（换账号）、`PUT /api/channels/:id/binding {node, takeover?}`（下面有话题单独接着线路时先回 409 列出来）、`POST /api/channels/login/start {platform|lineId, values?, card?, again?}`（`card` 是从接入卡来的，平台以卡上写的为准）、`GET /api/channels/login/:session`、`POST …/submit`、`POST …/cancel`、`PUT /api/channels/public-url {url}`。有变化时推 `{ type: "channels" }`
- **实时事件（`HobEvent`）**：
  - `{ type: "plugin-install", pluginId, stage, detail?, bytes?, totalBytes?, bunVersion?, packageName? }`：`stage` 依次为 `downloading_bun`、`verifying_bun`、`extracting_bun`、`installing_package`、`verifying_package`、`done`、`error`。
  - `{ type: "plugin-providers", pluginId?, providerId?, host?, signIn? }`：宿主状态变化、登录会话推进/完成/失败/取消、账号或模型变更时广播，前端据此刷新插件详情、登录弹窗或宿主状态行。

## 从本机导入（可选）

用户主动点才导入；只读来源文件，绝不写回、不改它们的权限和时间戳。任何接口都不返回 Key / Token 明文。来源目录是启动时记下的 `HOB_LOCAL_PI_DIR` / `HOB_LOCAL_KIOKU_CONFIG_DIR` / `HOB_LOCAL_LORE_HOME`。

- **服务商**（`server/src/imports.ts`）：仅在用户主动预览或提交时只读扫描 `HOB_LOCAL_PI_DIR/models.json` 和 `auth.json`（按非阻塞文件句柄 + 祖先链核验限量 256 KiB 读取，拒绝符号链接、非普通文件、不可信可写目录及与 `HOB_HOME` 备份/恢复范围重叠的路径），**在 Hob 保存一份独立副本，不持续同步，也不写回本机 pi**。预览生成短期一次性 `previewId`（绑定设置版本、两份来源文件指纹、目标地址、凭据类别、环境变量与覆盖范围）；提交时若来源变化、损坏或授权变量缺失则整批拒绝并提示重新扫描。
  - **严格分区与目标绑定**：内置、插件（静态保留 `plugin-` 前缀与 `claude-bridge`）与自定义服务商 ID 严格隔离；`models.json` 中与内置/插件同名的条目禁止作为兼容接口导入或覆盖内置凭据。已存秘密（API Key、请求头、OAuth）要求与 `providerId`、类别、凭据类型（`credKind`）、持久代际（`generation`）、规范化目标源及租户路径、主协议与完整模型级路由精确绑定；无论该 ID 是否仍在设置中，未携带新授权的 PUT 绝不给无有效绑定的孤儿秘密补签；通过 `update_settings` 修改当前默认对话服务商的目标、协议、任一模型路由或清密且未提供新授权时，在任何网络探测前直接拒绝，真实请求边界同时按模型目标、协议与代际二次复核。
  - `models.json` 的 `providers.<id>` → 兼容接口：公开配置按 SDK 支持的字段白名单投影（`compat`、`authHeader`、采样参数、模型级 `api` / `cost` 等），**所有请求头（服务商级与模型级）默认按秘密写入 `secrets.json`**，不落入 `settings.json` 与前端 DTO；模型级 `apiKey` 不落公开配置；`baseUrl` 仅放行明确白名单查询参数，拒绝凭据/未知查询参数及跨源模型级 `baseUrl`，非本地 HTTP 携密导入须显式确认；按适配器传输能力分流（受控内置 Bedrock 显式 Bearer 走原生 AWS handler、Vertex 拒绝占位 ADC 回退、Azure 固定明确端点，不支持安全自定义端点的协议在配置/探测/导入前拒绝），其余支持 `fetch` 的适配器与发现请求逐跳复核首跳与重定向目标（严格按 Fetch 规范处理 301/302/303/307/308 与 304，拒绝跨域、租户漂移与 HTTPS 降级）；注册进引擎时字面量值与读取/转义词法一致（合法前导 `!` 字面量如 `$!x` 正常保留，拒绝 `!command` 输入）。
  - **Key 与环境变量**：字面值直接用；`!` 开头的命令型配置在导入、PUT、设置工具与无绑定恢复路径统一禁用；`$NAME` / `${NAME}` 预览阶段仅返回引用类型与变量名，**默认不读取宿主 `process.env`**；启动时被 `boot.ts` 隔离清理的 10 个常用服务商环境变量不纳入导入白名单并提示手动填写，仅其余白名单内变量且经用户逐项明确同意时才在提交阶段取值（若授权变量缺失则整批报错，不静默降级或改用其他凭据）。
  - **OAuth 准入、生命周期与风险**：`auth.json` 里 `type: "api_key"` 正常导入（内置 OAuth-only 服务商如 `google-ai-ultra`、`openai-codex` 拒绝 API Key，且拦截 SDK 可识别的伪装成 API Key 的订阅 OAuth 令牌如 `sk-ant-oat*`，启动时清理受管服务商的隐式订阅 OAuth/ADC/Azure/Bedrock 环境变量回退，保留正规 `anthropic` API Key 与自定义 Key）；`type: "oauth"` 受统一准入策略约束——硬阻断 `google-ai-ultra` 与 `anthropic` 订阅 OAuth，其余 6 家订阅 OAuth（`openai`、`openai-codex`、`github-copilot`、`kimi-coding`、`meta`、`xai`）默认关闭、须白名单逐家开放；`openrouter`（静态凭据，单列哨兵有效期）与 `radius`（企业网关）独立管理。纯自定义 OAuth 无法在 Hob 自动刷新，仅保存必要字段并清空 `refresh`，在距到期 5 分钟起即停止可用并从模型目录隐藏；可刷新内置 OAuth 使用时**会尝试刷新**（校验适配器必要字段，如 `openai` 的 `clientId`，缺失时按内置缺字段提示而不误标自定义），Hob 与本机 `pi` 同时使用同一登录时一方刷新令牌可能使另一方失效，失效后需在本机 `pi` 重新登录并重新导入。
  - **串行提交、统一上限与恢复校验**：`put`、`remove`、导入及外部 `apply()` 纳入同一 `mutationChain` 串行队列并受关机闸门约束，引擎顶层 `runtime.refresh` 与底层 `models.refresh` 各自独立串行；`system/engine` 目录强制 `0700`，`auth.json` 与 `secrets.json` 均采用 `0600` 独占随机临时文件 + `fchmod`/`fsync` 先于 `rename` 的原子写，`auth.json` 全路径统一 256 KiB 写前/写后 UTF-8 上限并采用 CAS 版本保护（写前登记受影响项、回滚异常或 CAS 未命中时保留并发轮换令牌并隔离旧绑定、绝不吞异常）。未加密备份默认排除 `system/engine/auth.json`、`system/secrets.json` 及恢复临时文件，全部备份均排除派生 `system/engine/models.json` 与临时残留（加密备份包含设置时可能含凭据，旧快照中令牌可能已失效）；恢复在暂存与应用前均校验排除标志（缺可信加密标记按保守排除）、目录与普通文件类型、权限、最终序列化上限、schema、分区、准入与绑定一致性：违反排除规则、符号链接/非目录、损坏/超限或未知/冲突服务商整批拒绝且保证本机原文件字节不变，通过校验后清洗未准入 OAuth、伪装令牌与无绑定命令型条目（保留已有效绑定的解码前导 `!` 字面量），并收紧 `system/engine` `0700` 与 `auth.json`/`secrets.json` `0600`；仅恢复设置时保留本机凭据但移除已删除或不匹配服务商的旧绑定。
- **Kioku 配置**：读 `HOB_LOCAL_KIOKU_CONFIG_DIR`（默认 `~/.config/kioku`）中的 profile 配置（接口仅列 profile 名、地址与 `keyPresent`，不带明文 Key），导入所选 profile 写入 `HOB_HOME/system/kioku/config.json`，来源文件不动。
- **Lore 连接**：读 `HOB_LOCAL_LORE_HOME/config.json` 的 `base_url` / `api_token`，写进 `HOB_HOME/system/lore/config.json`（和保存 Lore 连接同一条路径），来源文件不动。

## 图像生成

- 设置 → 图像生成二选一：**关闭** / **OpenAI 兼容接口**（服务地址、模型名、默认尺寸）。
- OpenAI 兼容接口的 Key 存 `system/secrets.json`（`imageApiKey`），在库里是密文，接口只报 `keyConfigured`，永不回显。
- 没配就没有图像生成能力：Worker 不注册 `generate_image`，提示词里写「不能做：图像生成」；配了且助手的「能力 → 图像生成」开着才注册。
- 生成：`server/src/image.ts` 的 `generateImage`。无参考图打 `POST {baseUrl}/images/generations`（JSON），有参考图打 `POST {baseUrl}/images/edits`（multipart 的 `image` 字段）。返回 `b64_json` 或 `url` 都支持，统一按 MIME 落成 png/jpg/webp/gif。
- 失败给具体原因：连不上（地址不通）、Key 被拒（401/403 带接口原话）、404 提示检查 /v1 和模型名、超时。
- 对话工具 `generate_image(prompt, size?, refs?)`：满足同一门槛时注册，开始即发出生成中图片条目，图片存在 `HOB_HOME/assistants/<助手id>/files/images`，完成或失败以相同 id 追加状态更新并推送；重启时仍在生成的条目标为中断。成功后图片已在对话显示，返回路径可供改图参考。
- 任务工具 `generate_image(prompt, size?, refs?)`：图片存任务工作目录，返回绝对路径；任务要以 `report` 的 `files` 交回才会显示。
- 图片进对话：任务的 `report.files` 先交给助手，由助手决定是否用 `send_file` 发到对话；前端渲染成内联缩略图（最大宽 320、圆角），点开全屏。`GET /api/files` 按扩展名给 content-type。

### 助手的头像特征（`shared/look.ts`、`server/src/assistant-look.ts`）

设计见 `.scratch/v2/design-avatar-roles.md`。每个助手一份头像特征，换什么头像都不变：**标志物**（一个小物件的中文名，2 到 6 个字）和**代表色**（就是 `sprite` 里的颜色，不另存）。标志物在头像上（`shared/faces.ts`）：预设头像自带一个，自定义头像上写的是画它时用的参考。画头像的代码只从 `lookOf(assistant)` 取：取助手指向的那个头像上的标志物，主助手没有标志物（主助手是整套头像的基准）。

- **谁写的**：`face.emblemBy` 记标志物是模型写的还是用户写的（让模型选的那几条路记 `model`，网页上改的记 `user`）；老数据没有这项，当成用户写的。预设头像自带的不存来源，由 `lookOf` 推。`lookOf` 返回的 `emblemSource` 是 `model` / `user` / `prop`，界面据此注「模型写的」「来自火苗的道具」；模型写的那张在头像详情页的生成卡片上显示、能当场改，点「重新生成」时先重写。
- **不进任何给模型的上下文**：不进系统提示词、主助手看到的助手名单、群里的成员说明、任务说明；`show_assistant` 的返回不带；`create_assistant` / `update_assistant` 没有这项参数。能读到它的只有网页的接口和画头像的代码。测试（`server/test/assistant-look.test.ts`）把写了定义前后的提示词、名单、工具返回逐字对比锁住。
- **让模型选标志物**：标志物缺的时候（自画头像、没有可推的标志物）用全局的对话模型单独调一次（`reasoning: "off"`、45 秒超时，和写画风同样的取法），提示词是票里的原文（`LOOK_PROMPT`，真实评测后用户同意换成只写标志物的这一版）。解析取第一个非空行，去掉「标志物：」这类前缀、加粗符号和首尾的引号、标点（名字后面加括号说明的只取前面的名字）；超过 6 个字截断不算失败，空的算失败并把原因记在助手的 `faceError` 上（设置页显示）。
- **什么时候选**：新建助手以后在后台选一次（`createFromDraft` → `assistantLook.writeInBackground`，标志物能从火苗的道具推出来就不调；不挡建助手；没配对话模型时不写、不报错；选失败不影响助手）；开关是 设置 → 后台功能 → 新建助手时选头像标志物，关着时后台这一次不调模型，设置页上手动点「让模型写」照旧。老助手不批量补，设置页上点「让模型写」；改了职责不自动重选。用户写过的标志物不会被覆盖，点「重新写」才换。主助手没有标志物，也就没有可写的。
- **接口**：`PATCH /api/assistants/:id { look: { emblem? } }` 整份换（设置页编辑，空字符串算清掉，主助手不存标志物；没带 `emblemBy` 就是用户写的）；`POST /api/assistants/:id/look { rewrite? }` 让模型选，返回 `{ assistant, written, error? }`（选失败也是 200，原因在 `error` 里并记在 `look.error`；没配模型 400、正在写 409）。实时事件 `assistant-look { assistantId, writing }` 只说正在写与否，结果在 `assistant` 事件里。
- **设置页**：助手设置的「头像特征」一块（`Panel.tsx` 的 `AssistantLook`）：标志物和代表色两行；代表色只显示，改颜色走上方的头像选择器；从火苗道具推出来的标志物旁注「来自火苗的道具」，模型写的旁注「模型写的」；主助手只显示代表色和「主助手没有标志物」，没有按钮。

### 为缺图的头像生成图（`server/src/avatar-gen.ts`）

设置 → 外观 → 一套形象的详情页里，一个头像在这一套（形象 × 画风）里还没有图时（「生成」），或者已经有图想换一张时（「重画」），可以生成。画的对象是头像：画好的图按头像存，用这个头像的助手一起变。只有一条路——**选角表里定下长什么样，再带着基准图出图**：

1. **选角**（`server/src/avatar-cast-select.ts` 的 `CAST_PROMPT`，票里的原文）：用默认的对话模型调一次（`reasoning` 关掉，90 秒超时），给这个头像单独选一次角——世界描述用这套系列的 `castDesign.world`，后面列出已有角色的中文名让它避开（同一个角色的世界不用避），标志物取头像的 `emblem`（缺了先按 300 的规矩让用它的助手写一个），名字和职责用这个头像的助手的（几个用顿号连起来，没人用时用头像的 `name`），画风用 `castDesign.style`（画风库的中文名，没进库时就是英文那一句）。结果只给这一次出图用；自己设计的系列另外把选角表存在 `design.roles` 里（见下文）。
2. **出图**：提示词由 `server/src/avatar-prompt.ts` 的 `castImagePrompt` 按固定顺序拼（契约句、画风、角色和代表色、动作、照着基准画），参考图是基准图 + 源系列里这个头像对应的图（「沿用当前这套」时）+ 用户参考图，最多 3 张。基准图：自带系列在前端静态目录，插件系列的在插件目录，自己设计的系列在 `avatars/<系列 id>/`。
3. **规整**（`avatar-normalize.ts`）：像素系列移植 `convert.py`——去纯色背景（透明背景先铺成系列要求的那个背景色，`series.background`，没写按品红）、从同一行的一对 2×2 眼睛（深色或浅色）量格子并按格子纯度微调、颜色聚类到系列上限、标眼睛、清眼睛旁的描边残留、眼睛落在描边色眼罩上就把眼罩换成单独的色键、裁到外框；图片系列去纯色背景后按主体外框居中缩进 256×256 的圆存 webp。解码编码用引擎自带的 Photon。
4. **检查**（`avatar-check.ts`）：找到一对眼睛、四个方向都能动（`eyeReach`，比系列校验严：系列只要两个方向）、颜色数、头在圆框里且不贴边、浅色深色底上都看得清、整体过 `validateAvatarSeries`；每项写清通过与否和能直接拿去重画的原因。
5. **重画**：不通过把原因附在提示词后面再出一次，最多 3 次；长什么样是选角表里定的，不换角色。仍不过标为失败，保留最后一次的图和原因。出图这一步本身失败（接口、Key、网络）不重画。

「重画」和失败后的「重试」带 `regenerate: true`：标志物是模型写的（`face.emblemBy === "model"`）就先按写标志物的提示词重写一次，再重新选角（动作里写着标志物，换了就要重选）、出图；用户写的、预设头像自带的、老数据不动，重写失败只记原因、照旧用旧标志物画。第一次「生成」不带 `regenerate`，不重写。选角失败时（模型报错、超时、解析不对）要说实话：自己设计的系列记在 `design.error`，自带 / 插件系列写不回系列定义，就记成这个头像在这套里的一次失败生成（`AvatarGenManager.recordFailure`，原因写在 `run.error`，详情页那一格显示失败状态、「重试」照常可用）。

生成在服务端跑，和页面开没开无关，最多两个同时；每个 run 存 `avatars/<系列 id>/runs/<run id>.json`，每次出图原图改名 `<run id>-<n>.<ext>`，每一步都推 `avatar-gen` 事件；重启后还在跑的标为失败。生成出来的图带 `face`（头像 id），合并进系列（`shared/avatar-series.ts` 的 `getAvatarSeries`，前后端共用）；一个头像在一套里最多一张生成的图，重画就换掉旧的（json 和图片删掉，生成过程的记录留着），生成的图优先于自带的；哪些助手显示它只看助手指向哪个头像。删掉头像时它在各系列里生成的图一起删。
- **能不能生成看两样**：系列是像素或图片（矢量系列没有生成流程，火苗画的就是助手本人、不用画），而且带着给头像画图的输入 `castDesign`（见下文）。没有这份输入的系列（297 那代自己设计、没留下世界描述和画风的老系列，老插件包）不能再生成：已经画好的图照常显示，详情页面板里没有「重画」「生成」，底部没有「生成 n 个」，接口也拒绝并说清原因。
- 接口：`GET /api/avatar-gen`（本机生成的图和 run）、`POST /api/avatar-gen {seriesId, faces}`（给这些头像各选一次角再画；没配图像生成 400）、`POST /api/avatar-gen/:id/retry`、`GET /api/avatars/<系列 id>/<图 id>.webp|png` 和 `/runs/<文件>`（只认安全文件名）。bootstrap 带 `avatars`，页面刷新后能接着看。

### 给头像画图的输入（`AvatarCastDesign`、`server/src/avatar-cast-plan.ts`）

自带、插件装的和自己设计的系列，给头像画图要用的输入都放在系列上的 `castDesign` 一处：**世界描述**（`world`，设计这套时用户说的那句话）、**画风句**（`style`，出图时拼的那一句英文）、**同一个角色的共同外观**（`character`，可选：所有助手都是它时写这一句）、**基准**（`base`，这套里的一个图 id，出图时拿它的图当参考）、**标志物开关**（`emblem`，新头像带不带标志物）、**参考图**（`refs`，用户附的那几张，路径相对 `/api/avatars/…`）。规整用的纯色背景在系列顶层的 `background`（没写按 `#ff00ff`）。

- 自己设计的系列在设计中还没有 `castDesign`：那时画图用 `design` 里的草稿（表单填的世界描述和画风、选角表推出来的共同外观、`design.base`、`design.refs`），`castDesignOf(series)` 把两者抹平。设计页点「启用这一套」时把输入写进 `castDesign`，此后只有这一处。
- 校验在 `validateAvatarSeries` 里：`world`、`style` 非空，`character` 写了就得非空，`base` 要是这套里（或这套的角色表里）的一个角色 id，`emblem` 是布尔值，`refs` 是图片路径数组，`background` 是 `#rrggbb`。
- 启动时迁一次（`server/src/avatar-cast-design-migrate.ts`，幂等，标记文件 `system/avatar-cast-design-migrated.json`，迁之前把 `avatars/` 备份到 `backup-v1-cast-design-<时间>/`）：做完了的自己设计的系列照 `design` 补一份 `castDesign`；沿用自带角色表、只换画风的系列照那张表的设计补，画风用它自己的；背景色从旧的生成模板搬到系列顶层，旧模板删掉。补不了的（没有世界描述、没有画风那一句）不写 `castDesign`，这套系列以后不能再生成。插件里的 `series.json` 是只读的，不改。


### 头像系列登记表（`server/src/avatar-series-registry.ts`）

- 系列有三个来源：自带的（`shared/avatar-series.ts`）、自己设计的（`HOB_HOME/avatars/user-<短随机串>/series.json`）、已安装插件里声明的（`plugin.json` 的 `extensions["com.hob.plugins"].avatarSeries: [{ path }]`，指向插件目录里的 `series.json`；系列 id 是「<插件 id>/<系列 id>」）。插件系列只带数据，Hob 只读、只过 `validateAvatarSeries`，不运行插件里的任何代码；图片系列的角色图以 `/` 开头、相对插件根目录，登记时换成 `/api/plugins/<插件 id>/avatars/<系列 id>/<文件>`（只认安全文件名、不解符号链接）。
- 登记表在 `createRuntime` 里读设置之前建好（设置里指着 user-… 或插件系列时才认得），插件装、更新、卸载和自己设计的系列变了都重读。每套过格式校验，不合格的不进列表，原因随 `GET /api/avatar-gen` 的 `seriesErrors` 给系列列表、随 `PluginView.avatarSeries` 给插件详情。自己设计的系列还在设计中、一个角色都没有时不拦（hob 位要等主角出来才有）。
- 系列 id 里有 `/` 的，磁盘目录名换成 `__`（`avatars/<插件 id>__<系列 id>/`），为插件系列生成的角色存在那里，卸载插件时一起删。
- 当前用的系列不在登记表里了（`settings.json` 里原来那个 id 原样留着，`normalize` 不改它）：退回火苗，原因写进 `avatarGen.notice`，外观页说一句、看过就清（`POST /api/avatar-series/notice`）。`DELETE /api/avatar-series/<user-…>` 删掉整套自己设计的系列。
- 前端的系列列表来自 `registeredAvatarSeries()`（自带 + 登记表），登记表随 bootstrap 和 `avatar-gen` 事件整份换。

### 自己设计一整套系列（`server/src/avatar-design.ts`）

头像设计流程：说一句话 → 选角 → 定基准 → 画其余的。画风、契约、出图提示词都在代码里定死。

- 入口是头像两行下面的「设计一套新的」（`#/settings/appearance/series/new`）。表单：**一句话**（世界描述，必填，最多 2000 字）、参考图（可选，最多 3 张，走现有上传接口放在主助手名下，开始时拷进 `avatars/<系列 id>/ref-<n>.<ext>`）、**画风**（从画风库选一种、自己写一句、或者让模型按描述定，默认扁平插画）、**制作方式**（现在只有「生图」，没配图像生成时说明去哪里配）、**世界的来源**（按这句话新想 / 沿用当前这套的角色）、系列名（不填用一句话的前几个字）。新系列的 id 是 `user-` 加 6 位随机串；像素画风的网格、描边色照像素动物那套定死，`colorSlots` 为空。
- **画风**（`shared/avatar-styles.ts`）：画风库里每种画风带一句固定的英文 `prompt`（票里给的原文），出图时直接拼这一句，不让模型每次现写；用户自己写的当那一句直接用，不再润色；都没选时，选角那一次模型调用顺带写一句英文画风（`design.styleText`）。像素画风（`grid: true`）走像素网格的规整和检查，其余是图片系列。
- **选角**（`server/src/avatar-cast-select.ts`）：用默认的对话模型调一次（`reasoning` 关掉，90 秒超时），提示词是票里的原文（`CAST_PROMPT`：世界描述、参考图那句、画风、一行一个头像 `序号. 名字｜职责｜标志物`、要求、输出行数和四段格式）。**一行一个在用的头像**（有助手指向它的；主助手的 `hob` 是基准）；名字和职责用这个头像的助手的（几个用顿号连起来），没人用时用头像的 `name`；标志物取头像的 `emblem`，没有写「无」；缺标志物的头像先用 300 的 `AssistantLookManager` 让用它的助手写一个再选角。`parseCastAnswer` 按 `|` 分四段，序号要对上，行数、中文名、英文外观都要有，缺了说清哪一行缺什么（原因记在 `design.error`，页面可重试）；超长截断（中文名 6 字、外观和动作 20 个词、画风 40 个词）。结果写进 `design.roles`（每行：脸 id、角色中文名、英文外观、英文动作、带不带标志物）。
- **看选角**：设计页一行一个头像（行上写用它的助手名），外观、动作可以直接改，有标志物的头像一个开关，整套一个都带 / 都不带；「重新想角色」丢掉旧表重选，「开始画」进入定基准。
- **定基准**：先画主助手的头像（`avatarGen.startRoles`，`auto`），走 296 的出图 → 规整 → 检查 → 重画（最多 3 次）。画好不自动进下一步，页面上「用这张定调」把它记成 `design.base`、`series.hob`，然后把其余没画好的头像排队（并发 2）；也可以改主助手那一行的外观和动作后重画。
- **画其余的**：每张都带着基准图画（沿用另一套的图时再加源系列里这个头像对应的图，和用户参考图加起来最多 3 张），失败只重画那一张。画完显示全家福（圆框、实际大小并排），哪张不满意可以单独重画（能改那一行的外观和动作）。「启用这一套」把系列记成 `ready`、把画图要用的输入写进 `castDesign`（世界描述、画风那一句、同一个角色的共同外观、基准、标志物开关、参考图），并设成当前头像（`general.avatarSeries`）；有失败的也能启用。
- **世界的来源：沿用当前这套的图**不调选角模型：选角表照源系列（`design.source`）里每个在用头像现在那张图（外观取选角表 / 生成记录里的 `subject`，动作留空，都不带标志物），只换画风；出图时附上源系列里这个头像那张图当参考。
- 状态都在 `series.json` 的 `design` 段（设计过程自己的状态：`step`：cast / base / drawing，`casting`、`roles`（一行一个脸）、`base`、`style` / `styleText`、`source`、`error`，以及表单填的世界描述和参考图），图仍是旁边的 `gen-*.json`（带 `face`）。启用时画图要用的输入从 `design` 搬进 `castDesign`，此后只有那一处。重启后 `recover()` 把中断的选角标成失败并说清原因。**删掉整套**是 `DELETE /api/avatar-series/<id>`。
- 接口：`POST /api/avatar-series/design`（表单）、`/roles`（存选角表）、`/cast`（重选一次）、`/recast`（丢掉重来）、`/base`（画主助手的头像）、`/base/confirm`（用这张定调）、`/redraw { face, role? }`、`/generate { face }`（给一个头像选角再画，缺图自动补画和详情页的「生成」都走这个）、`/generate-all`、`/finish`，都返回整份头像视图。页面是 `web/src/components/SeriesDesign.tsx`：设计中的系列在头像里标「设计中」，点进去接着做。

### 出图提示词由代码拼（`server/src/avatar-prompt.ts`）

`castImagePrompt` 按票里定的顺序一行一部分：契约句（`IMAGE_CONTRACT`，固定英文）→ `Style: {画风那一句}` → `Character: {外观}. The character's main accent color is {代表色}: use it for the largest colored area that is not the face.` → 带标志物时 `Action: {动作}. Draw the held item oversized, about as big as the character, so it stays clear at a tiny size.` → 不是基准的再加 `The reference image is the lead character of this set. …`。世界是同一个角色的变体（每行外观描述相同，`isSameCharacter`）时，外观那一行换成 `the same character as the reference image, same face and body shape`，代表色那半句改成只落在蝴蝶结、饰边这类小处（`use it only for small accent details such as a bow, ribbon or trim`），不把整身衣服换色；参考图那一句去掉「but draw the character described above」。代表色用 `shared/sprites.ts` 的颜色 id（orange、green 等）。重画时把上一次检查没过的原因附在后面。像素画风把契约句换成像素模板的背景和尺寸要求（32×32 网格、2×2 眼睛、眼睛四周留 3 格、品红底、不要文字边框），其余照拼；规整、检查、尺寸和背景处理不变。

### 角色表（`shared/avatar-cast.ts`）

- 形象是一组角色。角色表（`AvatarCast`）记着一组角色：id、中英文名、职责关键词、默认颜色、一句出图用的英文外观描述（`subject`，不带道具），还记着哪个角色是主助手的。第一张是「动物」（`ANIMALS_CAST`，16 只，Hob 是狮子）；自带的扁平、黏土、像素、手绘动画四套都由它拼出来，系列上写 `cast: "animals"`（校验：`cast` 要是字符串；按角色表来的系列 `hob` 可以是角色表里还没画好的角色）。
- 角色表只是「这套里预先画好了哪些图」：每张图记着自己是哪个头像的（`face`），谁显示哪张只看助手指向哪个头像。
- 取图只有一个函数 `characterForFace(series, faceId)`：在同一套里找 `face === faceId` 的图，生成的优先（合并时排在后面，从后往前找）；火苗里每个头像都有图（就是火苗本体）。没有就是没有：`renderAvatar` 退回火苗（助手自己的颜色），详情页画淡一些的火苗占位。
- 收进自带系列：`scripts/import-builtin-series.mjs <HOB_HOME>/avatars/<系列目录> <新的系列 id> [英文名] [画风 id]`——有角色没画完的不收；像素系列把网格写进 `shared/avatar-<系列 id>-pixel.ts`，插画系列把图拷（png / jpg 转）成 `web/public/avatars/<系列 id>/<角色 id>.webp`，系列定义（带 `castDesign` 和 `background`）加进 `shared/avatar-builtin-extra.ts`（标记处追加），`BUILTIN_AVATAR_SERIES` 带上它；写之前先过格式校验，写完跑 `npm run typecheck`。

### 系列导出成插件、本地安装（`server/src/avatar-series-plugin.ts`、`server/src/zip.ts`）

- 自己设计的系列详情页有「导出成插件」（`GET /api/avatar-series/<id>/export`）：下载一个 Agent Plugins 格式的 zip——`plugin.json`（name 是 `avatar-series-<系列随机串>`、displayName 是系列名、`extensions["com.hob.plugins"].avatarSeries` 指向 `avatars/<系列 id>/series.json`）+ `series.json` + 图片系列的图。导出的图带着 `face`，不带助手 id 和本机路径；`keywords` 用角色名（中文短名）和主体描述里有内容的词；`origin`、`design` 不导出；构思表按一行一个脸原样带走。有图的自定义头像也导出：它的图进 zip，`series.json` 顶层的 `faces` 里放它的定义（`id`、`name`、`emblem`、`flame` 火苗里手上那件），不带 `createdBy`、不带 `emblemBy`；没有 `face` 或认不出头像的图不导（对应不上是哪个头像）。
- 本地安装：插件页的「本地安装插件」（`POST /api/plugins/upload`，multipart 的 `file`）上传 zip，`readZip` 解开（只认 Store / Deflate；越界路径、符号链接、加密、重复文件、校验不对都拒绝；每文件 1 MB、总共 20 MB），plugin.json 在根上或唯一的一级目录里都认，写进临时目录后走 `PluginStore.installLocal`：清单要能读、`name` 是合法插件 id，同 id 已装的要先卸载；来源记成 `local`（界面上叫「本地安装」），不从插件源更新。全程只解压和校验，不运行插件里的任何东西。应用 zip 同样从这个入口识别：根上或唯一一级目录有 app.json 时只暂存并显示清单命令、配置项和同用户权限提醒，用户确认后才复制到助手的 app-code、建 app-data、写入配置、执行 setup 并按 autostart 启动；取消或过期清理暂存，来源记成本地安装，不参与市场更新。
- 插件详情列出它声明的系列（`PluginView.avatarSeries`）：合格的点进系列的详情页，不合格的写清哪里不对。卸载插件时它声明的系列名下生成的角色目录（`avatars/<插件 id>__<系列 id>/`）一起删。zip 读写是自己写的最小实现（标准库 zlib），没有加依赖。
- 包装进来时，`series.json` 里 `faces` 列的自定义头像在本机建成自定义头像（`importPluginFaces`，`server/src/faces.ts`）：本机已经有一模一样的（名字、标志物、`flame` 都相同）就直接用它，不重复建；装过这个包的（头像上记着 `importedFrom: { pluginId, faceId }`）就用原来那个，用户改过名字、标志物也认得；包里那个 id 本机空着就用它，被别的头像占了就现生成一个。图上的 `face` 和构思表里的 `face` 跟着换成本机 id。插件卸载、更新时它建的自定义头像不删（可能还有助手在用），图跟着插件走；头像上的 `importedFrom` 只给这件事用，不进界面、不进给模型的上下文。

### 新助手自动配头像（`server/src/avatar-auto.ts`）

- 设置 → 外观有开关「缺头像时自动生成」（`general.avatarAutoGenerate`，默认开，旧设置文件没有按开）。所有新建入口（`create_assistant` 工具、界面上点草稿卡的「创建」）都走 `createFromDraft`，建好以后 `ensureFacePicture`：当前这一套里已经有这个头像的图就不管；没有就看能不能生成——这套系列得带着 `castDesign`（火苗、矢量、没留下画图输入的老系列都不能）；开关关着、图像生成没配都写清原因，工具返回里加一句事实（有图不出这句）；能画就排一次生成（`auto`，图按头像存，过程在详情页可见）。把助手换到一个缺图的头像时（PATCH sprite、`set_avatar`）也走同一处。生成走 `avatarDesign.generateForFace`：给这个头像单独调一次选角（提示词同选角，只有一行，世界描述后面列出已有角色的中文名让它避开），再带着基准画一张；插件装的系列（导出的包）也能这样生成，选角结果只给这一次出图用、不写插件的定义。

## 填写登录

Hob 首次启动会安装自带的「密码库」（来源 `BUILTIN_SOURCE`），默认对所有助手开启，不需要账号。自带密码库的数据住在数据库 `system/passwords.json`（`server/src/passwords.ts`，在 `storage-map.ts` 里登记为密文，由主密钥 AES-256-GCM 加密，随数据库同步到 PostgreSQL、随 `hob db export` / `import` 导出导入；不加密备份默认排除它，加密备份含它并在恢复时校验还原），条目带 `createdAt`、`updatedAt`、`deletedAt`（删除先进最近删除，满 30 天读写时顺手清掉）和 `history`（换下来的旧密码，最多留 10 个）；备注、两步验证密钥和通行密钥（`fido2Credentials`）都一起加密存着。自带密码库的 MCP 层（`server/src/vault-mcp.ts`）通过 `PipeTransport` + `StdioServerTransport` 在 Hob 进程内直连，不启子进程、不占用户沙箱、不闲置休眠；只有来源是 `BUILTIN_SOURCE` 的 `vault` 进进程，别处装来的同名插件仍走子进程或沙箱。旧版留在 `HOB_HOME/plugin-data/vault/` 的 `vault.json` + `vault.key` 在首次用到时自动安全读取（拒绝符号链接与超限大文件）、解开写入数据库并逐条核对 id，核对一致后把旧文件备份到 `system/backup-vault-<时间>/`（沙箱不可见，30 天后按迁移备份清理）再经沙箱接口移走原文件；解不开则保持原样报错，不当成空库覆盖。`system/seeded.json` 记下只安装一次，用户停用或卸载后不会自动补回。Bitwarden 等外部插件可以同时启用，Hob 按同一凭据协议分别查找；未显式指定保存目标时，`selectEntryProviders` 优先按 `general.passwordsSaveTo`，不可用或未设则回退自带密码库。网页「密码」页走 `/api/passwords*`（列表、保存、读密、算验证码、软删/彻底删、恢复、批量导入、服务端跨插件搬库、Bitwarden CSV 导出；回密码、验证码和导出的接口带 `Cache-Control: no-store`），旧的 `/api/plugins/vault/logins*` 仍保持可用（删除同样进入最近删除）。密码库的 `save_login` 卡片有「备注」（多行，选填，助手可以预填这个账号用来做什么），`list_logins` 只把登录概况交给助手、不出卡片，也不返回备注，`credentials_secret` 返回 `notes`。

所有声明 `list` 角色的凭据提供者都会在插件详情页显示登录列表。列表只通过 app-only 的 `list` 角色读取概况；密码显示、复制、编辑、删除和 CSV 导入分别调用 `secret`、`save`、`delete`，密码只在这一次请求和界面内存中经过，不写入 Hob 文件、事件、日志或会话。详情页支持 Bitwarden、Chrome 和 1Password 的 CSV 表头（备注列认 `notes`、`Notes`、`note`），文件只在浏览器内存里解析，重复的名称、用户名和网址会跳过。编辑登录时备注从 `secret` 取，和密码一样只在这一次请求和界面内存里经过。

密码管理插件可以在 MCP 工具的 `_meta["hob/credentials"]` 上声明 `list`、`secret`、`generate`、`save` 四个角色（字符串，或带通行密钥声明的对象 `{ role, passkeys: true }`，见下文）；这些工具同时带 `_meta.ui.visibility: ["app"]`，不进入助手和任务的模型工具列表。Hob 按角色调用它们，`list` 只拿登录概况（含 `hasTotp`：这条登录存没存两步验证密钥；`hasPasskey` / `rpIds`：存没存通行密钥、属于哪些网站，没有私钥），`secret` 只在一次填写操作中拿账号、密码、备注、可选的两步验证密钥（`totp`）和可选的通行密钥列表（`passkeys`，见下文「通行密钥」），`delete` 是只给界面用的 app-only 角色；模型只看到插件提供的 `list_logins` 和 `save_login`。凭据协议里 `save` 接受可选的 `notes`（不传就保留原来的），`secret` 可以返回 `notes`，`list` **不返回备注**：用户常把恢复码、密保答案写在备注里，模型和列表都看不到。`list` 返回的每条登录的 `uris` 既可以是纯字符串（兼容老插件和自带密码库），也可以是 `{ uri, match }`，其中 `match` 沿用 Bitwarden 取值：`0` 基础域名、`1` 主机（主机名加端口）、`2` 开始于、`3` 精确、`4` 正则、`5` 从不；不带 `match` 或为 `null` 时按基础域名（`0`）判断。默认匹配方式由凭据服务商插件自己决定并在返回每条网址时填进 `match`（例如 Bitwarden 插件在自身配置里提供「默认匹配方式」）。

每个凭据插件（声明了 `hob/credentials` 角色的插件，含自带密码库）的详情页有一个开关「代填两步验证码」，默认关：存在 `plugins.json` 里这个插件自己的记录上（`fillTotp`，和运行方式 `runMode` 一样的存法，只在打开时写），接口是 `PATCH /api/plugins/:id { fillTotp }`，界面只对凭据插件显示。打开以后 Hob 才会用密码管理器里存的两步验证密钥算出验证码填进页面、在网站上开启两步验证时把密钥存进密码管理器（见下文「两步验证码」）；密码和第二个验证因素都由 Hob 拿着是用户自己的取舍，所以默认关。

声明了能存取通行密钥的凭据插件详情页另有一个开关「使用通行密钥」，同样默认关、同样存在插件自己的记录上（`usePasskeys`，接口 `PATCH /api/plugins/:id { usePasskeys }`）。能力声明写在凭据工具的 `_meta["hob/credentials"]` 上：角色是字符串（`"list"`），带通行密钥的插件写成对象 `{ "role": "secret", "passkeys": true }`；`list`、`secret`、`save` 三个角色都写了 `passkeys: true` 的插件，`PluginView.supportsPasskeys` 才为真、界面才显示这个开关（`generate`、`delete` 不涉及）。打开以后 Hob 才会在用户批准时用存着的通行密钥代为登录、给网站注册新的通行密钥并把它存进密码管理器（见下文「通行密钥」）；这样登录的钥匙也由 Hob 拿着，所以默认关。

通行密钥在凭据协议里的形状（契约 `PasskeyCredential`，字段名对齐 Bitwarden 登录条目的 `fido2Credentials`，外部插件可以直接映射）：`credentialId`、`rpId`（这把钥匙属于哪个网站）、`userHandle`（base64，可空）、`keyValue`（PKCS#8 的 ECDSA P-256 私钥，base64）、`counter`（签名计数，每次验证加一）、`discoverable`（是不是可发现 / 驻留密钥）、`userName`（注册时网站记的用户名，可选）。`save` 接受可选的 `passkeys` 数组并按 `credentialId` 合并：同一把钥匙用给出的字段更新（出示以后 Hob 只改 `counter`），新的加到这条登录上，没提到的保留；不给就保留原来的。通行密钥的私钥和密码一样只在 Hob 出示、注册的那一次调用的内存里经过：界面用的读密码接口（`POST /api/plugins/:id/logins/secret`）把它去掉，保存登录的卡片也不让用户填。

网址匹配逻辑统一收口在 `server/src/uri-match.ts`，供候选查找、页面核对、填写前复查和 `fill_new_password` 共用：

- **基础域名（`0`）**：页面主机名必须等于保存网址的主机名，或是它的子域名（反向父域名和仿冒域名不通过）。Hob 不引入公共后缀库，和 Bitwarden 的基础域名规则略有差异。
- **主机（`1`）**：主机名和端口都必须一致；未写端口时按协议默认端口算（`http` 为 `80`、`https` 为 `443` 等）。
- **开始于（`2`）**：页面完整网址以保存的网址开头。
- **精确（`3`）**：页面完整网址与保存的网址完全相同。
- **正则（`4`）**：把保存的网址作为正则表达式去匹配页面完整网址；正则语法无效时仅视为该条不匹配，不报错也不中断登录。
- **从不（`5`）**：该条网址不参与匹配。

单聊、群和后台任务共用 `login`。site 与 reason 指明网站与用途，account 可指定账号。启用凭据功能时，action 缺省 inspect，返回脱敏的来源、窗口、frame、表单、字段、提交按钮与 FedCM 状态。每次只做一个动作，不额外调用模型。

1. 当前助手看页面，选择 password（含仅用户名）、totp（验证器）、password_totp（同页）、passkey 或 self。多表单用 form，多提交按钮用 submitter。无标记的唯一账号或码框可用 usernameField 或 codeField 引用。密码只进 type=password。login-flow.ts 在取密、填写和提交前复查文档和节点，限定同源 POST，按批准范围调用 requestSubmit。submit=false 只填。收到提交事件后报告 HTTP 状态，助手再核对身份提供方、原站和账号。
2. 助手能读取收件邮箱就自己取邮件码。第三方授权说明网站与权限，FedCM 用 desktop_browser_ui，普通网页用 ask_user 出卡请用户批准后代点。手机收码、扫码、确认或没有安全可行的下一步才交本人。
3. 只查询当前助手获准访问的提供者，各自设超时。账号与实际网址按上述匹配规则过滤，再检查密码、动态口令及通行密钥是否可用。相同用户名仍保留来源和条目 ID。指定来源不可用时说明原因，查询不完整时不能推断为没有账号。只有能确认缺少记录且能够保存时才出录入卡。网址不匹配时不取密码。
4. 用户选择的条目、批准的方法与是否允许提交共同限定本次操作。`system/login-auto.json` 按提供者、条目、网址作用域、用户名和时间保存长期授权。旧记录只允许填密码。观察到提交后，同会话同屏同源的下一步按条目与新文档绑定短期授权，保留 10 分钟。独立登录屏跳过长期授权。插件详情页可改回每次询问。

三种卡都用提问卡外壳和同一套样式（`web/src/components/Items.tsx` 的 `FillLoginCard` / `LoginEntryCard` / `LoginCard`）：

- 批准卡显示实际网站、登录用途、屏幕和账号来源。选择账号后，卡片列出会自动提交的内容。Hob 再次确认表单所在页面、文档、frame 与账号上下文，只按所选条目与已批准的登录方式操作；当跨源原站仅因内嵌同域 IdP iframe 且以真实 `openerId` / `openerFrameId` 打开顶层 IdP 弹窗时，不将其误判为无关同域标签，同时把原站与入口 frame 的文档摘要纳入绑定校验（父窗口本身同域、无 opener、`noopener`、原站关闭/导航、入口 frame 变化或出现多余同域标签时仍严格拦截）。只有本次允许、拒绝、自己登录等选项的独立屏不会接受永久允许。
- 录入卡（`login.entry`）可以填写用户名、密码和可选的备注。有多个能保存的库时用户可选择存到哪里。密码只经本次请求交给选定提供者和受信任的填写流程。保存失败时留在卡上重试。已存但未完成登录时，说明保存结果和停在哪一步。审批记录不保存密码或备注。
- 点「我自己登录」会在原卡上切换到交接状态，不另发卡。点「在浏览器打开」进入指定桌面。关闭窗口继续保留待答状态，点「完成」交还桌面。原站确认账号和目标内容后才能继续依赖登录身份的业务操作。填好、已提交、浏览器签名、用户交还分别记录，不能单凭其中任一信号判定成功。

自己登录卡挂着的时候（直接出的，或用户在批准卡、录入卡上点了「我自己登录」），如果助手有带 `save` 角色的凭据提供者，Hob 用自己的 CDP 会话盯着这个助手的浏览器（`server/src/login-capture.ts`）：`Target.setAutoAttach`（含 `flatten`，标签页那一层再挂一次才能拿到进程外的 iframe）挂上所有 frame，在每个 frame 的隔离世界（`Page.addScriptToEvaluateOnNewDocument` 带 `worldName`；当前已经加载的文档用 `Page.createIsolatedWorld` 再跑一遍）里装一段只读脚本，`Runtime.addBinding` 也只加在这个隔离世界里；页面自己的脚本和助手的 `playwright-cli eval`（主世界）都碰不到这个绑定。脚本在表单提交、在密码框里按回车、点提交按钮（`type=submit` 或文字像登录的按钮）时，把这个 frame 里可见密码框和用户名框的值交给绑定；两步登录先提交只有用户名的那一页时按主机名记住，密码那一页没有用户名框也能配对。Hob 只把最近一次的 {frame 网址、用户名、密码} 存在进程内存里，按审批 id 放，10 分钟过期；不写审批、事件、日志、会话、`HOB_HOME`。抓到的密码也进 `rememberFilledSecret` 那份清单，助手浏览器命令的输出照样抹成「••••」。卡结束（用户点「完成」、卡收起、过期）就断开这个 CDP 会话、丢掉内存里的密码。

抓到以后这张自己登录卡当场多出一块（`login.capture = { host, username, providers, existing? }`，不带密码）：「检测到你在 {主机名} 登录了 {用户名}」，用户名可改、备注选填，有两个以上能存的提供者时多一行「存到」；密码管理器里已经有这个主机、这个用户名的条目时按钮是「更新密码」（存回同一条，保留原来的备注；提交的密码和存着的一样时不出这一块），没有就是「存进 {提供者}」，旁边是「不用」。用户点保存（`POST /api/approvals/:id/capture`）：服务端用内存里的密码调提供者的 `save`（`name` 用助手写的网站名，`uris: ["https://{主机名}"]`，`notes` 是用户写的备注，没写就不传），结果写在这一块上（已存进、已更新或失败原因，失败可以重试），不回模型、不结束这张卡；用户照常点「完成」回助手。没抓到（扫码、验证码、第三方登录）就没有这一块。密码不进审批记录：这一块只有主机名、用户名、提供者和结果。

回给模型的文字都在 `login.ts` 的 `loginCard` / `prepareLogin` 里：出卡的三种情况都结束这一轮（`terminate`），用户在卡上作答后作为 `[hob-event]` 回到助手（任务里回到任务）。

**两步验证码**（`server/src/totp.ts`）：`secret` 返回的 `totp` 是密钥（纯 base32，可带空格或短横线）或 `otpauth://totp/...` 地址（`digits`、`period`、`algorithm` 照地址里写的，缺省 6 位、30 秒、SHA1），当前验证码由 Hob 用 node 的 `crypto` 按 RFC 6238 算；按老文档写成 6–8 位纯数字的直接当作当前验证码用。离 30 秒周期结束不到 3 秒时等下一个周期再算再填。已识别的验证器动态口令可以和密码同页，也可以在下一步。只有所选条目具备密钥、插件开启代填并获准使用该方式时才代填。短信、邮件和来源不明的验证码不能用这个密钥代替。验证码和密钥不经过模型。`rememberFilledSecret` 用于过滤命令输出和快照。

**开启两步验证时存密钥**（`server/src/totp-setup.ts`，工具 `save_2fa_secret(site?, account?)`，单聊、群和任务里都有，只在有带 `save` 角色且开了「代填两步验证码」的凭据插件时提供）：用户让助手在网站上开两步验证时，助手打开设置页后调用它，Hob 自己从当前页面读出网站显示的密钥（各 frame 里找 `otpauth://` 链接、输入框的值、文字里像 base32 的那串；文字候选要带数字 2–7，免得把大写的长单词当密钥；链接最可信，周围文字像在讲密钥的排前面），存进这个网站匹配的那条登录的 `totp`（走凭据协议的 `save`，`name`、`uris`、`username`、`password`、`folder`、`notes` 先用 `secret` 和 `list` 取回来原样带回去；缺省参数的 `otpauth://` 地址只存 base32 密钥本身），再把算出的当前验证码填进页面上的验证码框（同上）。几条登录对不上时 `account` 写明是哪一条；没开开关、没有这个网站的登录、页面上只有二维码（解二维码不加依赖做不了）都回一句原因和下一步。密钥不进模型上下文：工具返回和报错里不带，页面上显示它的几种原样都登记进 `rememberFilledSecret`，助手后面的 `playwright-cli` 快照里抹掉；读之前拍的那张快照里那串字模型已经看到了，这一点挡不住，工具说明里写明让助手用这个动作而不是自己读出来抄。详细用法在自带技能「Hob 使用手册」的「云桌面与填写登录」一篇。

**通行密钥**（`server/src/passkey.ts`）：网站把两步验证换成通行密钥 / 安全密钥（WebAuthn）时，云桌面里 Chrome 弹的是原生窗口，助手看不到、点不到，Linux 容器里也没有指纹、人脸这类平台认证器。所以通行密钥由 Hob 用 Chrome 调试协议的 WebAuthn 虚拟认证器出示：批准以后 Hob 用自己的 CDP 连接给这个助手的浏览器当前页面挂上认证器（ctap2、internal、驻留密钥、用户验证已通过、自动模拟用户在场），只装 rpId 等于页面主机名或是它上级域名的钥匙（和网址匹配的基础域名规则一样），网站的 `navigator.credentials.get()` 由它回应。挂载前 Hob 会把凭据插件返回的 Bitwarden 原生 UUID、`b64.` 前缀、无填充 base64url 或 PEM 编码的 `credentialId` / `keyValue` / `userHandle` 统一规范为 Chrome CDP 要求的标准 RFC 4648 base64（并校验 P-256 PKCS#8 私钥、≤64 字节 `userHandle`、uint32 `signCount` 以及按原始字节去重）；收到 `credentialAsserted` 回写计数时先重查列表与私钥，基于原挂载凭据与实际出示凭据双重核对（条目唯一、网址未换站、账号未变、RP/私钥/userHandle/discoverable 一致、精确 ID 无冲突且归属唯一），校验通过才保留原条目编码与实时元数据仅更新计数，否则安全跳过写回并报告计数未存回，不影响网站结果的独立判断。虚拟认证器的生命周期（Chrome 158 实测）：它跟着挂在页面上的 CDP 会话走，会话一断就没了，新会话是空的，`WebAuthn.disable` 也会清掉；只要会话不断，页面在同一标签页里怎么跳（同源刷新、同站跨源、跨站往返换了渲染进程）它都在；它只回应这个标签页。Hob 平时连页面用的 `withCurrentPage` 一返回就断，所以出示走 `openCurrentPage`：连上以后一直握到网站回应或者超时（默认 2 分钟，`HOB_PASSKEY_WAIT_MS` 可改），收到 `credentialAsserted` 就把新的计数通过凭据协议的 `save` 存回密码管理器、摘掉认证器；等到超时也摘掉，并如实告诉模型；连接断了（用户接管云桌面时转发入口会断开它、云桌面重启、标签页关了）认证器跟着没了，也告诉模型。断开连接本身就是摘掉的第二道保险。其余时间不挂，用户接管时 Chrome 照常弹原生窗口，手机或硬件密钥还需要浏览器支持相应的设备通道。私钥只在 `secret`、挂认证器和 `save` 这几次调用的内存里经过，不进审批、事件、日志、会话和模型上下文。

`decideLogin` 按 `action=passkey` 准备通行密钥。按批准的条目及 rpId 选钥匙，站内用户名可不同。浏览器没提供请求 ID 时只报告签名或超时。先核对站点、条目和使用权限，在网站发起验证前准备认证器。已在等待设备的请求可能无法接续。`credentialAsserted` 只说明浏览器完成了签名，计数写回和网站接受登录分别确认。超时、连接断开和网站拒绝应保留各自的结果。注册新钥匙需要单独批准。

**给网站添加通行密钥**（工具 `add_passkey(site?, account?)`，单聊、群和任务里都有，只要云桌面开着、助手有一个声明了能存取通行密钥的凭据插件就提供，开关开不开都提供）：用户让助手在网站上添加通行密钥 / 安全密钥时，助手打开网站的添加页面后调用。插件没开「使用通行密钥」、密码管理器里没有这个网站的登录（或保存的网址和当前页面对不上）都直接回一句原因和下一步（开关在「插件 → 名称」里；没存账号先用 `login` 登一次），不编造。都齐了出批准卡（标题「在 {主机名} 添加通行密钥」，`fillLogin.passkey.register`；只有「不允许」「允许」两个按钮，不给「以后都允许」，也没有「我自己登录」）。用户允许后 Hob 挂上空的认证器，告诉模型去点页面上的添加按钮、名字填「Hob」；收到 `credentialAdded` 就用事件里带的私钥按凭据协议的 `save` 存进这条登录（新加一把，其余字段不变），摘掉认证器，并告诉模型存好了；等到超时也摘掉，并告诉模型网站可能要先验证身份（密码或已有的通行密钥，那一步先用 `login`）。网站创建的私钥只在事件、内存和 `save` 这一次调用里经过。

填进页面以后密码就在网页里了，助手自己的浏览器命令会把它带出来：`snapshot` 的无障碍快照里有密码框的值，`eval` 读输入框也能读到。所以 Hob 填过的密码同时记在这个进程的内存里（`rememberFilledSecret`，按助手的屏幕分，最多 20 个）；启动器（`browser` 工具和 Hob 这边的 `playwright-cli` 用的是同一份）把每条命令的输出和它写进 `.playwright-cli/` 的快照文件先 POST 回这个会话的浏览器转发入口（`BrowserRelay`，令牌只在命令的环境里），由 Hob 抹掉这些密码再还给命令行，模型和会话文件里看到的都是「••••」。转发入口不在了（会话已结束）就照原样输出。Hob 自己报错时也用同一份清单脱敏。这是正常流程里的保护；助手真要存心去翻页面（截图、读内存、用别的工具）挡不住，和票 254 的边界一致。

`fill_new_password` 只在同时有 `list`、`secret`、`generate` 和 `save` 四种角色时提供。它调用 `pageInfo(..., { purpose: "new-password" })` 优先定位含可见可编辑密码框的注册/改密表单（主文档优先于同源/子域 iframe，不再像 `login` 那样把 `autocomplete="new-password"` 或多密码框标为 `unsafe`，且允许用户名框位于其他 frame），再判断凭据列表里同一主机名、同一用户名是否已有条目：有则更新原条目（修改密码），没有则新建（注册）。用户批准后按给出的长度和字符种类调用 `generate`，先用 `save` 写入密码管理器，再重新核对页面，通过 CDP 填 `autocomplete="new-password"` 的全部输入框；没有这类标记时注册页填全部可见密码框，修改密码页有三个密码框时保留第一个旧密码框（填原来的密码）并填其余新密码框，只有两个框就都填新密码。用户名框为空时一并填入。批准卡只保存生成规则、网站、用户名、条目和文件夹等元数据；生成的密码不进审批、会话、事件、日志或 `HOB_HOME`。注册后 30 分钟内同一网站同一用户名再次调用（网站不接受密码后的重试）仍是注册，批准卡照样出，但更新刚存的那一条，不多存；列表里那条不是这次流程存的才算修改密码。失败若已保存会明确告诉助手已存进哪一条。

端到端测试（`server/test/fill-login-e2e.test.ts`）不需要真的云桌面：云桌面的地址和令牌本来就来自部署环境变量 `HOB_DESKTOP_URL` / `HOB_DESKTOP_TOKEN`（见 `DesktopService`），测试把它们指向 `server/test/fixtures/fake-desktopd.mjs`——一个只实现 desktopd 的 `/api/health`、`/api/events`、`/api/screens/:id/browser/start` 和 `/cdp/:id` WebSocket 转发的小服务，`/cdp/:id` 原样转给本机 Chrome 的 `--remote-debugging-port`。假网站在 `fake-sites.mjs`（一步登录、两步登录、注册、改密码、仿冒页、几个没存账号的站、只有第三方登录按钮的页、登录后出验证码的页和账号、密码、验证码同一页的登录、开启两步验证的页（文字密钥、otpauth:// 链接和确认框；`?qr=1` 时只有二维码）、登录框在另一个主机的跨域 iframe 里的门户页、表单用 XHR 提交不跳页的日志站；银行站按 `BANK_TOTP` 自己算码核对；钥匙站只用通行密钥登录，登录页就一个按钮，另有第一次登录用的密码页和添加通行密钥的页，服务端用 node 的 `crypto` 验 ES256 签名、核计数，`attestationObject` 用自写的最小 CBOR 读法解），Chrome 用 `--host-resolver-rules` 把这几个主机名指到它，通行密钥要安全上下文，所以 Chrome 加 `--unsafely-treat-insecure-origin-as-secure=http://passkey.example.org`；假密码管理插件在 `credentials-fixture.mjs`（密码库是一个 JSON 文件，`list` 带 `hasTotp`，`secret` 和 `save` 带 `totp`，`HOB_FAKE_FAIL_FILE` 指向的文件内容决定哪一步报错，跑着的时候能切换）。自己登录的抓取在真 Chrome 里用 CDP（主世界）模拟用户输入和提交，断言卡上出现那一块、存进假密码管理器的密码对、审批和事件里没有密码、助手命令输出里是「••••」。本机找不到 Chrome（也没设 `HOB_TEST_CHROME`）时整组跳过。


## 云桌面

助手操作提示由 Hob 管，不改 desktopd，也不在容器画面里画东西。真实屏幕与演示模式都由 `DesktopAgentGlow.tsx` 叠加原有黑色箭头、淡蓝光晕与点击波纹。浏览器命令先同步原样转发，`desktop-browser-activity.ts` 随后异步只读查询窗口位置、内容区偏移、屏幕尺寸和焦点，经 desktopd 现有 `move` 把系统鼠标停到 `(宽-1, 高-1)`；同一屏幕的连接共享停靠状态，后续浏览器操作不再移动它，避免触发鼠标离开、关掉悬停菜单。原生桌面工具进入本轮操作时同样先停靠，没有 CDP 几何则从 desktopd 的 `/api/health.display` 取得真实尺寸；退出期间才返回的尺寸查询不会再移动鼠标。`desktop_action` 原生输入使停靠状态失效，下一次浏览器命令发出后异步再停一次；接管期间仅跳过表演和停靠，观察器仍原样发送收到的命令。停靠与几何查询各有 2 秒超时，观察器不等待停靠完成才发动作事件；观察失败不关闭转发连接、不阻塞或丢弃浏览器命令，也不在每个动作上重试停靠，最多多一个系统鼠标。

`desktop-agent-glow.ts` 按屏幕与来源维护活动状态，经 `desktop-agent-activity` 推送，`GET /api/desktop/screens.agentActivity` 提供刷新与重连快照。契约含 `navigate/reload/back/forward/type/read`、落点、屏幕尺寸与 `content` 内容区矩形。浏览器转发不排队、不等待表演；缺几何时只延后观看事件。上游消息先检查至多 256 字节的 CDP 头部，不属于内部查询、焦点完成或历史查询的响应直接透传，非导航事件也直接跳过；截图、快照和 screencast 大帧不为光标观察完整解码或 JSON 解析。导航、刷新及前后退按 Chrome 顶栏固定偏移估算屏幕坐标，历史方向使用导航前已观察到的 `Page.getNavigationHistory` 响应；没有此前快照时用通用导航表演，不拿导航后的索引猜方向。脚本跳转观察 `Page.frameRequestedNavigation` 的 `scriptInitiated`。点击、悬停、拖动、滚动沿用真实落点；键盘和脚本填写完成后合并只读焦点查询。输入、导航、有 userGesture 的页面执行及桌面动作/窗口工具算操作；`Page.captureScreenshot`、`DOM.getDocument`、`DOMSnapshot.captureSnapshot`、`Accessibility.getFullAXTree` 本身不启动或刷新活动计时，读类协议流量与订阅、保活、流式读帧确认直接透传。读页面时没有表演，箭头停在上一个落点；不用只读方法名推断 CLI 命令是否正在执行。对话 `agent_settled`、任务释放、转发连接关闭清理对应来源；60 秒无动作兜底退出。

网页移动过渡为 180ms 加减速；打开网址飞到地址栏、点一下并表演约 0.5 秒打字，刷新和前后退点相应按钮，输入和滚动各有轻微动作。两次操作之间和 `read` 事件不做表演，箭头停在上一个真实落点（空档里来回扫读的表演看起来像乱动，已去掉）。动作队列只有一个待播槽，积压时替换为最新动作。表演全在网页上，不发系统鼠标输入，也不改被看的页面。结束后箭头和光晕淡出。边缘光独立于活动状态：没接管就一直低强度呼吸，接管隐藏；减少动态效果时常亮、真实落点直接切换。演示网页与光标共用 20 秒时间轴，覆盖导航、阅读、点击输入框、输入、滚动、刷新、按钮点击、前后退及结束。

可选的 desktopd v2 是独立容器，通过地址和 Bearer 令牌连接。每个助手按 `desktopProfile(assistantId)` 使用独立屏幕、窗口和 Chromium profile。屏幕按需启动，空闲回收后保留浏览器数据；有观看者、CDP 连接或 `link` 连接时不回收。助手和任务用 `browser` 工具（`server/src/browser-tool.ts`）操作所属屏幕的浏览器：命令语法是 `playwright-cli` 的，工具把它拆成参数，不经过 shell，在 Hob 这边起引擎 `bin` 里的启动器，并带上会话独立的转发地址和短期凭据。Hob 这边的 bash 也带着同一份环境，存过的技能和脚本里的 `playwright-cli` 照旧能用；在用户电脑上执行的命令没有这份环境，那边的 `playwright-cli` 是那台电脑自己的，结果后面会补一句说明。`DesktopToolSession` 跟着 Hob 会话走：对话的随 Router 会话打开时建、释放时关（空闲 30 分钟、设置或插件工具变了、归档、重启），任务的随任务会话，Hob 自己连页面（填写登录、新密码、两步验证码）每次另建一个用完就关。每个会话有独立的 CLI 缓存，即使命令显式指定相同的 `-s` 名称也不会串；会话结束时关闭其 CLI 守护进程，云桌面里的浏览器和标签页不动。新一轮的会话换了会话名，第一条浏览器命令找不到守护进程时，启动器先 `attach` 到这块屏幕的浏览器（接上当前的标签页，不新开也不导航，和 `open` 走同一个转发入口，占用、接管、密码抹除的规矩不变），再执行原来的命令，并在 stderr 说一句；`open`、`attach`、`close`、`list` 这些自己处理没开的情况，不接。休眠的屏幕由转发入口自动唤醒；接不上（云桌面连不上、别的任务在用）就说原因，原来的命令不跑。转发入口只监听 127.0.0.1，云桌面令牌留在 Hob 内；用户接管时拒绝新连接并断开已有连接，同一屏幕同时只给一个任务使用，助手遇到任务占用时提示任务名。任务结束或助手会话释放时断开。Hob 自己连当前页面（填写登录、新密码）时，「当前显示的标签页」按 `document.hasFocus()` 的那个、再按 `visibilityState` 是 `visible` 的那个、最后才是列表里的最后一个来取（`currentPage`）：Playwright 列出页面的顺序和 Chrome `Target.getTargets` 的顺序都不可靠，标签页一多就不能拿位置当当前页面。headless Chrome 里所有标签页都报 `visible`、`hasFocus` 也不稳定，所以端到端测试的浏览器里始终只留一个标签页。

登录态是跨屏幕共享的。desktopd 在 `/data/shared-login/cookies.json` 保存公共 cookie 快照，在 `/data/shared-login/state.json` 记每个 profile 是否完成首次迁移；每个 profile 启动时通过 CDP 合并旧 profile 的 cookie 并导入公共快照（空库时跳过多余的 `Storage.setCookies` 与重读）。每个带调试口的共享浏览器默认每 5 秒（可通过 `DESKTOP_COOKIE_SYNC_MS` 调整，正整数且不小于 50ms）检查 cookie 变化，仅把新增、变更和退出登录的普通 cookie 合进公共快照，再推给其他开着的共享浏览器；按小写 cookie 名与前缀排除反爬 / WAF / 单次挑战实例绑定 cookie（如 `cf_clearance`、`__cf_bm`、`__cfruid`、`_cfuvid`、`__cfwaitingroom`、`__cflb`、`_abck`、`bm_sz`、`bm_sv`、`bm_mi`、`ak_bmsc`、`_px*`、`pxcts`、`datadome`、`aws-waf-token`、`reese84` 及 `cf_chl_`、`__cf_chl_`、`incap_ses_`、`visid_incap_`、`nlbi_` 前缀），绝不写入共享快照、绝不跨屏推送或触发刷新，旧快照残留读取即忽略并在下次写入清除，同时保留浏览器自身本地 cookie 完好。当屏幕处于人工观看/接管（`viewers > 0`）或自动化 CDP 连接（`cdpClients > 0`）期间，后台彻底暂停对该屏的 CDP 轮询、推入与自动刷新（右栏 `preview=1` 只读预览不阻塞空闲同步）；这时新开共享屏会先从正在用的屏取一次登录态；错过的跨屏变更/删除按键合并为最终态存入延迟队列，待恢复空闲（或显式同步）时先导出本屏本地变更再应用延迟项，不覆盖本屏忙碌期间刚刚本地修改或删除的同名 cookie。推送后刷新同一网站的页面，同一浏览器同一网站 60 秒最多刷新 3 次，屏幕活跃时延后到空闲再刷。localStorage、IndexedDB 和已保存密码不复制；依赖这些状态的网站由用户在桌面上完成登录。多个助手仍可同时操作各自屏幕，同一网站是否因新登录使旧会话失效由网站决定。

接管状态按屏幕隔离。Hob 监听 desktopd 的 `/api/events`，断线时清空快照并退避重连，屏幕变化经 Hob 实时事件推送；服务端在 `DesktopToolSession` 占用或释放屏幕时按 `Place` 追踪屏幕使用者 `DesktopScreenUser { assistantId, jobId?, place }`（`desktopScreenUsers`），还挂着的登录卡也算它所在会话的使用者（助手在等用户到这块屏幕上登录），登录卡出现或答完时重新推送，随 `GET /api/desktop/screens`（返回 `screens`、`profiles`、`users`、`connected`；`connected` 是 Hob 当刻有没有连着 desktopd，没连上时分不清「屏幕都休眠」和「连不上」）及 `desktop-screens` 实时事件推送；`POST /api/desktop/screens/:id/start` 只允许已存在助手的屏幕。VNC 经登录保护的 `/api/desktop/vnc?screen=…&client=…` 代理，上游握手设 5 秒总时限（含慢速滴流响应）并在浏览器侧断连/异常时清理上游，避免浏览器同源 WebSocket 握手排队堵住实时连接；只看时过滤键鼠输入。带 `preview=1` 的是右栏预览，Hob 把标记转给 desktopd：照常推画面，但不算观看者、不刷新最近活动时间，屏幕到点照样回收并断开预览；全屏、接管、在侧栏展开用不带标记的连接，算在看。Hob 每次请求把设置里的 IANA 时区通过请求头传给 desktopd，之后新起的屏幕和浏览器用这个时区，语言照 `DESKTOP_LANG`。

右栏由 `panelDesk`（`web/src/panel-stack.ts`）按当前会话（`Place`）决定云桌面呈现状态（`active` / `elsewhere` / `idle` / `asleep` / `off`）与自动展开列表（`activeWatch`）：屏幕没休眠就内嵌小屏，不管是当前会话在用（`active`，角上标「实时」）、别处在用（`elsewhere`，由 `desktopUserWhere` 标「「…」正在用」）还是没人用（`idle`，标「空闲」）；小屏用预览连接，不算在看。自动展开只看 `active`：仅当屏幕正在运行且当前使用者匹配本会话时才把右栏展开（群综合汇总本群及全部话题，多话题助手主对话汇总主对话及全部助手话题，群话题与助手话题仅匹配自身 `Place`）。屏幕休眠了或从没开过（`asleep`，仅连着云桌面时）收成一行「云桌面 · 已休眠」，点开照旧是全屏入口；连不上或没配置（`off`）不显示。点「在侧栏展开」、全屏、接管换成普通连接，算在看。登录卡的「去登录」在电脑上把右栏展开成这个助手的屏幕、就地接管（`panelLogin`，`DesktopView` 的 `embedded`），左边对话不动；手机上仍是全屏。普通接管和登录卡接管都只改变输入互斥状态，浏览器和原有页面继续运行，用户直接在助手的浏览器里登录；用户点“好了”或交还时，Hob 同步一次 cookie 并推给其他开着的浏览器。浏览器启动参数关闭自动化标记、统一系统信息和 WebGL 信息，并禁止 WebRTC 使用非代理 UDP；不改 `navigator`、不伪造指纹。

网页截图由 `browser` 的 `screenshot` 保存为文件，助手用 `read` 查看、用 `send_file` 发送，任务通过 `report.files` 交回。非浏览器图形界面窗口通过 `desktopd/windows.mjs`（仅管理令牌鉴权，能力标记 `"windows"`）提供 `GET /api/screens/:id/windows`（过滤桌面与 dock，返回稳定窗口 ID、标题、类别、真实几何、聚焦与最小化状态）、`POST /api/screens/:id/windows/:wid/(focus|geometry|close)`、带窗口/区域裁剪与 `maxWidth` 等比缩小及 `X-Hob-Screenshot-Meta` 坐标换算头的 `/screenshot`（未传新参数时兼容返回原始全屏 PNG），以及支持目标窗口、`coordSpace: "screen" | "window"`、显式 `paste` 动作与非 ASCII `type` 自动串行剪贴板粘贴的 `/input`（ASCII 仍走 `xdotool type`）。Hob 侧 `server/src/desktop-windows.ts` 与 `DesktopToolSession` 暴露 `desktop_window`（`list`/`focus`/`geometry`/`close`）、扩展后的 `desktop_screenshot` 与 `desktop_action`（彻底移除非浏览器动作前强制 `browser/focus` 的行为，仅保留显式的浏览器打开/聚焦接口），在云桌面开启且 `abilities.exec` 允许时统一挂进 Router（单聊、话题、群聊）与 Worker；截图落盘到助手或任务工作目录的 `screenshots/`（最多保留最近 20 张），视觉能力动态跟随当前实际会话模型（无视觉能力时返回路径与坐标换算说明）；连接缺少 `"windows"` 能力的旧镜像时，原有整屏截图与屏幕绝对坐标操作照常工作，调用窗口操作或新参数则明确提示升级，不会误操作其他窗口。官方 CLI 的 `kill-all` 会按进程名终止其他会话的守护进程，Hob 启动器拒绝该命令并提示使用 `close` / `close-all`。

桌面文字输入：接管者的输入法提交和粘贴走 `POST /api/desktop/paste`，Hob 校验当前屏幕的接管者后转给 desktopd；desktopd 用 xclip 写入并读回确认 X 剪贴板，再发送 Ctrl+V，同屏提交串行。单次文本上限 512KB，提交会改变远端剪贴板；普通短 ASCII 和控制键仍走 RFB。

**命令、文件、浏览器在哪里执行**：能执行命令、放文件的地方只有一套说法，写在工具的 `computer` 参数和路径前缀里：`hob`（Hob 这边）、用户接进来的电脑的 id、`desktop`（云桌面，会话当前用的那块屏幕）。`bash` 和引擎的六个文件工具由 `computerTools`（`server/src/computers/session-tools.ts`）加上这个参数，不写就在会话绑定的地方；`copy_files` 在任意两处之间复制；`send_file`、`report` 的文件也认 `desktop:/…`。工作目录、应用、检查脚本可以放在 Hob 这边或电脑上，不能放在云桌面，那边长期运行的是 `desktop_app`。

每个地方都是一个 `ComputerLink`（`computers/hub.ts`）。用户的电脑由连接程序主动连过来；云桌面由 Hob 连过去：`desktopd` 的能力 `link` 收下 Hob 自己那份 `connect.mjs`（`PUT /api/link-program`，按 sha256 认，所以两头的版本总是一致），`WS /link/<屏幕>` 就在那块屏幕的环境里起 `node connect.mjs --serve`，标准输入输出接在 WebSocket 上，上面是和电脑一样的 HTTP/2。第一次用时才开，闲一分钟关掉。用之前照旧查执行权限、是否被接管、屏幕是否还是这块、是否有别的任务在用；命令输出按行抹掉填过的密码。镜像没有 `link` 时报错请用户更新镜像。

在用户电脑上执行的命令带着 `HOB_TOOLS_URL`、`HOB_TOOLS_TOKEN` 和 `HOB_TOOLS_PRELOAD`，脚本写 `node --import "$HOB_TOOLS_PRELOAD"` 就能用 `tools`；不设 `NODE_OPTIONS`，因为用户的项目可能用旧版 Node，设了每个 node 命令都起不来。云桌面里的命令不带：凭据能调插件，而那里的浏览器开着外面的网页，和命令是同一个系统用户，被攻破就能从 `/proc` 读到。浏览器和这些无关：`browser` 总是操作云桌面，以后要接用户电脑上的浏览器，加在这个工具的参数里。工具结果的 `details.computer` 记着在哪台执行，任务过程里显示出来。

多屏幕分配与管理（`server/src/desktop-screen-tools.ts`、`server/src/desktop-screens.ts`）：云桌面启用时，`start_job` 支持可选 `desktop` 选项（`primary` / `ephemeral` / `named`，省略沿用主屏；默认共享登录，独立屏幕隔离属性创建后不可变），`jobs.start` 按实际执行成员校验归属、状态与多屏能力（旧镜像主屏照常，非主屏明确报错不静默降级）并在立即启动的临时屏任务上预分配以复用 `JobManager` 的启动/销毁/续做链路不重复分配；助手（单聊、话题、群聊 via `GROUP_TOOL_NAMES`）与后台任务按权限注册统一 `desktop_screen(list/create/use/update/close)`（不进入 `sediment` 回顾与 `scriptToolList`/`check.script`），Worker 可切换到同助手已有的长期屏，只能创建和关闭自己名下的临时屏。助手可通过 `update` 修改长期屏的环境。助手删除长期屏通过 `Approval.desktopScreenDelete` 确认卡经用户明确确认后在 `actions.ts` 复检占用并执行删除，普通切屏经 `DesktopToolSession.switchScreen` 切换（递增代次并断旧 CDP relay、清旧代次 `playwright-cli` 缓存）且不删数据。独立登录屏（`loginIsolation: "isolated"`）跳过双向 Cookie 同步且关闭共享「以后都允许」（`allowAuto = false`，登录卡隐藏选项 C、服务端拒收永久允许），仅保留同屏同账号同站点 10 分钟短时两步复用；同容器内进程仍共享 `/data` 与容器权限，不构成容器内进程或磁盘安全隔离。

屏幕环境和闲置回收互相独立。用户在「设置 → 云桌面」展开「出口代理预设」和「屏幕区域与网络」后，可更改空闲长期屏的时区、语言和代理。默认出口代理作用于主屏和共享登录屏；独立登录屏可选择本屏代理、跟随默认代理或明确直连。独立屏跟随默认代理时，Hob 在每次启动屏幕时解析当时的默认预设；默认代理变化会重启空闲屏，使用中的屏幕等下次启动生效。预设或凭据缺失时拒绝启动并保持 fail closed，不回退直连。代理适用于浏览器和遵循代理环境变量的程序。

主屏和长期屏可在「更多」切换「保持运行」。Hob 经 `PUT /api/desktop/screens/:id/keep-running` 验证归属并转交桌面服务。镜像声明 `screen-keep-running` 时才显示开关。`keepRunning` 随屏幕保存，保护运行中的屏幕免于空闲回收和满额让位。关闭时重新计时，托管程序的保活规则仍生效。切换开关不启动已停的屏幕，也不改变程序的重启策略。

每屏文件与非浏览器桌面软件托管（`server/src/desktop-files.ts`、`server/src/desktop-tools.ts`）：每块屏幕拥有独立的 `/data/files/<屏幕 id>/{inbox,downloads}`（`0700`），浏览器下载默认进 `downloads/`、文件选择框与 dock「文件」默认打开 `inbox/` / 本屏目录；单文件默认上限 100 MiB、单屏配额 1 GiB，同名默认追加 `-2`/`-3`，严拒路径穿越与符号链接。助手用命令和文件工具的 `computer: "desktop"`、`copy_files` 存取这些文件；`browser` 的 `upload` 由 Playwright 在 Hob 这边读出文件再传给浏览器，所以别处的文件先取到 Hob 这边；界面精简顶部栏提供屏幕下拉、文件抽屉（「下载」「收件」页签、复制桌面路径/下载/删除、拖入上传 `inbox/`）与「更多」菜单（删非主屏/关临时屏），临时屏文件随任务或会话结束一并清理。开启 `abilities.exec` 时，Router 与 Worker 另挂载 `desktop_app`（托管持续运行的非浏览器 GUI 程序，支持退避重启与 10 分钟 4 次熔断、500 行环形日志、长期屏 `autostart` 与运行期保活防空闲/429 回收，临时屏禁止 `autostart=true`；未托管程序不自动重启，网页和后台服务用 `start_app`）。关闭 `abilities.exec` 时统一隐藏 `bash`、`browser`、`desktop_window`、`desktop_screenshot`、`desktop_action`、`desktop_app` 与 `start_app`，并由 `prompt.ts` 的 `desktopPromptLines` 按真实能力开关同步提示词，不暗示未开放权限。定时检查脚本（`routines.ts`）与 Hob 应用脚本（`apps-tools.ts`）均基于 `buildRouterTools` 构造，不注册任何云桌面工具或浏览器环境变量。

## 设置（settings.json / secrets.json）

- 界面能改的东西都在 `HOB_HOME/system/settings.json`：`{ revision, settings: { general, providers, models, image, work } }`。
  - `general`：`theme`（system / light / dark）、`timezone`（默认系统时区）、`proxy`（HTTP/HTTPS 代理地址，空表示关闭）、`noProxy`（逗号分隔的 NO_PROXY 地址，默认 `localhost,127.0.0.1,::1`）、`avatarSeries`（当前头像系列，不认识的 id 原样留着，由登记表决定退不退回火苗）、`avatarAutoGenerate`（助手挑的头像在当前这一套里缺图时自动生成，默认开）、`aboutYou`（称呼、语言、其他说明）。
  - `models`：`roster`（能用哪些模型 + 每句定位 + 默认思考档）、`conversation` / `work` 两个角色、`thinking`（每个模型的自定义思考档，键是 `"服务商/模型"`；没存就用默认规则，见“思考档”）。
  - `providers`：`ProviderSettings[]`，只有 `kind: "builtin"`（引擎自带服务商，只填 Key）和 `kind: "custom"`（兼容接口：`id` slug、`name`、`api`、`baseUrl`、`models[]`，每个模型可带 `extra` 原样透传给引擎）。Key 在 `secrets.json` 的 `provider:<id>`，接口只给 `keyConfigured`。写入走 `PUT /api/providers/:id`。
  - `search`：联网搜索服务商顺序、开关和服务地址（支持 SearXNG、Exa、Tavily、Brave、Serper、Jina、Firecrawl、Perplexity、You.com、Ollama、OpenAI、DeepSeek、WebRouter（免 Key，通过 uvx 运行，子进程只拿到白名单里的环境变量）；其中 DeepSeek、Exa、Tavily、Jina、Firecrawl 兼作 `web_fetch` 原生网页抓取，其余或 `raw=true` 走通用 HTML 抓取），密钥手动填写并存入 `secrets.json` 的 `search:<name>`（OpenAI 可复用已配置的模型服务商）。搜索与抓取工具对 Router 和 Worker 可用。
  - `image`：`{ source: "off" }` / `{ source: "openai", baseUrl, model, size? }`，写入走 `PUT /api/image`。
  - `work`：`maxJobs`（1–8）、`jobStallMinutes`、`routerStallMinutes`。
- 全局网络代理：设置 → 通用里的 `general.proxy` 只接受 `http://` 或 `https://`，可带用户名和密码；`general.noProxy` 使用标准 `NO_PROXY` 的逗号分隔主机列表。Hob 进程通过 undici 的全局 dispatcher 代理模型调用、插件远程连接、OAuth、联网搜索、网页抓取、图像生成、向量服务、市场索引、版本检查和价格表请求，命中 `noProxy` 的地址直连；清空代理后恢复默认 dispatcher。设置修改后立即切换，插件服务会按现有重载流程重启。
- Hob 启动的本机插件进程、助手和任务的 bash、定时检查脚本都会收到 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及对应小写变量；代理未设置时保留 Hob 继承的环境，不额外写入这些变量。邮箱插件用同一组环境变量连接 IMAP 和 SMTP，按 `NO_PROXY` 分别判断，旧 profile 里的 `PROXY` 值忽略。 `HOB_HOME/rules.json`，`GET /api/rules` 读取，`PUT /api/rules` 整表保存并推送 `rules` 事件；每条规则是一行文字（只含 `id`、`text`、`changedAt`）。
- `GET /api/settings` 返回整份（带 revision）；`PUT /api/settings {revision, patch}` 按节合并，revision 不是当前的 → 409，前端重新拉取并提示。
- 改完即生效：时区影响提示词里的“现在时间”和定时调度，并发和卡住判定下一轮/下一次检查就用新值。
- `aboutYou` 进了所有助手的系统提示词（“关于用户”一节：填了哪行出哪行，全空就不出）。
- 密码：`config.json` 只存 scrypt 哈希（带盐）；首次启动时把明文 `password` 或 `HOB_PASSWORD` 转成哈希写回。`POST /api/password {old, new}` 旧的不对 → 403；改完换 `cookieSecret`，其他设备都要重新登录，返回里带这一台的新令牌（网页同时换 Cookie）。
- 密钥（服务商 Key、图像生成 Key）存 `system/secrets.json`，在库里是密文，接口只写不读回。
- **统一登记表（`server/src/settings-areas.ts`）**：把设置页的 19 块配置与只读信息（`general`、`appearance`、`rules`、`channels`、`push`、`providers`、`models`、`memory`、`image`、`knowledge`、`search`、`skills`、`desktop`、`apps`、`work`、`storage`、`usage`、`background`、`about`）集中登记，HTTP 设置接口（`server/src/http.ts`）与主助手设置工具共用同一份参数校验、持久化、连接测试和生效动作（重载定时、清理或重置会话、更新全局代理、刷新知识库/记忆/目录等），修改后统一广播 `HobEvent { type: "settings", settings }` 让已打开的设置页与组件实时刷新；另有五项不可撤销或影响登录/数据的操作（`UI_ONLY_ACTIONS`：改登录密码、从备份恢复、立即执行清理、迁移数据目录、删除服务商）只保留在界面，不开放给工具。
- **主助手设置工具（`server/src/settings-tools.ts`）**：仅对 `primary: true` 的主助手在 1 对 1 主对话中提供 `show_settings`、`update_settings`、`request_secret`（其他助手、任务、群聊与话题均不提供）。代码层面硬性拦住三类风险：修改默认对话模型或活跃对话模型正在使用的自定义服务商传输配置前，先发最短探测请求验证连通，不通则拒绝保存；`update_settings` 的 `changes` 中若出现密钥字段一律拒绝，必须改用 `request_secret` 发密码卡由用户直接写入 `secrets.json`（明文不经模型上下文，不进 `cards.json`、会话文件、事件流或工具返回）；命中 `UI_ONLY_ACTIONS` 时明确拒绝并指到设置界面路径。每次 `update_settings` 产生实际变更时，在对话中落一条居中的灰色系统提示（`kind: "note"`, `icon: "info"`，「设置已修改 · …」）。

## 远程访问（`server/src/tailscale.ts`、`server/src/hob-address.ts`）

- 单用户部署下，由 `Tailscale` 管理器（`runtime.tailscale`）直接调用本机 `tailscale`（`execFile` 参数数组，不经过 shell；macOS 找不到 PATH 里的命令时再试 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`），支持 `off` / `serve`（仅同一 Tailscale 网络）/ `funnel`（公网，仍需登录密码），设置持久化在 `settings.json` 的 `settings.tailscale`（无值即关闭）。多用户模式下不开放（界面隐藏，`GET`/`PUT /api/remote-access` 返回 404）。
- 开关过程严格串行：开启前先查 `tailscale serve status --json`，若 443（或默认独立端口方式下的 8443）已被 `TCPForward` 或非本进程端口的规则占用则拒绝覆盖并报出现有目标；关闭时仅对指向自身端口的规则执行 `tailscale serve|funnel --yes --https=<port> --set-path=/ off`，不碰用户自己的配置。单用户启动确定监听端口后，若设置非 `off`，在后台等 Tailscale 连上再应用（先每 5 秒试一次，90 秒后在页面上写明没有连上，改成每分钟试一次），停服时中止等待。在容器内且找不到 `tailscale` 时返回 `state: "container"` 和要在宿主机执行的命令。
- 地址联动：从 Tailscale 主机名打开 Hob 时，`apps.address()` 将默认独立端口方式的应用地址解析为 `https://<主机名>:8443/<id>/`（8443 未开成时返回 `unavailable` 原因）；仅在开启 `funnel` 且未另配 `HOB_WEBHOOK_BASE_URL` 或渠道「Hob 的网址」时，Webhook 与聊天渠道基址回退到 funnel 地址。
- 接入电脑候选地址（`hobAddresses`）：多用户或配置了 `HOB_WEBHOOK_BASE_URL` 时只返回该固定地址；否则收集当前访问地址、渠道「Hob 的网址」、Tailscale 地址及监听在通配地址且非容器时的非虚拟 IPv4 网卡地址，逐一过 `checkAddress`（放行 `http` 的 `*.local` mDNS）、去重并按 `https` 优先、`local` 排最后排序。`POST /api/computers/pairings` 与对话接入卡的 `renew` 均支持从候选中切换地址并重新生成命令。
- 助手代办：`settings-areas.ts` 登记 `remote-access` 区，`update_settings("remote-access", { mode })` 中 `serve` 直接执行，`funnel` 与 `off` 先发确认卡，同意后由 `CONFIRMED["remote-access.set"]` 执行。

## 思考档

思考档（off / minimal / low / medium / high / xhigh / max，界面上是关闭 / 最低 / 低 / 中 / 高 / 很高 / 最高）也是 Hob 自己管的：**只看 Hob 设置，不跟本机 pi 的配置挂钩，引擎模型注册表里自带的 `thinkingLevelMap` 也不用**。本机那份只在「从本机导入」时复制一次进来。

- 规则写在 `shared/thinking.ts` 一处（前后端和演示模式共用）：
  - 默认范围：会推理的模型 off … max；模型 id 含 `gpt`（不分大小写）的只到 xhigh；不推理的只有 off。
  - 默认字符：不填。引擎自己会按各协议的默认值翻译（off 不写才不会发出非法的 `reasoning_effort`，Anthropic 的 minimal 也能翻成 low）。
  - `xhigh` / `max` 是引擎默认不开的两档，要开就得写个值：一般写档名；Google 那套只有 low / medium / high，写档名会被引擎当成不认识的档而抛错，所以写 `high`。
  - 存了自定义档位就按自定义：开了的档（字符可以留空）+ 删掉的档（`null`）；没写到的键按默认范围算。
- 存的位置：`HOB_HOME/system/settings.json` 的 `settings.models.thinking`，键是模型 ref（`"服务商/模型"`），值是档位 → 字符：字符串 = 用户指定的字符，空串 = 开着但按服务商协议默认，`null` = 这一档不要；没这个键就是默认规则。导入时只把本机写明的键原样复制过来，之后和本机无关。
- 写给引擎（`ProviderService.applyTo`）：**稀疏的 `thinkingLevelMap`**，只放需要的键——用户自己填的字符、要开的 `xhigh` / `max`、删掉的档写 `null`。没改过的 off、minimal…high 一律不写（写了引擎就原样发出去，那正是各协议值不一样的坑）。兼容接口进模型的 `thinkingLevelMap`（`engineModels`）；内置服务商写进 `HOB_HOME/system/engine/models.json` 的 `providers.<id>.modelOverrides.<模型 id>.thinkingLevelMap`，写完 `refresh()` 一次引擎配置。
- 一律不拒、只往下收：设置保存和 `start_job` 都只校验档位本身合法（7 个标准档之一）；某个模型没这一档时，默认档和显式填的档都按 `fitThinking` 往下取最近的一档，任务详情显示实际用的档。
- 只能启用/删掉这 7 个标准档，不能造第 8 个档（引擎只认这 7 个）。`off` 可以改字符但不能删。删掉的档不用管协议：不写就是关（xhigh / max 本来就不写就等于关）。
- 编辑：设置 → 服务商 → 服务商详情 → 模型 → 思考档（推理模型才有这一节）。字符去首尾空白、最长 40 字；留空就是服务商协议自己的默认，不合法 400 并说清哪一档。存完 `ModelCatalog.reset()`，下一轮对话 / 下一个任务就用新的档。

## 消耗

不另外记账：对话、任务、动态和主动联系直接从会话记录里的 assistant 消息统计（每条 assistant 消息算一次请求，带 `provider`、`model`、`timestamp` 和 `usage` 的 input / output / cacheRead / cacheWrite），后台功能单独调模型的那几种把服务商回的 usage 记到 `system/background-usage.jsonl`。花费是按 token 数和单价自己算的，不用会话里的 `usage.cost`（自定义服务商那里都是 0）。

- 来源（`UsageSource`）：助手自己的对话（`router.jsonl`，含 `archive/assistants/` 里的）算「对话」（`chat`），任务会话（`worker.jsonl`，按 `job.json` 归到所属助手）算「任务」（`job`）；动态每日一轮和判断会话（`assistants/<id>/feed/*.jsonl`，归档助手也算）算「动态」（`feed`）；主对话里带 proactive 标记的那一轮从对话里分出来算「主动联系」（`proactive`）：读 `router.jsonl` 时看 `hob.event` 的 `details.proactive`，后面跟着的 assistant 消息算主动联系，用户再说一句或来了别的事件就回到对话。推荐提问、首页推荐、话题起名、头像标志物各记一行（`follow-up` / `home` / `topic-name` / `look`），带助手 id。
- 统计（`server/src/usage.ts`）：每份会话记下读到第几行；多了新行只读多出来的（主动联系的分段状态跟着上次读到的位置接着算），旧的行改过才整份重读。第一次扫描一段一段读，段和段之间让别的请求先跑，服务照常响应。后台用量记录不大，变了就整份重读。按设置时区把时间戳归到哪一天。
- 消耗页按模型、按来源、按助手分开：按来源把对话、任务和每一种后台功能各列一行；按助手写对话 / 任务 / 后台各占多少。设置 → 后台功能每行右侧写最近 7 天的花费（没有调用就不写；模型没定价时写「—」）。
- 价格（`server/src/usage-prices.ts`）：默认单价从 `https://models.dev/api.json` 拉（美元 / 百万 token，四项），存 `HOB_HOME/cache/usage-prices.json`，一天最多更新一次；拉不到就留上次的并在页面写清原因，失败后 10 分钟内不重试（不然每次打开页面都要等一次超时）。服务商 id 是用户自己起的，所以按模型 id 匹配：先找完全一样的，多个服务商都有时优先模型厂商自己那家（`canonical_model_id` 指回自己，或在厂商名单里），再取第一个。匹配不上的记「未定价」，花费不计。
- 自定价格存在 `settings.json` 的 `settings.usage.prices`（键是模型 id），`PUT /api/usage/price` 写一个模型（`price: null` 恢复默认）。用订阅的服务商（如 Claude Code）按 models.dev 的价格算出来是等价的接口价，页面说明里写了以服务商账单为准。

## 对话富文本
对话和任务详情的 Markdown 使用 marked；公式按需动态加载 KaTeX（含本地 CSS 和字体，关闭 trust），代码块支持单独复制。音频在浏览器内解码生成波形，无法解码时显示进度条；视频使用浏览器原生播放器。

## HTTP / 实时

- 登录：`POST /api/login {password}` → HttpOnly cookie（签名随机 token，密钥是 `config.json` 里的 `cookieSecret`）；App 用 `POST /api/auth/app/password` 拿同样的 token 放进 `Authorization: Bearer`。其余 `/api/*` 都要登录。同一个地址 10 分钟内输错 10 次就回 429。
- REST（详见 `shared/types.ts` 的 `Api` 注释）：
  - `GET /api/bootstrap` → 助手列表（带最后一句、未读、是否在忙）、全部助手话题摘要（`assistantTopics`）、在跑和最近的任务、定时、未答审批、设置（带 revision）、版本检查结果（`update`，有结果时返回）、可更新插件列表（`pluginUpdates`，只算来自插件源且源版本较新的已安装插件）
  - `GET /api/settings` / `PUT /api/settings {revision, patch}` → 读 / 按节合并写设置
  - `GET /api/providers` → 已配的服务商、引擎自带的服务商目录、整份设置，以及每个已配置服务商的模型和思考档（`models`，键是服务商 id；内置服务商列出引擎目录里的全部模型）；`POST /api/providers/test` 测试连接（内置服务商发起少量模型调用，兼容接口访问模型列表，失败不保存配置）
  - `PUT /api/models/thinking {ref, levels}` → 存一个模型的自定义思考档（`null` = 恢复默认），返回新 revision 的整份设置和这个模型现在的思考档、`PUT /api/providers/:id`（新建或改，Key 可选留空沿用）、`DELETE /api/providers/:id`、`POST /api/providers/discover {api, baseUrl, apiKey?, id?}`（从兼容接口拉模型列表）、`GET /api/providers/import`（本机能导入的服务商，不带 Key）、`POST /api/providers/import {ids}`（导入所选，同 id 覆盖）
  - `GET /api/models`（可用模型 + 名单里哪些不可用）
  - `GET /api/usage`、`PUT /api/usage/price {revision, model, price}`（消耗，见下文“消耗”）
  - `POST /api/password {old, new}`、`GET /api/about`（版本、数据目录、版本检查结果；`main.ts` 启动时和每 6 小时查一次 npm 上 `hob-bot` 的 `latest`，只放内存，变化时同时推 `update` 实时事件；插件源也在 `main.ts` 启动时和每 6 小时拉取一次，并与打开市场时的后台拉取、手动「检查更新」和插件安装/更新/卸载共用结果比对，可更新插件列表变化时推 `plugin-updates` 实时事件）
  - `GET /api/assistants/:id/items?before&limit` → 条目 + 引用到的 approvals/jobs/drafts
  - `GET /api/assistants/:id/profile` → 助手 + rules + routines + 最近工作日志
  - `POST /api/assistants/:id/messages {text, quote?, files?}`、`POST /api/assistants/:id/stop`、`POST /api/assistants/:id/read`
  - `PATCH /api/assistants/:id`（助手设置或 `{ rule: { id?, text?, mode? } }` 保存规则；不传 id 时必须提供文字和模式并新增，返回规则；忽略 `topics` 字段；`look` 整份换形象定义）、`DELETE /api/assistants/:id/rules/:rid`、`POST /api/assistants/:id/topic-mode`（单向开启多话题模式，无损且幂等，主助手回 400）、`POST /api/assistants/:id/look { rewrite? }`（让模型写形象定义，见上文）、`POST /api/assistants/:id/archive`（归档助手，见上文）
  - 助手话题接口：`GET /api/assistants/:id/topics`（列表）、`POST /api/assistants/:id/topics {title?, cwd?, text?, quote?, files?}`（创建话题；带 `text` 或 `files` 同时发首条消息，失败回滚目录；未传 `title` 自动起名）、`PATCH /api/assistants/:id/topics/:tid {title}`（改名并清 `nameAuto`；传 `cwd` 回 400）、`POST /api/assistants/:id/topics/:tid/close {note?}`、`POST /api/assistants/:id/topics/:tid/reopen`
  - 助手话题会话与配置：`GET /api/assistants/:id/topics/:tid/items?before&limit`、`POST /api/assistants/:id/topics/:tid/messages {text, quote?, files?}`（已关闭回 400）、`POST /api/assistants/:id/topics/:tid/read`、`POST /api/assistants/:id/topics/:tid/stop`、`GET /api/assistants/:id/topics/:tid/config`（`TopicConfigView`）、`PATCH /api/assistants/:id/topics/:tid/config {models?}`（更新模型覆盖，`null` 恢复跟随）、`POST /api/assistants/:id/topics/:tid/rules`、`PUT /api/assistants/:id/topics/:tid/rules/:rid`、`DELETE /api/assistants/:id/topics/:tid/rules/:rid`、`POST /api/assistants/:id/topics/:tid/rules/:rid/reset`
  - `GET /api/groups`（群和话题，话题带 `parentId`、`overrides`、`pinnedAt` 和 `todos`）、`GET /api/groups/:id/profile`（`GroupProfile`：合成规则、`hiddenRules`、`replyMode` 来源、群/话题默认模型与各成员模型）、`POST /api/groups {name, purpose, ownerId, members, cwd?}`、`PATCH /api/groups/:id`（群忽略旧 `workflow` 字段；群话题支持改名、`pinned`、`replyMode`、`models` 和 `{ rule }` 写入话题覆盖层）、`PATCH /api/groups/:id/members/:assistantId/models {work}`（仅接受 `work`，`null` 恢复跟随，传 `conversation` 回 400）、`DELETE /api/groups/:id/rules/:rid`、`POST /api/groups/:id/rules/:rid/reset`（群话题单条规则恢复跟随）、`POST /api/groups/:id/archive`（群按组归，话题用关闭）、`POST /api/groups/:gid/topics {title, cwd?}`（开话题）、`POST /api/groups/:tid/close {note?}`、`POST /api/groups/:tid/reopen`
  - `GET /api/groups/:id/items?before&limit` → 群条目 + 引用到的 approvals/jobs；`POST /api/groups/:id/messages`、`POST /api/groups/:id/read`、`POST /api/groups/:id/stop`（停群里正在说话的成员，不停任务）
  - `GET /api/memory`、`PUT /api/memory {revision, provider}`（记忆提供者四选一与状态总览）；提供者路由由各自适配器经 `runtime.memory.registerRoutes` 自注册：
    - Kioku：`PUT /api/memory/kioku {baseUrl, apiKey?}`、`POST /api/memory/kioku-test`、`POST /api/memory/kioku/device/start`、`GET /api/memory/kioku/device/:id`、`POST /api/memory/kioku/device/:id/cancel`、`GET /api/memory/kioku/import`、`POST /api/memory/kioku/import {profile?}`、`POST /api/memory/kioku/migrate-local`
    - Lore：`PUT /api/memory/lore {baseUrl, token?}`、`POST /api/memory/lore-test`、`GET /api/memory/lore/import`、`POST /api/memory/lore/import`
  - `GET /api/image`（Key 配没配）、`PUT /api/image {revision, image, apiKey?}`（Key 只写不读，留空 = 沿用）、`POST /api/image/test {image?, apiKey?}`（试一张，失败也是 200，原因在 `error` 里）
  - `GET /api/push`（publicKey + 已订阅设备）、`POST /api/push/subscribe {subscription, label}`、`DELETE /api/push/subscribe {endpoint}`、`POST /api/push/test {endpoint?}`、`PUT /api/push/live {endpoint, start?, update?}`（推送，见下文“PWA 与推送”）
  - `POST /api/visibility {clientId, visible, target?}`（页面是否在前台及当前查看的会话 `"assistant:<id>"` / `"group:<id>"` / `"topic:<tid>"` / `null`，只存内存；实时连接断开即视为不可见）
  - `POST /api/delegations/:id/retry`（重新转交已中断的委派）
  - `POST /api/approvals/:id {key}` 或 `{text}`（用户没选选项、自己写的一段，空白和超长都是 400）、`POST /api/drafts/:id/create {topics?}`（可选覆盖草稿的多话题开关）、`POST /api/drafts/:id/dismiss`
  - `POST /api/routines`（支持 `groupId` / `topicId` 指定归属会话）、`PATCH /api/routines/:id`、`DELETE /api/routines/:id`、`POST /api/routines/:id/run`
  - `POST /api/jobs/:id/reply {text}`、`POST /api/jobs/:id/stop`
  - `GET /api/feed` → 动态（新的在前，带反应、收藏和未读）；`GET /api/feed/:id/cover` → 链接的封面（取不到 404）；`GET /api/feed/watch` → 只读的关注清单（动态页和右栏共用）；`POST /api/feed/:id/reaction {reaction: "less" | null}`、`POST /api/feed/:id/seen {chat?}`（见上文“首页动态”）
  - `GET /api/jobs?assistantId&groupId&topicId&exact&status&before&limit` → 工作记录：全部任务，新的在前，分页；`groupId` 默认含该群及其话题，带 `exact=1|true` 仅精确匹配该群/话题，`topicId` 精确筛选助手话题任务
  - `GET /api/knowledge?origin&collection&kind&assistantId&groupId&topicId&exact&q&before&limit` → 知识库列表；支持与 `/api/jobs` 同口径的 `groupId` / `topicId` / `exact` 筛选
  - `GET /api/jobs/:id/transcript` → 任务过程（步骤列表，从 `worker.jsonl` 推导；单步输出超 20KB 时截断并给出全文路径）
  - `POST /api/uploads?assistantId=`（multipart，存进这个助手的 `files/uploads/`，没传或助手不存在就 400/404）；`POST /api/uploads?groupId=` 存进 `groups/<gid>/files/uploads/`；`GET /api/files?path=`（数据目录里除 `system/` 和 `backup-*` 以外的文件，以及任务工作目录和绑定工作目录里的文件；符号链接解不开的不给，`.bak`、密钥类文件不给）
- 实时：`GET /api/events/ws`（WebSocket，同样要登录 cookie，带 Origin 时必须同源；服务端每 25 秒 ping，收不到 pong 就断开）和 `GET /api/events`（SSE）推同一份事件。服务端在 `main.ts` 的 `attachWebSockets` 里统一分发 `/api/events/ws` 和 `/api/desktop/vnc` 的升级请求，未匹配路径一律回 404 并销毁 socket（同时接住错误事件避免客户端 RST 引发未处理异常）。每个页面只开一条实时连接（`web/src/api.ts` 的 `events`），其他模块经 `store.ts` 的 `subscribeEvents` / `subscribeConnection` 订阅，不自己建连接：HTTP/1.1 下同一源最多 6 条并发连接，长连接多了会把普通请求堵住。前端先连 WebSocket（不占 HTTP 连接池），断线按 1–15 秒退避重连、`online` 时立刻重连；这一页一次都没连上（反向代理没配升级）就退回 SSE。连接真正打开后才通知 `open`（还在握手时拉的快照会漏掉推送）；一个订阅者出错只记日志，不拦住其他订阅者和重连补拉。`assistant_topic` 推送助手话题新建或摘要变化；`item`、`delta`、`router-activity` 均带可选 `topicId` 以区分主对话与助手话题；`desktop-screens` 同时携带各屏幕的 `users`（`DesktopScreenUser[]`）和 `connected`（Hob 当刻有没有连着 desktopd）。`router-activity` 推送助手对话的思考 / 工具状态和中文标签（思考中的标签是模型当前思考的最后一段，压成一行，节流约 200ms；不进对话记录），文字开始输出、停止或结束时清空；当前状态只存内存，并随助手概要和助手话题概要返回供刷新和重连恢复。Worker 的 `activity` 仍是独立的任务活动流。事件类型见 `HobEvent`。前端断线重连后重新拉 bootstrap 和当前对话。连接上带 `clientId`，断开时服务端把这台客户端的可见性一起清掉，所以连接打开和重连后页面都会强制再报一次可见性和当前查看的会话（`reportVisibility({ force: true })`）。

### 单张卡的网页（`web/card.html`、`server/src/card-page.ts`）

`/card.html` 只显示一张卡，给两种地方用：手机应用里画不了的卡，和聊天软件里填不完的卡。它是 Vite 的第二个入口，用的还是对话里那个 `CardView`，存值和提交也走同样的 `answerCard` / `saveCardValues`。

- **登录后**：`?id=<卡片 id>`，或者按消息找只展示的卡：`?assistant=<id>[&topic=<id>]&item=<消息 id>&index=<第几张，从 0 数>`、`?group=<群或群话题 id>&item=…`。数据来自 `GET /api/cards`，参数一样。
- **带票**：`?t=<票>`，由 `issueCardTicket` 签发，不用登录。票是签名过的（密钥就是登录 Cookie 的，改密码后旧票作废），24 小时过期，只能看、填、交票上写的那一张，接口在 `/api/card-view/<票>`（`GET` 取卡、`PATCH` 存值、`POST` 提交）。有密码框、密钥、打码条目，或会装应用的卡不发票；发过票以后卡变成这样，旧票也不认。
- **参数**：`theme=light|dark`、`lang=zh|en`，不写就跟系统。
- **告诉外面的事**：内容高度变了 `{ type: "size", height }`，卡交了或失效了 `{ type: "done", state: "submitted" | "expired" }`。嵌在网页里走 `postMessage`（多带 `source: "hob-card"`），iOS 走 `webkit.messageHandlers.hobCard`。

## 聊天渠道（`server/src/channels/`）

把对话接到聊天软件里。平台只说自己会什么、负责收发；内容怎么放、卡片怎么答、放不下退到哪一步都由 Hob 决定，所以接一个新平台不用改 Hob，内置平台和插件用同一套接口（`types.ts`）。模型不知道也不用管平台，照常写回复和卡片。

- **平台**：内置的在 `builtin.ts`，长连接跑在 Hob 自己的进程里，多用户时不用为它一直开着沙箱；别的平台用插件。
- **能力**（`ChannelCapabilities`）：只有 `maxText` 必填，其余没写就是不会。平台收到的消息既有整条的文字版（`text`），也有拆好的块（`blocks`）：不自己排版的平台发 `text` 就够了。
- **内容**（`content.ts`、`blocks.ts`）：正文用 marked 拆成块；卡片用卡片库的 `expandCard` 拆成基本块。只看的卡片整张画成一张图（`picture.ts`，不用浏览器；气泡已经是框，卡片自己的边框去掉，轮播的封面画大），各个平台看到的和网页上一样，不去套平台自己的卡片样式；图里点不了的链接、要复制的代码另写成文字，有说明的平台写在图下面，链接按钮也挂在图下面。有的聊天软件按高度缩图，长卡片缩得看不清（Telegram 手机上一张图最高约 380 点，存下来长边最多 1280），平台报 `imageRatio`，超过的从内容之间拆成最少的几张（`splitCard`）；拆不开的长图表照旧一张。要操作的卡片写成文字，用平台的按钮和输入项；里面有要看图的，能图文混排的平台把那几处画成图，图片只能单独发的平台另画一张整卡。正文用平台的基本排版，平台不会画的表格也画成图。画不出来、平台不收图时都退回文字。一次 `send` 就是平台上的一条消息，长度由 Hob 拆好。能操作的卡单独成条，之后只改那一条。
- **答卡片**（`card-chat.ts`）：平台有输入项就用输入项（在消息里或弹窗里）；只有按钮就把每一项变成按钮，点开再选，要打字的问一句、下一条消息就是答案；再不行给单张卡的网页；最后还能直接回复文字，编号和选项原文当作按了那个，别的话交给助手。按钮编号是 `<卡片 id>.<操作>`，不存盘，重启后老消息上的照样能用。保存和提交走网页那一套。有密码的、装应用的卡不进聊天，只给登录后的链接。助手的提问（`Approval`）先换成一样的卡片再走这些。
- **线路**（`manager.ts`、`store.ts`）：每个用户接自己的机器人。线路连同凭据整份加密存 `system/channels.json`，串的对应关系、平台自己要记的状态在 `system/channel-map.json`，发过的消息一条一行存 `system/channel-posts.json`（每条线路留 2000 条）。早先版本写下的记录缺字段的，读进来时补齐（`ChannelStore`）；线路缺凭据照常列出来，状态写明要重新填写或登录，不去连平台。一条线路接一个对话（`binding.ts`）；渠道在归属树里是「继承，上级定了就锁住」。填令牌的平台靠 8 位配对码认主人，要登录的在登录时认（`login.ts`）；认了主人以后只听他的。平台自己带着「要填的东西怎么弄到」（`setup`），显示在输入框上面；凭据存之前先连一次，不对就说原因、不存。新线路先接上主助手，配对完就能说话。线路上要提醒的事（`notes`，比如机器人的消息被别处收走）除了写在线路页，也在聊天里说一次：出了事用户多半正在聊天软件里等。
- **回复去哪**：在哪问在哪答，细到哪个聊天。每个对话记着用户最近一次在哪说话；一轮回复（连同卡片、文件，和答完卡片以后的话）跟着模型读到的那条消息走（`Destination`、`replyTo`、`outbox.pin`），排在后面的下一条不影响它。助手自己主动说的（定时、任务做完了）发到平时那个聊天：主人的私聊，或者平台专门为这个对话建的群；用户只是在别的群里叫过它一次，主动的话不会跟到那个群里去。话题串也只在平时那个聊天里和 Hob 的话题对应；接的对话不分话题时，在哪个串里问就回到哪个串。会发到聊天软件的，网页推送让路；没发成功补一条推送。模型只多看到一行事实（`contextLine`，放在 `now` 块里），系统提示词不变。
- **发**（`outbox.ts`）：对话里的一条是一个 `ChannelPost`，记着在平台上变成了哪几条消息、各自的内容指纹。没连上或发失败就留着，连上或到时间接着发剩下的，按时间试完还不行的等用户下次开口再试一次；平台说现在不收的（`PlatformError` 的 `later`，有的只让机器人回话、条数也有限）整条线路停下来等他开口，不算失败。他开口以后先回他，回完再补以前的，连着的几条文字并成一条，写明原来的时间；请求发出去以后才断的不自动重发（`net.ts` 的 `repeat`），免得用户看到两条一样的；卡片变了只改内容不一样的那几条。平台改不了消息的，用户操作以后重发一条。对话里的文件用 `readInside` 读：工作目录用户能写，换成指到别处的链接就只给一句话。一条回复最多取 12 张网络图、共 30 MB（`imageFetcher`），画 12 张卡片，多的写成文字；画图一次一张，几个人轮着来（`inTurn`）。读一条内容里的 Markdown 一共只给一秒，引用和列表最多套 12 层，写得太绕的照原样当文字发；排版出错的退成纯文字，不去重试。
- **边写边显示**（`outbox.ts` 的 `Writing`、`content.ts` 的 `readyLength`）：回用户的那一轮，模型写的字大约每秒往平台送一次。平台有 `draft` 的显示成草稿，写完由 `send` 换成正式的一条；没有的、这个聊天里显示不了的，写完的段落凑够 200 字先发，一条回复最多提前发三次（微信用户说一句只让回十来条）。能先发的只有写完的段落和只看的卡片：没写完、写坏了要重写的、要用户操作的（记录还没建好）都等整条落定，草稿里先写一句「正在生成卡片」。提前发掉的开头记在 `ChannelPost.begun`，落定后只发剩下的；和落定的正文对不上就整条重发，宁可重复也不漏。整条写完才存盘，写到一半重启的话，重来的那条从头发。助手自己开口的那一轮不这么显示：它写到最后可能决定不说（`NO_REPLY`）。
- **正在做的事**（`progress.ts` 的 `describe`、`outbox.ts` 的 `activity`、`progress`、`note`）：网页上一张会变的卡，这里是一条会变的消息。任务、转交、交给群的话题、应用、新话题各发一条，`describe` 说清每件事的标题、几行字和能做的操作，聊天里的消息和 `/tasks` 的清单都从它来，进行中的有哪些看 `runningIds`。任务写着最近三步和正在跑的命令最新两行输出；转交写着交了什么、对方这一轮最近说的一句和正在做的一步（`router.delegationTurn`）、它派的任务；交给群的写着群里谁在做什么。状态变了马上改；有动静攒一会儿再改，第一分钟 3 秒，十分钟内 10 秒，再往后一分钟（`pace`），没动静时至少隔 15 秒更新用时，和上次一样就不改，连着五次改不成（多半被删了）就不再改。重新连上时把这两天里还会变的对一遍。命令和输出是自动抄过去的，要经过聊天平台的服务器：存着的密钥，和看着像令牌、密码、私钥的都盖住，网址只留域名（`forChat`），比任务记录里只认 Webhook 密钥的更严。只改这件事所在对话的那一条；线路改接别的对话、换了主人以后不再改。续做一轮另起一条，前一轮停在结束时的样子。改不了消息的平台只在开始时说一声，也不给编号，免得用户随口回的数字把任务停了。定时任务自己跑起来的不发，只发结果。停止转交走 `delegations.stop`：对方这一轮、它派的任务、在等的提问都停下，发起的助手收到一句「用户停止了」。
- **这一轮在做什么**（`Working`）：平台有 `draft` 的先占着回复的位置写出来，回复来了接着用同一个草稿，没有回复就拿掉；没有的先只有「正在输入」，一分钟还没回复就说一声还在处理，能改消息的接着改这一条，回复来了换成用时，改不了的一轮只说一次。模型想的内容不给看。灰色提示有草稿时先显示在草稿里，再放在接下来那条回复的开头；这一轮没有回复才自己发。哪些灰色提示给用户看，和网页共用 `noteShown`。用户自己停的那一轮不算失败，不发失败原因（`stoppedByUser`）。
- **要用户答的问到哪**（`manager.ts` 的 `landed`）：提问和要填的卡片除了放在它所在的对话，还顺着「谁交过来的」往上找到第一个接着聊天软件的对话，在那里也问：转交往发起的助手找，群话题往交来的助手找，中间隔几层都行。
- **平台只管收发，生命周期归 Hob**：什么时候说、说什么、怎么更新、重启以后怎么收尾都在 `outbox.ts`、`progress.ts`，只看平台有没有某个动作（`edit`、`draft`、`buttons`、`react`、`silent`），没有的换一种说法；这两个文件里不出现平台的名字。草稿在平台上是一条真消息的，编号由 Hob 存在 `channel-map.json`（`drafts`）里、每次交还给平台，重新连上时先把没收尾的拿掉（`sweep`），平台不用自己记。`server/test/channels-progress.test.ts` 的每一条都跑两遍，内置平台一遍、经过插件通道一遍，结果要一样。
- **收**（`inbox.ts`）：依次看是不是配对码、命令（`commands.ts`，选单就是一张只有选项的卡片）、在答卡片，都不是才进对话。一条线路排着没处理的有上限，满了后来的不收，在线路上写明。附件边收边写盘，不整个放进内存；一个最多 100 MB，边收边算进他的空间，太大、放不下时马上停，不留半个文件，在聊天里说原因。
- **话题**（`mirror.ts`）：有话题串的平台，每个串记着平台上现在的名字和开关状态，和 Hob 的一比就知道改哪边，断线期间的变化连上以后补齐。没有的平台记一个「现在说的话题」。
- **平台推消息的网址**：`/api/channels/hook/<线路 id>` 不看登录，请求交给平台的 `webhook`（去掉 `cookie`），由平台验签。回什么由插件定，而这是 Hob 自己的域名：响应头只留 `content-type`，再固定加上不让浏览器执行任何东西的 `content-security-policy`，插件没法借它给别人看一个能操作 Hob 的网页。
- **多用户**：不看登录的网址都带上是谁的，推送是 `/u/<用户 id>/api/channels/hook/…`，单张卡是 `/card.html?t=<票>&u=<用户 id>`；Hob 的网址由管理员定，用户改不了。没人用的服务会停掉（`isIdle`）：平台推到网址的线路照停，来了消息再加载，等线路开好才交给平台；要一直连着才收得到消息的线路（没有 `webhook`）让这个人的服务一直开着。
- **Telegram**（`telegram.ts`）：发的是普通消息，粗体、列表、代码、引用、链接用它的 HTML 写法；不用它的富消息（`sendRichMessage`），那种表格和标题不好看。一条最多 4096 个字，图下面的说明 1024 个。有的图它不肯当照片收，改成文件再发。边写边显示用 `sendMessageDraft`，只有私聊有，正式的一条到了草稿自己消失；它和「正在输入」合着算，30 秒最多 40 次，所以有草稿时不发「正在输入」。收消息用长轮询。接的对话分话题时，自己打开机器人的话题开关，但不让用户自己开串（不然他在主界面说的每句话、发的每条命令都会另开一个串），新话题用 `/new`；私聊里的串关不了，Hob 里关掉的话题在那边留着；串在那边删了没有通知，下次往里发才知道，那时关掉话题。群里只理点了名的、回复它的和命令。
- **飞书**（`feishu.ts`、`feishu-socket.ts`）：国内版和国际版（Lark）是两套地址、同一套接口，凭据是哪边的就用哪边。收消息和按按钮走一条长连接，不用公网地址；没用官方 SDK：一加载多占 60 MB 内存，也不走 Hob 设的代理。没有按钮和输入项的发成富文本（`post` 的 `md`），有的才发成卡片（JSON 2.0）；这两种改的时候是两个接口，先按卡片改，不是卡片再按富文本改。边写边显示用 CardKit 的流式卡片：先建一张卡片实体发出去，之后只改里面那块文字（`sequence` 每次要更大），写完在原处换成定稿并关掉流式，所以这样的回复是卡片，不是富文本。它要 `cardkit:card:write` 权限，没有的写进 `notes`，改成写完几段发几段。字里的特殊符号写成 `&#编号;`，卡片只认这一种。一张卡最多 200 个元素，下拉的每个选项都算；输入框最多 1000 字，先填好的字更长就不用输入框。按下先问一句的按钮放在表单里才管用。按按钮要在 3 秒内回话，过了就改成发一条。扫码会新建一个应用并开好权限和订阅（`ADDONS`）；重新登录带上原来的 App ID，还是同一个。自己填应用的，版本没发布也先接上：飞书后台选长连接时要求已经连着。取令牌返回 21001 是飞书不让这个账号的应用调接口（个人账号、豆包账号常这样），扫完当场说清楚，不接线路。私聊里不能分串：接的对话分话题时建一个只有他和机器人的群，每个话题是一条消息下面的串，串的编号就是开头那条消息的编号；关不了，删了也没有通知。没有「正在输入」，在用户那句话上贴一个打字的表情，回了就拿掉。别的群里只理点了名的。
- **微信**（`weixin.ts`）：照腾讯官方插件的 iLink 接口写，扫码登录、长轮询收消息、只有私聊。它只让机器人回话：用户说过一句以后的一天里能发十来条，超了返回 -2，等他再开口；这种就是 `later`。它说成功却不给消息编号的，用户在微信里看不到，当没发出去。重新登录时带上现在的凭据，还有效就不换新的：反复换，微信会开始丢消息。它的 Markdown 见到 `<` 会吞掉后面一整行，换成全角的。
- **插件**（`plugin.ts`）：内置平台和插件用同一套接口。清单的 `extensions["com.hob.plugins"].channel` 写要填什么、会什么，收发是标了 `_meta["hob/channel"]` 的工具，不会出现在助手的工具里。插件随时可能断开、更新，方法有没有每次用到时现看。装上、停用、更新以后，用着它的线路自己跟着开停。写法见 `hob-guide` 技能的 `channel-plugins.md`。
- **在对话里接入**（工具 `connect_channel`，`setup-cards.ts` 的 `askChannel`、`watchChannels`）：卡上只记平台、接到谁和建好的线路编号；凭据从卡片直接交给渠道接口，不进卡片、事件和模型看到的文字。界面看卡上有没有线路、线路配没配对来决定画哪一步，所以换台设备、Hob 重启后都接得上。扫码登录按卡片只有一次，几台设备看到同一个二维码；卡片发出 10 分钟后要用户点「重新开始」才去要新的，翻到旧消息不会自动去登录。线路认了主人并且在线，卡自己完成。取消会删掉这张卡建的线路；同一平台再发一张，旧卡作废，建好的线路带到新卡上。对话已经接着别的线路时工具直接报错，不发卡。
- **界面**：填凭据、登录、配对三步在 `ChannelConnect.tsx`，设置页和接入卡共用。设置 → 渠道（`ChannelsSettings.tsx`）、对话右栏的「渠道」行（`ChannelRow.tsx`）。平台报什么就画什么，常见平台的图标在 `channel-icons.tsx`，别的由插件带。
- **检查**：`server/test/channel-check.ts` 拿一份能力，把各种卡片都发一遍，查有没有丢内容、超限制，再像用户一样把每张表单填完交上去；新平台都要过。两个示例插件在 `server/test/fixtures/channels/`。

## 国际化

- 界面语言保存在 `settings.json` 的 `general.locale`，取值为 `zh-CN` 或 `en`。旧安装已有默认内容时启动补成 `zh-CN`；新安装在登录页按 `localStorage`、浏览器首选语言和登录页切换确定语言，登录后第一次 bootstrap 写入设置，服务端这时才建默认规则、Hob 的职责和敏捷团队。服务端的 `t()` 跟着设置里的语言（启动时和每次改设置时设置）。前端同时保存 `hob.locale`，并同步 `<html lang>`。
- 默认规则、主助手职责和敏捷团队只在语言第一次确定后创建，使用当时的语言；之后切换语言不会改写这些用户数据。老安装已有内容保持原样。
- 翻译使用共享的 `shared/i18n.ts`：中文原文作为键，`t()` 在渲染或调用时执行，英文缺词条时回退中文。英文词条分文件：共用的在 `shared/i18n-en.ts`，前端各区域在 `web/src/i18n/en/`，服务端在 `server/src/i18n/en/`，各自的 `index.ts` 用 `addEnglish()` 并进总表；完整性测试检查词条、可见中文和待翻译名单。日期、时间和 cron 文本按当前语言格式化。

## PWA 与推送

- 可安装：`web/public/manifest.webmanifest`（Hob，standalone）+ `web/public/icons/` 的图标（192 / 512 any、512 maskable、apple-touch-icon 180、favicon 32）。图标由 `node scripts/make-icons.mjs` 把 hob 像素火苗截图生成，出图提交进仓库。
- Service worker（`web/public/sw.js`，手写，无依赖）：导航 network-first（断网回退缓存的 index.html），`/assets/*`、`/icons/*`、`/fonts/*` cache-first，`/api/*` 一律不拦不缓存。只在生产构建里注册（`web/src/pwa.ts`）。新版本装好或服务端 `dist/web` 切换后不自动刷新，在不打扰的位置提示「刷新」控件（桌面在竖栏底部、手机在右下角），点了才 `skipWaiting` 并刷新。
- iOS：`env(safe-area-inset-*)` 给列表页、对话页输入框、全屏页头部留出安全区。
- Web Push：`web-push`，VAPID 密钥首次用时生成，和订阅一起存 `system/push.json`（在库里是密文）；subject 是 `mailto:` + 设置 → 通知里填的邮箱，没填用 Hob 的项目主页（Apple 不认 `mailto:…@localhost`）。推送只来自助手：助手出审批（该助手开了“需要我回答或做完时通知我”）、助手回合把一件事做完或失败时发出；任务的提问、结束都只交给助手，不直接推给用户，任务的提问也不计入首页和助手头像的「等你确认」。标题是助手名，点开跳 `/?a=<助手id>`；助手话题跳 `/#/chat/<助手id>/topic/<话题id>`；群里提的问题跳群聊页 `/#/group/<gid>`。发不发：客户端正聚焦看着这个对话（或兼容未报 target 的旧客户端）就不推；没有任何客户端在前台时马上推；有客户端在前台但停在别的对话或首页上，先记下来，等 2 分钟（常量 `PUSH_DEFER_MS`，只在内存里，重启丢掉）到点再看一眼，调用方传进来的判断说已经不用了就丢掉——对话看还有没有未读，审批看还是不是 `pending`，交互卡片看还是不是 `open`（`push.ts` 不认对话类型）；等待期间同一个对话又来了新的，只留最新的那条。推送带对话的 target 作 `tag`，`sw.js` 用它作通知的 `tag` 并 `renotify: true`，同一对话在通知中心只留最新一条，替换时照样提醒。iOS 不让静默推送撤回已经显示的通知，所以页面回到前台（启动、`visibilitychange`、重新聚焦）时取 `registration.getNotifications()`，按通知里的地址找回对应的对话（`shared/push-target.ts` 的 `targetOfPushUrl`），已经没有未读的 `close()`，还有未读的和认不出对话的留着（群列表比助手晚到，到了再收一遍）；打开某个对话时也把这个对话的通知收掉。推送服务回 404/410 或 Apple 的 `VapidPkHashMismatch`（订阅用的是旧密钥）的订阅自动删掉，其他失败写日志，「发送测试通知」如实显示原因；页面开推送时浏览器里现有订阅的公钥对不上，先退掉再重订。页面里不再用浏览器 `Notification` 提醒。
- 实时活动（iOS 应用）：设备记录上另存两个中转地址（开一个新的、更新当前这个），由 `PUT /api/push/live` 登记。`live-activity.ts` 把在跑的任务合成一条发过去：有任务跑满 2 分钟且没有客户端在前台时开，进度 15 秒合并一次，等用户处理和恢复进行立刻发，全部跑完结束；更新地址失效（划掉了）这一轮就不再开。苹果要求实时活动明文，所以外面只有状态、进度和时间；任务名、任务和对话编号和通知一样用这台设备的密钥加密，放在 `sealed` 里，由手机上的小组件解开，中转和苹果看不到。

## 前端

- 样式档位写在 `web/src/styles.css` 开头的 `:root` 里，写新样式一律用档位，不写 px 字面值；确实特殊的尺寸（页面级大标题、头像与图标、图表、动画位移）才留在原处，并在那一行注明为什么。

  | 类别 | 档位 | 用在哪 |
  |---|---|---|
  | 字号 | `--fs-xs` 11 · `--fs-sm` 12 · `--fs-md` 13 · `--fs-base` 14 · `--fs-lg` 15 · `--fs-xl` 20 | 角标与标签、说明与时间、按钮与列表次要文字、正文与表单、消息正文与区段标题、大数字 |
  | 间距 | `--sp-1` 2 · `--sp-2` 4 · `--sp-3` 6 · `--sp-4` 8 · `--sp-5` 10 · `--sp-6` 12 · `--sp-7` 14 · `--sp-8` 16 · `--sp-9` 20 · `--sp-10` 24 | padding / margin / gap；主尺是 4·8·12·16·24，中间几档是界面本来就在用的值（并到 4px 网格会让整页挪 2px） |
  | 圆角 | `--r-sm` 6 · `--r-md` 10 · `--r-lg` 14 · `--r-xl` 18 · `--r-pill` 999 | 标签与小键、按钮与输入框与列表行、卡片与气泡、对话框与底部面板与整块画布、胶囊与开关 |
  | 墨色透明度 | `--tint-1` 4% · `--tint-2` 7% · `--tint-3` 12% | `color-mix(in srgb, var(--text) var(--tint-n), …)`：悬停底纹、选中、需要看清的描边 |
  | 层级 | `--z-base` 1 · `--z-float` 20 · `--z-menu` 50 · `--z-dialog` 1200 · `--z-toast` 1300 | 页内层叠、页内浮层与全屏预览、菜单、对话框遮罩、toast 与拖动幽灵 |
  | 阴影 | `--shadow-xs` / `--shadow-sm`（明暗各一份） | 小件抬起、整块画布的一层薄影；菜单、对话框、toast、右栏的投影强度各不相同，保留字面值 |

  颜色仍是原来那套语义色（`--bg` `--text` `--accent` 等，五套配色 × 明暗），阴影和发丝线跟着明暗走，尺寸档位只有一份。
- 照 `docs/design/v2/index.html` 做（那是唯一的视觉真相源：CSS 变量、尺寸、组件都直接搬）。截图 `s1~s6.png` 是验收对照。
- 桌面主区域有**两种界面样式**，在设置 → 外观 →「界面样式」里换，默认是**圆角**：圆角时左栏铺在暖灰外底上，对话区、首页、右栏和设置、插件、知识库、收藏等整页的正文是内嵌的圆角画布（0.5px 发丝描边 + 分层阴影，滚动条平时藏起来、悬停才出现并上下让开 20px 不跑进圆角）；平铺时整页铺满，和以前一样。手机两种样式都是整页平铺。这项只存在这台设备的浏览器（localStorage 的 `hob.layout`），平铺挂在 `<html data-layout="flat">` 上（圆角不挂属性，所以首屏不用等脚本也不会先闪一下平铺），首屏由 `index.html` 里那段脚本先挂好；颜色由配色管，和界面样式互不影响。
- 头像：所有助手（含主助手）共用当前启用的一套头像，在设置 → 外观 →「头像」里换。**一套头像 = 形象 × 画风**：形象是这套里有哪些角色（`cast` 指向一张角色表，如「动物」；没有 `cast` 的系列自己就是一个形象，如「火苗」）；画风是怎么画（`shared/avatar-styles.ts` 的画风库：id、中英文名、制作方式 `svg` / `image`、生图后是否转成格子）。系列上可选的 `style` 记画风 id；没标 `style`、或者画风库不认识的，画风那一项用系列自己的名字（用户沿用「动物」自己做的那种，比如「毛毡动物」）；既没 `cast` 也没 `style` 的（自己设计的、插件装的）画风显示「原画风」。`groupAvatarSeries` 把登记表按形象归类：`cast` 相同的系列是同一个形象（形象名用角色表的名字），同一形象里的画风按系列在列表里的先后；形象按列表先后排，自带在前（火苗第一），然后是自己设计的、插件装的。数据仍然全在系列上（`HOB_HOME/avatars/user-*/series.json`、插件里声明的 series.json），当前用哪一套存 `general.avatarSeries`（系列 id），不迁移。系列是一份数据（`shared/avatar-series.ts`），三种 `kind`：
  - `image`：每个角色一张 256×256 的方形小图（webp，圆形裁好、外面透明，`src` 是相对 web 根目录的路径）。生图做出来的系列都是这种：不跟助手颜色变，没有眨眼这类小动作；按状态换表情靠另给每个状态的图（`expressions`，可选，没给的状态用 `src` 那张）。图放在 `web/public/avatars/<系列 id>/`，随 `dist/web` 一起发出去。
  - `pixel`（网格 + 调色板，描边色 `k`、眼睛 `e`，网格 8–48 见方）或 `vector`（每个部件一条 SVG path）。这两种要求 `colorSlots`（哪些色位跟着助手的颜色走，`primary` / `secondary`，颜色身份换系列不变）和眼睛标记（像素里的 `e` 或矢量的 `role: "eyes"` 部件），眨眼、思考、看一圈靠它跑；`expressions` 可选按状态（`idle` / `think` / `work` / `ask` / `done` / `stuck`）换眼睛或嘴，没给的退回通用小动作。网格大小按画法定：火苗是 16×16，生图规整出来的像素动物是 36×36（细节多，16 格画不下耳朵、花纹）。
  - `characters` 里每个角色有 id、名字、职责关键词、默认颜色和画法；`hob` 指定主助手用哪个角色；`supportsProps` 声明能不能叠道具。像素系列只有一个描边色（`ink`），角色自己的 `pal` 不带描边色，写画法时不用每只挑一遍：生图那批里熊猫、企鹅原先是纯黑描边，也统一成深棕 `#3a1300`，在浅色和深色底上看着都还立得住，就不给它们单开纯黑。
  - 校验 `validateAvatarSeries` 前后端共用：图片系列的路径格式（以 `/` 开头、只认 webp / png / jpg、不许带 `..`）；像素/矢量的尺寸（8–48）、颜色数、眼睛标记、描边在浅色底与身上颜色在深色底上的对比度（眼睛和眼睛所在的底色至少 2.5:1，眼睛是一整块 2×2，比单像素线条好认）；像素角色的眼睛周围得有能挪的空地（见下面 `eyeReach`）；两种都查 Hob 位、角色 id 不重复；坏数据给出逐条原因。
  - 内置五套，归成两个形象：形象「火苗」（一种画风「像素」，默认）只有火苗自己一个角色，手上那件东西在渲染时叠上去（`shared/sprites.ts` 的 `FLAME` / `PROPS` 只是画法）；形象「动物」有四种画风：「扁平插画」、「黏土玩偶」、生图出图后规整成 36×36 网格的「像素动物」（`kind: "pixel"`，走在火苗那套眼睛动画上）、「手绘动画」（`animals-anime`，在 `shared/avatar-builtin-extra.ts`，由导入脚本收进来时带上 `style: "painted"`）。动物这四套都是 16 个角色，狮子给 Hob，让用户看得出画风可以换。
  - 生图做像素系列的路子：按提示词生 16 张（`.scratch/v2/ref/avatar-gen/pixel16/gen.sh` / `batch.sh`），`convert.py` 把每张缩到 36×36、归到有限的调色板、找眼睛的位置并把眼神定成 `e`、记下眼睛底色 `eyeBg`，`check.ts` 用 `eyeReach` 检查每个方向能挪多少；`scripts/gen-pixel-animals.mjs` 把 json 搬成 `shared/avatar-animals-pixel.ts`。以后要「自己设计」一套像素系列，照这条路走：画法在 json，`art` 里 `k` 描边、`e` 眼睛、`.` 透明，其余色键对着 `pal`。
  - 助手存的是「头像 id:颜色」（`sprite`，旧数据里的 `custom` 在启动时迁掉）：头像是 `shared/faces.ts` 的 `Face`，预设头像从 PROPS 生成（id 就是道具的键，名字用 label，标志物用 emblem，手上拿的就是那件东西），自己做的存在 `HOB_HOME/avatars/faces/<id>.json`（名字、标志物、手上那件东西、哪个助手画的），自画的那份照样过 `validateCustomProp`（最多 16 行 × 16 字符、最多 6 种颜色、不能动火苗的 o y e 和描边 k、不能盖住眼睛、至少 6 个像素）。几个助手可以挑同一个头像，标志物跟着头像走、代表色跟着助手。形象只和头像有关系：每张图记着自己是哪个头像的（`face`），助手显示哪张只看它指向哪个头像，不再按形象各存一份选角。
  - 渲染走 `renderAvatar`：输出图片路径、像素行/调色板或矢量部件；前端 `Avatar`（`web/src/sprites.tsx`）对图片系列直接画 `<img>`（填满头像圆、不叠圆底色、不做眼动），像素/矢量画成 SVG，动起来时眼睛单独一层。群头像（成员头像叠成一簇）、草稿卡、右栏、任务详情和收藏都跟着当前系列走。
  - 像素系列按每个角色的外框缩放进画框（`PIXEL_FRAME_FILL = 0.85`）：外框是非透明像素的包围盒，最长边占画框 85%，外框中心对齐画框中心。头像圆是画框的内切圆（`.av svg` 占圆的 78%），算下来外框最长边约占圆直径 66%，耳朵、鬃毛、角这些伸到外框角上的部分也不会出圆（实测最远的猫头鹰到 0.57，圆半径 0.64）；每个角色按自己的外框缩放，兔子、乌龟并排看着一样大。外框从画法算，不写死内置的 16 只，插件装来的、自己设计的像素系列同样适用；火苗不变（它本来就在 16 格里留了边）。没有圆底的 free 用同一个画框，眼睛位移按格算，跟着缩放一起变小。
  - 图片系列没有五官可动，改整张图轻轻动一下（`web/src/styles.css` 的 `img-think` / `img-work` / `img-home` / `img-peek`）：思考时慢慢歪头 2.5°、停一会儿回正（9 秒一轮），干活时小幅点头（上下 1.5%、±0.7°，5 秒一轮），首页和看一圈时 17 秒里只轻轻歪一下、大部分时间不动；只动 `<img>`，状态小标不跟着动，起点用同一个 `--eye-delay` 按助手错开，好几个并排不同步，「减少动态效果」时停掉。
  - 眼睛能挪多远按角色算（`eyeReach`）：左、右、上、下四个方向分开算，两只眼睛一起平移时，每个眼睛像素扫过的格子加上移动那一侧要留的一格间隔都得是 eyeBg；眼睛原图里本来就贴着某处（间距 0）的那一侧不要求额外间隔，但也不能再靠近。关键帧的位移点都在横向 ±1.4、纵向 ±1 格的矩形里（`EYE_MOTION_X` / `EYE_MOTION_Y`，改关键帧时跟着改），先每个方向单独算上限，再按四个象限查斜着的组合（左下、左上、右下、右上）：象限的角落放不下时，两轴从各自的上限按同一个比例一起缩，取还放得下的最大比例（保住斜着看的方向，不让一个轴满一个轴空），然后每个方向取所有象限里最紧的那一个；四个象限都从单轴上限起算，不按顺序互相影响，所以对称的画左右算出来也对称。渲染时四个方向各一个变量：`--eye-l` / `--eye-r` / `--eye-u` / `--eye-d`（每 1 个关键帧系数走几格，不超过 size/16）；关键帧里正 x 用 `--eye-r`、负 x 用 `--eye-l`，y 同理。火苗是参照系列：关键帧就是照它调的，道具故意画到脸边，它的步长固定是 size/16，也不查空地；其他像素角色四个方向里至少两个能挪才校验通过，否则报出哪些方向不行、会贴到什么。还有 0 的多半是画的问题：眼睛旁边或下边紧贴着描边（比如狐狸右眼右侧一格就是 `k`），不是算法扣的，改画法把那格留白就能动。生图那批里这种事由 `convert.py` 自己处理：眼睛 3×3 邻域里属于描边色、又跟眼睛连着的那几格改回眼睛底色，眼睛斜角上的孤点也并掉；新做法自己设计时照这个做一遍再跑 `check.ts`。两轴一起收也意味着一条方向会被另一条拖少：脸往上变窄的角色（鹿往上看只剩 0.4 格、松鼠 0.6 格）。这是四个方向共用一套步长换来的；要同时有满格往上和满格左右，得给斜着的关键帧单开变量，现在没做。
  - 助手设置的头像选择器（`web/src/components/Panel.tsx` 的 `SpritePicker`）不再分火苗和别的形象：一个网格，所有头像（预设加自定义），每格画这个头像在当前这一套里的图，没图的画它火苗里的样子、淡一些；当前的高亮；颜色照旧（图片系列不摆）。最后一格「＋」在能生成时出现：新做一个自定义头像（`POST /api/faces { assistantId }`）、指过去、开始画（标志物照新建助手的做法在后台写；没开始画就把原因带回来，面板上可重试）。火苗下没有「＋」。`create_assistant` 的参数不变（`sprite` 仍必填），建好以后按「缺头像时自动生成」那一节处理，工具返回里加一句事实；`set_avatar` 见工具表。
  - 设置 → 外观的「头像」分两行（`web/src/components/AvatarPicker.tsx`）：第一行每个形象一张卡（摆主助手和两三个别的在用头像、形象名、有几种画风），点一下只是切到这个形象看它的画风，不立刻换；第二行是这个形象已经有的画风，每张卡摆主助手在这个画风下的图（按 face 取），点一下就把 `general.avatarSeries` 换成那一套（所有助手一起换），正在用的那张有选中标记。下面两个入口：「看这一套的全部头像」进当前形象的系列详情页，「设计一套新的」进设计页（一句话 → 选角 → 定基准 → 画其余的，见「自己设计一整套系列」）。草稿照样标「设计中」，点了进设计页接着做；没加载的系列在下面说清哪里不对。详情页（`#/settings/appearance/series/<系列 id>`）网格列的是这一套里的头像，不是助手：有助手在用的排前面（主助手的第一），格下写用它的助手名（几个用顿号连、放不下截断）；没人用的排后面不写字；有助手在用、这一套里还没有图的画淡一些的火苗占位，算缺图。点一格弹出 128 的大图：有图的「重画」、缺图的「生成」；这套不能生成就没有按钮，图像生成没配置时换成说明和去设置的链接。底部是「使用」/「正在使用」，有缺图且能生成时加「生成 n 个」。生成过程在对应位置展开进度卡（角色 → 出图 → 规整 → 检查，每步带产物，重画追加一组原因）。
- 桌面导航与多话题二级页：最左边一条竖栏（照 Slack 电脑版），上面首页、动态、应用、收藏、知识库、插件，最底下设置（插件有可更新、Hob 有新版本时各自带一个绿点）；多用户时最底下是登录的账号的头像，点开最上面是名字和邮箱（点了进账号），下面是设置和退出登录，绿点也在头像上。竖栏的「首页」管对话列表这一栏：左栏是对话列表，右边没打开对话时是首页（`Home`），在列表里点一个对话就换成对话，点竖栏「首页」回到首页，两种情况竖栏都选中「首页」。动态（`FeedPage`，宽屏两列错落排，`Masonry` 按先后放进较矮的那列，读起来从左到右；这一趟打开时没看过的一直带绿点，划进画面就记成看过、竖栏的数马上减）、应用、收藏、知识库、插件、设置都是整页，不带对话列表，竖栏固定在最左边。左栏只放对话列表（置顶大头像可按住拖动换位置，先后存助手和群的 `pinOrder`，下面是分组列表、收起的助手），中间对话，右栏（正在做 + 定时 / 定时编辑 / 规则 / 模型 / 助手与群设置，可收起）。多话题助手和群共用二级页交互（桌面左栏切为 `AssistantSidebar` / `GroupSidebar`，手机在列表页和对话页之间增加 `"topics"` 话题列表页 `MobileAssistantTopics` / `MobileTopics`），列出主对话/综合、进行中话题（群话题置顶的排前）和已关闭话题；多话题助手新建话题先进入空白输入页、发出首句才真正创建。首页列表不展开话题行，由 `web/src/home.ts` 把主对话与各话题的未读数、忙闲、待答审批和最近一条汇总到首页助手行（单会话助手行为不变）。助手设置页提供单向「对话方式」切换及确认框，草稿卡显示对话方式。
- 路由（`web/src/route.ts`）：`#/chat/<aid>[/<右栏页>]`、`#/chat/<aid>/topic/<tid>[/<右栏页>]`、`#/group/<gid>[/<右栏页>]`、`#/settings[/<分栏>]`、`#/plugins[/<id|market|new>]`、`#/knowledge`、`#/stars`；右栏子页支持 `topicRules`、`topicModels` 等。
- 右栏按当前会话呈现：群综合与多话题助手主对话汇总全部话题（标注话题名），在这里改设置改的是上级；群话题与助手话题右栏仅显示本话题的任务、定时、知识库产出（`exact` / `topicId`）、规则页（`topicRules`，展示跟随/改过/本话题及停用的上级规则并支持恢复跟随）、模型页（`topicModels`）和云桌面状态（`panelDesk`）。群右栏成员行显示头像忙闲圆点与生效的模型下拉框；成员详情页（`GroupMemberModels`）只展示/编辑单条「模型」行及当前生效来源。
- 设置页：通用、服务商、模型、记忆、图像生成、联网搜索、技能、任务、消耗、后台功能、通知、关于都是真页面；旧地址 `#/settings/push`（动态、主动联系原来在这里）仍打开通知页，页上写一句已移到后台功能；MCP 服务从插件页管理，旧的 `#/settings/mcp` 地址跳到 `#/plugins`。
- 手机（宽 < 768px）：底部一颗悬浮的玻璃胶囊标签栏，五个标签——首页、对话、动态、应用、我（多用户时最上面是自己的账号，下面是收藏、知识库、插件、设置），电脑竖栏没有单独的「对话」（并在首页里），手机「我」里的收藏、知识库、插件、设置在电脑竖栏上直接摆出来；切走的那页只是藏起来，回来时滚动位置还在，对话、设置这些整页盖上来时标签栏被盖住。首页是 `PhoneHome`（问候和日期、三个数字方块、一句话入口和推荐胶囊、等你处理横滑卡、进行中和今天的分组），不照搬电脑的模块。标签下面还是列表页（顶部在跑的任务行 + 助手）、话题二级页（群与多话题助手）和对话页。
- 浅色为主，深色按系统或设置切换（index.html 里的 `.dark` 变量）。
- 不用 UI 组件库、不用 CSS 框架；React + 手写 CSS。

## 定期备份与恢复（`server/src/backup*.ts`）

- **备份内容与排除**：打包 `HOB_HOME` 下按 `settings.backup.categories`（默认包含全部六类：对话和任务记录、知识库、头像和形象、技能、应用、设置和密钥）勾选的数据、`assistants/*/apps.json`（含已归档助手）登记的应用目录（位于 `HOB_HOME` 之外的也会分别打进 `apps/<assistantId>/<appId>/`），以及不属于六类且不在排除规则里的「其他」文件（一类都没选时仅打「其他」），并附带一份记录版本、创建时间、实际包含的数据类别、文件数、原始大小与应用映射的 `manifest.json`。一律排除 `cache/`、`local/`（及位于 `HOB_HOME` 内的自定义 `HOB_USER_TOOLS_DIR`）、`backup-*`、`.restore-pending/`、任意位置的 `node_modules/`、`.venv/`、`__pycache__/` 以及本地备份目标目录自身；`assistants/*/work/` 由 `includeAssistantWork` 控制、`assistants/*/jobs/*/work/` 由 `includeJobWork` 控制（默认均关闭，后者开启后仍排除 `node_modules/`、`.venv/`、`__pycache__/`；任务 `files` 里位于工作目录内的交付文件在备份对话和任务记录或开启 `includeJobWork` 时始终备份；应用目录不受 `includeAssistantWork` 影响单独备份）。
- **打包与加密格式**：使用纯 Node 流式 USTAR + PAX 写入器（`server/src/backup-tar.ts`）直接流式打入 gzip 与加密管道（无需外部 GNU `tar` 或在 `os.tmpdir()` 写中间临时包，兼容 Linux 与 macOS）。定时备份默认关闭（`settings.backup.enabled = false`，已存在配置照旧保留不迁移），加密默认开启（口令存 `secrets.json` 或由 `HOB_BACKUP_PASSWORD` 覆盖，不回显，设置页可下载包含口令、目标与恢复命令的恢复说明 `hob-recovery-kit.txt`）；启用定时备份时服务端校验必填目标项与加密口令，缺失则拒绝保存并说明缺项。加密包命名 `hob-backup-<时间>.tar.gz.enc`（不加密为 `.tar.gz`），文件结构为 `[8B magic "HOBBAK01"][1B version=1][16B salt][12B nonce][AES-256-GCM 密文][16B authTag]`，由 `scrypt`（N=16384, r=8, p=1）派生密钥，37 字节文件头作为 GCM AAD 参与认证。
- **备份目标**：支持四种目标（一次只配一个，写入均先写临时名再改名 / S3 流式分片上传，不写本地临时副本；WebDAV 不支持分块时才临时落盘）：
  - **本地目录**（含挂载的 SMB/NFS）：校验禁止设为 `HOB_HOME` 本身、内部或上级目录；可通过 `HOB_BACKUP_DIR` 环境变量覆盖目标类型和路径。
  - **SFTP / SSH**：通过系统 `ssh` 管道流式传输并管理远端包（私钥或密码存 `secrets.json`）；首次连接需在界面确认主机指纹，随后写入临时 `known_hosts` 做严格校验，指纹变化拒绝连接。
  - **S3 兼容存储**：使用 `fetch` + 手写 AWS SigV4 签名，支持 `PutObject`（大文件流式分片上传）、`ListObjectsV2`、`GetObject` 与 `DeleteObject`。
  - **WebDAV**：使用 Node 原生 `node:http` / `node:https` 与 HTTP Basic 认证（密码存 `secrets.json` 键 `backup:webdavPassword`）。上传先 `PUT` 到 `<名字>.part` 再 `MOVE` 改名，目录不存在时 `MKCOL` 逐级创建；每次备份/测试先以小文件探测 `Transfer-Encoding: chunked` 流式上传并 `PROPFIND` 核对大小，不支持（411/501 或落盘空文件）时写到 `HOB_HOME/cache` 临时文件再带 `Content-Length` 上传并在传完删除；跟随最多 5 次同主机重定向并拒绝跨主机与 HTTPS 降级重定向；自签名 HTTPS 证书首次测试连接取出 SHA-256 指纹供界面确认并固定在 `webdav.certFingerprint`，之后每次握手校验指纹一致性。
- **计划、保留与通知**：按 `settings.backup.time`（默认每日本地时间 `04:00`）用 `croner` 调度；并发互斥（运行中再触发提示「正在备份」）。每次新备份成功上传后按 Borg 思路清理超出份数的旧备份（默认保留最近 7 天每日、4 周每周、6 个月每月），`hob-backup-pre-restore-*` 单独保留最近 3 份，其他非 Hob 文件一律不删。失败时经推送与主助手提醒一次（同一原因每天最多一次），恢复后提醒一次。各处 `.jsonl` 读取均容忍末尾半行截断。
- **恢复**：运行中的 Hob 不直接覆盖在线文件。界面「设置 → 存储与备份 → 恢复」先为当前数据生成 `hob-backup-pre-restore-<时间>` 快照（保留最近 3 份），再按用户勾选的类别（从 `manifest.json` 实际含有的类别中选择；备份版本更新时需二次确认）流式解包暂存到 `HOB_HOME/.restore-pending/`（可在重启前取消）。`boot.ts` 与 `startHob` 在加载数据与布局迁移之前执行 `applyPendingRestore`，共用打包时的同一套排除规则（`server/src/backup-scope.ts`）与 manifest 记录的 `includeAssistantWork`，只清理与替换属于备份覆盖范围的条目，绝不删掉 `cache/`、`local/`（及位于 `HOB_HOME` 内的自定义 `HOB_USER_TOOLS_DIR`）、`backup-*`、`assistants/*/jobs/*/work/`、未备份的 `assistants/*/work/`、`node_modules/`、`.venv/`、`__pycache__/` 或未选中的应用目录；勾选「应用」时先将原应用目录挪开再恢复并记入 `system/last-restore.json`；中途失败则保留 `.restore-pending` 并阻止启动。无界面或新机器恢复走命令行 `hob restore <备份文件或 URL> [--only <类别>] [--cert-fingerprint <sha256>] [--yes]`（URL 带用户名时从 `HOB_WEBDAV_PASSWORD` 或交互输入读取 Basic 认证密码），启动前校验 `system/hob.lock` 确认 Hob 未在运行。
## 清理（`server/src/cleanup.ts`）

定期清理与存储空间统计在后台运行，由 `CleanupService` 统一负责：定期清理总开关（`settings.cleanup.enabled`）默认关闭（已存过的照旧不迁移），三类按类别开关（`jobWork`、`cache`、`migrationBackups`）默认开启；Hob 启动后 5 分钟运行一次，之后每小时按 `croner` 触发（`0 * * * *`）；一次只运行一趟，每次清理结束在日志里记录删了哪些任务工作目录、各自释放的大小和原因。删除操作逐个执行并在间隙让出事件循环，不在任务结束那一刻同步删目录。

- **任务工作目录删什么、留什么**：
  - 只删 Hob 为任务建的默认工作目录（`store.workDirPath(jobId, assistantId)`，即 `assistants/<id>/jobs/<任务>/work` 或已归档助手下的对应目录）；删前通过 `lstatSync` 和 `realpathSync` 双重校验，必须确实落在受控的 `work` 路径下，对不上或本身为符号链接时跳过并记日志（服务器版的工作目录本来就是 Hob 建的链接，指到 `workspace/` 里对应的目录，删除由容器里的程序做）；工作目录里面的符号链接只解除链接本身，绝不跟随删除目标。
  - 任务指定了外部 `cwd`（用户或助手自己的目录）时，那个外部目录永远不碰，只清理它自己的默认 `work/` 目录。
  - 保留 `job.json`、各轮报告（`report.md`、`report.round-*.md`）、步骤输出（`steps/`）、`worker.jsonl` 会话文件，以及 `job.files` / `reportPath`（含各轮 `rounds`）里位于工作目录内的交付文件；只删工作目录内其余的中间产物，删后在任务记录写下 `workCleaned: { at, reason: "age" | "disk", bytes }`。
- **怎么算到期与水位**：
  - 到期：任务进入结束状态（`done` / `failed` / `stuck` / `stopped`）之后超过保留天数（`settings.cleanup.jobWorkDays`，默认 7 天，范围 1–90）；任务被接着做又结束一次后，按新的 `endedAt` 重新计时。
  - 水位兜底：每次扫描在按时间清理之后检查两条水位——所有任务工作目录合计超过 `jobWorkMaxGb`（默认 20 GB），或 `HOB_HOME` 所在磁盘剩余空间低于 `diskFreeMinPercent`（默认 10%）；任意一条超限时，忽略保留天数，按 `endedAt` 从早到晚清理未受保护的任务，直到两条都回到线以下。两条水位仅作用于任务工作目录，`cleanup.jobWork` 关掉时水位也不删除任务工作目录。
- **永远不删（钉住与保护）**：
  - 未结束（`queued` / `running` / `waiting`）或正在执行技能沉淀/收尾的任务；
  - 用户在任务详情打开「保留工作目录」开关钉住的任务（`job.keepWork: true`，已清理的任务不再显示这个开关）；
  - 工作目录内包含任意助手 `apps.json` 里登记的应用 `dir` 的任务；
  - 助手工作目录（`assistants/*/work`）、对话记录与知识库都不参与自动清理。
- **接着做时怎么处理**：
  - 工作目录被清理过的任务再次通过 `reply_job` 或界面「继续输入」接着做时（`jobs.ts` `reply`），先清除 `workCleaned` 并重新建好空的默认工作目录（若里面原本留有交付文件则继续保留），同时在发给 worker 的消息开头写明：「这个任务的工作目录在 X月X日 清理过，之前下载、解包、编译的中间文件已经没了，交付文件还在。需要的东西重新获取。」
  - 读取任务工作目录接口（`GET /api/jobs/:id/files`）、`check_job` 与 `router.ts` 权限根路径计算改用只读 `store.workDirPath`，避免查看已清理任务时重新把空 `work/` 目录建出来。
- **缓存与迁移备份**：
  - `cleanup.cache` 开启时，`HOB_HOME/cache/` 下的每个一级条目按递归最新修改时间判断，超过 30 天未动即删；删完后合计仍超过 5 GB 时，按最新修改时间从旧到新继续清理直到回到 5 GB 以下（活跃刷新中的 `plugin-sources`、活跃桌面会话的 `playwright` 跳过）。
  - `cleanup.migrationBackups` 开启时，只有 `layout.json` 确认已到 v2 布局（`isCurrentLayout`）、目录名为 `backup-v1-*`、`backup-json-*` 或 `system/backup-vault-*` 且包含 `.hob-backup.json` 标记、并且标记里的 `createdAt` 超过 30 天的迁移备份才会被删除；迁移未完成或无标记的备份（含 `backup-*`）一律保留，只计入存储占用。
- **存储与备份页面与接口**：
  - 设置 → 存储与备份（`#/settings/storage` 定位到占用块，旧地址 `#/settings/backup` 同页打开并定位到备份块）按「占用、备份、自动清理」三块排开：
    1. **占用**：展示磁盘总量/剩余、进度条、「X 分钟前统计」和刷新，以及按大小从大到小排列的各类数据占用清单（只读，无开关；与 `server/src/backup-scope.ts` 的 `categoryForHomePath` / `storageCategoryForHomePath` 同源，不到总量 1% 的小类并入最后一行「其他」；占用统计在后台异步计算并缓存到 `system/storage-stats.json`，打开页面直接读缓存，不阻塞页面）。
    2. **备份**：未设置好目标或口令时仅显示说明、「设置备份」和次要入口「从备份文件恢复」；展开表单依次配置目标、加密与口令、备份时间与保留策略、以及仅列可选类别的「备份哪些」（不含缓存、迁移旧备份与其他）。设置好后展示一句摘要和总开关（「已暂停」时不显示定时计划），配合「立即备份」「恢复」「修改设置」（备份档案数放在「恢复」内）。
    3. **自动清理**：总开关打开后才显示任务工作目录、缓存、迁移留下的旧备份三项勾选与各自规则/占用（保留天数、工作目录上限和磁盘剩余下限放在任务工作目录项下；勾选任务工作目录却未纳入备份时给出提示并支持一键跳到备份设置），末尾放「立即清理」与 `lastCleanup` 结果。
    4. **报错显示**：备份与清理的 `lastError` 仅在总开关开启且 `lastErrorAt` 晚于最近一次成功、最近一次修改设置（`lastConfigChangedAt`）和最近一次打开总开关（`lastEnabledAt`）时显示。
  - HTTP 接口：`GET /api/storage`、`POST /api/storage/refresh`、`POST /api/storage/cleanup`、`PUT /api/jobs/:id/keep-work`、`GET/PUT /api/backup`、`POST /api/backup/{test,run,inspect,restore}`、`DELETE /api/backup/restore`、`GET /api/backup/{recovery-kit,archives}`。

## 部署与上线

- **判断「只改了前端」的规则**：对比本次上线与上次上线之间的文件变更。只改了 `web/`、`docs/`、`.scratch/` 时算「只改了前端」，无需重启服务；改了 `shared/`（前后端共用契约）、`server/`、`bin/`、`scripts/`、`package.json` 或依赖锁文件等任何一项时，都算动了服务端，需要重启服务。
- **只改前端（不重启直接切换，`scripts/build-web-release.mjs`）**：
  - 执行 `npm run build:web-release`：先把前端编进 `dist/web-releases/<构建号>/` 的临时目录，确认生成 `index.html` 后，通过软链接 + `rename` 原子切换 `dist/web` 指向它（构建失败时 `dist/web` 保持不变）。首次从真实目录切换为软链接时，会先把旧目录内容备份进 `dist/web-releases/` 再切换。
  - 默认保留最近 3 个版本目录，更早的自动清理；服务端静态中间件（`server/src/http.ts`、`server/src/web-release.ts`）在当前 `dist/web` 找不到 `/assets/*` 时回退到最近保留的 `dist/web-releases/`，确保已经打开的旧页面按需加载旧 chunk 不会 404。
  - `npm run build`（以及 `prepack` / npm 打包）会在构建前清理软链接，照旧输出普通目录 `dist/web`，不影响命令行安装与正式打包。
  - 服务端监听 `dist/web` 指向变化并通过实时通道广播 `web-update`（重连时也由 `GET /api/bootstrap` 返回 `webVersion` 比对）；前端在竖栏底部（桌面）或右下角（手机）展示紧凑的「刷新」控件，用户正在输入时不自动刷新。
- **动了服务端（部署脚本在外部等空闲再重启）**：
  - 部署属于开发流程，不侵入应用本身：应用内不改变收到消息或后台调度的行为。
  - 部署脚本在应用外面等线上空闲（没有进行中的对话轮和任务），再向进程发 `SIGTERM`（进程 PID 可从 `HOB_HOME/system/hob.lock` 读取），由 pm2 拉起新代码。
- **正常关机（`SIGINT` / `SIGTERM`）**：立即停止调度与任务、将进行中的对话回合写入 `HOB_HOME/system/interrupted-turns.json`、正在跑的任务标成失败，重启后自动续上被打断的对话轮（悬空工具调用补失败结果）或标出中断。

## 不做（v1）

多用户、邮件触发、表情回应、助手之间群聊、终端命令硬拦截（审批靠规矩 + ask_user）。

（入站 Webhook 已经有了：见设置 → Webhook，`server/src/webhooks.ts` 管地址、密钥、去重、限流；接收端是 `POST /api/webhooks/in/:endpointId`，投递走 Hob 原有的 job 机制或往会话里投一条。）
