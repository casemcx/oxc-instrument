# prev-build

FCov 构建前预加载工具：在构建根目录 `source` 一次 `prev.sh`，即可通过 `NODE_OPTIONS` 向当前 Shell 派生出的 `tsc` / `vue-tsc` 进程注入 `build-hooks.cjs`，自动按需生成 SourceMap 并将本次编译成功的 JS 产物汇总写入 `.fcov/nodejs/files.json`。

## 单独测试一个项目

每个示例应用都有自己的 `test.sh`。进入应用目录直接执行，无需指定场景名。例如 [nodejs/test.sh](e2e/nodejs/test.sh)：

```bash
cd packages/prev-build/e2e/nodejs
bash test.sh
cat .fcov/nodejs/files.json
```

脚本会构建预加载文件，在**当前应用目录**加载一次 `prev.sh`，执行业务 `pnpm run build`，并校验、保留 `dist/` 和 `.fcov/nodejs/files.json`。每次只清理当前应用的旧清单。设置 `FCOV_PREV_SH` 可跳过打包，改测指定脚本。

其他应用也可以从仓库根目录直接运行，各自有独立的清单：

```bash
bash packages/prev-build/e2e/app/server/test.sh
bash packages/prev-build/e2e/app/vue-project/test.sh  # 仅类型检查 + Vite，不生成清单
bash packages/prev-build/e2e/apps/server1/test.sh
bash packages/prev-build/e2e/apps/server2/test.sh
bash packages/prev-build/e2e/vue-emit/test.sh
bash packages/prev-build/e2e/references/shared/test.sh
bash packages/prev-build/e2e/references/server/test.sh # tsc -b 同时构建依赖 shared
```

### 大仓组合测试

组合脚本只在组合目录加载一次 `prev.sh`，直接调用子项目的构建命令，不执行子应用的 `test.sh`。例如 `apps/test.sh` 汇总到 `apps/.fcov/nodejs/files.json`，不覆盖 `apps/server1/` 和 `apps/server2/` 的独立清单。

```bash
bash packages/prev-build/e2e/apps/test.sh        # 两个 Node 服务并行
bash packages/prev-build/e2e/app/test.sh         # Node + Vite，仅记录服务端
bash packages/prev-build/e2e/mixed/test.sh       # tsc + vue-tsc 并行
bash packages/prev-build/e2e/references/test.sh  # tsc -b 项目引用
```

原来的 `pnpm --filter prev-build test:single apps/server1` 仍可使用，它只转发到对应目录的 `test.sh`。

## 交付物

执行 `pnpm --filter prev-build build` 后会生成可直接独立部署的文件对（位于 `dist/` 下）：

```text
dist/
├── prev.sh           # 构建前入口脚本（从 ../prev.sh 复制）
└── build-hooks.cjs   # rslib 打包后的单文件 CJS preload hook
```

`prev.sh` 会自动按以下顺序查找 hook：

1. `<prev.sh 所在目录>/dist/build-hooks.cjs`（在仓库内或 npm 包目录中直接 `source packages/prev-build/prev.sh`）
2. `<prev.sh 所在目录>/build-hooks.cjs`（将 `dist/prev.sh` 与 `dist/build-hooks.cjs` 一起复制到任意目录后使用）

若两处都找不到可读的 `build-hooks.cjs`，脚本会向 `stderr` 输出错误并返回非 0 状态。

---

## 快速接入

> 必须使用 `source` 或 `.` 在**当前主 Shell 进程**内执行，不要通过 `| sh` 在子进程中执行，否则 `NODE_OPTIONS` 和 `FCOV_FILES_MANIFEST` 无法传给后续构建命令。

### 方式一：独立分发部署（推荐用于 CI / 业务构建机）

将构建产物 `dist/prev.sh` 与 `dist/build-hooks.cjs` 放在同一个可读目录（例如 `/tmp/fcov/`），然后在**业务仓库构建根目录**执行：

