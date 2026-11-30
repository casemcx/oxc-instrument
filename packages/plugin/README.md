# oxc-instrument-plugin

基于 [`oxc-instrument`](../instrument) 的前端覆盖率插桩插件，基于 [unplugin](https://github.com/unjs/unplugin) 同时支持 **Vite / webpack 5 / Rspack**：

- 插桩 Vue SFC（`<script>` / `<script setup>` + `<template>`）与普通 JS / TS 模块；
- 按 sourcemap 把每个计数点映射回原始源码（`.vue` 行列），并过滤编译器生成的代码；
- 运行期配合 [`oxc-instrument-traffic/browser`](../traffic) 按流量颜色分桶计数，导出标准 Istanbul 覆盖率。

## 安装

```bash
pnpm add -D oxc-instrument-plugin
pnpm add oxc-instrument-traffic   # 插桩产物运行时会 import 它，必须是运行期依赖
```

要求 Node `^20.19.0 || >=22.12.0`。

## 使用

各打包工具分别从对应子路径导入，配置项完全一致（见下文）。

### Vite

```ts
// vite.config.ts
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import coverage from 'oxc-instrument-plugin/vite'

export default defineConfig({
  plugins: [
    vue(),
    // 插件以 enforce: 'post' 运行，放在 plugin-vue 前后都可以
    coverage({ enabled: process.env.COVERAGE === 'true' }),
  ],
})
```

`vite dev` 与 `vite build` 都可用；`build.sourcemap` 关闭时插件会自动让 plugin-vue 生成中间 sourcemap，不影响最终产物。

### webpack 5（vue-loader 17）

```js
// webpack.config.mjs
import { VueLoaderPlugin } from 'vue-loader'
import coverage from 'oxc-instrument-plugin/webpack'

export default {
  module: {
    rules: [{ test: /\.vue$/, loader: 'vue-loader' }],
  },
  plugins: [new VueLoaderPlugin(), coverage({ enabled: process.env.COVERAGE === 'true' })],
}
```

未开启 `devtool` 也能用：插件只给参与插桩的模块打开 `loaderContext.sourceMap`，让各 loader 产出中间 sourcemap，最终产物照常不输出 `.map`。

### Vue CLI（webpack 5）

Vue CLI 5 的底层是 webpack 5 + vue-loader 17。本插件是纯 ESM 包，所以要用 `vue.config.mjs`（Vue CLI 5 支持这种写法）：

```js
// vue.config.mjs
import coverage from 'oxc-instrument-plugin/webpack'

/** @type {import('@vue/cli-service').ProjectOptions} */
export default {
  configureWebpack: {
    plugins: [coverage({ enabled: process.env.COVERAGE === 'true' })],
  },
}
```

### Rspack

```js
// rspack.config.mjs
import { VueLoaderPlugin } from 'vue-loader'
import coverage from 'oxc-instrument-plugin/rspack'

export default {
  // builtin:swc-loader 等 Rust 侧 loader 只在开启 devtool 时保留 sourcemap，插桩依赖它
  devtool: 'hidden-source-map',
  module: {
    rules: [
      { test: /\.vue$/, loader: 'vue-loader', options: { experimentalInlineMatchResource: true } },
      {
        test: /\.ts$/,
        loader: 'builtin:swc-loader',
        options: { jsc: { parser: { syntax: 'typescript' } } },
        type: 'javascript/auto',
      },
    ],
  },
  plugins: [new VueLoaderPlugin(), coverage({ enabled: process.env.COVERAGE === 'true' })],
}
```

> 在 Rspack 中，`devtool: false` 时 `builtin:swc-loader` 会丢弃 sourcemap，插件拿不到映射，会跳过这些模块并给出 `缺少 sourcemap` 警告。只想要中间 sourcemap、不想在产物里引用 `.map` 时，用 `'hidden-source-map'`。

## 配置项

| 配置项           | 类型                                       | 默认值                                    | 说明                                                                       |
| ---------------- | ------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------- |
| `enabled`        | `boolean`                                  | `true`                                    | 总开关，常用 `process.env.COVERAGE === 'true'`                             |
| `include`        | `string \| RegExp \| (string \| RegExp)[]` | `/\.(?:vue\|[cm]?[jt]sx?)$/`              | 参与插桩的文件，匹配去掉 query 的绝对路径；字符串按相对 `cwd` 的 glob 处理 |
| `exclude`        | 同上                                       | `node_modules` 与 `*.test.*` / `*.spec.*` | 排除的文件                                                                 |
| `runtime`        | `string`                                   | `'oxc-instrument-traffic/browser'`        | 插桩产物 import 的计数器运行时模块                                         |
| `registerImport` | `string`                                   | `'register'`                              | 运行时模块导出的注册函数名                                                 |
| `statements`     | `boolean`                                  | `true`                                    | 统计语句                                                                   |
| `functions`      | `boolean`                                  | `true`                                    | 统计函数                                                                   |
| `branches`       | `boolean`                                  | `true`                                    | 统计分支                                                                   |
| `template`       | `boolean`                                  | `true`                                    | 是否统计 `<template>` 中的逻辑                                             |
| `apply`          | `'serve' \| 'build'`                       | 两者都启用                                | 仅 Vite 生效：只在 dev 或 build 时启用                                     |
| `onInstrumented` | `(meta: FileMeta) => void`                 | -                                         | 每个模块插桩完成后回调，拿到映射回源码的元信息（可落盘作基线）             |

SSR 产物（Vite `ssr`、webpack / Rspack `target: 'node'`）不插桩。

## template 中统计哪些逻辑

| 模板写法                                        | 统计为                                 |
| ----------------------------------------------- | -------------------------------------- |
| `v-if` / `v-else-if` / `v-else`                 | `cond-expr` 分支，各分支落在对应元素上 |
| `{{ a ? b : c }}`、`:class="x && 'y'"` 等表达式 | `cond-expr` / `binary-expr` 分支       |
| `v-for`                                         | 函数（每渲染一项计一次）               |
| `@click="..."` 等事件                           | 函数（每触发一次计一次）               |

## 获取覆盖率

页面里的覆盖率按颜色实时挂在 `window.__traffic_coverage__[color]` 上，格式是标准 Istanbul `CoverageMapData`。例如在 Playwright 里：

```ts
const coverage = await page.evaluate(() => window.__traffic_coverage__['red'])
```

颜色默认依次从 URL 参数、Cookie、localStorage 中的 `x-dye-color` 读取，详见 [`oxc-instrument-traffic`](../traffic#浏览器端)。

## 实现要点

- 插件在其他插件 / loader 之后（`enforce: 'post'`）处理已编译好的 JS，用 `oxc-instrument` 的 `instrument()` 插桩，再用当前模块到源码的 sourcemap 回映位置（Vite 用 `getCombinedSourcemap()`，webpack / Rspack 用 loader 的 input sourcemap）。
- 起点映射不到源文件的计数点视为编译器生成代码并丢弃，例如 render / setup 包装函数、HMR 代码、`_cache[n] || (...)` 事件缓存、`_hoisted_n` 静态提升。
- webpack / Rspack 中 vue-loader 会把同一个 `.vue` 拆成 `?vue&type=script` 和 `?vue&type=template` 两个模块。插件给它们的元信息分别标上 `part`，运行时按文件路径合并成一份覆盖率。
- vue-loader 的 pitcher 会把本插件的 loader 内联进子请求，这样同一个模块上本插件会出现两次。插件只让最先执行的那一次生效，避免重复插桩。

更多背景见仓库根目录的 [README](../../README.md)。
