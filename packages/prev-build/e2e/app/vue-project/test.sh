#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../../test/setup.sh"

source "$FCOV_PREV_SH"
pnpm run build
# vue-tsc 仅做类型检查，Vite 输出不应进入清单。
test -f dist/index.html
check_manifest
