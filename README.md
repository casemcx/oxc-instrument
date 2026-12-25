# oxc-instrument

基于 **Oxc + napi-rs 纯 WASM** 的 Node.js（ESM，`Node >= 16`）代码编译插桩与流量染色方案。

项目拆分为三个职责解耦的包（各包目录下的 `README.md` 提供独立的安装与使用说明）：

| 包名                     | 目录                  | 依赖位置                      | 核心职责                                                                                                                                                                                |
| ------------------------ | --------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oxc-instrument`         | `packages/instrument` | `devDependencies`（仅构建期） | Rust + Oxc 编译为单线程 `wasm32-wasip1` 纯 WASM；负责 JS/TS 离线编译、Istanbul 兼容插桩、sourcemap 合并、构建期/插桩期回调                                                              |
| `oxc-instrument-traffic` | `packages/traffic`    | `dependencies`（仅运行期）    | 零外部依赖的纯轻量 ESM 运行时；负责染色条件引擎、`AsyncLocalStorage` 异步上下文透传、按染色维度分桶计数、运行期命中回调与覆盖率导出                                                     |
| `oxc-instrument-plugin`  | `packages/plugin`     | `devDependencies`（仅构建期） | 基于 unplugin 的 Vite / webpack 5 / Rspack 插件：在框架编译之后插桩 `.vue`（script + template）与 JS/TS，并按 sourcemap 将计数点映射回源码；运行期配合 `oxc-instrument-traffic/browser` |

---

## 一、整体架构与工作原理

```text
构建期（oxc-instrument，纯 WASM）               运行期（oxc-instrument-traffic，纯 JS）
───────────────────────────────               ───────────────────────────────────────
TS / JS 源码
   │
   ├─ 1. Oxc AST 解析 + string_wizard 插桩
   │     在语句/函数/分支处插入 cov.s/f/b(...)
   │     生成 FileMeta（行号直接对应 TS 源码）
   │
   ├─ 2. oxc_transformer 转 ESM + 改写导入
   │     合并两段 sourcemap（产物 → 原始源码）
   │
   └─ 3. 输出 dist-cov/*.js ──────────────────► 业务服务启动加载 dist-cov/*.js
        模块头注入：                                 │
        import { register } from                    ├─ 模块初始化调用 register(FileMeta)
          "oxc-instrument-traffic"                  │
                                                    ├─ 请求入口 runWithContext(ctx, fn)
                                                    │    └─ AsyncLocalStorage 透传上下文
                                                    │
                                                    ├─ 执行插桩点 cov.s(i) / f(i) / b(i, j)
                                                    │    ├─ 按染色条件判定当前颜色
                                                    │    ├─ 写入对应颜色的 Uint32Array 桶
                                                    │    └─ 触发 onHit 回调（如已注册）
                                                    │
                                                    └─ getCoverage(color) 导出标准 Istanbul 数据
```

### 两包解耦协议

`oxc-instrument` 与 `oxc-instrument-traffic` 之间不强耦合，只通过极简协议对接：

- `register(meta: FileMeta): FileCounter`
- `FileMeta`：`{ path, hash, statementMap, fnMap, branchMap, blockMap?, part? }`（`part` 用于同一文件拆成多个模块时由运行时合并）
- `FileCounter`：`{ s(id), f(id), b(id, branch) }`

因此你可以直接使用 `oxc-instrument-traffic`，也可以按此协议实现任意自定义运行时。

---

## 二、快速上手

### 1. 构建与测试（Monorepo 开发）

```bash
# 安装依赖
pnpm install

# 全量构建（编译 Rust -> wasm/oxc-instrument.wasm，再依次编译三个包的 TS -> dist/）
pnpm build

# 仅构建 WASM 或仅构建 TS
pnpm build:wasm
pnpm build:ts

# 类型检查与测试
pnpm typecheck
pnpm test
```

> 首次构建 WASM 需要安装 Rust target：`rustup target add wasm32-wasip1`。分发后的 npm 包内置 `wasm/oxc-instrument.wasm`（约 2.2 MB），**消费方无需 Rust 环境，也不受 macOS / Linux / Windows / ARM64 / x64 平台限制**。

### 2. 业务项目接入步骤

1. **安装依赖**
   - 构建期安装 `oxc-instrument`（`devDependencies`）
   - 运行期安装 `oxc-instrument-traffic`（`dependencies`）

2. **创建配置文件 `oxc-instrument.config.ts`**

```ts
import { defineConfig } from 'oxc-instrument'

export default defineConfig({
  tsconfig: './tsconfig.json',
  outDir: 'dist-cov',
  runtime: 'oxc-instrument-traffic',
  instrument: {
    exclude: ['src/**/*.test.ts'],
    // 支持按源码内容动态决定是否插桩
    filter: (_file, source) => !source.includes('@no-instrument'),
  },
})
```

3. **执行编译插桩**

```bash
npx oxc-instrument build
```

4. **在服务入口配置染色条件并绑定请求上下文**

```ts
import http from 'node:http'
import {
  getCoverage,
  matchHeader,
  runWithContext,
  setConditions,
  setUnmatchedPolicy,
} from 'oxc-instrument-traffic'

