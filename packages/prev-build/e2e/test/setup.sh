#!/usr/bin/env bash
# 由应用的 test.sh 加载。只准备测试环境，不在这里加载 hook 或选择应用。
test_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
package_dir=$(cd "$test_dir/../.." && pwd -P)
if [[ -z ${FCOV_PREV_SH:-} ]]; then
  pnpm --dir "$package_dir" run build
  FCOV_PREV_SH="$package_dir/dist/prev.sh"
elif [[ $FCOV_PREV_SH != /* ]]; then
  FCOV_PREV_SH="$PWD/$FCOV_PREV_SH"
fi
cd -P "$(dirname "${BASH_SOURCE[1]}")"

check_manifest() {
  node "$test_dir/check-manifest.mjs" "$@"
}

# 组合场景也只加载一次 prev.sh，等待所有子项目结束再检查同一份清单。
build_parallel() {
  local project pid status=0
  local -a pids=()
  for project in "$@"; do
    pnpm --dir "$project" run build &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do
    wait "$pid" || status=$?
  done
  return "$status"
}
