#!/usr/bin/env bash
# 服务器版 Hob 的启动、备份、升级和恢复。说明见 README.md。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

USAGE='用法：
  ./hob.sh up              启动；改了 .env 以后也运行它
  ./hob.sh backup          备份一次，不用停机
  ./hob.sh upgrade [版本]  升级，不写版本就是最新的；会先备份，起不来自动退回
  ./hob.sh restore [备份]  换成某次备份的数据和版本，不写就列出有哪些
看状态和日志用 docker compose ps、docker compose logs -f hob。'

fail() { printf '%s\n' "$*" >&2; exit 1; }
# 做到一半出错退出时说的话：现在是什么状态、接下来怎么办
HINT=
trap '[ $? = 0 ] || [ -z "$HINT" ] || printf "%s\n" "$HINT" >&2' EXIT
say() { printf '%s\n' "$*"; }
compose() { docker compose "$@"; }

# 读一项设置，默认从现在的 .env 里读
setting() { [ -f "${2:-.env}" ] || return 0; sed -n "s/^$1=//p" "${2:-.env}" | tail -n 1 | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'; }
# 照原样写回同一个文件，权限不变
set_setting() {
  local text; text=$(KEY=$1 VALUE=$2 awk 'BEGIN { key = ENVIRON["KEY"] "="; line = key ENVIRON["VALUE"] } index($0, key) == 1 { if (!done) print line; done = 1; next } { print } END { if (!done) print line }' .env)
  printf '%s\n' "$text" > .env
}
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

image() { local name; name=$(setting HOB_IMAGE); printf '%s' "${name:-ghcr.io/ffattiger/hob}"; }
# 最新版是几：拉 latest，看它里面写的版本号
latest() {
  docker pull -q "$(image):latest" >/dev/null || fail "拉不到 $(image):latest，看看这台机器能不能连上镜像仓库。也可以自己写版本：./hob.sh upgrade 1.40.0"
  docker run --rm --entrypoint node "$(image):latest" -p 'require("/app/package.json").version'
}

BACKUPS=$(setting BACKUP_DIR); BACKUPS=${BACKUPS:-./backups}
# 以 root 在 Hob 的镜像里动数据和备份：里面的文件是容器里的用户的，宿主机上的你不一定读得了
tool() { compose run --rm --no-deps -T -u 0 --entrypoint "" -v "$(cd "$BACKUPS" && pwd):/backups" hob "$@"; }
# 只列做完了的：没做完的叫 .partial
backups() { [ -d "$BACKUPS" ] && ls -1 "$BACKUPS" | grep -E '^[0-9]{8}-[0-9]{6}$' || true; }
running() { [ -n "$(compose ps -q --status running "$1")" ]; }

start() { compose up -d --wait --wait-timeout 300 --remove-orphans; }

# 数据库和数据目录抄进 .partial。先导数据库再抄文件：文件总是先存好、记录才写进去，这样备份里的记录指到的文件都在。
# 升级时停着机导第二遍，所以压缩要快：默认的 gzip 只用得上一个核，2 GB 的库要近两分钟，zstd:1 不到二十秒，还更小。
# 每个人的 hob.db 只是数据库的本机副本，不带，恢复以后从数据库重新拉。和上次备份一样的文件是硬链接，不多占地方。
copy_all() {
  mkdir -p "$BACKUPS/.partial"
  chmod 700 "$BACKUPS" "$BACKUPS/.partial"
  compose exec -T postgres pg_dump -U hob -Fc --compress=zstd:1 hob > "$BACKUPS/.partial/postgres.dump"
  local last home skip=(); last=$(backups | tail -n 1)
  for home in / '/users/*/'; do
    skip+=("--exclude=${home}cache" "--exclude=${home}system/hob.db*" "--exclude=${home}system/hob.lock*" "--exclude=${home}workspace/.trash~*"
      "--exclude=${home}desktop/home/.cache" "--exclude=${home}desktop/profiles/*/*/Cache" "--exclude=${home}desktop/profiles/*/*/Code Cache")
  done
  local code=0
  tool rsync -aH --delete --delete-excluded --modify-window=-1 ${last:+"--link-dest=/backups/$last/data"} "${skip[@]}" /data/ /backups/.partial/data/ || code=$?
  # 24：抄的时候有文件被删了，Hob 开着时是正常的
  [ "$code" = 0 ] || [ "$code" = 24 ] || fail "数据目录没有抄完（rsync 退出码 $code），这次备份不算数。看看 $BACKUPS 那块盘还有没有地方。"
}

# 抄好的改成正式的名字，旧的只留最近 BACKUP_KEEP 份（$1 那份留着，正要用它）。结果写在 MADE 里。
finish_backup() {
  MADE=$(date +%Y%m%d-%H%M%S)
  rm -rf "$BACKUPS/.partial/deploy"
  mkdir "$BACKUPS/.partial/deploy"
  cp -p .env .env.example compose.yaml hob.sh README.md "$BACKUPS/.partial/deploy/"
  [ ! -f compose.override.yaml ] || cp -p compose.override.yaml "$BACKUPS/.partial/deploy/"
  mv "$BACKUPS/.partial" "$BACKUPS/$MADE"
  local keep old; keep=$(setting BACKUP_KEEP)
  for old in $(backups | head -n "-${keep:-14}"); do [ "$old" = "${1:-}" ] || tool rm -rf "/backups/$old"; done
}

stop_hob() { compose stop hob sandbox; }

# 换成备份里的数据、版本和部署文件，再启动
put_back() {
  local from=$BACKUPS/$1 file
  for file in .env.example compose.yaml hob.sh README.md; do cp -p "$from/deploy/$file" "$file.new"; mv "$file.new" "$file"; done
  [ -f compose.override.yaml ] || [ ! -f "$from/deploy/compose.override.yaml" ] || cp -p "$from/deploy/compose.override.yaml" .
  set_setting HOB_VERSION "$(setting HOB_VERSION "$from/deploy/.env")"
  stop_hob
  # 目录里多出来的都删掉，每个人的 hob.db 也在里面：留着的话，Hob 会以为本机的比数据库新
  tool rsync -aH --delete --chown=1000:1000 "/backups/$1/data/" /data/
  compose up -d --wait postgres
  compose exec -T postgres psql -qU hob -d postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE IF EXISTS hob WITH (FORCE)' -c 'CREATE DATABASE hob'
  compose exec -T postgres pg_restore -U hob -d hob --no-owner --exit-on-error < "$from/postgres.dump"
  # 哪些文件已经存进 S3 的清单不要了：桶里不用的只留七天，备份比这更早时清单说有、其实没有。清掉就会重新传一遍
  compose exec -T postgres psql -qU hob -d hob -v ON_ERROR_STOP=1 -c "DELETE FROM hob_records WHERE dir = 'system' AND name IN ('file-index.json', 'file-trash.json')"
  # 里面记着登录状态，是换掉之前的
  compose rm -sf redis
  start
}

up() {
  if [ ! -f .env ]; then
    # 数据还在、.env 没了的时候，重新生成密钥就再也打不开那些数据
    [ -z "$(docker volume ls -q --filter label=com.docker.compose.project=hob-server)" ] || fail "这台机器上已经有服务器版 Hob 的数据，但 .env 不见了。把原来的 .env 放回来：每份备份的 deploy/ 里都有一份。"
    install -m 600 .env.example .env
  fi
  local key
  for key in HOB_MASTER_KEY HOB_AUTH_SECRET POSTGRES_PASSWORD; do [ -n "$(setting $key)" ] || set_setting $key "$(random 32)"; done
  [ -n "$(setting HOB_PASSWORD)" ] || set_setting HOB_PASSWORD "$(random 8)"
  case "$(setting HOB_PUBLIC_URL) $(setting HOB_APPS_URL) $(setting HOB_OWNER_EMAIL)" in
    *example.com*|*example.net*|*' ') fail "已经生成 .env。先在里面填好 HOB_PUBLIC_URL、HOB_APPS_URL 和 HOB_OWNER_EMAIL，再运行一次 ./hob.sh up。" ;;
  esac
  if [ -z "$(setting HOB_VERSION)" ]; then local version; version=$(latest); set_setting HOB_VERSION "$version"; fi
  # 自己指定的目录是 root 建的，Hob 写不进去
  [ -z "$(setting HOB_DATA_DIR)" ] || compose run --rm --no-deps -T -u 0 --entrypoint "" hob chown 1000:1000 /data
  start || fail "没有起来。原因在日志里：docker compose logs hob sandbox"
  say "Hob $(setting HOB_VERSION) 起来了：$(setting HOB_PUBLIC_URL)"
  say "用 $(setting HOB_OWNER_EMAIL) 登录，第一次的密码是 .env 里的 HOB_PASSWORD。"
}