// 仅采集命中染色条件的请求（未染色流量零统计开销）
setUnmatchedPolicy('ignore')
setConditions([
  matchHeader('x-dye-color'),
  matchHeader('x-env', { canary: 'canary', gray: 'gray' }),
])

http
  .createServer((req, res) => {
    // 暴露覆盖率查询接口
    if (req.url?.startsWith('/__coverage__')) {
      const color = new URL(req.url, 'http://localhost').searchParams.get('color') ?? 'canary'
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(getCoverage(color)))
      return
    }

    // 在请求边界写入上下文，后续整条 async/await 调用链自动透传
    runWithContext({ headers: req.headers }, async () => {
      await handleRequest(req, res)
    })
  })
  .listen(3000)
```

---

## 三、代码插桩详解（`oxc-instrument`）

### 1. 插桩内容与原理

`oxc-instrument` 使用 Oxc 解析 AST，但不破坏原始 AST 结构，而是收集 span 位置并用 `string_wizard`（Rust 版 `magic-string`）做源码级文本插入：

- **语句（`statements`）**：在可执行语句前插入计数（跳过 `import`/`export`/空语句/函数声明/TS 类型声明，行为与 Istanbul 一致）。
- **函数（`functions`）**：在函数体入口插入计数；对箭头表达式 `() => expr` 改写为 `() => (counter, expr)`；自动从变量名、对象属性、类字段/方法名推断函数名。
- **分支（`branches`）**：覆盖 `if / else`（无 `else` 时自动补 `else{...}` 统计未命中次数）、三元表达式 `a ? b : c`、逻辑表达式 `&&` / `||` / `??`、`switch case`。
- **Sourcemap 合并**：先对原始 TS 源码插桩（因此覆盖率行号直接对应 TS 源码），再由 `oxc_transformer` 转成 ESM JS，并将两段 sourcemap 合并为「最终产物 → 原始 TS 源码」。

### 2. 三种插桩计数模式

通过 `InstrumentOptions`（或配置文件中的 `runtime` / `globalRegister`）选择计数模式：

| 模式                          | 配置方式                                                     | 生成代码形式                                                             | 适用场景                                                  |
| ----------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------- |
| **Istanbul 内联模式**（默认） | 不传 `runtime` 和 `globalRegister`                           | `cov_xxx.s[0]++`，写入 `globalThis.__coverage__`                         | 单测覆盖率、无染色需求的传统 Istanbul 工具链              |
| **运行时模块模式**            | `runtime: 'oxc-instrument-traffic'`（可选 `registerImport`） | `import { register as __oxc_cov_register } from "..."`<br>`cov_xxx.s(0)` | **推荐用于 Node.js 流量染色**与自定义运行时模块           |
| **全局回调模式**              | `globalRegister: '__myCov'`                                  | `const cov_xxx = globalThis["__myCov"](meta)`<br>`cov_xxx.s(0)`          | VM 沙箱执行、动态脚本、不想注入 `import` 语句的纯回调场景 |

> 注意：`runtime` 与 `globalRegister` 互斥，同时传入会抛出错误。

#### 全局回调模式示例（不依赖 `oxc-instrument-traffic`）

```ts
import vm from 'node:vm'
import { attachGlobalRegister, instrument } from 'oxc-instrument'

