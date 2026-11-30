# oxc-instrument

基于 **Oxc + napi-rs 纯 WASM**（`wasm32-wasip1`）的 JS / TS 编译插桩工具：

- 生成兼容 Istanbul 的语句、函数、分支计数，覆盖率行号直接对应 TS 源码；
- 先插桩再转成 ESM，并把两段 sourcemap 合并成「产物 → 源码」；
- 支持三种计数模式：Istanbul 内联、运行时模块、全局回调；
- 构建期和插桩期都提供生命周期回调。

包内自带 `wasm/oxc-instrument.wasm`，使用方不需要安装 Rust，也没有平台限制。要求 Node `>= 16`。

## 安装

```bash
pnpm add -D oxc-instrument
# 使用流量染色运行时（推荐）
pnpm add oxc-instrument-traffic
```

## 用法一：离线构建 Node 服务（CLI）

1. 在项目根目录创建 `oxc-instrument.config.ts`：

```ts
import { defineConfig } from 'oxc-instrument'

export default defineConfig({
  tsconfig: './tsconfig.json',
  outDir: 'dist-cov',
  runtime: 'oxc-instrument-traffic',
  instrument: {
    exclude: ['src/**/*.test.ts'],
    filter: (_file, source) => !source.includes('@no-instrument'),
  },
})
```

2. 执行插桩构建，然后用 `dist-cov/` 启动服务：

```bash
npx oxc-instrument build            # 自动查找 oxc-instrument.config.{ts,mts,js,mjs,json}
npx oxc-instrument build -c ./my.config.ts --cwd ./server
```

运行期的染色与覆盖率导出见 [`oxc-instrument-traffic`](../traffic)。

### 主要配置项

| 配置项                | 默认值                  | 说明                                                                               |
| --------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `tsconfig`            | `'tsconfig.json'`       | 读取 `compilerOptions` 和默认文件列表                                              |
| `include` / `exclude` | 跟随 tsconfig           | 参与编译的文件                                                                     |
| `rootDir` / `outDir`  | 公共目录 / `'dist-cov'` | 源码根目录与输出目录                                                               |
| `sourceMap`           | 跟随 tsconfig 或 `true` | `true` 输出 `.map`，`'inline'` 内联                                                |
| `resolveImports`      | `true`                  | 把 `paths` 别名、无扩展名导入、目录 `index` 改写成可被 Node ESM 直接运行的相对路径 |
| `copyAssets`          | `true`                  | 复制 `.json` 等非脚本资源                                                          |
| `instrument`          | `{}`                    | 插桩范围（`include` / `exclude` / `filter`）与维度开关；`false` 只编译不插桩       |
| `runtime`             | `'istanbul'`            | `'istanbul'`、运行时包名（如 `'oxc-instrument-traffic'`）或路径                    |
| `registerImport`      | `'register'`            | 运行时模块导出的注册函数名                                                         |
| `globalRegister`      | -                       | 全局注册函数名，与 `runtime` 互斥                                                  |
| `hooks`               | -                       | `beforeCompile` / `onInstrumented` / `onCompiled` / `onError` / `onBuildEnd`       |

## 用法二：编程 API

```ts
import { build, compile, instrument } from 'oxc-instrument'

// 只插桩（不做 TS 转换）
const { code, map, meta } = instrument(source, '/src/a.js', { runtime: 'oxc-instrument-traffic' })

// 插桩 + TS → ESM，sourcemap 已合并
const out = compile(source, '/src/a.ts', { instrument: { runtime: 'oxc-instrument-traffic' } })

// 按配置构建整个项目，用法与 CLI 相同
const result = await build({ cwd: process.cwd() })
console.log(result.instrumented.length)
```

不使用 `oxc-instrument-traffic` 时，也可以通过 `globalRegister` 配合 `attachGlobalRegister()` 或 `createCallbackRegister()` 接入自定义回调（适合 VM 沙箱、动态脚本等场景）。

## 前端项目

Vite / webpack / Rspack 项目请使用 [`oxc-instrument-plugin`](../plugin)，它在打包流程中调用本包插桩，并把位置映射回 `.vue` 等源码。

## 运行时协议

插桩产物只依赖一个极简协议，任何运行时实现了它都能接入：

- `register(meta: FileMeta): FileCounter`
- `FileMeta`：`{ path, hash, statementMap, fnMap, branchMap, blockMap?, part? }`
- `FileCounter`：`{ s(id), f(id), b(id, branch) }`

三种计数模式、回调签名、实现原理等详细说明见仓库根目录的 [README](../../README.md) 和 [ARCHITECTURE.md](./ARCHITECTURE.md)。