backup() {
  running hob || fail "Hob 没有在运行。先 ./hob.sh up。"
  copy_all
  finish_backup
  say "备份好了：$BACKUPS/$MADE"
  say "里面的 deploy/.env 有主密钥，谁拿到这份备份都能看到所有人的数据。搬到别处时放在只有你能读的地方。"
}

upgrade() {
  local old new=${1:-}
  old=$(setting HOB_VERSION)
  [ -n "$old" ] || fail "还没有启动过。先 ./hob.sh up。"
  [ -n "$new" ] || new=$(latest)
  [ "$new" != "$old" ] || { say "已经是 $new 了。"; return; }
  # 下载和第一遍抄数据的时候照常能用，停机以后只补这期间变了的
  docker image inspect "$(image):$new" >/dev/null 2>&1 || docker pull "$(image):$new" || fail "没有 $new 这个版本，或者连不上镜像仓库。现在的 $old 没有动。"
  if running hob; then copy_all; fi
  # 抄数据要几分钟，这期间可能又有人在用：BEFORE_STOP 是一条命令，等它成功了才停机
  [ -z "${BEFORE_STOP:-}" ] || bash -c "$BEFORE_STOP" || fail "停机前的检查没有通过，没有升级，$old 照常在用。"
  say "停机，备份 $old 的数据。"
  HINT="升级没有做完，Hob 现在停着，数据没有动。解决上面的问题以后运行 ./hob.sh up，还是用 $old。"
  stop_hob
  compose up -d --wait postgres
  copy_all
  finish_backup
  say "备份在 $BACKUPS/$MADE，换成 $new。"
  rm -rf .new
  mkdir .new
  docker run --rm --entrypoint tar "$(image):$new" -C /app/deploy/server -c . | tar -x -C .new
  chmod +x .new/hob.sh
  mv .new/.env.example .new/compose.yaml .new/hob.sh .new/README.md .
  rm -rf .new
  HINT="升级没有做完。备份在 $BACKUPS/$MADE，运行 ./hob.sh restore $MADE 就退回 $old。"
  set_setting HOB_VERSION "$new"
  if start; then HINT=; say "升级好了，现在是 $new。"; return; fi
  compose logs --no-log-prefix --tail 40 hob >&2 || true
  say "$new 没有起来，原因在上面。退回 $old 和升级前的数据。"
  HINT="退回也没成功。备份还在 $BACKUPS/$MADE，解决上面的问题以后运行 ./hob.sh restore $MADE。"
  put_back "$MADE"
  HINT=
  fail "已经退回 $old，数据是升级前的。"
}

