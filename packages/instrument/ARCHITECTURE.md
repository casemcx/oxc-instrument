# `oxc-instrument` 架构设计文档（构建期编译与插桩）

`oxc-instrument` 负责**构建期**的代码插桩与编译转化，将 TypeScript / TSX / JavaScript / JSX 源码离线转化为可直接运行的 ESM JS 产物，并同步产出覆盖率元信息 `FileMeta`（含标准 Istanbul 位置映射与 goc 风格 `blockMap`）与精准 Sourcemap。

运行期流量染色与分桶采集由配套包 [`oxc-instrument-traffic`](../traffic/ARCHITECTURE.md) 承担，两者仅通过极简协议 `register(meta) => FileCounter` 解耦对接。

---

## 0. 先看一个直观例子：插桩到底改了什么？

假设业务中有一段普通代码 `calc.ts`：

```ts
export function calc(x: number) {
  if (x > 0) return x * 2
  return 0
}
```

经过 `oxc-instrument`（配置 `runtime: 'oxc-instrument-traffic'`）构建后，产物会被改写为：

```js
// 1. 顶部自动注入：把本文件的行列号元信息注册到运行时，换回一个轻量计数器
import { register as __oxc_cov_register } from 'oxc-instrument-traffic'
const cov_a1b2c3 = __oxc_cov_register(JSON.parse('{"path":".../calc.ts","statementMap":...}'))

// 2. 在函数入口、语句前、分支处插入计数调用
export function calc(x) {
  cov_a1b2c3.f(0) // 函数 0 被调用
  cov_a1b2c3.s(0) // 语句 0 执行
  if (x > 0) {
    cov_a1b2c3.b(0, 0) // 分支 0 走了 true
    cov_a1b2c3.s(1) // 语句 1 执行
    return x * 2
  } else {
    cov_a1b2c3.b(0, 1) // 分支 0 走了 false
  }
  cov_a1b2c3.s(2) // 语句 2 执行
  return 0
}
```

关键点在于：**插桩产物完全不知道什么是 HTTP、颜色或 `AsyncLocalStorage`**。它只负责两件事：

1. **模块加载时**：执行 `__oxc_cov_register(meta)`，把「这个文件有哪些语句/函数/分支/基本块、分别在原 TS 文件的第几行」告诉运行时；
2. **代码执行时**：每跑到一个点就喊一声 `cov.s(id)` / `cov.f(id)` / `cov.b(id, branch)`，剩下的「当前属于哪个请求、染成什么颜色、记到哪个桶里」全交给运行期处理。

---

## 1. 模块分层与目录结构

```
packages/instrument/
├── src/                      # Rust 核心引擎（编译为单线程 wasm32-wasip1）
│   ├── lib.rs                # napi-rs 导出桥接（instrument / compile 参数映射与错误包装）
│   ├── instrument.rs         # AST 只读遍历、MagicString 源码插桩、FileMeta 与 blockMap 构建
│   └── compile.rs            # 单文件编译管线：插桩 → Parse → Semantic → Transform → ImportRewriter → Codegen → Sourcemap 合成
├── lib/                      # Node.js / Bun 宿主封装层（纯 ESM）
│   ├── binding.ts            # 懒加载 wasm/oxc-instrument.wasm、跨界调用优化、JS 钩子与全局回调辅助
│   ├── build.ts              # 项目级并发构建：tsconfig 解析、文件筛选、importMap 改写、资源复制、hooks
│   ├── config.ts             # 配置加载（oxc-instrument.config.*）与 defineConfig
│   ├── glob.ts               # 轻量 glob 匹配
│   ├── cli.ts                # CLI 命令入口
│   ├── types.ts              # 协议与 API TypeScript 类型定义
│   └── index.ts              # 包主入口导出
└── wasm/
    └── oxc-instrument.wasm   # 预编译纯 WASM 产物（无平台原生 .node 依赖）
```

---

## 2. 全景数据流（转化 + 插桩）

