# Linux 原生扩展构建 / 发布镜像：Rust + Node.js + pnpm
# 两个 Linux glibc target 均通过 `napi build --use-napi-cross`（glibc 2.17 交叉工具链）产出，
# 容器始终以宿主机原生架构运行，无需 QEMU 模拟。
ARG NODE_VERSION=22
ARG RUST_VERSION=1

FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM rust:${RUST_VERSION}-bookworm

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
  && corepack enable pnpm

RUN rustup target add x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  PNPM_HOME=/pnpm \
  npm_config_store_dir=/pnpm/store \
  CI=true

COPY entrypoint.sh /usr/local/bin/oxc-entrypoint
RUN chmod +x /usr/local/bin/oxc-entrypoint

WORKDIR /workspace
ENTRYPOINT ["oxc-entrypoint"]
CMD ["bash"]
