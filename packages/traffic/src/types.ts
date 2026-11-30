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

/** 与 `oxc-instrument` 约定的文件覆盖率元信息协议 */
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

/** 与 `oxc-instrument` 约定的计数器接口 */
export type FileCounter = {
  s: (id: number) => void
  f: (id: number) => void
  b: (id: number, branch: number) => void
}

/** 供插桩代码导入的运行时最小协议 */
export type CoverageRuntime = {
  register: (meta: FileMeta) => FileCounter
}

/** 默认的流量上下文结构，业务可扩展任意字段 */
export type TrafficContext = {
  /** 直接指定的颜色（最高优先级兜底） */
  color?: string
  /** HTTP/RPC 请求头 */
  headers?: Record<string, string | string[] | undefined>
  /** 请求查询参数 */
  query?: Record<string, string | string[] | undefined>
  /** Cookie 键值（浏览器端由运行时从 `document.cookie` 解析；Node 端可自行填充） */
  cookies?: Record<string, string | undefined>
  /** 本地存储键值快照（浏览器端为 `localStorage`） */
  storage?: Record<string, string | undefined>
  /** 请求路径（pathname） */
  path?: string
  /** 自定义染色标签 */
  tags?: Record<string, unknown>
  [key: string]: unknown
}

/** 低层颜色解析函数（可直接从外部上下文或 AsyncLocalStorage 读取） */
export type ColorResolver<TContext = TrafficContext> = (
  context: TContext | undefined,
) => string | null | undefined

/** 染色条件判定函数：返回非空字符串表示命中该颜色，返回 true 配合规则 `color` 字段，返回 falsy 表示未命中 */
export type ColorPredicate<TContext = TrafficContext> = (
  context: TContext,
) => boolean | string | null | undefined

/** 结构化染色条件规则 */
export type ColorRule<TContext = TrafficContext> = {
  /** 规则名称，便于排查与调试 */
  name?: string
  /** 优先级，数值越大越先匹配，默认 0 */
  priority?: number
  /** 当 `test` 返回 `true` 时采用的颜色；`test` 若直接返回字符串则以 `test` 结果为准 */
  color?: string | ((context: TContext) => string | null | undefined)
  /** 染色条件判定函数 */
  test: ColorPredicate<TContext>
}

export type ColorCondition<TContext = TrafficContext> =
  ColorRule<TContext> | ColorPredicate<TContext>

/**
 * 声明式染色规则（可直接写在 JSON 配置文件或环境变量中，无需手写代码）：
 * - `{ header: 'x-dye-color' }`：直接取请求头值作为颜色
 * - `{ header: 'x-env', map: { canary: 'canary', gray: 'gray' } }`：按映射表染色
 * - `{ header: 'x-user', match: '/^qa_/', color: 'qa' }`：正则匹配
 * - `{ query: 'lane' }`：按 query 参数染色
 * - `{ cookie: 'x-dye-color' }` / `{ storage: 'x-dye-color' }`：按 Cookie / localStorage 染色
 * - `{ path: '/home', color: 'home' }`：按路径前缀或正则染色
 * - `{ all: [...], color: 'vip' }` / `{ any: [...], color: 'qa' }`：组合规则
 */
export type DeclarativeRule = {
  name?: string
  priority?: number
  color?: string
  header?: string
  query?: string
  cookie?: string
  storage?: string
  tag?: string
  path?: string
  /** 精确值、白名单数组或 `/pattern/flags` 格式正则字符串 */
  match?: string | string[]
  /** 值 -> 目标颜色映射表 */
  map?: Record<string, string>
  /** AND 组合子规则 */
  all?: DeclarativeRule[]
  /** OR 组合子规则 */
  any?: DeclarativeRule[]
}

/** 声明式运行时配置（用于配置文件 / `configure()`） */
export type TrafficConfig = {
  /** 挂载到 `globalThis` 上的覆盖率全局变量名（默认 `'__traffic_coverage__'`，传 `false` 禁用） */
  globalVar?: string | false
  /** 未命中条件且策略为 `'default'` 时使用的默认颜色，默认 `'default'` */
  defaultColor?: string
  /** 未命中条件时的策略：`'default'` | `'ignore'` */
  unmatched?: UnmatchedPolicy
  /** 声明式染色规则列表 */
  rules?: DeclarativeRule[]
}

/**
 * 未命中任何染色条件时的采集策略：
 * - `'default'`：记入 `defaultColor`（默认 `'default'`）
 * - `'ignore'`：丢弃计数，只采集命中染色条件的流量
 */
export type UnmatchedPolicy = 'default' | 'ignore'

/** 运行期计数命中事件 */
export type HitEvent = {
  kind: HitKind
  file: string
  id: number
  branch?: number
  color: string
  count: number
  meta: FileMeta
}

export type HitListener = (event: HitEvent) => void
export type RegisterListener = (meta: FileMeta) => void

export type TrafficRuntimeOptions<TContext = TrafficContext> = {
  /** 将覆盖率按颜色实时挂载到 `globalThis[globalVar]`（默认不挂载；`defaultRuntime` 默认挂载为 `'__traffic_coverage__'`） */
  globalVar?: string | false
  /** 未命中条件且策略为 `'default'` 时使用的默认颜色，默认 `'default'` */
  defaultColor?: string
  /** 未命中条件时的策略，默认 `'default'` */
  unmatchedPolicy?: UnmatchedPolicy
  /** 初始染色条件规则 */
  conditions?: ColorCondition<TContext>[]
  /** 声明式染色规则（与 `conditions` 合并生效） */
  rules?: DeclarativeRule[]
  /** 自定义低层颜色解析器（优先于条件规则，或在其未命中时兜底，默认优先执行） */
  colorResolver?: ColorResolver<TContext>
  /** 运行期命中回调 */
  onHit?: HitListener
  /** 文件注册回调 */
  onRegister?: RegisterListener
}

/** 浏览器端运行时配置 */
export type BrowserTrafficRuntimeOptions<TContext = TrafficContext> =
  TrafficRuntimeOptions<TContext> & {
    /**
     * 页面上下文（cookie / query / localStorage）与颜色判定结果的缓存时长（毫秒），默认 1000；
     * 计数热路径不会每次都读取 `document.cookie`。传 0 表示每次计数都重新读取。
     */
    contextTtl?: number
    /** 自定义页面上下文来源（默认从 `document` / `location` / `localStorage` 读取） */
    contextProvider?: () => TContext
  }