const ctx: Record<string, unknown> = {}
const detach = attachGlobalRegister(
  '__myCov',
  {
    onRegister: (meta) => console.log('文件加载:', meta.path),
    onStatement: (id, meta) => console.log('语句命中:', meta.path, id),
    onFunction: (id, meta) => console.log('函数命中:', meta.fnMap[id]?.name),
    onBranch: (id, branch) => console.log('分支命中:', id, branch),
    onHit: (event) => {
      // 统一命中事件：{ kind: 's' | 'f' | 'b', id, branch?, meta }
    },
  },
  ctx,
)

const { code } = instrument('const f = (x) => x > 0 ? 1 : -1; f(1)', '/demo.js', {
  globalRegister: '__myCov',
})

vm.runInContext(code, vm.createContext(ctx))
detach()
```

也可以使用 `createCallbackRegister(handlers)` 直接构造标准 `register(meta) => FileCounter` 函数并由你自己的运行时模块导出。

### 3. 构建期与插桩期回调函数

#### 单文件 API：`instrument()` 与 `compile()`

```ts
import { compile, instrument } from 'oxc-instrument'

// 1) 仅插桩（不做 TS 转换）
const ins = instrument(source, '/src/a.js', {
  runtime: 'oxc-instrument-traffic',
  beforeInstrument: ({ code, filename }) => {
    // 可在插桩前预处理源码，返回 string 则替换原源码
    return code
  },
  onInstrumented: ({ code, map, meta, coverageVar, filename }) => {
    // 可收集 FileMeta，或返回 { code, map } 修改插桩结果
    console.log(filename, Object.keys(meta.statementMap).length)
  },
})

// 2) 插桩 + TS 转 ESM 编译
const compiled = compile(tsSource, '/src/a.ts', {
  target: 'es2021',
  sourceMap: true,
  instrument: {
    runtime: 'oxc-instrument-traffic',
    statements: true,
    functions: true,
    branches: true,
    onInstrumented: ({ meta }) => {
      // TS 转换前拿到插桩结果与元信息
    },
  },
  beforeCompile: ({ code }) => code,
  onCompiled: ({ code, map, meta }) => {
    // 编译完成后可注入 banner 或收集产物信息
    return { code: `/* instrumented */\n${code}` }
  },
})
```

#### 项目离线构建 API：`build()`

`build()` 支持通过 `oxc-instrument.config.*` 或调用参数传入完整的异步生命周期回调：

```ts
import { build } from 'oxc-instrument'