```mermaid
flowchart TB
    subgraph Project["① 项目级调度：lib/build.ts"]
        CFG["加载 oxc-instrument.config + tsconfig.json<br/>解析 target / jsx / decorators / paths / sourceMap"]
        SCAN["扫描与分类文件<br/>ESM 脚本 vs 静态资源（跳过 .d.ts / .cjs / .cts）"]
        FILTER["插桩范围判定<br/>自动排除 runtime 文件自身 + include / exclude / 异步 filter()"]
        IMAP["resolveImportMap()<br/>解析 tsconfig paths / 无扩展名 / 目录 index → 目标相对路径"]
        HOOK1["beforeCompile 钩子"]

        CFG --> SCAN --> FILTER --> IMAP --> HOOK1
    end

    subgraph Bridge["② JS ↔ WASM 跨界层：lib/binding.ts"]
        LOAD["loadBinding()<br/>单例加载 wasm32-wasip1 + @napi-rs/wasm-runtime<br/>单线程同步执行（asyncWorkPoolSize: 0）"]
        SPLIT{"是否注册了<br/>onInstrumented 回调？"}
        FAST["单次 WASM 调用<br/>compile(source, opts + instrument)"]
        TWO["两段调用<br/>instrument() → onInstrumented() → compile(instrument: undefined)"]

        HOOK1 --> LOAD --> SPLIT
        SPLIT -->|否（快路径）| FAST
        SPLIT -->|是| TWO
    end

    subgraph Core["③ Rust 核心管线：src/instrument.rs + src/compile.rs"]
        INS["instrument()<br/>oxc_parser → Instrumenter(Visit) → MagicString 插入计数点<br/>输出：插桩源码 + FileMeta + ins_map"]
        PARSE["oxc_parser::Parser<br/>以 ESM 模式解析（插桩后的）源码"]
        SEM["oxc_semantic::SemanticBuilder<br/>构建作用域与符号表 Scoping"]
        TRANS["oxc_transformer::Transformer<br/>TS 类型擦除 / JSX 转换 / 装饰器 / ES target 降级"]
        REWRITE["ImportRewriter (VisitMut)<br/>按 import_map 改写静态/动态 import 与 export from"]
        GEN["oxc_codegen::Codegen<br/>生成最终 ESM JS + trans_map"]
        SMAP["trans_map.compose(ins_map)<br/>复合两段 Sourcemap（产物 → 原始源码）"]

        FAST --> INS
        TWO --> INS
        INS --> PARSE --> SEM --> TRANS --> REWRITE --> GEN --> SMAP
    end

    subgraph Emit["④ 产物输出：lib/build.ts"]
        HOOK2["onCompiled 钩子"]
        WRITE["写入 dist/*.js + 外置/内联 Sourcemap<br/>复制静态资源 + 汇总 metaMap"]
        END["触发 onBuildEnd(result)"]

        SMAP --> HOOK2 --> WRITE --> END
    end
```

---

## 3. 核心设计解析

### 3.1 为什么「先插桩，后转化」？

单文件编译管线（`src/compile.rs`）故意先在**原始 TS/TSX 源码**上插桩，再把插桩后的代码交给 `oxc_transformer` 转为 JS，核心原因有两点：

1. **覆盖率位置天然对齐原始 TS 源码**：插桩阶段采集的 `statementMap`、`fnMap`、`branchMap`、`blockMap` 行列号（1-based `line`、0-based UTF-16 `column`）直接对应原始 `.ts`/`.tsx` 文件，运行期无需二次做 Sourcemap 反查。
2. **调试与堆栈依然精确**：`Codegen` 生成的 `trans_map`（最终产物 → 插桩代码）会与 `MagicString` 生成的 `ins_map`（插桩代码 → 原始源码）执行 `trans_map.compose(ins_map)` 复合，最终 Sourcemap 直接从产物 JS 映射回原始 TS 源码。

### 3.2 源码级插桩机制（`src/instrument.rs`）

插桩不重建 AST，而是通过 **`oxc_ast_visit::Visit` 只读遍历 + `string_wizard::MagicString` 局部文本注入** 完成：

- **确定性标识**：
  - 覆盖率变量名：`cov_<fnv1a(filename) & 0xffffffff>`，避免与业务标识符冲突；
  - 源码内容哈希：`fnv1a(source)` 64 位十六进制串，供运行期检测文件热重载。
- **字节偏移 → UTF-16 行列号**：预先构建 `line_starts` 行首偏移表，通过二分查找将字节 `Span` 换算为 Istanbul 标准的 1-based 行号与 0-based UTF-16 列号。
- **三类基础计数点**：
  - **语句（`s`）**：在可执行语句前注入计数，自动跳过纯 TS 类型声明、空语句等非运行时节点；
  - **函数（`f`）**：覆盖普通函数、箭头函数、类方法、静态块，并从变量声明/属性名/方法名推断函数名称与声明区间 `decl`；
  - **分支（`b`）**：覆盖 `if/else`（含缺省 `else`）、三元表达式 `a ? b : c`、逻辑短路 `&&` / `||` / `??`、`switch/case`。
- **goc 风格基本块（`blockMap`）**：
  - 在遍历语句块时同步产出 `blockMap`，每条记录包含 `{ loc, stmts, counter }`；
  - **复用底层计数器**：`counter` 为 `{ kind: 's' | 'f' | 'b', id, branch? }`，不新增任何运行期插桩开销，完全兼容既有运行时协议；
  - **嵌套镂空（`emit_carved_block`）**：遇到语句块内部嵌套的函数体或类体时，将内部区间镂空并拆分为互不重叠的子块，避免外层语句执行导致内部未执行回调被误算为已覆盖。
