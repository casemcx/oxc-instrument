#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
rm -rf dist
pnpm run build
# vue-tsc 不生效，不应生成 sourcemap，也不应进入清单。
test -f dist/helper.js
test -f dist/Counter.vue.js
test ! -f dist/helper.js.map
test ! -f dist/Counter.vue.js.map
check_manifest