const result = await build({
  cwd: process.cwd(),
  config: {
    tsconfig: './tsconfig.json',
    outDir: 'dist-cov',
    runtime: 'oxc-instrument-traffic',
    instrument: {
      include: ['src/**/*'],
      exclude: ['src/generated/**'],
      // 动态决定单个文件是否插桩（仍会被编译输出）
      filter: async (file, source) => !source.includes('@no-instrument'),
    },
  },
  hooks: {
    beforeCompile: ({ file, outFile, code, willInstrument }) => {
      // 返回 string 可替换待编译源码
    },
    onInstrumented: ({ file, code, meta, coverageVar }) => {
      // 返回 string 可替换插桩后代码（随后再进入 TS -> JS 转换）
    },
    onCompiled: ({ file, outFile, code, map, instrumented, meta }) => {
      // 返回 string 可替换最终写入磁盘的 JS 代码
    },
    onError: ({ file, message }) => {
      console.error('编译失败:', file, message)
    },
    onBuildEnd: (res) => {
      // res.metaMap 包含所有已插桩文件的 FileMeta，可用于落盘基线元数据
      console.log('已插桩文件数:', res.instrumented.length)
    },
  },
})
```

### 4. 配置项与 CLI 说明

支持自动查找 `oxc-instrument.config.{ts,mts,js,mjs,json}`（在 Node 16~22 未启用原生 TS 剥离的环境里，`.ts` 配置会自动通过内置 Oxc WASM 编译后加载）。

| 配置项                | 类型                        | 默认值                  | 说明                                                                                                                 |
| --------------------- | --------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `tsconfig`            | `string`                    | `'tsconfig.json'`       | 读取 `compilerOptions` 及默认文件列表                                                                                |
| `include` / `exclude` | `string[]`                  | 跟随 tsconfig           | 参与编译的文件范围                                                                                                   |
| `rootDir` / `outDir`  | `string`                    | 公共目录 / `'dist-cov'` | 源码根目录与输出目录                                                                                                 |
| `sourceMap`           | `boolean \| 'inline'`       | 跟随 tsconfig 或 `true` | 是否输出 `.map` 或内联 sourcemap                                                                                     |
| `resolveImports`      | `boolean`                   | `true`                  | 自动把 `paths` 别名、无扩展名、目录 `index` 改写为带扩展名的相对路径，确保产物可直接被 Node ESM 运行                 |
| `copyAssets`          | `boolean`                   | `true`                  | 复制 `.json` 等非脚本资源文件                                                                                        |
| `instrument`          | `InstrumentConfig \| false` | `{}`                    | 插桩范围（`include`/`exclude`/`filter`）与维度开关（`statements`/`functions`/`branches`）；设为 `false` 仅编译不插桩 |
| `runtime`             | `string`                    | `'istanbul'`            | `'istanbul'`、包名（如 `'oxc-instrument-traffic'`）或相对/绝对路径                                                   |
| `registerImport`      | `string`                    | `'register'`            | 自定义 `runtime` 模块导出的注册函数名                                                                                |
| `globalRegister`      | `string`                    | `undefined`             | 全局注册函数名（与 `runtime` 互斥）                                                                                  |
| `hooks`               | `BuildHooks`                | `undefined`             | 构建期生命周期回调                                                                                                   |

CLI 用法：

```bash
oxc-instrument [build] [-c, --config <file>] [--cwd <dir>] [-h, --help]
```

---

## 四、流量染色详解（`oxc-instrument-traffic`）

### 1. 核心机制

1. **异步上下文隔离**：内部使用 Node 原生 `AsyncLocalStorage`（Node >= 16 内置）。只要在请求/消息/任务入口调用 `runWithContext(ctx, fn)`，整条链路中的同步代码、`async/await`、`Promise`、`setTimeout` 等都会自动携带同一份流量上下文，多并发请求之间完全隔离。
2. **颜色判定优先级链**：每次计数点触发时按以下顺序判定颜色：
   1. `colorResolver(context)`（如果通过 `setColorResolver` 设置了自定义解析函数）
   2. 染色条件规则列表（按 `priority` 从大到小、同优先级按添加顺序匹配）
   3. 上下文中的显式 `context.color` 字段（如 `runWithColor('red', fn)`）
   4. 若均未命中：
      - `unmatchedPolicy === 'default'`（默认）：归入 `defaultColor`（默认 `'default'`）
      - `unmatchedPolicy === 'ignore'`：**直接丢弃该次计数**，不创建分桶也不触发 `onHit`
3. **异常安全**：单条染色条件或 `onHit` / `onRegister` 回调抛错会被捕获隔离，**绝不会影响主业务流程执行**。

### 2. 染色条件（Conditions）与内置匹配器

染色条件既可以是普通判定函数 `(ctx) => boolean | string | null | undefined`，也可以是带名称和优先级的规则对象 `ColorRule`：

```ts
import {
  addCondition,
  allOf,
  anyOf,
  matchField,
  matchHeader,
  matchTag,
  setConditions,
} from 'oxc-instrument-traffic'

setConditions([
  // 1. 组合条件（AND）：优先级最高，VIP 且来自灰度环境 -> 染为 'vip-canary'
  {
    ...allOf('vip-canary', matchTag('vip', true), matchHeader('x-env', 'canary')),
    priority: 30,
  },

  // 2. 请求头透传：直接把 x-dye-color 的值作为颜色（请求头名大小写不敏感）
  {
    ...matchHeader('x-dye-color'),
    priority: 20,
  },

  // 3. 请求头映射表 / 正则 / 数组 / 自定义函数
  {
    ...matchHeader('x-env', { gray: 'gray-lane', beta: 'beta-lane' }),
    priority: 10,
  },
  matchHeader('x-tester', /^qa_/, 'qa-color'),
  matchHeader('x-lane', ['lane-a', 'lane-b']),

  // 4. 组合条件（OR）：命中任一即染为 'qa'
  anyOf('qa', matchHeader('x-qa', '1'), matchTag('qa', true)),

  // 5. 匹配任意自定义上下文字段
  matchField(
    (ctx) => ctx.userId,
    (id) => String(id).startsWith('test_'),
    'test-user',
  ),

  // 6. 自定义规则函数：返回非空字符串即命中该颜色
  (ctx) => (ctx.query?.dye ? String(ctx.query.dye) : undefined),
])

