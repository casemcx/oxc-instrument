# `oxc-instrument-traffic` 架构设计文档（运行期染色与覆盖率采集）

`oxc-instrument-traffic` 是面向 Node.js / Bun 的轻量**运行期流量染色与覆盖率采集引擎**（纯 ESM、零外部依赖）。

它的职责边界非常纯粹：**只提供纯函数与运行时实例**，不 Hook HTTP Server、不拦截业务请求、也不内置 Web 端点；请求入口上下文绑定、配置读取与覆盖率数据导出均由业务侧自行控制。

插桩与构建期编译由配套包 [`oxc-instrument`](../instrument/ARCHITECTURE.md) 承担，两者仅通过 `register(meta) => FileCounter` 协议对接。

---

## 0. 先看懂三个核心问题

### ① 为什么一定要用 `AsyncLocalStorage`？

Node.js / Bun 是单线程并发的，同一时刻多个请求会交替执行：

```
请求 A (red)  ──► 进入接口 ──► await 查数据库（让出 CPU） ───────────► 恢复执行后续代码
请求 B (blue) ───────────────────────────► 进入接口并执行业务逻辑 ──► 结束
```

- 如果用普通全局变量 `let currentColor` 存颜色：请求 B 会把 `'red'` 覆盖成 `'blue'`，等请求 A 恢复执行时就**串色**了；
- 如果靠函数参数一层层传 `color`：所有业务函数都要改签名，而且插桩代码根本拿不到函数参数。

`AsyncLocalStorage` 相当于**绑定在每条异步调用链上的「隐形储物柜」**：
在请求入口包一层 `runWithContext(ctx, () => next())`，之后不管经过多少层函数、`await`、`Promise` 或 `setTimeout`，链路里任意位置调 `als.getStore()` 拿到的永远是**当前请求自己的 `ctx`**，多并发交错绝不串色。

### ② 怎么和插桩代码结合的？

结合点只有两个：**启动时 `register(meta)` 对接一次 + 运行时高频触发 `cov.s / f / b`**。

1. 构建期 `oxc-instrument` 会在每个插桩文件顶部注入：
   ```js
   import { register as __oxc_cov_register } from 'oxc-instrument-traffic'
   const cov_a1b2c3 = __oxc_cov_register(meta)
   ```
   并在语句/函数/分支处插入 `cov_a1b2c3.s(id)`、`cov_a1b2c3.f(id)`、`cov_a1b2c3.b(id, branch)`。
2. 模块加载时，`register(meta)` 被调用：`oxc-instrument-traffic` 记下该文件的行号元信息，并返回一个 `{ s, f, b }` 计数器对象赋给 `cov_a1b2c3`。
3. 业务代码每执行一行，就会直接调进本包的 `s(id)` / `f(id)` / `b(id, branch)`。

### ③ 运行时怎么区别染色并分桶记账的？

假设业务代码 `calc(x)` 在 `x > 0` 时走语句 1，否则走语句 2，且配置了规则 `{ header: 'x-dye-color' }`：

1. **请求入口染色绑定（业务中间件）**：
   - 请求 A 带 `x-dye-color: red` 进入中间件 → `runWithContext({ headers: { 'x-dye-color': 'red' }, ... }, () => next())`；
   - 请求 B 带 `x-dye-color: blue` 同时进入中间件 → `runWithContext({ headers: { 'x-dye-color': 'blue' }, ... }, () => next())`。
2. **命中计数点时实时算色**：
   - 请求 A 跑到 `cov_a1b2c3.s(1)` → `s(1)` 调用 `als.getStore()` 拿到请求 A 的上下文 → 匹配规则得到 **`'red'`**；
   - 请求 B 跑到 `cov_a1b2c3.s(2)` → `s(2)` 调用 `als.getStore()` 拿到请求 B 的上下文 → 匹配规则得到 **`'blue'`**；
   - 无染色头部的普通请求 → 若 `unmatched: 'ignore'` 则直接 `return` 丢弃，否则归入 `'default'`。
3. **按颜色写入独立分桶**：
   ```js
   store = {
     red:  { "calc.ts": { s: { 0: 1, 1: 1, 2: 0 }, b: { 0: [1, 0] }, ... } },
     blue: { "calc.ts": { s: { 0: 1, 1: 0, 2: 1 }, b: { 0: [0, 1] }, ... } },
   }
   ```
   调用 `getCoverage('red')` 与 `getCoverage('blue')` 即可分别得到两条流量各自覆盖的代码，互不干扰。

---

## 1. 模块分层与目录结构

