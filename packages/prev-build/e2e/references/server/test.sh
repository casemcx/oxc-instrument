#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../../test/setup.sh"

source "$FCOV_PREV_SH"
pnpm run build
# tsc -b 也会构建 server 引用的 shared。
check_manifest ../shared/dist/index.js dist/index.js