// 动态追加一条临时规则，并在不需要时移除
const remove = addCondition({
  name: 'hotfix-experiment',
  priority: 50,
  color: 'exp-1',
  test: (ctx) => ctx.tags?.experiment === 'exp-1',
})
// 取消该规则
remove()
```

如果业务已有外部上下文（例如自有 `AsyncLocalStorage` 或链路追踪 SDK），可以直接设置低层解析器，甚至不必调用 `runWithContext`：

```ts
import { setColorResolver } from 'oxc-instrument-traffic'

setColorResolver(() => myTraceSdk.getCurrentBaggage('dye-color'))
```

### 3. 运行期回调（`onHit` / `onRegister`）

```ts
import { onHit, onRegister } from 'oxc-instrument-traffic'

const offRegister = onRegister((meta) => {
  console.log('已注册插桩文件:', meta.path)
})

const offHit = onHit((event) => {
  // event: { kind: 's' | 'f' | 'b', file, id, branch?, color, count, meta }
  if (event.kind === 'f' && event.count === 1) {
    console.log(`[${event.color}] 首次命中函数:`, event.meta.fnMap[event.id]?.name)
  }
})

// 取消订阅
offRegister()
offHit()
```

> 性能提示：未注册任何 `onHit` 监听器时，计数路径不会创建 `HitEvent` 对象，仅做 `Uint32Array` 自增；如果注册了 `onHit`，建议保持回调轻量（例如异步批量聚合上报，避免在高频语句命中时做同步 I/O）。

### 4. 在 Web 框架中接入上下文

#### Koa 中间件示例

```ts
import { runWithContext } from 'oxc-instrument-traffic'

app.use(async (ctx, next) => {
  await runWithContext(
    {
      headers: ctx.headers,
      query: ctx.query,
      tags: { path: ctx.path, method: ctx.method },
    },
    () => next(),
  )
})
```

#### Express 中间件示例

```ts
import { enterContext } from 'oxc-instrument-traffic'

app.use((req, _res, next) => {
  enterContext({
    headers: req.headers,
    query: req.query as Record<string, string | string[] | undefined>,
    tags: { path: req.path },
  })
  next()
})
```

### 5. 覆盖率查询、重置与多实例隔离

```ts
import {
  createTrafficRuntime,
  getAllCoverage,
  getColors,
  getCoverage,
  getRegisteredFiles,
  resetCoverage,
} from 'oxc-instrument-traffic'

// 查询当前已产生计数的全部颜色
const colors = getColors() // e.g. ['red', 'canary']

// 导出某个颜色的标准 Istanbul CoverageMapData（可直接交给 istanbul-lib-report / nyc 生成 HTML/LCOV 报告）
const redCoverage = getCoverage('red')

// 导出所有颜色的覆盖率映射：{ [color]: CoverageMapData }
const allCoverage = getAllCoverage()

// 获取已加载的所有插桩文件元信息
const files = getRegisteredFiles()

// 清空单个颜色或全部颜色的计数
resetCoverage('red')
resetCoverage()

// 需要隔离多个独立运行时（如测试或微内核插件）时，可创建独立实例：
const isolated = createTrafficRuntime({
  defaultColor: 'base',
  unmatchedPolicy: 'ignore',
  conditions: [matchHeader('x-tenant')],
})
```

---

## 五、前端 / 浏览器端覆盖率（`oxc-instrument-plugin` + `oxc-instrument-traffic/browser`）

### 1. 接入

业务项目需安装 `oxc-instrument-plugin`（`devDependencies`）与 `oxc-instrument-traffic`（`dependencies`）。插件基于 unplugin，按打包工具从不同子路径导入，配置项一致：

```ts
// vite.config.ts
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import coverage from 'oxc-instrument-plugin/vite'

export default defineConfig({
  plugins: [vue(), coverage({ enabled: process.env.COVERAGE === 'true' })],
})
```

```js
// webpack.config.mjs（Vue CLI 5 可在 vue.config.mjs 的 configureWebpack.plugins 中加入同一插件）
import { VueLoaderPlugin } from 'vue-loader'
import coverage from 'oxc-instrument-plugin/webpack'

