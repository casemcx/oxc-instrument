#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
pnpm run build
check_manifest dist/helper.js dist/Counter.vue.js
