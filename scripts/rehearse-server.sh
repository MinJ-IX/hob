#!/usr/bin/env bash
# 真的走一遍服务器版部署（deploy/server）。要能用 docker；用自己的项目名、端口和目录，完事全部删掉。
# 用法：scripts/rehearse-server.sh <Hob 镜像> [upkeep|move-in|load]，不写就走前两段。
#   upkeep   装、云桌面、突然断电、备份、升级、升级失败退回、恢复、换一台机器恢复
#   move-in  从单机版搬过来；文件往 S3 存一份，数据盘丢了以后找回来
#   load     PEOPLE 个人（默认 10，最多 18：一个地址一小时只能注册 20 次）同时用，量内存和 CPU
# VOLUMES=<目录>：数据卷放到这个目录里，不放 Docker 自己的目录。KEEP=1：最后不删，方便看。
# RUNTIME=<Docker 运行时名>：沙箱和云桌面用它（如 runsc，要先在本机登记好）。
# HOB_MEMORY=640m、SANDBOX_MEMORY=256：机器内存紧时把 hob 和每个沙箱的上限（默认 1g 和 512）调小；全部上限加起来不到 3 GB。
set -euo pipefail
BASE=${1:?用法：scripts/rehearse-server.sh <Hob 镜像> [upkeep|move-in|load]}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export COMPOSE_PROJECT_NAME=hob-rehearsal
OURS=label=com.docker.compose.project=$COMPOSE_PROJECT_NAME
PORT=${PORT:-31530}
WORK=$(mktemp -d "${VOLUMES:-${TMPDIR:-/tmp}}/hob-rehearsal.XXXXXX")
IMAGE=127.0.0.1:$PORT/hob
# 假模型单独一张网：只放行它，别的内网照样该连不上
MODEL_NET=10.213.57.0/24
# Hob 开在宿主机的这个内网地址上，当作「装在家里」：桌面只该多连得到它这一个端口
WEB_NET=10.213.58.0/24 AT_HOME=10.213.58.1
# 这台机器在透明代理的网络里时，域名会解析成 198.18 开头的假地址；不在就是空的
FAKE=$(getent ahostsv4 ghcr.io | sed -n 's/^\(198\.1[89]\.[0-9.]*\) .*/\1/p' | head -n 1)
SECONDS=0
step() { printf '\n== [%ss] %s\n' "$SECONDS" "$*"; }

clear_all() {
  # 沙箱服务要正常停，它给用户开的容器才会一起收掉
  docker ps -q --filter "$OURS" --filter label=com.docker.compose.service=sandbox | xargs -r docker stop >/dev/null
  docker ps -aq --filter "$OURS" | xargs -r docker rm -fv >/dev/null
  docker rm -fv hob-rehearsal-registry hob-rehearsal-single >/dev/null 2>&1 || true
  docker volume ls -q --filter "$OURS" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "$OURS" | xargs -r docker network rm >/dev/null
  # 里面有容器里的用户建的文件
  docker run --rm -u 0 --entrypoint find -v "$WORK:/work" "$BASE" /work -mindepth 1 -delete
}
finish() {
  local code=$?
  if [ "$code" != 0 ]; then
    echo "!! 演练没有通过（退出码 $code）" >&2
    (docker compose ps -a && docker compose logs --no-log-prefix --tail 30 hob sandbox && docker compose logs --no-log-prefix --tail 5 caddy) >&2 2>/dev/null || true
    # 用户的容器里开着什么
    docker ps -q --filter label=hob.sandbox | xargs -r -I{} sh -c "docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' {}; docker top {} -o pid,etimes,args" >&2 || true
  fi
  [ -z "${KEEP:-}" ] || { echo "留着没删：$WORK"; exit "$code"; }
  clear_all
  docker images -q --filter "reference=$IMAGE" | sort -u | xargs -r docker rmi -f >/dev/null
  rmdir "$WORK"
  exit "$code"
}
trap finish EXIT