export default {
  module: { rules: [{ test: /\.vue$/, loader: 'vue-loader' }] },
  plugins: [new VueLoaderPlugin(), coverage({ enabled: process.env.COVERAGE === 'true' })],
}
```

```js
// rspack.config.mjs
import coverage from 'oxc-instrument-plugin/rspack'

export default {
  devtool: 'hidden-source-map', // builtin:swc-loader 仅在开启 devtool 时保留 sourcemap
  plugins: [/* VueLoaderPlugin 等 */ coverage()],
}
```

- Vite：`vite dev` 与 `vite build` 均可使用；`build.sourcemap` 关闭时插件会自动让 plugin-vue 生成中间 sourcemap。
- webpack：未开启 `devtool` 时插件会只为参与插桩的模块打开 `loaderContext.sourceMap`，不影响最终产物。
- Rspack：Rust 侧 loader 不受上述开关影响，需开启 `devtool`（推荐 `'hidden-source-map'`），否则相关模块会被跳过并给出警告。
- SSR 产物（Vite `ssr` / webpack、Rspack `target: 'node'`）不插桩。

完整配置项与 Vue CLI / Rspack 示例见 [`packages/plugin/README.md`](./packages/plugin/README.md)。

### 2. 插桩原理

1. 插件以 `enforce: 'post'` 运行，拿到的是 `@vitejs/plugin-vue` / `vue-loader` 已编译好的 JS（`<script setup>` 宏、TS、template render 函数均已展开），直接复用 `oxc-instrument` 的 `instrument()` 插桩。
2. 通过 sourcemap（Vite 为 `this.getCombinedSourcemap()`，webpack / Rspack 为 loader 的 input sourcemap）把每个计数点的位置映射回 `.vue` 源码：
   - 起点映射不到源文件的计数点视为编译器生成代码并丢弃（render / setup 包装函数、HMR 代码、`export default` 等）；
   - `_cache[n] || (...)` 事件缓存、`const _hoisted_n` 静态提升按代码模式过滤；
   - `build.sourcemap` 关闭时插件会自动让 plugin-vue 生成中间 sourcemap。
3. 映射后的 `FileMeta` 内联回产物，运行时忽略被过滤掉的计数点，导出的数据始终是合法的 Istanbul 格式。
4. webpack / Rspack 中 vue-loader 会把同一个 `.vue` 拆成 `?vue&type=script` 与 `?vue&type=template` 两个模块：插件为其元信息标注 `part`，运行时按 `path` 合并为一份覆盖率（计数点 id 按分片偏移）；vue-loader pitcher 内联导致的重复 loader 只会生效一次。

template 中被统计的逻辑：

| 模板写法                                        | 统计为                                   |
| ----------------------------------------------- | ---------------------------------------- |
| `v-if` / `v-else-if` / `v-else`                 | `cond-expr` 分支，各分支位置对应各自元素 |
| `{{ a ? b : c }}`、`:class="x && 'y'"` 等表达式 | `cond-expr` / `binary-expr` 分支         |
| `v-for`                                         | 函数（每渲染一项计一次）                 |
| `@click="..."` 等事件                           | 函数（每触发一次计一次）                 |

### 3. 浏览器端染色

浏览器没有 `AsyncLocalStorage`，颜色按**页面会话**判定。默认规则（`src/traffic.browser.config.ts`）依次读取 URL 参数 → Cookie → localStorage 中的 `x-dye-color`。Cookie 会随请求带到服务端，前后端可以共用同一颜色：

```ts
import {
  configure,
  matchCookie,
  refreshContext,
  setColor,
  setConditions,
} from 'oxc-instrument-traffic/browser'

setConditions([matchCookie('x-env', { canary: 'canary', gray: 'gray' })])
configure({ rules: [{ cookie: 'x-dye-color' }], unmatched: 'ignore' })

