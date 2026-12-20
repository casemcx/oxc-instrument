#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
build_parallel server vue-project
check_manifest server/dist/index.js