# 只在演练里加的：假模型、内存上限；数据卷放到指定的目录
override() {
  local volume
  cat <<YAML
services:
  hob: { mem_limit: ${HOB_MEMORY:-1g}, networks: [model] }
  sandbox: { mem_limit: 128m, environment: { HOB_APPS_URL: "http://$AT_HOME:$((PORT + 1))" } }
  postgres: { mem_limit: 192m }
  redis: { mem_limit: 48m }
  caddy: { mem_limit: 64m }
  model: { image: "$BASE", command: [node, /rehearse.mjs, model], mem_limit: 96m, networks: [model, web], healthcheck: { test: [CMD, "true"], start_period: 9s, start_interval: 1s }, volumes: ["$HERE/rehearse-server.mjs:/rehearse.mjs:ro"] }
networks:
  model: { ipam: { config: [{ subnet: $MODEL_NET }] } }
  web: { ipam: { config: [{ subnet: $WEB_NET, gateway: $AT_HOME }] } }
YAML
  [ -n "${VOLUMES:-}" ] || return 0
  echo "volumes:"
  for volume in data postgres caddy sandbox-run s3; do
    mkdir -p "$1/$volume"
    echo "  $volume: { driver_opts: { type: none, o: bind, device: \"$1/$volume\" } }"
  done
}
# 清空一个数据卷，$2 是从第几层开始删
empty() { docker run --rm -u 0 --entrypoint find -v "$1:/at" "$BASE" /at -mindepth "$2" -delete; }
# 开着的沙箱里不是主人的那些：主人的数据就在数据目录里，别人的在 users/ 下面
guests() { docker ps -q --filter label=hob.sandbox | xargs -r docker inspect -f '{{.Id}} {{range .Mounts}}{{.Source}} {{end}}' | sed -n 's|^\([^ ]*\) .*/users/u.*|\1|p'; }
# 开着的云桌面里 $1 的那个
desktop_of() { docker ps -q --filter label=hob.sandbox | xargs -r docker inspect -f '{{.Id}} {{range .Mounts}}{{.Source}} {{end}}' | sed -n "s|^\([^ ]*\) .*/users/$1/desktop .*|\1|p"; }
address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$1"; }
version() { sed -n 's/^HOB_VERSION=//p' .env; }
expect() { [ "$1" = "$2" ] || { echo "应该是「$2」，实际是「$1」" >&2; exit 1; }; }

OWNER_PASSWORD=
client() {
  docker run --rm --network "${COMPOSE_PROJECT_NAME}_web" -e SINGLE -e STATE=/state -e HOB_OWNER_EMAIL=owner@rehearsal.example -e HOB_PASSWORD="$OWNER_PASSWORD" \
    -v "$HERE/rehearse-server.mjs:/rehearse.mjs:ro" -v "$WORK/state:/state" --entrypoint node "$BASE" /rehearse.mjs "$@"
}
# 主人在「设置 → 多用户」里做的事：admin <方法> <路径> [内容]
admin() { client manage "$@"; }

# 照说明装到填好 .env：$1 是放在哪个目录
prepare() {
  mkdir -p "$WORK/$1"; cd "$WORK/$1"
  docker run --rm "$IMAGE:1.0.0" tar -C /app/deploy/server -c . | tar -x
  if ./hob.sh up; then echo "地址还没填，不该起来" >&2; exit 1; fi
  OWNER_PASSWORD=$(sed -n 's/^HOB_PASSWORD=//p' .env)
  sed -i -e 's|^HOB_PUBLIC_URL=.*|HOB_PUBLIC_URL=https://hob.rehearsal.test|' -e 's|^HOB_APPS_URL=.*|HOB_APPS_URL=https://{app}--{user}.apps.rehearsal.example|' \
    -e 's|^HOB_OWNER_EMAIL=.*|HOB_OWNER_EMAIL=owner@rehearsal.example|' -e 's|^HOB_VERSION=.*|HOB_VERSION=1.0.0|' -e 's|^HOB_TLS=.*|HOB_TLS=internal|' .env
  cat >> .env <<ENV
HOB_IMAGE=$IMAGE
HOB_LISTEN=$AT_HOME:$((PORT + 1))
HOB_HTTP_PORT=127.0.0.1:$((PORT + 2))
HOB_HTTPS_PORT=127.0.0.1:$((PORT + 3))
HOB_SANDBOX_MAX=$((${PEOPLE:-0} + 2))
HOB_SANDBOX_MEMORY_MB=${SANDBOX_MEMORY:-512}
HOB_DESKTOP_MAX=2
HOB_DESKTOP_MEMORY_MB=512
HOB_EGRESS_ALLOW=$MODEL_NET,198.18.0.0/15
ENV
  [ -z "${RUNTIME:-}" ] || echo "HOB_SANDBOX_RUNTIME=$RUNTIME" >> .env
  override "$WORK/volumes/$1" > compose.override.yaml
  rm -rf "$WORK/state"; mkdir "$WORK/state"; chmod 777 "$WORK/state"
}

