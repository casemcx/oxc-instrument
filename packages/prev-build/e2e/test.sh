#!/usr/bin/env bash
set -euo pipefail

# 仅保留 test:single 快捷入口；每个应用都可以直接运行自己的 test.sh。
scenario=${1:-nodejs}
case "$scenario" in
  nodejs|references|references/server|references/shared|vue-emit|apps|app|mixed|app/server|app/vue-project|apps/server1|apps/server2)
    exec bash "$(dirname "$0")/$scenario/test.sh" ;;
  *)
    echo "未知应用：$scenario，请指定 e2e 下包含 test.sh 的应用目录" >&2
    exit 2 ;;
esac
