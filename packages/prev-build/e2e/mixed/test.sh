#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
build_parallel ../app/server ../vue-emit
check_manifest ../app/server/dist/index.js ../vue-emit/dist/helper.js ../vue-emit/dist/Counter.vue.js