build() { docker build -q -t "$IMAGE:$1" - >/dev/null; }
numbered() { printf 'FROM %s\nUSER root\nRUN sed -i "s/^  \\"version\\": .*/  \\"version\\": \\"%s\\",/" /app/package.json\n' "$BASE" "$1"; }
{ numbered 1.0.0; echo 'USER node'; } | build 1.0.0

upkeep() {
  step "准备能升的 1.1.0，和改坏了数据又起不来的 1.2.0"
  { numbered 1.1.0; echo 'USER node'; } | build 1.1.0
  {
    numbered 1.2.0
    echo "RUN echo 'import(\"pg\").then(async ({ default: pg }) => { const db = new pg.Client(process.env.HOB_DATABASE_URL); await db.connect(); await db.query(\"CREATE TABLE from_the_broken_version (id int); DELETE FROM hob_records\"); require(\"fs\").rmSync(\"/data/assistants\", { recursive: true }); console.error(\"坏版本：迁移到一半\"); process.exit(1); })' > /app/broken.cjs"
    echo 'USER node'
    echo 'CMD ["node", "/app/broken.cjs"]'
  } | build 1.2.0
  # 仓库里只放 latest，查最新版是几用；几个版本本机已经有了，不来回传一个多 GB
  docker run -d --name hob-rehearsal-registry -p "127.0.0.1:$PORT:5000" registry:2 >/dev/null
  printf 'FROM node:22-bookworm-slim\nRUN mkdir /app && echo "{\\"version\\":\\"1.1.0\\"}" > /app/package.json\n' | build latest
  docker push -q "$IMAGE:latest" >/dev/null
  docker rmi "$IMAGE:latest" >/dev/null

  step "照说明装"
  prepare site
  ./hob.sh up

  step "两个人各说一句、各在自己的容器里写一个文件"
  client setup
  client proxy
  client version 1.0.0
  client say owner "记一下口令早上的云" "收到 口令早上的云"
  client say owner "跑「echo 第一版花园 > garden.txt; cat garden.txt」" "结果是 第一版花园"
  client say guest "跑「echo 客人的清单 > list.txt; cat list.txt」" "结果是 客人的清单"
  client say guest "跑「curl -sS -o /dev/null -w '公网回了 %{http_code}' https://ghcr.io/v2/」" "公网回了 401"
  client tools guest
  step "在命令里碰不到别人的东西：文件、数据库、密钥、Docker；新出过漏洞的 socket 也开不了"
  client say guest "跑「echo \"别人的文件 \$(find / \\( -name garden.txt -o -name 'hob.db*' -o -name master-key -o -name docker.sock \\) 2>/dev/null | wc -l) 个，看得到的用户目录 \$(ls /data/users | wc -l) 个，密钥 \$(env | grep -cE 'MASTER_KEY|AUTH_SECRET|POSTGRES|DATABASE_URL|ADMIN_KEY') 个\"」" "别人的文件 0 个，看得到的用户目录 1 个，密钥 0 个"
  client say guest "跑「python3 -c 'import socket; socket.socket(38, 5)' 2>&1 | tail -n 1」" "Operation not permitted"
  # 透明代理的网络里域名会解析成假地址，直接写假地址不能绕过检查
  client say guest "跑「curl -sk -o /dev/null -w '假地址回了 %{http_connect}' https://${FAKE:-198.18.0.53}/」" "假地址回了 403"
  client app guest
  client knowledge guest

  step "名额满了：新来的人照样能说话，用到容器时说得清为什么不行"
  client enter newcomer
  client say newcomer "记一下口令后到的人" "收到 口令后到的人"
  client say newcomer "跑「echo 新来的 > note.txt; cat note.txt」" "同时在用的沙箱已经有 2 个"

  step "沙箱收掉以后，它带的卷也没了"
  local volumes
  volumes=$(docker ps -q --filter label=hob.sandbox | xargs docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' | sed '/^$/d')
  [ -n "$volumes" ]
  docker compose restart sandbox
  if docker volume ls -q | grep -Fx "$volumes"; then echo "这些卷没有删" >&2; exit 1; fi

  step "云桌面：各开各的，里面有 sudo，上得了公网和 Hob 自己的网址，连不到别的内网地址、数据库、Hob 自己的端口和别人的桌面"
  local id theirs targets="" name at
  client open_desktop guest
  client open_desktop newcomer
  theirs=$(desktop_of "$(client id guest)")
  for name in hob:30148 postgres:5432 redis:6379 caddy:443 model:8080; do for at in $(address "$(docker compose ps -q "${name%:*}")"); do targets+="$at/${name#*:} "; done; done
  targets+="169.254.169.254/80 100.64.0.1/80 $(address "$theirs" | tr -d ' ')/6080 $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$theirs")/22 $AT_HOME/22 $AT_HOME/$((PORT + 2))"
  [ -z "$FAKE" ] || targets+=" $FAKE/443"
  # 假模型那张网是放行的，它自己的地址不算
  targets=$(printf '%s\n' $targets | grep -v "^${MODEL_NET%.*}\.")
  client desktop newcomer "reach() { timeout 3 bash -c \"</dev/tcp/\$1\" 2>/dev/null; }; bad=\$(for at in $(echo $targets); do (reach \$at && printf ' %s' \$at) & done; wait); reach 127.0.0.1/6080 && echo \"连得到的内网地址：[\$bad]\"" "连得到的内网地址：[]"
  # 里面的 root 开不了原始套接字，碰不到网络规则
  client desktop newcomer "sudo perl -e 'socket(my \$s, 17, 3, 0) or print \"\$!\\n\"'" "Operation not permitted"
  client desktop newcomer "sudo apt-get update -qq && sudo apt-get install -y -qq hello >/dev/null && echo 装上了" "装上了"
  client desktop newcomer "curl -sS -o /dev/null -w 'Hob 的地址回了 %{http_code}' http://$AT_HOME:$((PORT + 1))/" "Hob 的地址回了 200"
  client desktop newcomer "curl -sS -o /dev/null -w '公网回了 %{http_code}' https://ghcr.io/v2/" "公网回了 401"
  client desktop newcomer "getent ahostsv4 ghcr.io | grep -c '^198[.]1[89][.]' | sed 's/^/解析成假地址的有 /'" "解析成假地址的有 0"
  client desktop newcomer "sudo sh -c 'echo 只有 root 看得到 > /data/home/root.txt; chmod 600 /data/home/root.txt'; echo 桌面上的便签 > note.txt; ls -l root.txt | cut -c1-10" "-rw-------"
  client desktop guest "ls /data/home; echo 客人的便签 > note.txt; echo \"桌面上写着 \$(cat note.txt)\"" "桌面上写着 客人的便签"
  expect "$(desktop_of '[^/]*' | wc -l)" 2
  client say owner "用 bash {\"command\":\"true\",\"computer\":\"desktop\"}" "云桌面名额已满"

  step "主人管人：看名单、停用、恢复、重设密码、删除"
  client say newcomer "跑「echo 新来的 > note.txt; cat note.txt」" "结果是 新来的"
  id=$(client listed newcomer "$(admin GET "")")
  admin PATCH "/users/$id" '{"disabled":true}' >/dev/null
  client locked newcomer
  admin PATCH "/users/$id" '{"disabled":false}' >/dev/null
  client login
  client has newcomer "结果是 新来的"
  client reset newcomer "$(admin POST "/users/$id/reset-link")"
  admin DELETE "/users/$id" >/dev/null
  client gone newcomer
  expect "$(desktop_of "$id")" ""
  expect "$(docker compose exec -T hob find /data/users -maxdepth 1 -name "$id")" ""

  step "数据盘快写满：停掉在写的那个人，别人的不动"
  # 把线设在离现在还剩两 GB 的地方，不用真写满
  sed -i '/^HOB_DISK_KEEP_GB=/d' .env
  echo "HOB_DISK_KEEP_GB=$(docker compose exec -T sandbox node -p '({ bavail, bsize } = fs.statfsSync("/data"), (bavail * bsize / 2 ** 30 - 2).toFixed(2))')" >> .env
  docker compose up -d --wait
  client say guest "跑「echo 客人在用」" "结果是 客人在用"
  local guest
  guest=$(guests)
  # 直接写盘：先进缓存的话，盘慢的机器上会先碰到沙箱的内存上限
  client say owner "跑「dd if=/dev/zero of=big bs=1M count=6000 oflag=direct; echo 写完了」" "服务器磁盘空间不足"
  expect "$(guests)" "$guest"
  client say owner "跑「rm -f big; ls big; echo 删掉了」" "删掉了"
  sed -i '/^HOB_DISK_KEEP_GB=/d' .env
  docker compose up -d --wait

  step "Hob 和沙箱服务突然没了（断电、内存不够）：再起来接着能用"
  docker compose kill -s KILL hob
  docker compose up -d --wait
  client say guest "跑「cat list.txt; echo 又起来了」" "又起来了"
  client desktop guest "cat note.txt" "客人的便签"
  docker compose kill -s KILL hob sandbox
  docker compose up -d --wait
  client say guest "跑「cat list.txt; echo 又又起来了」" "又又起来了"
  client desktop guest "cat note.txt" "客人的便签"
  # 上次没人收的容器，沙箱服务起来时收掉了：只剩这次开的两个
  expect "$(docker ps -q --filter label=hob.sandbox | wc -l)" 2

  step "备份，不停机"
  ./hob.sh backup
  FIRST=$(ls backups)
  client say owner "再记一下口令傍晚的雨" "收到 口令傍晚的雨"
  client say owner "跑「echo 第二版花园 > garden.txt; cat garden.txt」" "结果是 第二版花园"

  step "升到最新"
  ./hob.sh upgrade
  expect "$(version)" 1.1.0
  client version 1.1.0
  client has owner 口令傍晚的雨

  step "升到坏的版本：要自动退回，连它改坏的数据一起"
  if ./hob.sh upgrade 1.2.0; then echo "坏版本不该算升级成功" >&2; exit 1; fi
  expect "$(version)" 1.1.0
  client login
  client version 1.1.0
  client has owner 口令傍晚的雨
  client say owner "跑「cat garden.txt」" "结果是 第二版花园"
  expect "$(docker compose exec -T postgres psql -U hob -d hob -tAc "SELECT count(*) FROM pg_tables WHERE tablename = 'from_the_broken_version'")" 0

  step "恢复到第一次备份：版本、对话、文件都回到那时候，之后新说的存得住"
  ./hob.sh restore "$FIRST" --yes
  expect "$(version)" 1.0.0
  client login
  client has owner 口令早上的云
  client lacks owner 口令傍晚的雨
  client say owner "跑「cat garden.txt;」" "结果是 第一版花园"
  client say owner "记一下口令恢复以后" "收到 口令恢复以后"
  docker compose restart hob
  docker compose up -d --wait
  client has owner 口令恢复以后

  step "换一台机器：只带着一份备份"
  ./hob.sh backup
  LAST=$(ls backups | tail -n 1)
  docker compose down -v --remove-orphans
  mkdir -p "$WORK/moved/backups"
  docker run --rm -u 0 --entrypoint cp -v "$WORK:/work" "$BASE" -a "/work/site/backups/$LAST" /work/moved/backups/
  cd "$WORK/moved"
  cp -p "backups/$LAST/deploy/"{.env,.env.example,*} .
  override "$WORK/volumes/moved" > compose.override.yaml
  ./hob.sh restore "$LAST" --yes
  client login
  client has owner 口令恢复以后
  client say guest "跑「cat list.txt」" "结果是 客人的清单"
  client desktop guest "cat note.txt" "客人的便签"
  expect "$(stat -c %a .env)" 600
}