document.cookie = 'x-dye-color=red; path=/'
refreshContext() // 页面上下文默认缓存 1s（contextTtl），写入 cookie 后可立即刷新
setColor('red') // 强制指定颜色（优先级最高），传 undefined 恢复按规则判定
```

### 4. 获取覆盖率

覆盖率按颜色实时挂在 `window.__traffic_coverage__[color]`（标准 Istanbul CoverageMapData），例如 Playwright：

```ts
const coverage = await page.evaluate(() => window.__traffic_coverage__['red'])
```

也可以在页面内调用 `getCoverage(color)` / `getAllCoverage()` / `resetCoverage()`。

---

## 六、常见问题与注意事项

1. **为什么使用 `wasm32-wasip1`（单线程）而不是 `wasm32-wasip1-threads`？**
   - 插桩与单文件编译本身是纯同步内存计算，不需要在 WASM 内部开线程。
   - 单线程 `wasm32-wasip1` 不依赖 `SharedArrayBuffer`、`worker_threads` 和 Node 实验性 `node:wasi`，配合 `@napi-rs/wasm-runtime` 内置纯 JS WASI 可直接兼容 **Node >= 16**，且进程退出干净无残留工作线程。
2. **为什么默认 `target` 是 `es2021`？**
   - 当项目 `tsconfig.json` 未显式指定 `target` 时，默认按 `es2021` 输出 ESM，保证产物在 Node 16 及以上版本可直接运行；如果 `tsconfig.json` 指定了更高或更低的 `target`，会遵循 `tsconfig.json`。
3. **只支持 ESM 吗？**
   - 是的，编译输出为标准 ESM（`.js` / `.mjs`）。遇到 `.cts` / `.cjs` 文件会跳过并输出告警。
4. **为什么模块顶层代码会记到 `default`（或在 `ignore` 模式下不计入）？**
   - 模块首次 `import` 时还没有进入任何请求上下文，顶层初始化语句无法命中请求级染色条件；后续进入业务请求后，函数、分支与语句的执行都会按请求上下文中的染色条件精确分桶。

---

## 七、Vite 插件

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { oxcInstrumentVite } from '@oxc/instrument/vite'

export default defineConfig({
  plugins: [oxcInstrumentVite()],
  build: { sourcemap: true }, // Vue SFC 回映依赖中间 sourcemap；`vite dev` 默认已开启
})
```

- JS / TS / JSX / TSX 在 Vite 编译前插桩，覆盖率坐标对应源码。
- `.vue` 在 `@vitejs/plugin-vue` 编译后插桩，并把计数点映射回 `.vue`。`vite build` 默认不生成 sourcemap，此时会跳过 Vue 模块并给出警告。
- 默认写入 `globalThis.__coverage__`。也可传 `runtime` 或 `globalRegister`。
- `enabled: false` 可关闭；SSR 产物默认不插桩。

## 八、发布

平台子包按构建环境拆分：**darwin 在 macOS 宿主机本地构建，Linux（glibc）在 docker-compose 容器内构建**，最后统一发布主包（暂不发布 win32）。

### 1. 准备

```bash
cp .env.example .env             # 填写 NPM_TOKEN，按需填写 NPM_REGISTRY / NPM_TAG
rustup target add x86_64-apple-darwin   # Apple Silicon 上交叉编译 darwin-x64
```

Docker Desktop 建议分配 **6GB+ 内存**；内存较小时在 `.env` 中设置 `CARGO_BUILD_JOBS=1`，避免 LTO 链接阶段 OOM。

### 2. 发布流程

```bash
pnpm release:version 0.2.0       # 统一更新 Cargo.toml、主包与所有平台子包版本号

pnpm build:darwin                # 本地编译 darwin-arm64 + darwin-x64
pnpm build:linux                 # 容器内编译 linux-x64-gnu + linux-arm64-gnu（glibc 2.17 交叉工具链）

pnpm release:darwin              # 本地发布 2 个 darwin 子包（使用本机 npm 登录态）
pnpm release:linux               # 容器内发布 2 个 Linux 子包（使用 .env 中的 NPM_TOKEN）
docker compose run --rm publish-main   # 校验子包均已发布后发布主包
```

- 先预演：在命令后追加 `--dry-run`，如 `pnpm release:darwin --dry-run`、`docker compose run --rm publish-linux --dry-run`。
- 主包 `optionalDependencies` 只包含 `RELEASE_PLATFORMS` 中的平台；发布前会用 `npm view` 校验这些子包的当前版本已存在，未发布则中止（`--skip-check` 可跳过）。
- 主包也可在本地发布：`pnpm release:main --platforms darwin-arm64,darwin-x64,linux-x64-gnu,linux-arm64-gnu`。
- 发布顺序必须是 **子包 → 主包**；npm 同一版本号不可重复发布，失败后需从未成功的步骤继续。