```bash
# 1. 构建开始前加载一次（在任意子目录执行 tsc 都会汇总到根目录清单）
source /tmp/fcov/prev.sh

# 2. 照常执行业务构建命令（无需修改业务 tsconfig.json 或 package.json）
pnpm build
```

### 方式二：在当前仓库 / npm 包内直接使用

先完成构建（`prepack` 已绑定 `pnpm run build`）：

```bash
pnpm --filter prev-build build
```

再在目标项目的构建根目录加载：

```bash
source /abs/path/to/packages/prev-build/prev.sh
# 之后照常执行 tsc / tsc -b / vue-tsc / pnpm build
```

### 方式三：POSIX `sh` 环境

脚本默认兼容 `bash`（`BASH_SOURCE[0]`）和 `zsh`（`${(%):-%x}`）。在其他 Shell 中无法自动识别脚本路径时，需提前设置 `FCOV_PREV_SH`：

```sh
FCOV_PREV_SH=/abs/path/to/prev.sh . /abs/path/to/prev.sh
```

---

## 环境变量与产物清单

`source prev.sh` 会修改当前 Shell 的两个环境变量并清理旧清单：

| 变量 / 文件 | 说明 |
| --- | --- |
| `FCOV_FILES_MANIFEST` | 固定导出为 `"$PWD/.fcov/nodejs/files.json"`（绝对路径，防止 monorepo 切到子目录构建时写偏） |
| `NODE_OPTIONS` | 保留原有参数，以追加方式注入 `--require="<hook绝对路径>"`；重复 `source` 自动去重 |
| `.fcov/nodejs/files.json` | 仅在编译成功且存在有效映射的 JS 产物时写入；内容为排序去重后的绝对路径 JSON 数组，如 `["/abs/dist/index.js"]` |
| `.fcov/nodejs/files.json.lock` | 多进程并发写入清单时的同步文件锁；`source prev.sh` 启动时会自动清理残留 |

---

## 工作行为与边界

### 1. 进程过滤

`NODE_OPTIONS` 会传递给所有 Node 子进程，但 hook 只在入口文件匹配以下目标 CLI 时加载该 CLI 对应的 TypeScript 并生效：

- `typescript/bin/tsc`、`typescript/lib/tsc.js`、`typescript/lib/_tsc.js`
- `vue-tsc/bin/vue-tsc.js`

纯 Node 脚本、`vite`、`pnpm` 等其他进程会直接跳过，不受影响，也不会写入清单。

### 2. 自动跳过的调用

以下场景不注入参数、不写清单：

- 命令行解析存在错误（`command.errors.length > 0`）
- 命令行包含：`--help`、`--version`、`--all`、`--init`、`--showConfig`、`--watch`、`--clean`、`--dry`、`--listFilesOnly`、`--noEmit`、`--emitDeclarationOnly`
- 解析出的所有项目均为 solution config（`files: []` 且无 `include`）或设置了 `noEmit: true` / `emitDeclarationOnly: true`
- CLI 显式传入 `--sourceMap false` 且没有任何待输出项目开启 `inlineSourceMap`
- 编译进程退出码非 `0`（如类型/编译错误）

### 3. SourceMap 注入策略

- **未开启 `sourceMap` / `inlineSourceMap`**：
  - 普通 `tsc` 或允许命令行传参的 `tsc -b`：追加 `--sourceMap`
  - 混合项目引用（部分子项目已开启 `inlineSourceMap: true`）或当前 TS 版本禁止 `tsc -b --sourceMap`：在进程内存中拦截 `fs.readFileSync`，仅对缺失映射的目标 `tsconfig*.json` 补齐 `sourceMap: true`，**不修改磁盘上的原配置文件**，避免触发 `TS5053`