```
packages/traffic/src/
├── index.ts              # 纯导出入口（不含任何组装逻辑）
├── types.ts              # 覆盖率数据、流量上下文、条件规则与运行时配置类型定义
├── runtime/
│   ├── index.ts          # class TrafficRuntime：持有下列组件、AsyncLocalStorage 上下文、计数器 register
│   ├── default.ts        # 默认单例 defaultRuntime 及其解构出的便捷方法
│   ├── store.ts          # class CoverageStore：按色分桶覆盖率存储（唯一数据源）+ globalThis 全局挂载
│   ├── color.ts          # class ColorEngine：resolver → rules → ctx.color → unmatchedPolicy
│   └── listeners.ts      # class Listeners：异常隔离的监听器集合（onHit / onRegister）
└── condition/
    ├── index.ts          # 统一导出
    ├── rules.ts          # 规则归一化、优先级排序、求值
    ├── matchers.ts       # 内置匹配器 matchHeader / matchQuery / matchPath / matchTag / matchField / allOf / anyOf
    └── declarative.ts    # 声明式 JSON 规则编译
```

`TrafficRuntime` 的公开方法均为绑定实例的箭头函数属性，可解构后脱离实例调用：插桩产物 `import { register } from 'oxc-instrument-traffic'`、业务侧 `import { runWithContext }` 都依赖这一点；内部组件（`CoverageStore` / `ColorEngine` / `Listeners`）只通过 `this.xxx` 调用，使用普通原型方法。

---

## 2. 运行期全景数据流（上下文 → 染色 → 采集 → 导出）

```mermaid
flowchart TB
    subgraph Init["① 启动与模块注册"]
        CONF["业务启动调用 configure() / setConditions() / setColorResolver()<br/>装载声明式规则、编程式条件与 unmatchedPolicy"]
        REG["插桩模块加载执行 register(FileMeta)"]
        FILES["store.register(meta)：登记 files.set(path, meta)<br/>热重载 hash 变更时在已有颜色分桶中重建 0 计数"]
        CB_REG["触发 onRegister(meta) 监听器"]

        CONF --> RULES["已排序规则集 rules<br/>(priority 降序 + 注册 id 升序)"]
        REG --> FILES --> CB_REG
        FILES -.返回 FileCounter { s, f, b }.-> HIT_PT
    end

    subgraph Flow["② 请求上下文与染色判定"]
        ENTRY["业务中间件 / 任务入口<br/>runWithContext(ctx, fn) / enterContext(ctx) / runWithColor(color, fn)"]
        ALS["AsyncLocalStorage<TrafficContext><br/>跨 async/await / Promise / Timer 并发隔离透传"]
        HIT_PT["业务执行触发计数点<br/>cov.s(id) / cov.f(id) / cov.b(id, branch)"]
        RESOLVE["resolveColor()<br/>1. customResolver → 2. rules → 3. ctx.color → 4. unmatchedPolicy"]

        ENTRY --> ALS
        HIT_PT --> RESOLVE
        ALS -.als.getStore().-> RESOLVE
        RULES -.evaluateRules().-> RESOLVE
    end

    subgraph Collect["③ 按色分桶采集与事件通知"]
        DECIDE{"color !== undefined ?"}
        DROP["丢弃本次计数<br/>（不建桶、不触发 onHit）"]
        LAZY["store.coverageOf(color, meta)<br/>惰性创建 buckets[color] 并为所有已注册文件补齐 0 计数"]
        INC["计数器自增<br/>cov.s[id]++ / cov.f[id]++ / cov.b[id][branch]++"]
        GLOBAL["实时同步到 globalThis[globalVar]<br/>(默认 __traffic_coverage__)"]
        CB_HIT["存在监听器时派发 onHit(HitEvent)"]

        RESOLVE --> DECIDE
        DECIDE -->|否（unmatched=ignore）| DROP
        DECIDE -->|是| LAZY --> INC --> GLOBAL
        INC --> CB_HIT
    end

    subgraph Read["④ 消费与重置（业务侧调用）"]
        GET1["getCoverage(color) → 单色 Istanbul CoverageMapData"]
        GET2["getAllCoverage() → Record<color, CoverageMapData>"]
        GET3["getColors() / getRegisteredFiles()"]
        RESET["resetCoverage(color?) → 原地清空分桶（保持 store 引用不变）"]

        GLOBAL --> GET1
        GLOBAL --> GET2
        GLOBAL --> GET3
        GLOBAL --> RESET
    end
```

---

## 3. 核心机制解析

### 3.1 异步上下文隔离（`AsyncLocalStorage`）

