#!/bin/sh
# hob-desktop 容器入口（由 tini -- 拉起）：
# - root 启动（默认）：按 DESKTOP_ALLOW_SUDO（默认 1）配置或移除免密 sudo、以绝不跟随符号链接的方式
#   初始化 /data 持久目录与 /tmp/runtime-hob（0700）属主为 hob:hob，再经 setpriv 降权到 uid 1000
#   启动 desktopd；当 DESKTOP_ALLOW_SUDO=0 时额外附加 --no-new-privs 锁死 setuid 提权。
# - 非 root 启动（如 --user 1000:1000）：跳过 root 步骤直接执行目标命令，保持完全向后兼容。
set -eu

if [ "$#" -eq 0 ]; then
  set -- node /app/desktopd/server.mjs
fi

DATA_DIR="${DESKTOP_DATA:-/data}"
RUNTIME_DIR="${DESKTOP_RUNTIME_DIR:-/tmp/runtime-hob}"
MACHINE_ID_FILE="${DESKTOP_MACHINE_ID_FILE:-/etc/machine-id}"
DBUS_MACHINE_ID_FILE="${DESKTOP_DBUS_MACHINE_ID_FILE:-/var/lib/dbus/machine-id}"
ALLOW_SUDO_RAW="${DESKTOP_ALLOW_SUDO:-1}"
ALLOW_SUDO=1
case "$(printf '%s' "$ALLOW_SUDO_RAW" | tr '[:upper:]' '[:lower:]')" in
  0|false|no|off) ALLOW_SUDO=0 ;;
  1|true|yes|on|"") ALLOW_SUDO=1 ;;
  *)
    echo "entrypoint: 无效的 DESKTOP_ALLOW_SUDO \"$ALLOW_SUDO_RAW\"（只接受 1/0/true/false）" >&2
    exit 1
    ;;
esac

# 逐级安全初始化位于 base 下的相对目录：任何层级遇到符号链接或非目录均告警跳过，绝不跟随 chown/chmod。
safe_ensure_dir_under() {
  _base="$1"
  _rel="$2"
  _mode="${3:-}"

  if [ -L "$_base" ] || [ ! -d "$_base" ]; then
    echo "entrypoint: 基础目录无效或是符号链接，跳过：$_base/$_rel" >&2
    return 0
  fi

  _cur="$_base"
  _old_ifs="$IFS"
  IFS=/
  set -f
  # shellcheck disable=SC2086
  set -- $_rel
  set +f
  IFS="$_old_ifs"

  for _seg in "$@"; do
    [ -n "$_seg" ] || continue
    _cur="$_cur/$_seg"
    if [ -L "$_cur" ]; then
      echo "entrypoint: 拒绝跟随符号链接，跳过：$_cur" >&2
      return 0
    fi
    if [ -e "$_cur" ]; then
      if [ ! -d "$_cur" ]; then
        echo "entrypoint: 路径不是目录，跳过：$_cur" >&2
        return 0
      fi
    else
      mkdir "$_cur" || return 1
    fi
    if [ -L "$_cur" ] || [ ! -d "$_cur" ]; then
      echo "entrypoint: 目录校验失败，跳过：$_cur" >&2
      return 0
    fi
    chown -h hob:hob "$_cur" || return 1
  done

  if [ -n "$_mode" ] && [ ! -L "$_cur" ] && [ -d "$_cur" ]; then
    chmod "$_mode" "$_cur" || return 1
  fi
}

# 安全初始化运行时目录（默认 /tmp/runtime-hob）：遇到符号链接或非目录时移除重建，绝不跟随 chmod/chown。
safe_ensure_runtime_dir() {
  _rt="$1"
  _owner="${2:-}"

  if [ -L "$_rt" ]; then
    echo "entrypoint: 检测到符号链接，移除并重建运行时目录：$_rt" >&2
    rm -f "$_rt" || return 1
  elif [ -e "$_rt" ] && [ ! -d "$_rt" ]; then
    echo "entrypoint: 运行时路径不是目录，移除并重建：$_rt" >&2
    rm -f "$_rt" || return 1
  fi

  if [ ! -e "$_rt" ]; then
    _parent="$(dirname "$_rt")"
    if [ -L "$_parent" ]; then
      echo "entrypoint: 运行时父目录为符号链接，拒绝初始化：$_rt" >&2
      return 1
    fi
    if [ ! -d "$_parent" ]; then
      mkdir -p "$_parent" || return 1
    fi
    mkdir "$_rt" || return 1
  fi

  if [ -L "$_rt" ] || [ ! -d "$_rt" ]; then
    echo "entrypoint: 无法安全初始化运行时目录：$_rt" >&2
    return 1
  fi

  chmod 0700 "$_rt" || return 1
  if [ -n "$_owner" ]; then
    chown -h "$_owner" "$_rt" || return 1
  fi
}