move_in() {
  # 数据目录故意和服务器版的 /data 不同：装在电脑上的都在自己的家目录里
  step "单机版用了一阵"
  prepare joined
  docker compose create >/dev/null 2>&1
  docker compose start model
  mkdir "$WORK/old"; docker run --rm -u 0 --entrypoint chown -v "$WORK/old:/old" "$BASE" 1000:1000 /old
  docker run -d --name hob-rehearsal-single --network "${COMPOSE_PROJECT_NAME}_web" --network-alias single -m 1g -e HOB_PASSWORD=the-old-password -e HOB_HOME=/home/node/.hob -v "$WORK/old:/home/node/.hob" "$IMAGE:1.0.0" >/dev/null
  until docker exec hob-rehearsal-single curl -fsS -o /dev/null http://127.0.0.1:30148/ 2>/dev/null; do sleep 1; done
  OWNER_PASSWORD=the-old-password
  export SINGLE=single
  client single
  client say owner "记一下口令旧房子" "收到 口令旧房子"
  client say owner "跑「echo 旧抽屉 > drawer.txt; cat drawer.txt」" "结果是 旧抽屉"
  client knowledge owner
  client job owner
  docker stop hob-rehearsal-single >/dev/null
  unset SINGLE

  step "照说明搬过来，顺便打开 S3"
  sed -i -e "s|^HOB_MASTER_KEY=.*|HOB_MASTER_KEY=$(docker run --rm -u 0 --entrypoint cat -v "$WORK/old:/from:ro" "$BASE" /from/system/master-key)|" -e 's|^COMPOSE_PROFILES=.*|COMPOSE_PROFILES=caddy,s3|' .env
  printf 'HOB_S3_ENDPOINT=http://s3:7070\nHOB_S3_BUCKET=hob\nHOB_S3_REGION=us-east-1\nHOB_S3_ACCESS_KEY=rehearsal\nHOB_S3_SECRET_KEY=rehearsal-secret\n' >> .env
  docker run --rm -u 0 -v "$WORK/old:/from:ro" -v "${COMPOSE_PROJECT_NAME}_data:/data" "$IMAGE:1.0.0" rsync -a --chown=1000:1000 --exclude=/cache /from/ /data/
  ./hob.sh up
  # 用原来的密码；接着能说话，说明原来存的模型密钥解得开
  client login
  client has owner 口令旧房子
  client say owner "跑「cat drawer.txt;」" "结果是 旧抽屉"
  # 知识库的文件和任务的目录记的是完整路径，得跟着搬
  client reads owner
  client resume owner /data
  client say owner "跑「echo 新抽屉 > drawer.txt; cat drawer.txt」" "结果是 新抽屉"

  step "数据盘丢了，数据库和 S3 还在"
  docker compose stop hob sandbox
  docker compose rm -f hob sandbox >/dev/null
  empty "${COMPOSE_PROJECT_NAME}_data" 1
  ./hob.sh up
  client has owner 口令旧房子
  client say owner "跑「cat drawer.txt; echo 找回来了」" "找回来了"
  client has owner "结果是 新抽屉"
  client reads owner

  step "恢复很早以前的备份：桶里的文件已经清掉了，要重新传，之后数据盘再丢也找得回来"
  ./hob.sh backup
  docker compose stop hob
  empty "${COMPOSE_PROJECT_NAME}_s3" 2
  ./hob.sh restore "$(ls backups | tail -n 1)" --yes
  docker compose stop hob sandbox
  docker compose rm -f hob sandbox >/dev/null
  empty "${COMPOSE_PROJECT_NAME}_data" 1
  ./hob.sh up
  client login
  client say owner "跑「cat drawer.txt; echo 又找回来了」" "结果是 新抽屉\\n又找回来了"
  client reads owner
  client resume owner /data
}

