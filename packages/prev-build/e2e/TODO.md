# prev-build 端测修改清单

复用现有工程，主要修改 [helpers.mjs](test/helpers.mjs) 和 [prev-build.test.mjs](test/prev-build.test.mjs)。

## P0：验收前完成

- [ ] **避免整组跳过**：正式验收时找不到 `prev.sh` 应报错。仅跑基线时可显式跳过 hook 测试。
- [ ] **修正 sourcemap 断言**：内联和外部 map 都校验 `sources`、`mappings`。不强制 `sourcesContent`；缺失时按 map 所在目录（内联时用 JS 目录）、`sourceRoot` 和 `sources` 验证源码可读。同步修改内联用例标题。
- [ ] **严格校验 `files.json`**：先检查原始条目均为绝对路径且无重复，再与预期 JS 产物逐项比对，不允许多记、漏记。无产物时断言文件不存在。
- [ ] **混合项目引用**：同一次 `tsc -b` 中，`shared` 保留内联映射，`server` 自动生成外部映射。两份 JS 均入清单，不报 `TS5053`。
- [ ] **串行追加与去重**：只 `source` 一次，依次编译 `server1 → server2 → server1`，最终清单恰好包含两个不同的 `dist/index.js` 绝对路径。

## P1：兼容性补充

- [ ] `countHookRequires` 兼容 `build-hooks.js`、`build-hooks.cjs` 和带空格的引号路径。
- [ ] 并行运行正常项目和 `compile-error`，分别检查退出码；确认 `broken.js` 实际存在，但清单只含成功产物。
- [ ] 验证 `--sourceMap false` 不被覆盖，`--help`、`--showConfig`、`-b --dry` 不写清单。

## 验收

在仓库根目录运行 `pnpm --filter prev-build test:e2e`。若使用外部脚本，先设置 `FCOV_PREV_SH` 为脚本绝对路径。确认基线和 hook 用例均通过，且没有跳过的用例。