每个运行时实例内部持有独立的 `AsyncLocalStorage<TContext>`，用于在高并发异步链路中无侵入透传流量上下文：

```ts
export type TrafficContext = {
  color?: string // 显式颜色兜底
  headers?: Record<string, string | string[] | undefined> // HTTP/RPC 请求头
  query?: Record<string, string | string[] | undefined> // URL 查询参数
  path?: string // 请求路径
  tags?: Record<string, unknown> // 业务自定义染色标签
  [key: string]: unknown // 任意扩展字段
}
```

三种绑定方式：

- **`runWithContext(context, fn)`**：在 `als.run(context, fn)` 内执行，自动透传到所有子 Promise / `async/await` / 定时器，退出后自动恢复（推荐，适合 Hono / Express / Koa / RPC 中间件）。
- **`enterContext(context)`**：调用 `als.enterWith(context)` 绑定当前异步执行流（适合无法包裹 `next()` 回调的场景）。
- **`runWithColor(color, fn)`**：继承当前上下文中的 `headers`/`tags` 等字段，仅覆写 `color`。

### 3.2 染色判定引擎与四级优先级链（`condition/` + `runtime/color.ts`）

每次计数点触发时，`resolveColor(context?)` 实时计算归属颜色，严格按以下顺序求值：

1. **自定义低层解析器（`colorResolver`）**
   - 通过 `setColorResolver(fn)` 注册，优先级最高；可直接读取外部链路追踪 SDK / 自有 `AsyncLocalStorage` 中的 baggage，无需调用 `runWithContext`。
   - 返回非空字符串即命中；抛错时被捕获忽略，继续走下一级。
2. **染色条件规则集（`rules`）**
   - 统一收敛编程式 `conditions` 与声明式 `rules`，每条规则归一化为 `NormalizedRule` 并分配自增 `id`；
   - 按 `priority` **降序**、同优先级按 `id` **升序**（先注册优先）依次执行 `rule.test(ctx)`：
     - 返回非空字符串 → 直接采用该字符串作为颜色；
     - 返回 `true` → 读取规则的 `color` 字段（支持静态字符串或 `(ctx) => string` 函数）；
     - 抛出异常 → 单条隔离跳过，不影响后续规则与业务执行。
3. **上下文显式颜色（`context.color`）**
   - 当自定义解析器与条件规则均未命中时，检查 `context.color` 是否为非空字符串（例如 `runWithColor('red', fn)`）。
4. **未命中兜底策略（`unmatchedPolicy`）**
   - `'default'`（默认）：归入 `defaultColor`（默认 `'default'`）；
   - `'ignore'`：返回 `undefined`，**直接丢弃该次计数**，不创建分桶也不触发 `onHit`。

#### 内置匹配器与声明式规则编译

| 能力     | 编程式 API                                | 声明式 JSON (`DeclarativeRule`)                   | 说明                                   |
| -------- | ----------------------------------------- | ------------------------------------------------- | -------------------------------------- |
| 请求头   | `matchHeader(name, matcher?, color?)`     | `{ header, match?, map?, color?, priority? }`     | Header 名**大小写不敏感**，数组取首值  |
| 查询参数 | `matchQuery(name, matcher?, color?)`      | `{ query, match?, map?, color?, priority? }`      | 精确区分参数名大小写                   |
| 路径匹配 | `matchPath(prefixOrRegExp, color?)`       | `{ path, color?, priority? }`                     | 支持前缀字符串或 `/pattern/flags` 正则 |
| 标签匹配 | `matchTag(key, expected?, color?)`        | `{ tag, match?, color?, priority? }`              | 匹配 `context.tags[key]`               |
| 任意字段 | `matchField(selector, expected, color)`   | —                                                 | 适合自定义 `TContext` 结构             |
| 组合逻辑 | `allOf(color, ...)` / `anyOf(color, ...)` | `{ all: [...], color }` / `{ any: [...], color }` | 支持任意层级递归嵌套                   |

其中 `HeaderMatcher` 统一支持 5 种形态：

- 省略：直接透传字段值作为颜色；
- `string`：精确匹配；
- `RegExp`（声明式支持 `"/pattern/flags"`）：正则匹配；
- `readonly string[]`：白名单匹配；
- `Record<string, string>`：值 → 目标颜色映射表；
- `(value: string) => boolean | string | null | undefined`：自定义函数（仅编程式）。

### 3.3 采集与按色分桶存储模型（`runtime/store.ts`）

`buckets[color][path]` 是覆盖率的唯一数据源，`files` 只保存元信息：

