#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
pnpm run build
check_manifest shared/dist/index.js server/dist/index.js