# 校验标准 machine-id：恰好 32 位小写十六进制且非全零（遵循 machine-id(5) 与 Chromium 预期）。
is_valid_machine_id() {
  _val="$1"
  [ "${#_val}" -eq 32 ] || return 1
  [ "$_val" != "00000000000000000000000000000000" ] || return 1
  case "$_val" in
    *[!0123456789abcdef]*) return 1 ;;
  esac
  return 0
}

read_valid_machine_id() {
  _file="$1"
  [ -f "$_file" ] || return 1
  [ -r "$_file" ] || return 1
  _raw="$(head -c 64 "$_file" 2>/dev/null | tr -d '\r\n')" || return 1
  if is_valid_machine_id "$_raw"; then
    printf '%s' "$_raw"
    return 0
  fi
  return 1
}

# 仅使用容器内随机源生成 128-bit 独立 machine-id，绝不读取宿主机硬件或系统标识。
generate_machine_id() {
  _gen=""
  if [ -r /dev/urandom ] && command -v od >/dev/null 2>&1; then
    _gen="$(od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \t\r\n' | tr '[:upper:]' '[:lower:]')" || _gen=""
  fi
  if ! is_valid_machine_id "$_gen" && command -v dbus-uuidgen >/dev/null 2>&1; then
    _gen="$(dbus-uuidgen 2>/dev/null | tr -d ' \t\r\n' | tr '[:upper:]' '[:lower:]')" || _gen=""
  fi
  if ! is_valid_machine_id "$_gen" && command -v node >/dev/null 2>&1; then
    _gen="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))' 2>/dev/null)" || _gen=""
  fi
  if is_valid_machine_id "$_gen"; then
    printf '%s' "$_gen"
    return 0
  fi
  return 1
}

# 安全写入 machine-id：尊重已有有效配置与只读挂载，绝不跟随符号链接，失败时告警跳过而不中断启动。
safe_write_machine_id() {
  _target="$1"
  _id="$2"
  _is_root="$3"

  if [ -L "$_target" ]; then
    echo "entrypoint: 拒绝跟随符号链接写入 machine-id，跳过：$_target" >&2
    return 0
  fi
  if [ -e "$_target" ] && [ ! -f "$_target" ]; then
    echo "entrypoint: machine-id 路径不是普通文件，跳过：$_target" >&2
    return 0
  fi
  if read_valid_machine_id "$_target" >/dev/null; then
    return 0
  fi

  _parent="$(dirname "$_target")"
  _anc="$_parent"
  while [ ! -e "$_anc" ] && [ ! -L "$_anc" ] && [ "$_anc" != "/" ] && [ "$_anc" != "." ]; do
    _next="$(dirname "$_anc")"
    [ "$_next" = "$_anc" ] && break
    _anc="$_next"
  done
  if [ -L "$_anc" ]; then
    echo "entrypoint: machine-id 父目录为符号链接，拒绝写入：$_target" >&2
    return 0
  fi
  if [ ! -e "$_parent" ]; then
    if [ "$_is_root" -eq 1 ]; then
      if ! mkdir -p "$_parent" 2>/dev/null; then
        echo "entrypoint: 无法创建 machine-id 目录（可能为只读挂载），跳过：$_target" >&2
        return 0
      fi
    else
      echo "entrypoint: machine-id 目录不存在且非 root，跳过：$_target" >&2
      return 0
    fi
  fi
  if [ -L "$_parent" ] || [ ! -d "$_parent" ]; then
    echo "entrypoint: machine-id 父路径不是目录，跳过：$_target" >&2
    return 0
  fi
  if [ -L "$_target" ]; then
    echo "entrypoint: 拒绝跟随符号链接写入 machine-id，跳过：$_target" >&2
    return 0
  fi

  if ( umask 022 && printf '%s\n' "$_id" > "$_target" ) 2>/dev/null; then
    if [ "$_is_root" -eq 1 ] && [ ! -L "$_target" ] && [ -f "$_target" ]; then
      chown -h root:root "$_target" 2>/dev/null || true
      chmod 0644 "$_target" 2>/dev/null || true
    fi
  else
    echo "entrypoint: 无法写入 machine-id（可能为只读挂载或权限不足），跳过：$_target" >&2
  fi
  return 0
}

# 容器运行时初始化并同步 /etc/machine-id 与 /var/lib/dbus/machine-id：
# - 已有有效配置（如重启保留或用户挂载）原样尊重；
# - 缺失或空文件时为本容器生成独立随机 ID，并在重启期间保存在容器层保持稳定；
# - 兼容只读挂载与 --user 1000:1000 非 root 部署。
ensure_machine_id() {
  _is_root="$1"
  _etc_id=""
  _dbus_id=""
  _etc_id="$(read_valid_machine_id "$MACHINE_ID_FILE")" || _etc_id=""
  _dbus_id="$(read_valid_machine_id "$DBUS_MACHINE_ID_FILE")" || _dbus_id=""

  if [ -n "$_etc_id" ] && [ -n "$_dbus_id" ]; then
    return 0
  fi

  _chosen=""
  if [ -n "$_etc_id" ]; then
    _chosen="$_etc_id"
  elif [ -n "$_dbus_id" ]; then
    _chosen="$_dbus_id"
  else
    _chosen="$(generate_machine_id)" || _chosen=""
  fi

  if [ -z "$_chosen" ]; then
    echo "entrypoint: 无法生成随机 machine-id，跳过初始化" >&2
    return 0
  fi

  if [ -z "$_etc_id" ]; then
    safe_write_machine_id "$MACHINE_ID_FILE" "$_chosen" "$_is_root"
  fi
  if [ -z "$_dbus_id" ]; then
    safe_write_machine_id "$DBUS_MACHINE_ID_FILE" "$_chosen" "$_is_root"
  fi
  return 0
}

