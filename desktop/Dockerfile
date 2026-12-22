# hob-desktop：Hob 的完全开放云桌面容器（Xtigervnc + openbox + tint2 dock + dbus + Chrome/Chromium + desktopd）。
# 单个 Node 22 进程（desktopd）监督 X、每屏 D-Bus 与窗口管理器，对外只开 6080 一个要令牌的端口。
# VNC(5900+) / CDP(随机) 只监听容器内回环，不 EXPOSE。持久数据（profile、令牌、home、apps、system-packages）在 /data。
# 启动默认经 tini -> /app/entrypoint.sh 配置 sudoers 与目录属主后，通过 setpriv 降权至 uid 1000（hob）运行 desktopd。
FROM node:22-bookworm-slim AS node

FROM node:22-bookworm-slim AS deps
WORKDIR /dd
COPY desktopd/package.json desktopd/package-lock.json ./
RUN npm ci --omit=dev

FROM debian:bookworm-slim
ARG TARGETARCH
# debian:slim 的 dpkg 配置排掉了 /usr/share/locale（镜像瘦身），这里把中文翻译放回来；
# 不这样做 dock 和所有程序的界面都是英文（包里明明带了 zh_CN 的 .mo）。
RUN printf '%s\n' 'path-include /usr/share/locale/zh_CN/*' 'path-include /usr/share/locale/zh/*' > /etc/dpkg/dpkg.cfg.d/hob-zh-locale
# locales + localedef：dock、文件管理器、终端等 GTK 程序的界面文字要中文，默认语言 zh_CN 先编进镜像；
# DESKTOP_LANG 换成别的语言时，desktopd 启动时用 localedef 补编（见 desktopd/locale.mjs）。
# localedef 要写 /usr/lib/locale，这个目录归 hob（容器里只有这一个普通用户），才能非 root 生成。
# tint2 + hsetroot = dock 和壁纸；lxterminal/pcmanfm/mousepad/ristretto/galculator = dock 上的预装软件
# adwaita-icon-theme 提供 dock 和程序用的图标（统一的图标主题）
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg tini tzdata locales \
    sudo dbus dbus-x11 wmctrl xdg-utils shared-mime-info \
    tigervnc-standalone-server \
    openbox \
    xdotool xclip scrot x11-utils \
    tint2 hsetroot \
    pipewire pipewire-pulse \
    lxterminal pcmanfm mousepad ristretto galculator \
    adwaita-icon-theme \
    fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
  && case "$TARGETARCH" in amd64|arm64) \
       curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg; \
       echo "deb [arch=$TARGETARCH signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list; \
       apt-get update && apt-get install -y --no-install-recommends google-chrome-stable ;; \
     *) apt-get install -y --no-install-recommends chromium chromium-l10n ;; esac \
  && mkdir -p /app \
  && apt-mark showmanual | sort -u > /app/base-packages.list \
  && rm -rf /var/lib/apt/lists/* \
  && localedef -i zh_CN -f UTF-8 zh_CN.UTF-8 \
  && useradd -u 1000 -m -d /data/home -s /bin/bash hob \
  && rm -f /etc/machine-id /var/lib/dbus/machine-id \
  && mkdir -p \
       /var/lib/dbus \
       /data/profiles /data/screen-meta /data/files \
       /data/home/.local/bin /data/home/.config /data/home/.local/share /data/home/.cache \
       /data/apps/bin \
       /data/system-packages/debs /data/system-packages/sources /data/system-packages/keyrings \
       /tmp/runtime-hob \
  && : > /etc/machine-id \
  && : > /var/lib/dbus/machine-id \
  && chown hob:hob /etc/machine-id /var/lib/dbus/machine-id \
  && chmod 0644 /etc/machine-id /var/lib/dbus/machine-id \
  && chmod 0700 /data/screen-meta /data/files /tmp/runtime-hob \
  && chown -R hob:hob /data /tmp/runtime-hob /usr/lib/locale