# 从里面读一个容器现在占多少内存（不算随时能让出来的文件缓存）、开机到现在用了多少 CPU 时间
gauge() { docker exec "$1" sh -c 'cat /sys/fs/cgroup/memory.current; sed -n "s/^inactive_file //p" /sys/fs/cgroup/memory.stat; sed -n "s/^usage_usec //p" /sys/fs/cgroup/cpu.stat' | tr '\n' ' '; echo; }
declare -A SPENT=()
MARK=0
# 量一行：$1 是这时候在干什么。CPU 是从上一行到现在平均占了几个核
usage() {
  local name ids id now line="" memory cache spent sum cpu
  now=$(date +%s%N)
  for name in hob postgres redis caddy sandbox 用户的容器; do
    if [ "$name" = 用户的容器 ]; then ids=$(docker ps -q --filter label=hob.sandbox); else ids=$(docker compose ps -q "$name"); fi
    sum=0 cpu=0
    for id in $ids; do read -r memory cache spent < <(gauge "$id"); sum=$((sum + memory - cache)); cpu=$((cpu + spent)); done
    line+="  $name $((sum / 1048576)) MB"
    [ "$name" = 用户的容器 ] && line+="（$(wc -w <<< "$ids") 个）"
    # 容器会增减，CPU 只算一直在的那几个服务
    [ "$name" = 用户的容器 ] || line+=$(awk -v a="$cpu" -v b="${SPENT[$name]:-0}" -v t=$(((now - MARK) / 1000)) 'BEGIN { printf " %.2f 核", (a - b) / t }')
    SPENT[$name]=$cpu
  done
  [ "$MARK" = 0 ] || echo "   $1：$line"
  MARK=$now
}

