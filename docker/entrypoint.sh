#!/usr/bin/env bash
# 容器入口：按需写入 npm 鉴权、安装依赖，然后执行传入的命令
set -euo pipefail

# 仅写入容器内 ~/.npmrc（不落入镜像，也不落入挂载的源码目录）；token 以变量引用形式写入，不落明文
if [[ -n "${NPM_TOKEN:-}" ]]; then
  registry="${NPM_REGISTRY:-https://registry.npmjs.org/}"
  registry="${registry%/}/"
  {
    echo "registry=${registry}"
    echo "//${registry#*://}:_authToken=\${NPM_TOKEN}"
  } > "${HOME}/.npmrc"
fi

# node_modules 为容器专用命名卷：首次或 lock 文件变化后安装（只装根包，不动 e2e/）
lock_hash="$(sha256sum pnpm-lock.yaml | cut -d' ' -f1)"
stamp="node_modules/.oxc-lock-hash"
if [[ ! -f "${stamp}" || "$(cat "${stamp}")" != "${lock_hash}" ]]; then
  pnpm install --frozen-lockfile --filter @oxc/instrument
  echo "${lock_hash}" > "${stamp}"
fi

exec "$@"
