#!/usr/bin/env bash
# Source once from the build root, before starting any workspace tasks.
_fcov_prev() {
  local script dir hook option
  if [ -n "${BASH_VERSION-}" ]; then
    script=${BASH_SOURCE[0]}
  elif [ -n "${ZSH_VERSION-}" ]; then
    script=${(%):-%x}
  else
    script=${FCOV_PREV_SH:-./packages/prev-build/prev.sh}
  fi
  dir=$(CDPATH= cd -P "$(dirname "$script")" && pwd) || return 1
  # The workspace entry and the standalone dist/ pair share this script.
  hook="$dir/build-hooks.cjs"
  if [ -r "$dir/dist/build-hooks.cjs" ]; then
    hook="$dir/dist/build-hooks.cjs"
  fi
  if [ ! -r "$hook" ]; then
    echo "[fcov] Missing build-hooks.cjs. Run 'pnpm --filter prev-build build' or deploy both dist files." >&2
    return 1
  fi

  export FCOV_FILES_MANIFEST="$PWD/.fcov/nodejs/files.json"
  rm -f "$FCOV_FILES_MANIFEST" "$FCOV_FILES_MANIFEST.lock" || return 1
  option="--require=\"$hook\""
  case " ${NODE_OPTIONS-} " in
    *" $option "*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }$option" ;;
  esac
}

_fcov_prev || return 1
unset -f _fcov_prev