restore() {
  local name=${1:-}
  name=$(basename "$name")
  if [ -z "$name" ]; then
    say "有这些备份（在 $BACKUPS）："
    local item; for item in $(backups); do say "  $item  Hob $(setting HOB_VERSION "$BACKUPS/$item/deploy/.env")"; done
    say "恢复：./hob.sh restore <备份>"
    return
  fi
  [ -s "$BACKUPS/$name/postgres.dump" ] && [ -d "$BACKUPS/$name/data" ] && [ -f "$BACKUPS/$name/deploy/.env" ] || fail "$BACKUPS/$name 不是完整的备份。运行 ./hob.sh restore 看有哪些。"
  # 新机器上没有 .env，用备份里的
  [ -f .env ] || install -m 600 "$BACKUPS/$name/deploy/.env" .env
  [ "$(setting HOB_MASTER_KEY)" = "$(setting HOB_MASTER_KEY "$BACKUPS/$name/deploy/.env")" ] || fail ".env 里的 HOB_MASTER_KEY 和备份时的不一样，恢复了也解不开里面的内容。用 $BACKUPS/$name/deploy/.env 里的那一把。"
  if [ "${2:-}" != --yes ]; then
    read -rp "现在的数据会换成 $name 那时候的，之后的改动都不在了。继续就输入 yes：" answer
    [ "$answer" = yes ] || fail "没有改动任何东西。"
  fi
  if running postgres; then
    HINT="没能先把现在的数据备份一份，所以没有恢复，Hob 现在停着。不要现在的数据了，就先运行 docker compose stop postgres，再恢复一次。"
    stop_hob
    copy_all
    finish_backup "$name"
    say "现在的数据备份在 $BACKUPS/$MADE。"
  else
    say "数据库没有在运行，现在的数据没有另外备份。"
  fi
  HINT="没有恢复完，Hob 现在停着。解决上面的问题以后再运行一次 ./hob.sh restore $name。"
  put_back "$name"
  HINT=
  say "恢复好了：$name 那时候的数据，Hob $(setting HOB_VERSION)。"
}

command -v docker >/dev/null || fail "没有找到 docker。先装好 Docker 和它的 compose 插件。"
# 定时备份碰上正在升级，两边不能一起动
if command -v flock >/dev/null; then exec 9>.lock; flock -n 9 || fail "另一个 ./hob.sh 还没做完。"; fi
# 里面有主密钥。从备份里拷回来、自己新建的，权限不一定对
[ ! -f .env ] || chmod 600 .env
case "${1:-}" in
  up) up ;;
  backup) backup ;;
  upgrade) upgrade "${2:-}" ;;
  restore) restore "${2:-}" "${3:-}" ;;
  *) say "$USAGE"; [ -z "${1:-}" ] || exit 1 ;;
esac
exit
