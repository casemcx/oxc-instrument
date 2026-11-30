/** istanbul 位置：line 从 1 开始，column 为 UTF-16 偏移、从 0 开始 */
export type Position = { line: number; column: number }
/** 源码起止位置范围 */
export type Range = { start: Position; end: Position }
/** istanbul 函数位置元信息 */
export type FunctionMapping = { name: string; decl: Range; loc: Range; line: number }
/** istanbul 分支位置元信息 */
export type BranchMapping = { type: string; loc: Range; locations: Range[]; line: number }
/** goc 风格基本块绑定的底层计数器引用 */
export type BlockCounterRef =
  { kind: 's'; id: number } | { kind: 'f'; id: number } | { kind: 'b'; id: number; branch: number }
/** goc 风格基本块位置元信息 */
export type BlockMapping = { loc: Range; stmts: number; counter: BlockCounterRef }

/** 覆盖率节点类型：语句 / 函数 / 分支 */
export type HitKind = 's' | 'f' | 'b'

/** 文件插桩元信息（传给运行时 `register()` 及构建期回调） */
export type FileMeta = {
  path: string
  hash: string
  statementMap: Record<string, Range>
  fnMap: Record<string, FunctionMapping>
  branchMap: Record<string, BranchMapping>
  /** goc 风格基本块映射（精确起止位置 + 语句数 + 计数器引用） */
  blockMap?: Record<string, BlockMapping>
  /**
   * 同一源文件被拆成多个模块时的分片名（如 webpack vue-loader 的 `script` / `template` 子模块）。
   * 运行时按 `path` 合并各分片（计数点 id 按分片偏移），单模块文件无需设置。
   */
  part?: string
}

/** istanbul FileCoverage 数据格式 */
export type FileCoverageData = FileMeta & {
  /** 语句命中次数映射 */
  s: Record<string, number>
  /** 函数命中次数映射 */
  f: Record<string, number>
  /** 分支各子项命中次数映射 */
  b: Record<string, number[]>
}

/** 以文件路径为 key 的标准 istanbul 覆盖率映射表 */
export type CoverageMapData = Record<string, FileCoverageData>

/** `register()` 返回的计数器，插桩代码会调用 `cov.s(i)` / `cov.f(i)` / `cov.b(i, j)` */
export type FileCounter = {
  s: (id: number) => void
  f: (id: number) => void
  b: (id: number, branch: number) => void
}

/** 自定义计数器运行时需要导出的接口 */
export type CoverageRuntime = {
  register: (meta: FileMeta) => FileCounter
}

/** 运行期计数命中事件（用于纯回调模式） */
export type CallbackHitEvent = {
  kind: HitKind
  id: number
  branch?: number
  meta: FileMeta
}

/** 运行期回调处理器 */
export type CallbackCounterHandlers = {
  onRegister?: (meta: FileMeta) => void
  onHit?: (event: CallbackHitEvent) => void
  onStatement?: (id: number, meta: FileMeta) => void
  onFunction?: (id: number, meta: FileMeta) => void
  onBranch?: (id: number, branch: number, meta: FileMeta) => void
}

export type InstrumentOutput = {
  code: string
  /** sourcemap JSON 字符串 */
  map: string
  /** 该文件使用的覆盖率变量名 */
  coverageVar: string
  /** 结构化的文件覆盖率元信息 */
  meta: FileMeta
}

export type InstrumentOptions = {
  /** 计数器运行时模块说明符（如 `'oxc-instrument-traffic'`）；不传时使用 istanbul 内联计数 */
  runtime?: string
  /** 运行时模块导出的注册函数名，默认 `'register'` */
  registerImport?: string
  /** 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import，适合纯回调或 VM 场景 */
  globalRegister?: string
  /** 统计语句，默认 true */
  statements?: boolean
  /** 统计函数，默认 true */
  functions?: boolean
  /** 统计分支，默认 true */
  branches?: boolean
  /** 插桩前回调，返回字符串可替换待插桩源码 */
  beforeInstrument?: (context: { code: string; filename: string }) => string | void
  /** 插桩后回调，可收集 `meta` 或返回 `{ code, map }` 修改插桩结果 */
  onInstrumented?: (
    result: InstrumentOutput & { filename: string },
  ) => void | Partial<Pick<InstrumentOutput, 'code' | 'map'>>
}

export type CompileOutput = {
  code: string
  /** sourcemap JSON 字符串（`sourceMap: true` 时返回） */
  map?: string
  /** 文件覆盖率元信息（开启插桩时返回） */
  meta?: FileMeta
  /** 该文件使用的覆盖率变量名（开启插桩时返回） */
  coverageVar?: string
}

export type CompileOptions = {
  /** 插桩选项；不传表示只编译不插桩 */
  instrument?: InstrumentOptions
  /** 如 `es2020` / `es2021` / `es2022` / `esnext`，默认 `es2021` */
  target?: string
  /** 默认 `automatic` */
  jsx?: 'preserve' | 'classic' | 'automatic'
  jsxDevelopment?: boolean
  jsxImportSource?: string
  jsxFactory?: string
  jsxFragmentFactory?: string
  experimentalDecorators?: boolean
  emitDecoratorMetadata?: boolean
  /** 默认 true */
  useDefineForClassFields?: boolean
  verbatimModuleSyntax?: boolean
  rewriteRelativeImportExtensions?: boolean
  sourceMap?: boolean
  /** 导入说明符改写表（原说明符 -> 新说明符），用于处理 paths 别名、无扩展名和目录导入 */
  importMap?: Record<string, string>
  /** 编译前回调，返回字符串可替换待编译源码 */
  beforeCompile?: (context: { code: string; filename: string }) => string | void
  /** 编译后回调，可收集结果或返回 `{ code, map }` 修改输出 */
  onCompiled?: (
    result: CompileOutput & { filename: string },
  ) => void | Partial<Pick<CompileOutput, 'code' | 'map'>>
}