- **已开启 `inlineSourceMap: true`**：保留原内联配置，不追加 `--sourceMap`
- **未强制注入 `inlineSources`**：当前实现保证生成外部 `.map` 或内联 sourcemap；若下游流程需要内嵌 `sourcesContent`，需由业务配置开启或由下游根据 `.map` 的 `sources` 回读磁盘源码

### 4. 增量编译处理

- **`tsc -b` / `--build`**：若命令行未传 `--force`，自动追加 `--force` 以避免增量缓存导致漏记产物
- **普通 `tsc` 开启 `incremental` / `composite`**：自动传入临时 `--tsBuildInfoFile "$FCOV_FILES_MANIFEST.<pid>.tsbuildinfo"` 触发全量输出并在进程退出时删除，不覆盖或破坏业务原有的 `.tsbuildinfo`

### 5. 产物收集与日志控制

- 通过追加 `--listEmittedFiles` 并拦截 `process.stdout.write` 中的 `TSFILE: ` 行来识别本次实际写出的 `.[cm]?js` 与 `.[cm]?js.map`
- **仅当本次输出了对应的外部 `.map`，或 JS 文件内包含 `//# sourceMappingURL=data:application/json;`** 时才记入清单（避免误用历史残留 `.map`）
- 业务自身未开启 `listEmittedFiles` 时，hook 会隐藏自己额外请求的 `TSFILE:` 输出，避免污染构建日志；业务显式开启时完整保留
- 多个 `tsc` 并发或串行编译时，通过 `files.json.lock` + 临时文件 `rename` 做原子追加去重；若某次失败，仅成功进程的结果会进入清单

---

## 与下游步骤衔接

构建完成后，下游插桩/分流脚本可直接依据 `$FCOV_FILES_MANIFEST`（即构建根目录下的 `.fcov/nodejs/files.json`）判断：

- **文件存在且非空**：本次构建包含 `tsc` / `vue-tsc` 编译产物，可读取数组中的绝对路径逐一处理
- **文件不存在或为空**：未命中目标编译器，或仅执行了 `--noEmit` / `emitDeclarationOnly` / 编译失败 / 非 TS 构建

---

## 本地开发与验证

在仓库根目录执行：

```bash
# 类型检查
pnpm --filter prev-build type-check

# 构建 dist/build-hooks.cjs 与 dist/prev.sh
pnpm --filter prev-build build

# 运行完整 E2E（会自动先执行 build）
pnpm --filter prev-build test

# 只运行一条已有的自动化用例（清单在临时目录，结束即清理）
pnpm --filter prev-build exec node --test --test-name-pattern="^P0: tsc --noEmit" e2e/test/prev-build.test.mjs

# 指定自定义 prev.sh 路径运行 E2E（例如验证独立拷贝后的 dist/prev.sh）
FCOV_PREV_SH="$PWD/packages/prev-build/dist/prev.sh" pnpm --filter prev-build test:e2e

# 仅运行基线测试或示例服务测试
pnpm --filter prev-build test:baseline
pnpm --filter prev-build test:servers
```

---

## 常见问题

- **报错 `Missing build-hooks.cjs`**  
  确认已执行 `pnpm --filter prev-build build`，或在独立部署时将 `dist/prev.sh` 与 `dist/build-hooks.cjs` 放在同一目录。
- **构建路径包含中文或空格**  
  `prev.sh` 与 hook 均已对路径加引号并使用绝对路径，支持包含中文和空格的工作目录及输出目录。
- **同一个构建任务内反复执行 `source prev.sh`**  
  每次 `source` 都会清理旧的 `.fcov/nodejs/files.json`（及 `.lock`），并去重 `NODE_OPTIONS`。如需在单次构建内串行/并行汇总多个子项目，只需在构建最开始 `source` 一次。
- **异常强杀导致锁残留**  
  若某个 `tsc` 进程被 `SIGKILL` 强杀导致 `.fcov/nodejs/files.json.lock` 残留，重新 `source prev.sh` 或手动删除该 `.lock` 文件即可恢复。