# 容器停掉再启动时，上次的屏幕留下的锁还在；锁里的进程号可能已经是别的进程，屏幕就起不来。
# 只在容器里删（tini 是 1 号进程）：测试直接在电脑上运行这个脚本，那里的锁是别人的。
[ "$PPID" -ne 1 ] || rm -f /tmp/.X[0-9]*-lock /tmp/.X11-unix/X[0-9]*

if [ "$(id -u)" -eq 0 ]; then
  if [ "$ALLOW_SUDO" -eq 1 ]; then
    mkdir -p /etc/sudoers.d
    rm -f /etc/sudoers.d/hob
    printf '%s\n' 'hob ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/hob
    chown -h root:root /etc/sudoers.d/hob
    chmod 0440 /etc/sudoers.d/hob
  else
    rm -f /etc/sudoers.d/hob
  fi

  if [ -L "$DATA_DIR" ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过数据目录初始化：$DATA_DIR" >&2
  else
    if [ ! -e "$DATA_DIR" ]; then
      mkdir -p "$DATA_DIR"
    fi
    if [ ! -L "$DATA_DIR" ] && [ -d "$DATA_DIR" ]; then
      chown -h hob:hob "$DATA_DIR"
      safe_ensure_dir_under "$DATA_DIR" "profiles"
      safe_ensure_dir_under "$DATA_DIR" "screen-meta" "0700"
      safe_ensure_dir_under "$DATA_DIR" "files" "0700"
      safe_ensure_dir_under "$DATA_DIR" "home"
      safe_ensure_dir_under "$DATA_DIR" "home/.local/bin"
      safe_ensure_dir_under "$DATA_DIR" "home/.config"
      safe_ensure_dir_under "$DATA_DIR" "home/.local/share"
      safe_ensure_dir_under "$DATA_DIR" "home/.cache"
      safe_ensure_dir_under "$DATA_DIR" "apps/bin"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/debs"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/sources"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/keyrings"

      if [ -L "$DATA_DIR/token" ]; then
        echo "entrypoint: 拒绝跟随符号链接，跳过：$DATA_DIR/token" >&2
      elif [ -f "$DATA_DIR/token" ]; then
        chown -h hob:hob "$DATA_DIR/token" 2>/dev/null || true
        chmod 0600 "$DATA_DIR/token" 2>/dev/null || true
      fi

      if [ ! -L "$DATA_DIR/system-packages" ] && [ -d "$DATA_DIR/system-packages" ]; then
        chown -hRP hob:hob "$DATA_DIR/system-packages" 2>/dev/null || true
      fi
    else
      echo "entrypoint: 数据路径不是目录，跳过初始化：$DATA_DIR" >&2
    fi
  fi

  safe_ensure_runtime_dir "$RUNTIME_DIR" "hob:hob"
  ensure_machine_id 1
  unset DESKTOP_MACHINE_ID_FILE DESKTOP_DBUS_MACHINE_ID_FILE

  if [ -L /usr/lib/locale ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过：/usr/lib/locale" >&2
  else
    if [ ! -e /usr/lib/locale ]; then
      mkdir -p /usr/lib/locale
    fi
    if [ ! -L /usr/lib/locale ] && [ -d /usr/lib/locale ]; then
      chown -hRP hob:hob /usr/lib/locale 2>/dev/null || true
    fi
  fi

  if [ -L /shared ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过：/shared" >&2
  elif [ -d /shared ]; then
    chown -h hob:hob /shared 2>/dev/null || true
  fi

  export HOME="$DATA_DIR/home"
  export USER=hob
  export LOGNAME=hob
  export SHELL=/bin/bash
  export XDG_RUNTIME_DIR="$RUNTIME_DIR"

  if [ "$ALLOW_SUDO" -eq 1 ]; then
    exec setpriv --reuid=1000 --regid=1000 --init-groups -- "$@"
  else
    exec setpriv --reuid=1000 --regid=1000 --init-groups --no-new-privs -- "$@"
  fi
fi

safe_ensure_runtime_dir "$RUNTIME_DIR" "" || true
ensure_machine_id 0 || true
unset DESKTOP_MACHINE_ID_FILE DESKTOP_DBUS_MACHINE_ID_FILE
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$RUNTIME_DIR}"
exec "$@"
