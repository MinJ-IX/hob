# 服务器版 Hob

给几个人一起用的部署：每个人有自己的账号和数据，命令和应用在自己的容器里跑，互相看不见。一个人自己用不需要这一套，用仓库根目录的 `compose.yaml` 就够。

| 服务 | 做什么 |
|---|---|
| `hob` | Hob 本身 |
| `sandbox` | 按需给每个用户开一个容器，闲十分钟就停。只有它能指挥 Docker |
| `postgres`、`redis` | 数据库；登录限速这类临时数据 |
| `caddy` | 反向代理，自动申请证书。已经有反向代理的可以不要 |
| `s3` | 默认不开。文件加密后再留一份的地方 |

## 要准备什么

- 一台 Linux 机器，Docker 25 以上，compose 插件 2.24 以上。
- 内存：Hob、数据库和反向代理一起约 1 GB，再加上同时在用的人数乘以每人的上限（默认 1 GB，平时用不满）。云桌面另算，见下面「云桌面」。
- 两个域名，都指到这台机器：一个打开 Hob（`hob.example.com`），一个放大家做的应用（`*.apps.example.net`）。应用的域名不能在 Hob 的域名下面，不然应用能往 Hob 种 Cookie。
- 80 和 443 端口能从公网访问，用来自动申请证书。做不到的看下面「证书和反向代理」。
- 公网地址直接在这台机器网卡上的（云服务器很多是这样），开宿主机自己的防火墙，只放 SSH：`sudo ufw allow 22/tcp && sudo ufw enable`。只靠云厂商的安全组不够：用户的命令和云桌面从机器里面连这个地址，不经过安全组。80 和 443 是 Docker 开的，不用另外放行；也因为这样，ufw 管不到别的容器用 Docker 开的端口，这台机器上不要再放别的服务。

