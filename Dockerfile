# Hob 镜像：数据在 /data（HOB_HOME），任务的项目目录按需挂进来。
# 前端产物和架构无关，在构建机原生平台上打一次；生产依赖里有按平台分发的原生包，按目标架构单独装。
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# 不跑安装脚本：运行时用不着，而且 better-auth 会连带装上 vite 和 vitest，其中 esbuild 的脚本在 --omit=dev 时核对版本会失败
RUN npm ci --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
# 任务是带 bash 的编码 agent：给它常用命令行工具；rg/fd 预装，引擎就不用联网下载；
# nftables 是服务器版给云桌面装网络规则用的（server/src/sandbox/desktop-docker.ts）。
# 补装 python3-venv 与 python3-pip，配合 /data/local 持久化用户工具目录让常用包管理器开箱即用。
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client python3 python3-venv python3-pip ripgrep procps rsync tar tini nftables \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data /data/local /shared && chown -R node:node /data /shared
# Debian 带的 fd 太旧，不认引擎传的参数，助手的「找文件」会直接报错；装固定版本的官方包并核对校验和
ARG TARGETARCH
RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) arch=amd64; sum=f4be8742f936e4ef0e10016b661e4c1cd49e482e388080aa28c05d02f0559509 ;; \
      arm64) arch=arm64; sum=35659891c839f9db2a6a5f082342b43961db36cfb08ea3b72a09f19543766a4f ;; \
      *) echo "没有 ${TARGETARCH} 的 fd" >&2; exit 1 ;; \
    esac \
  && curl -fsSLo /tmp/fd.deb "https://github.com/sharkdp/fd/releases/download/v10.3.0/fd_10.3.0_${arch}.deb" \
  && echo "$sum  /tmp/fd.deb" | sha256sum -c - && dpkg -i /tmp/fd.deb && rm /tmp/fd.deb
# 有的插件和「WebRouter」搜索用 uvx 起；用户自己装的工具也常用它
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uv /uvx /usr/local/bin/
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY bin ./bin
COPY server/src ./server/src
COPY server/mcp ./server/mcp
# 服务器版的部署文件：装的时候从镜像里取，升级时换成新版带的
COPY deploy/server ./deploy/server
COPY shared ./shared
COPY vendor ./vendor
COPY --from=web /app/dist/web ./dist/web
# 持久化用户工具本体落 /data/local，包管理器下载缓存落 /data/cache/tools（可自动清理，且均排除备份）；
# 不改 HOME、不设 PIP_USER=1（避免破坏 Python venv），仅容器内设 PIP_BREAK_SYSTEM_PACKAGES=1 绕开 Debian PEP 668。
ENV NODE_ENV=production \
    HOB_HOME=/data \
    HOB_HOST=0.0.0.0 \
    HOB_PORT=30148 \
    HOB_USER_TOOLS_DIR=/data/local \
    PATH="/data/local/bin:/data/local/cargo/bin:${PATH}" \
    NPM_CONFIG_PREFIX=/data/local \
    NPM_CONFIG_CACHE=/data/cache/tools/npm \
    PYTHONUSERBASE=/data/local \
    PIP_CACHE_DIR=/data/cache/tools/pip \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    UV_TOOL_BIN_DIR=/data/local/bin \
    UV_TOOL_DIR=/data/local/uv/tools \
    UV_PYTHON_INSTALL_DIR=/data/local/uv/python \
    UV_CACHE_DIR=/data/cache/tools/uv \
    XDG_BIN_HOME=/data/local/bin \
    GOBIN=/data/local/bin \
    GOPATH=/data/local/go \
    CARGO_HOME=/data/local/cargo
USER node
VOLUME /data
# 30148 Hob；30149 应用（应用端口默认是 Hob 端口 + 1，见 docs/architecture.md「应用从哪个地址提供」）
EXPOSE 30148 30149
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD curl -fsS -o /dev/null http://127.0.0.1:30148/ || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["node", "bin/hob.mjs"]