```
files: Map<filePath, FileMeta>                # 已注册文件的静态元信息（statementMap / fnMap / branchMap / blockMap / hash）

buckets: Record<color, CoverageMapData>   ◄═══ 实时挂载在 globalThis[globalVar]（默认 __traffic_coverage__）
  ├── ["red"]["/app/src/home.ts"]    = { ...meta, s: {...}, f: {...}, b: {...} }
  └── ["canary"]["/app/src/home.ts"] = { ...meta, s: {...}, f: {...}, b: {...} }
```

关键数据流细节：

- **注册与热重载（`register(meta)`）**：
  - 首次注册或源码 `meta.hash` 变化时更新 `files`，并在所有**已存在**颜色分桶下重建该文件的 0 计数对象；
  - 若 `hash` 未变化则保留现有计数。
- **惰性分桶（`coverageOf`）**：
  - 仅在某个 `color` 首次发生命中时才在 `store` 中创建分桶，同时为所有已注册文件补齐 0 计数条目，确保任意颜色导出的覆盖率覆盖全部已加载文件。
- **低开销热路径**：
  - 计数点 `s(id)` / `f(id)` / `b(id, branch)` 共用同一个 `hit()`，直接对 `buckets[color][path]` 内存引用自增；
  - 仅在存在 `onHit` 监听器时才构造并派发 `HitEvent`，无订阅者时零事件对象分配。
- **只读快照与原地重置**：
  - `getCoverage(color)` 若该颜色尚无任何命中，返回一份临时生成的全 0 快照，**不会污染存储**；
  - `resetCoverage(color?)` 在清空全部颜色时原地 `delete buckets[k]`，保持 `store` 对象引用不变，确保外部通过 `globalThis[globalVar]` 持有的引用始终有效。
- **全局挂载管理（`setGlobalVar`）**：
  - `defaultRuntime` 默认挂载到 `globalThis.__traffic_coverage__`；
  - 通过 `createTrafficRuntime()` 创建的独立实例默认不挂载（传 `globalVar` 开启）；
  - 若目标全局变量已存在普通对象会直接复用（兼容多入口/热重载）；切换或关闭时仅清理指向当前存储的旧键。

---

## 4. 业务侧典型接入闭环（以 `packages/test` 为例）

因为本包不介入 HTTP 请求，业务侧只需在自己的框架里做三件事即可闭环：

1. **启动初始化染色规则**：读取配置调用 `configure(config)`；若配置了 `unmatched: 'ignore'`，可在 `configure` 后调用一次 `resetCoverage()` 清理模块加载阶段顶层代码写入 `default` 桶的计数。
2. **入口中间件绑定上下文**：在最外层中间件提取 `headers` / `query` / `path`，通过 `runWithContext(ctx, () => next())` 包裹下游执行（可跳过覆盖率查询路由本身，防止自污染）。
3. **按需消费与转化覆盖率**：调用 `getCoverage(color)` / `getAllCoverage()` / `resetCoverage(color?)`，按业务需求直接返回 Istanbul JSON，或结合 `FileMeta.blockMap` 二次转化为行覆盖率、文件摘要与 goc `coverprofile`。

---

## 5. 核心 API 速查

| 分类           | API                                                                                                                   | 说明                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 实例管理       | `defaultRuntime` / `createTrafficRuntime(options)`                                                                    | 全局默认实例 / 创建独立隔离实例                    |
| 插桩协议       | `register(meta)`                                                                                                      | 插桩文件加载时注册元信息并返回 `FileCounter`       |
| 上下文隔离     | `runWithContext` / `enterContext` / `runWithColor` / `getContext`                                                     | 基于 `AsyncLocalStorage` 绑定与读取流量上下文      |
| 规则配置       | `configure` / `addCondition` / `setConditions` / `clearConditions` / `setColorResolver` / `setUnmatchedPolicy`        | 管理声明式与编程式染色规则及未命中策略             |
| 匹配器         | `matchHeader` / `matchQuery` / `matchPath` / `matchTag` / `matchField` / `allOf` / `anyOf` / `compileDeclarativeRule` | 构建与组合染色条件                                 |
| 运行期事件     | `onHit` / `onRegister`                                                                                                | 订阅单次计数命中与文件注册事件（返回取消订阅函数） |
| 数据读取与重置 | `getColors` / `getCoverage` / `getAllCoverage` / `getRegisteredFiles` / `resetCoverage`                               | 查询按色分桶覆盖率与清空计数                       |
| 全局挂载       | `setGlobalVar` / `getGlobalVar`                                                                                       | 动态设置或关闭 `globalThis[globalVar]` 实时挂载    |