load() {
  PEOPLE=${PEOPLE:-10}
  step "照说明装"
  prepare load
  ./hob.sh up
  client setup
  client say guest "跑「echo 备好了」" "结果是 备好了"
  usage; sleep 15; usage "只有两个人"
  step "再来 $PEOPLE 个人"
  client crowd "$PEOPLE"
  usage "注册和接上模型时"; sleep 15; usage "都加载着，没人开网页"
  client together "$PEOPLE"
  usage "都开着网页，不说话"
  step "同时说话，每个人听 10 秒的回答"
  client together "$PEOPLE" "说 500 段，口令第一轮" "收到 口令第一轮"
  usage "头一次说话"
  client together "$PEOPLE" "说 500 段，口令第二轮" "收到 口令第二轮"
  usage "再说一次"
  step "同时在自己的容器里跑命令"
  client together "$PEOPLE" "跑「sleep 5; echo 跑完」" "结果是 跑完"
  usage "容器刚开、跑一条空等的命令"
  client together "$PEOPLE" "跑「python3 -c 'print(sum(i * i for i in range(10 ** 7)))'」" "结果是 333333283333335000000"
  usage "都在算东西"; sleep 15; usage "容器开着没事做"
  step "以前来过的人再打开网页：没让助手跑命令，就不该占着容器"
  docker compose restart hob
  docker compose up -d --wait
  MARK=0; usage
  client together "$PEOPLE"
  usage "都开着网页，不说话"
  expect "$(docker ps -q --filter label=hob.sandbox | wc -l)" 0
}

case "${2:-all}" in
  load) load ;;
  upkeep) upkeep ;;
  move-in) move_in ;;
  all) upkeep; cd "$WORK"; docker compose -p "$COMPOSE_PROJECT_NAME" down -v >/dev/null 2>&1 || true; clear_all; move_in ;;
  *) echo "没有「$2」这一段" >&2; exit 1 ;;
esac
step "全部通过"