- **头部注入安全位置**：初始化语句插入在 hashbang（`#!/usr/bin/env ...`）与指令（如 `"use strict"`）之后，保证语义合法。

### 3.3 三种计数代码生成模式

插桩器根据 `InstrumentOptions` 在文件头和计数点生成不同形态的代码：

| 模式                  | 配置方式                                                        | 文件头初始化代码                                                                                                  | 计数点代码                                                  | 典型用途                            |
| --------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------- |
| **运行时模块模式**    | `runtime: 'oxc-instrument-traffic'`（可选 `registerImport`）    | `import { register as __oxc_cov_register } from "...";`<br>`const cov_xxx = __oxc_cov_register(JSON.parse(...));` | `cov_xxx.s(0)`<br>`cov_xxx.f(0)`<br>`cov_xxx.b(0, 1)`       | 流量染色、自定义运行期采集（推荐）  |
| **全局回调模式**      | `globalRegister: '__my_reg__'`（可配合 `attachGlobalRegister`） | `const cov_xxx = globalThis["__my_reg__"](JSON.parse(...));`                                                      | `cov_xxx.s(0)`<br>`cov_xxx.f(0)`<br>`cov_xxx.b(0, 1)`       | VM 沙箱、无 import 注入的纯回调采集 |
| **Istanbul 内联模式** | 默认（不传 `runtime` / `globalRegister`）                       | 初始化并复用 `globalThis.__coverage__[path]`（按 `hash` 失效）                                                    | `cov_xxx.s[0]++`<br>`cov_xxx.f[0]++`<br>`cov_xxx.b[0][1]++` | 直接兼容标准 Istanbul / NYC 生态    |

> 注：所有模式均使用 `JSON.parse("...")` 装载大型元信息对象，减少 JS 引擎解析巨型对象字面量的启动开销。

### 3.4 WASM 跨界与项目级路径改写

- **单线程纯 WASM（`lib/binding.ts`）**：
  - 通过 `@napi-rs/wasm-runtime` 同步实例化 `wasm/oxc-instrument.wasm`（初始 1200 页 / 约 75 MiB，最大 65536 页 / 4 GiB）；
  - `asyncWorkPoolSize: 0`，避免后台线程池阻塞进程退出；
  - 进程级单例缓存 `binding`，多文件并发编译复用同一实例。
- **Import 路径改写（`lib/build.ts` + `src/compile.rs`）**：
  - `lib/build.ts` 使用 TypeScript 模块解析器解析 `tsconfig.paths` 别名、省略扩展名的相对导入及目录 `index` 导入，生成 `importMap`；
  - Rust 侧 `ImportRewriter` 在 AST 转换完成后统一改写 `import ... from`、`export * from`、`export { ... } from` 以及静态字面量 `import("...")`，使 `dist` 产物可直接被 Node.js / Bun 原生 ESM 执行。
- **循环依赖保护**：若 `runtime` 指向本地文件，构建器自动将其排除在插桩范围外，防止运行时初始化自身产生无限递归。

---

## 4. 产出的数据契约

插桩产物在模块加载时向运行时传递 `FileMeta`，并期望返回一个 `FileCounter`：

```ts
export type FileMeta = {
  path: string
  hash: string
  statementMap: Record<string, Range>
  fnMap: Record<string, FunctionMapping>
  branchMap: Record<string, BranchMapping>
  blockMap?: Record<string, BlockMapping> // { loc, stmts, counter: { kind, id, branch? } }
}

export type FileCounter = {
  s: (id: number) => void
  f: (id: number) => void
  b: (id: number, branch: number) => void
}
```

---

## 5. 关键入口速查

| 入口                                              | 文件             | 职责                                                        |
| ------------------------------------------------- | ---------------- | ----------------------------------------------------------- |
| `build(options)`                                  | `lib/build.ts`   | 项目级离线构建、插桩、Import 改写、Sourcemap 输出与资源复制 |
| `compile(code, filename, options)`                | `lib/binding.ts` | 单文件编译（可选同时插桩）与编译前后回调                    |
| `instrument(code, filename, options)`             | `lib/binding.ts` | 单文件纯插桩（不做语法转换）与插桩前后回调                  |
| `createCallbackRegister` / `attachGlobalRegister` | `lib/binding.ts` | 快速构建纯回调模式 `register(meta)` 并挂载至 `globalThis`   |
| `defineConfig(config)`                            | `lib/config.ts`  | 配置文件类型辅助                                            |
