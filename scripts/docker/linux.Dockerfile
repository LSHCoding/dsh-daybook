# Linux 上跑构建、单测和冒烟用的镜像（implementation-plan S16、testing-plan 第 8 节）。
# 由 scripts/linux-docker.mjs 按需构建，不推到任何镜像仓库。
# 在 node:24 的官方镜像上补两样东西：Electron 在 Linux 上启动需要的系统库（外加 xvfb 提供无头显示），
# 以及运行时管理器在 Linux 上解压 Electron 用的 unzip（design-spec 5.2）。
FROM node:24-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates unzip xvfb xauth \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 \
    libasound2 libxss1 libxtst6 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 \
    libpango-1.0-0 libcairo2 libdbus-1-3 \
  && rm -rf /var/lib/apt/lists/*

# corepack 装好仓库指定的 pnpm 版本，放在所有用户都能读的目录里（构建在 node 用户下进行）。
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable \
  && corepack prepare pnpm@10.30.3 --activate \
  && chmod -R a+rX /opt/corepack
