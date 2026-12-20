#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../test/setup.sh"

source "$FCOV_PREV_SH"
build_parallel server1 server2
check_manifest server1/dist/index.js server2/dist/index.js