用的人互相不认识时，先在宿主机上装 [gVisor](https://gvisor.dev/docs/user_guide/install/)，用 `sudo runsc install -- --host-uds=open --allow-suid` 登记到 Docker 并重载，再在 `.env` 里填 `HOB_SANDBOX_RUNTIME=runsc`。`--host-uds=open` 让容器里的命令连得上 Hob，`--allow-suid` 让云桌面里的 `sudo` 能用。普通容器和宿主机共用一个内核，内核有漏洞时挡不住存心要出来的人。云桌面在 gVisor 上也能用，见下面「云桌面」。

## 装

```sh
mkdir hob && cd hob
docker run --rm ghcr.io/ffattiger/hob:latest tar -C /app/deploy/server -c . | tar -x
./hob.sh up      # 生成 .env，提示你填三项
nano .env        # 填 HOB_PUBLIC_URL、HOB_APPS_URL、HOB_OWNER_EMAIL
./hob.sh up
```

起来以后用你的邮箱登录，第一次的密码是 `.env` 里的 `HOB_PASSWORD`。

**把 `.env` 里的 `HOB_MASTER_KEY` 单独存一份**。存着的密钥和 S3 里的文件都用它加密，丢了就解不开。

以后改了 `.env`，再运行一次 `./hob.sh up`。要改 compose 里的东西，写进同目录的 `compose.override.yaml`；`compose.yaml` 和 `hob.sh` 升级时会换成新版带的。

## 谁能进来

默认不开放注册，只有你自己。请人进来有三种办法，挑一种：

- **打开注册**：「设置 → 多用户」里打开「开放注册」，对方打开你的地址，自己填邮箱和密码注册。等人都注册完，可以再关上，已有的账号不受影响。
- **写一份名单**：只有名单上的邮箱能注册，见下面「写一份名单」。
- **自己添加用户**：接一个登录系统，在那边加人、停人，见下面「自己添加用户」。

**开放注册时，任何能打开这个地址的人都能注册，并使用你配好的模型和服务，费用算在你的服务商账号上。** 所以默认是关的。地址能从公网打开时，用名单或登录系统，不要一直开着注册。

所有人都在「设置 → 多用户」里：看谁最近什么时候来过，停用（马上掉线，数据留着）、重设密码、删掉账号和全部数据。注册也能在 `.env` 里定死：`HOB_SIGN_UP=open` 或 `closed`，写了以后页面上就改不了。

改了 `.env`，运行 `./hob.sh up` 生效。

### 写一份名单

`HOB_ALLOWED_EMAILS=lin@example.com,example.org`，填邮箱或整个域名。上面的人随时能注册，不管注册开没开。Hob 要能确认邮箱真是他的，所以得先配好发邮件（见「发邮件」），或让他们用谷歌、GitHub 这类第三方账号登录。

### 自己添加用户

Hob 自己不能手动建账号。要由你来加人、停人，接一个支持 OIDC 的登录系统（如 Casdoor、Keycloak、Logto），公司里已经有的直接用：

1. 在登录系统里给 Hob 建一个应用，回调地址填 `https://hob.example.com/api/auth/callback/oidc`，关掉它的自由注册，有的系统默认是开着的。
2. 给自己建一个用户，邮箱和 `HOB_OWNER_EMAIL` 一样。用它登录，回到的还是你原来的账号。
3. 在 `.env` 里填：

   ```sh
   HOB_OAUTH_OIDC_ID=应用的 Client ID
   HOB_OAUTH_OIDC_SECRET=应用的 Client secret
   HOB_OAUTH_OIDC_ISSUER=https://sso.example.com
   HOB_OAUTH_OIDC_NAME=公司账号
   HOB_OAUTH_OIDC_TRUST_EMAIL=1
   ```

   `ISSUER` 后面加上 `/.well-known/openid-configuration` 应该能打开。

以后在登录系统里加的人，直接就能登录 Hob，不用打开注册。确认自己能登录以后，再加一行 `HOB_PASSWORD_LOGIN=0`，登录页就只留这一个入口。

- **停用一个人**：在登录系统里停用以后，他不能再登录，但已经登录着的还能用，30 天不用才会退出。要他马上断开，再到「设置 → 多用户」停用一次。
- **`HOB_OAUTH_OIDC_TRUST_EMAIL=1`** 是说那边的邮箱都可信。后台加的人多半不会标成「邮箱已验证」，不填这一项，你自己登录会被拒绝。那边要是能让人不经验证就改自己的邮箱，不要填：别人把邮箱改成你的，就进了你的账号。

## 发邮件（可以不配）

不配也能用邮箱和密码注册、登录，差别有三处：注册时不验证邮箱；忘了密码不能自己找回，要你在「设置 → 多用户」里点「重设密码」，把链接转给他；用密码注册的人用不上邮箱名单。

要配，在 `.env` 里填 `HOB_SMTP_URL` 和 `HOB_MAIL_FROM`，任何支持 SMTP 的服务都行。用户名和密码里有 `@`、`:`、`/` 的，要写成 `%40`、`%3A`、`%2F`。

- **[Resend](https://resend.com/docs/send-with-smtp)**：先在它那里验证发件的域名，再建一个 API Key：

  ```sh
  HOB_SMTP_URL=smtps://resend:你的API_Key@smtp.resend.com:465
  HOB_MAIL_FROM='Hob <hob@example.com>'
  ```

- **Gmail**：先给谷歌账号开两步验证，再建一个[应用专用密码](https://support.google.com/accounts/answer/185833)，16 位，去掉空格。公司或学校的账号可能没有这一项：

  ```sh
  HOB_SMTP_URL=smtps://yourname%40gmail.com:应用专用密码@smtp.gmail.com:465
  HOB_MAIL_FROM='Hob <yourname@gmail.com>'
  ```

## 大家用什么、花谁的钱

大家进来就能用，不用自己填 Key：你自己的对话模型和任务模型直接给他们用，联网搜索、图像生成、知识库的语义检索也一样，你在设置里配好了哪样就给哪样。在「设置 → 多用户」的「共用的模型」「共用的服务」里可以一个个开关。用订阅登录的模型（比如 Claude 订阅）和 Amazon Bedrock 的只能你自己用。

请求从你这边发出去，**费用算在你的服务商账号上**；别人看不到是哪一家、地址和 Key。Hob 不限制每个人用多少，要控制花费，在服务商那边给这个 Key 设上限。自己填了 Key 的人用他自己的。

## 云桌面

每个人可以有一台自己的 Linux 桌面：助手在里面开浏览器、用图形软件，本人随时能看，也能接过来自己操作。不用另外装，在「设置 → 云桌面」点「打开桌面」就有。整台服务器第一次用时要先下载镜像（约 600 MB），等几分钟；以后每次几秒就开。约半小时没有使用后停止，文件和登录都留着，占用算进这个人的存储空间；用 `apt` 装过的软件，再打开时自动装回来。

| `.env` 里的设置 | 默认 | |
|---|---|---|
| `HOB_DESKTOP_MAX` | 3 | 同时最多开几个。满了以后别人要等，闲着的会先让出来。填 0 就是不提供 |
| `HOB_DESKTOP_MEMORY_MB` | 2048 | 每个最多用多少内存。刚打开约 70 MB，开着四个常见网站约 900 MB |
| `HOB_DESKTOP_CPUS` | 2 | 每个最多用几个核 |

- **机器够不够**：内存至少要留出「同时开几个 × 每个的上限」。
- **能连到哪里**：只有公网，连不到你的内网、Hob、数据库和别人的桌面。`HOB_EGRESS_ALLOW` 里放行的网段除外。路由器上有透明代理的，看下面「网络里有透明代理」。
- **里面能用 `sudo`**，装软件不受限制。没开 gVisor 时它是普通容器，和宿主机共用一个内核，所以只给信得过的人开。
- **开了 gVisor**：云桌面默认也用它，宿主机内核要 5.16 以上。每次开桌面都先试一遍网络规则，没挡住就不开；服务启动时检查没通过的话整台服务器不提供云桌面，原因显示在「设置 → 多用户」，`docker compose logs sandbox` 里也有；改好以后运行 `docker compose restart sandbox`，它会重新检查。和普通容器不一样的地方：连内网地址是超时，不是马上被拒绝；没有 IPv6；打开慢一些，也更费 CPU。要让云桌面用普通容器，在 `.env` 里填 `HOB_DESKTOP_RUNTIME=runc`。
- **已自行部署云桌面的**：在「设置 → 云桌面」里点「使用自行部署的云桌面」，填写地址和令牌，仅对当前账号生效。

## 网络里有透明代理

路由器上装了 OpenClash、mihomo 这类透明代理时，域名会解析成 `198.18` 开头的假地址，大家的命令和云桌面会上不了网。在 `.env` 里填：

```sh
HOB_EGRESS_ALLOW=198.18.0.0/15
```

Hob 会另外用加密 DNS 问出真地址再连，指到内网的不连。默认问 `https://223.5.5.5/resolve`；有的网站打不开，换成 `HOB_EGRESS_DOH=https://8.8.8.8/resolve`（要直接写 IP，回的是同样的 JSON 格式）。

**这种网络里，还要在路由器上加一条规则。** 透明代理会看网页请求里写的域名，再按域名决定连到哪。用户可以连一个公网地址，里面写一个指到你内网的域名，路由器就替他连进内网，Hob 这边看不出来。在代理的规则最前面，让从这台服务器来的、目标是内网的连接一律拒绝，mihomo 的写法（换成这台服务器的地址和你的网段）：

```yaml
- AND,((SRC-IP-CIDR,192.168.1.10/32),(IP-CIDR,192.168.0.0/16)),REJECT
```

加不了这条规则，就只给信得过的人用，或者把 Hob 放到没有透明代理的服务器上。

## 备份

```sh
./hob.sh backup
```

不用停机。结果在 `backups/<时间>/`：数据库导出、数据目录、部署文件。和上一份一样的文件不重复占地方，留最近 14 份（`BACKUP_KEEP`）。每天自动备份，加一条定时任务：

```
0 4 * * * cd /path/to/hob && ./hob.sh backup >> backup.log 2>&1
```

备份默认和数据在同一台机器上，机器坏了就一起没了。把 `BACKUP_DIR` 设到另一块盘，或者定期把最新一份搬到别处（用 root，保留权限）。备份里有主密钥，谁拿到都能看到所有人的数据。

## 升级

```sh
./hob.sh upgrade          # 最新版
./hob.sh upgrade 1.40.0   # 指定版本
```

先下好新镜像，再停机、备份、换版本，数据不多时停十几秒。正在跑的任务会中断，挑没人用的时候升。新版本没有正常起来（最多等五分钟），就自动退回原来的版本和升级前的数据。

升级成功、用了一阵才想退回，用 `./hob.sh restore <升级时的那份备份>`。版本和数据一起回到升级前，之后的改动不在里面。

## 恢复

```sh
./hob.sh restore          # 列出有哪些备份
./hob.sh restore <备份>
```

数据库在运行时，会先把现在的数据备份一份，再换成那一份的数据和版本。恢复以后每个人第一次打开会慢几秒。

**换一台机器**：装好 Docker，把一份备份用 root 搬过去放进 `backups/`，然后：

```sh
cp -p backups/<备份>/deploy/{.env,.env.example,*} .
./hob.sh restore <备份>
```

再把域名指到新机器。旧机器上的要先停掉，同一份数据不能两边一起跑。

**升 PostgreSQL 的大版本**：先备份，停掉所有服务并删掉 `postgres` 数据卷，在 `compose.override.yaml` 里换镜像，再恢复那份备份。

## 证书和反向代理

`.env` 里的 `HOB_TLS`：

- `auto`（默认）：第一次有人打开某个地址时自动申请。每个应用一张证书，应用的主机名会出现在公开的证书记录里。Let's Encrypt 对一个域名每周最多签 50 张，应用很多时改用 `files`。
- `files`：用自己的证书，放在 `certs/cert.pem` 和 `certs/key.pem`，要同时管 Hob 的地址和 `*.应用的域名`。换了证书运行 `docker compose restart caddy`。
- `internal`：只在内网用。Caddy 自己签，每台设备要先信任它的根证书：`docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .`。

已经有反向代理的，把 `.env` 里 `COMPOSE_PROFILES` 的 `caddy` 去掉，再把两个域名都转到 `127.0.0.1:30148`（`HOB_LISTEN`）。要保留 `Host`，带上 `X-Forwarded-For`，放行 WebSocket。

## 从单机版搬过来

原来的那个人成为主人，对话、应用和设置都在。先停掉单机版，再：

1. 照「装」做到填好 `.env`，先不要运行第二次 `up`。
2. 把 `HOB_MASTER_KEY` 换成原来数据目录里 `system/master-key` 的内容，不然已存的密钥解不开。
3. 把原来的数据目录整个抄进来（`/path/to/.hob` 换成你的；单机版用 Docker 的，换成卷的名字 `hob_hob-data`）：

   ```sh
   docker run --rm -u 0 -v /path/to/.hob:/from:ro -v hob-server_data:/data \
     ghcr.io/ffattiger/hob:latest rsync -a --chown=1000:1000 --exclude=/cache /from/ /data/
   ```
4. `./hob.sh up`，用 `.env` 里填的邮箱和原来的密码登录。

原来的数据没有动，不满意就停掉这边，重新启动单机版。有三样不一样：Claude 订阅用不了；应用换了地址；助手的命令在容器里跑，要接着用原来电脑上的项目，在「设置 → 电脑」接入那台电脑，再点「查找并绑定」，以前绑定的文件夹就都改到那台电脑上。

## 出了问题

`docker compose ps` 看哪个没起来，`docker compose logs hob sandbox` 看原因。

- **「无法启用多用户」**：`hob` 连不上 `sandbox`，看 `sandbox` 的日志。
- **沙箱满了**：同时在用的人超过 `HOB_SANDBOX_MAX`。内存够就调大。
- **有人说程序被停了，提示服务器磁盘空间不足**：数据盘剩余低于 `HOB_DISK_KEEP_GB`，沙箱服务停掉了写得最多的那个人的容器，`docker compose logs sandbox` 里有是谁、写了多少。他可以马上再打开，删掉不用的文件。数据盘是 xfs 或 ext4 的话，还能用文件系统的项目配额（project quota）管住他的目录（数据卷里的 `users/<id>`），写到上限就写不进去，Hob 替他存的对话也一样，所以给得宽一些。
- **云桌面打不开**：`docker compose logs sandbox` 里有原因。写着「网络规则没有装上」的，宿主机的内核没有 nftables，用 gVisor 时也可能是内核低于 5.16；写着「网络规则没有生效」的，规则装上了但没挡住，先看 gVisor 是不是照开头那样登记的。
- **证书申请不下来**：看 `docker compose logs caddy`。多半是域名没指过来，或者 80 端口从公网进不来。