RUN mkdir -p /shared && chown hob:hob /shared
# 镜像里的默认语言（= DESKTOP_LANG 的默认值）；desktopd 给自己拉起的程序另按 DESKTOP_LANG 设
ENV LANG=zh_CN.UTF-8 LANGUAGE=zh_CN:zh SHELL=/bin/bash \
    HOME=/data/home \
    XDG_RUNTIME_DIR=/tmp/runtime-hob \
    XDG_CONFIG_HOME=/data/home/.config \
    XDG_DATA_HOME=/data/home/.local/share \
    XDG_CACHE_HOME=/data/home/.cache \
    APPIMAGE_EXTRACT_AND_RUN=1 \
    npm_config_prefix=/data/home/.local \
    PATH=/data/home/.local/bin:/data/apps/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN printf '%s\n' \
    'export HOME="${HOME:-/data/home}"' \
    'export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/data/home/.config}"' \
    'export XDG_DATA_HOME="${XDG_DATA_HOME:-/data/home/.local/share}"' \
    'export XDG_CACHE_HOME="${XDG_CACHE_HOME:-/data/home/.cache}"' \
    'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-hob}"' \
    'export APPIMAGE_EXTRACT_AND_RUN=1' \
    'export npm_config_prefix="/data/home/.local"' \
    'case ":$PATH:" in *":/data/apps/bin:"*) ;; *) PATH="/data/apps/bin:$PATH" ;; esac' \
    'case ":$PATH:" in *":/data/home/.local/bin:"*) ;; *) PATH="/data/home/.local/bin:$PATH" ;; esac' \
    'export PATH' \
    > /etc/profile.d/hob-path.sh \
  && chmod 0644 /etc/profile.d/hob-path.sh
COPY chromium-policies.json /etc/chromium/policies/managed/hob.json
COPY chromium-policies.json /etc/opt/chrome/policies/managed/hob.json
COPY openbox/rc.xml /etc/xdg/openbox/rc.xml
RUN mkdir -p /etc/pipewire/pipewire.conf.d \
  && printf '%s\n' \
    'context.objects = [' \
    '  {' \
    '    factory = adapter' \
    '    args = {' \
    '      factory.name     = support.null-audio-sink' \
    '      node.name        = "hob-virtual-speakers"' \
    '      node.description = "Speakers"' \
    '      media.class      = "Audio/Sink"' \
    '      audio.position   = "FL,FR"' \
    '      monitor.channel-volumes = true' \
    '    }' \
    '  }' \
    ']' \
    > /etc/pipewire/pipewire.conf.d/99-hob-virtual-audio.conf \
  && chmod 0644 /etc/pipewire/pipewire.conf.d/99-hob-virtual-audio.conf
COPY wallpaper.png /app/desktop/wallpaper.png
COPY dock /app/desktop/dock
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=deps /dd/node_modules ./desktopd/node_modules
COPY desktopd ./desktopd
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod 0755 /app/entrypoint.sh /app/desktopd/sync-system-packages.mjs /app/desktopd/hob-pkg.mjs \
  && printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/node /app/desktopd/hob-pkg.mjs "$@"' > /usr/local/bin/hob-pkg \
  && chmod 0755 /usr/local/bin/hob-pkg \
  && printf '%s\n' 'DPkg::Post-Invoke { "if [ -x /usr/local/bin/node ] && [ -f /app/desktopd/sync-system-packages.mjs ]; then /usr/local/bin/node /app/desktopd/sync-system-packages.mjs --hook || true; fi"; };' > /etc/apt/apt.conf.d/99hob-persist \
  && chmod 0644 /etc/apt/apt.conf.d/99hob-persist
ENV NODE_ENV=production
RUN if command -v google-chrome-stable >/dev/null; then echo chrome > /app/browser-kind; else echo chromium > /app/browser-kind; fi
VOLUME /data
EXPOSE 6080
ENTRYPOINT ["tini", "--", "/app/entrypoint.sh"]
CMD ["node", "/app/desktopd/server.mjs"]
