import { AsyncLocalStorage } from 'node:async_hooks'
import {
  compileDeclarativeRule,
  evaluateRules,
  normalizeCondition,
  sortRules,
  type NormalizedRule,
} from './condition.ts'
import type {
  ColorCondition,
  ColorResolver,
  CoverageMapData,
  CoverageRuntime,
  FileCounter,
  FileCoverageData,
  FileMeta,
  HitListener,
  RegisterListener,
  TrafficConfig,
  TrafficContext,
  TrafficRuntimeOptions,
  UnmatchedPolicy,
} from './types.ts'

/** 默认未命中染色条件时归入的颜色名 */
export const DEFAULT_COLOR = 'default'
/** 默认挂载到 `globalThis` 上的分桶覆盖率变量名 */
export const DEFAULT_GLOBAL_VAR = '__traffic_coverage__'

/** 单个已注册文件的运行期状态：元信息 + 按颜色索引的覆盖率对象引用（与 `store[color][path]` 共享同一对象） */
type FileState = { meta: FileMeta; byColor: Map<string, FileCoverageData> }

/** 根据 `FileMeta` 初始化所有计数为 0 的标准 Istanbul `FileCoverageData` */
function createFileCoverage(meta: FileMeta): FileCoverageData {
  const s: Record<string, number> = {}
  for (const key of Object.keys(meta.statementMap)) s[key] = 0
  const f: Record<string, number> = {}
  for (const key of Object.keys(meta.fnMap)) f[key] = 0
  const b: Record<string, number[]> = {}
  for (const [key, branch] of Object.entries(meta.branchMap)) {
    b[key] = new Array<number>(branch.locations.length).fill(0)
  }
  return { ...meta, s, f, b }
}

/**
 * 将按颜色分桶的覆盖率总表挂载到 `globalThis[globalVar]`：
 * - 若传入 `existing`，直接将其挂到新的全局变量名上
 * - 若全局同名对象已存在且为普通对象，直接复用（兼容多入口/热重载场景）
 */
function mountGlobalStore(
  globalVar: string | false | undefined,
  existing?: Record<string, CoverageMapData>,
): Record<string, CoverageMapData> {
  if (!globalVar) return existing ?? {}
  const g = globalThis as Record<string, unknown>
  if (existing) {
    g[globalVar] = existing
    return existing
  }
  const current = g[globalVar]
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    return current as Record<string, CoverageMapData>
  }
  const created: Record<string, CoverageMapData> = {}
  g[globalVar] = created
  return created
}

export type TrafficRuntime<TContext = TrafficContext> = CoverageRuntime & {
  /** 在异步调用链中绑定流量上下文（基于 AsyncLocalStorage，兼容 Node >= 16） */
  runWithContext: <T>(context: TContext, fn: () => T) => T
  /** 为当前异步执行流设置流量上下文 */
  enterContext: (context: TContext) => void
  /** 快捷方式：在当前异步调用链中直接以指定颜色运行 */
  runWithColor: <T>(color: string, fn: () => T) => T
  /** 读取当前异步调用链上的流量上下文 */
  getContext: () => TContext | undefined

  /** 一次性应用声明式配置（全局变量名、未命中策略、染色规则等） */
  configure: (config: TrafficConfig) => void
  /** 设置/切换挂载到 `globalThis` 上的覆盖率全局变量名 */
  setGlobalVar: (name: string | false) => void
  /** 获取当前挂载的全局变量名（未挂载时返回 undefined） */
  getGlobalVar: () => string | undefined

  /** 添加一条染色条件，返回移除函数 */
  addCondition: (condition: ColorCondition<TContext>) => () => void
  /** 替换全部染色条件 */
  setConditions: (conditions: ColorCondition<TContext>[]) => void
  /** 清空全部染色条件 */
  clearConditions: () => void
  /** 设置自定义颜色解析函数（传 undefined 清除） */
  setColorResolver: (resolver: ColorResolver<TContext> | undefined) => void
  /** 设置未命中染色条件时的采集策略（`'default'` | `'ignore'`） */
  setUnmatchedPolicy: (policy: UnmatchedPolicy) => void
  /** 计算给定上下文（或当前异步上下文）命中的颜色 */
  resolveColor: (context?: TContext) => string | undefined

  /** 注册运行期计数命中回调，返回取消订阅函数 */
  onHit: (listener: HitListener) => () => void
  /** 注册文件初始化元信息回调，返回取消订阅函数 */
  onRegister: (listener: RegisterListener) => () => void

  /** 已产生过计数的颜色列表 */
  getColors: () => string[]
  /** 导出指定颜色的 istanbul CoverageMapData；未执行过的文件也会以 0 计数出现 */
  getCoverage: (color?: string) => CoverageMapData
  /** 导出所有颜色的 istanbul CoverageMapData（即全局变量中实时存储的对象） */
  getAllCoverage: () => Record<string, CoverageMapData>
  /** 获取已注册的所有文件元信息 */
  getRegisteredFiles: () => FileMeta[]
  /** 清空某个颜色（不传则清空全部颜色）的计数 */
  resetCoverage: (color?: string) => void
}

/** 创建独立的流量染色运行时实例（拥有独立的 `AsyncLocalStorage`、规则集与覆盖率分桶） */
export function createTrafficRuntime<TContext = TrafficContext>(
  options: TrafficRuntimeOptions<TContext> = {},
): TrafficRuntime<TContext> {
  let defaultColor = options.defaultColor ?? DEFAULT_COLOR
  let unmatchedPolicy: UnmatchedPolicy = options.unmatchedPolicy ?? 'default'
  let customResolver: ColorResolver<TContext> | undefined = options.colorResolver
  let globalVarName: string | undefined =
    typeof options.globalVar === 'string' && options.globalVar.length > 0
      ? options.globalVar
      : undefined

  // 合并编程式 `conditions` 与声明式 `rules`，并按优先级排序
  const initialConditions: ColorCondition<TContext>[] = [
    ...(options.conditions ?? []),
    ...((options.rules ?? []).map(compileDeclarativeRule) as unknown as ColorCondition<TContext>[]),
  ]
  let rules: NormalizedRule<TContext>[] = sortRules(initialConditions.map(normalizeCondition))

  const als = new AsyncLocalStorage<TContext>()
  const store: Record<string, CoverageMapData> = mountGlobalStore(globalVarName)
  const files = new Map<string, FileState>()
  const hitListeners = new Set<HitListener>()
  const registerListeners = new Set<RegisterListener>()

  if (options.onHit) hitListeners.add(options.onHit)
  if (options.onRegister) registerListeners.add(options.onRegister)

  /** 确保 `color` 对应的分桶存在，并为所有已注册文件补齐初始 0 计数对象 */
  function ensureColorBucket(color: string): CoverageMapData {
    let bucket = store[color]
    if (!bucket) {
      bucket = {}
      store[color] = bucket
    }
    for (const [filePath, state] of files) {
      if (!state.byColor.has(color)) {
        const cov = createFileCoverage(state.meta)
        state.byColor.set(color, cov)
        bucket[filePath] = cov
      }
    }
    return bucket
  }

  /** 获取指定文件在指定颜色分桶下的实时计数对象（惰性初始化） */
  function coverageOf(state: FileState, color: string): FileCoverageData {
    let cov = state.byColor.get(color)
    if (!cov) {
      ensureColorBucket(color)
      cov = state.byColor.get(color)
      if (!cov) {
        cov = createFileCoverage(state.meta)
        state.byColor.set(color, cov)
        store[color]![state.meta.path] = cov
      }
    }
    return cov
  }

  /** 按优先级链判定命中颜色：1. 自定义解析器 -> 2. 染色条件规则 -> 3. 上下文显式 color */
  function resolveMatchedColor(context: TContext | undefined): string | undefined {
    // 1. 自定义解析器优先
    if (customResolver) {
      try {
        const resolved = customResolver(context)
        if (typeof resolved === 'string' && resolved.length > 0) return resolved
      } catch {
        // 忽略用户解析器异常，避免影响主流程
      }
    }
    // 2. 按优先级匹配染色条件规则
    const byRule = evaluateRules(rules, context)
    if (byRule) return byRule
    // 3. 上下文自带的显式 color 字段（例如 runWithColor）
    if (context && typeof context === 'object' && 'color' in context) {
      const explicit = (context as { color?: unknown }).color
      if (typeof explicit === 'string' && explicit.length > 0) return explicit
    }
    return undefined
  }

  function resolveColor(context?: TContext): string | undefined {
    const ctx = context !== undefined ? context : als.getStore()
    const matched = resolveMatchedColor(ctx)
    if (matched) return matched
    return unmatchedPolicy === 'ignore' ? undefined : defaultColor
  }

  /** 向所有 `onHit` 监听器派发单次命中事件（单个监听器抛错不影响其他监听器与业务） */
  function emitHit(
    kind: 's' | 'f' | 'b',
    meta: FileMeta,
    id: number,
    color: string,
    count: number,
    branch?: number,
  ): void {
    const event = { kind, file: meta.path, id, branch, color, count, meta }
    for (const listener of hitListeners) {
      try {
        listener(event)
      } catch {
        // 回调异常不破坏业务代码执行
      }
    }
  }

  /** 插桩文件模块加载时调用：登记文件元信息并返回语句/函数/分支计数器 */
  function register(meta: FileMeta): FileCounter {
    let state = files.get(meta.path)
    // 首次注册或源码 hash 变化（如热重载）时，重建文件状态并同步到所有已有颜色分桶
    if (!state || state.meta.hash !== meta.hash) {
      state = { meta, byColor: new Map() }
      files.set(meta.path, state)
      for (const color of Object.keys(store)) {
        const cov = createFileCoverage(meta)
        state.byColor.set(color, cov)
        store[color]![meta.path] = cov
      }
    }
    for (const listener of registerListeners) {
      try {
        listener(meta)
      } catch {
        // 忽略回调异常
      }
    }
    const target = state
    return {
      s(id: number) {
        const color = resolveColor()
        if (color === undefined) return
        const cov = coverageOf(target, color)
        const next = (cov.s[id] = (cov.s[id] ?? 0) + 1)
        if (hitListeners.size > 0) emitHit('s', target.meta, id, color, next)
      },
      f(id: number) {
        const color = resolveColor()
        if (color === undefined) return
        const cov = coverageOf(target, color)
        const next = (cov.f[id] = (cov.f[id] ?? 0) + 1)
        if (hitListeners.size > 0) emitHit('f', target.meta, id, color, next)
      },
      b(id: number, branch: number) {
        const color = resolveColor()
        if (color === undefined) return
        const cov = coverageOf(target, color)
        const branches = cov.b[id]
        if (!branches) return
        const next = (branches[branch] = (branches[branch] ?? 0) + 1)
        if (hitListeners.size > 0) emitHit('b', target.meta, id, color, next, branch)
      },
    }
  }

  function runWithContext<T>(context: TContext, fn: () => T): T {
    return als.run(context, fn)
  }

  function enterContext(context: TContext): void {
    als.enterWith(context)
  }

  function runWithColor<T>(color: string, fn: () => T): T {
    // 继承当前上下文中的其余字段（如 headers/tags），仅覆盖 color
    const current = als.getStore()
    const next =
      current && typeof current === 'object'
        ? ({ ...current, color } as TContext)
        : ({ color } as unknown as TContext)
    return als.run(next, fn)
  }

  function getContext(): TContext | undefined {
    return als.getStore()
  }

  function setGlobalVar(name: string | false): void {
    const g = globalThis as Record<string, unknown>
    // 切换名称或关闭挂载时，仅清理指向当前 store 的旧全局变量，避免误删外部对象
    if (globalVarName && g[globalVarName] === store && globalVarName !== name) {
      delete g[globalVarName]
    }
    if (typeof name === 'string' && name.length > 0) {
      globalVarName = name
      mountGlobalStore(name, store)
    } else {
      globalVarName = undefined
    }
  }

  function getGlobalVar(): string | undefined {
    return globalVarName
  }

  function configure(config: TrafficConfig): void {
    if (config.globalVar !== undefined) setGlobalVar(config.globalVar)
    if (config.defaultColor !== undefined) defaultColor = config.defaultColor
    if (config.unmatched !== undefined) unmatchedPolicy = config.unmatched
    if (config.rules !== undefined) {
      setConditions(
        config.rules.map(compileDeclarativeRule) as unknown as ColorCondition<TContext>[],
      )
    }
  }

  function addCondition(condition: ColorCondition<TContext>): () => void {
    const rule = normalizeCondition(condition)
    rules = sortRules([...rules, rule])
    return () => {
      rules = rules.filter((r) => r.id !== rule.id)
    }
  }

  function setConditions(conditions: ColorCondition<TContext>[]): void {
    rules = sortRules(conditions.map(normalizeCondition))
  }

  function clearConditions(): void {
    rules = []
  }

  function setColorResolver(resolver: ColorResolver<TContext> | undefined): void {
    customResolver = resolver
  }

  function setUnmatchedPolicy(policy: UnmatchedPolicy): void {
    unmatchedPolicy = policy
  }

  function onHit(listener: HitListener): () => void {
    hitListeners.add(listener)
    return () => {
      hitListeners.delete(listener)
    }
  }

  function onRegister(listener: RegisterListener): () => void {
    registerListeners.add(listener)
    return () => {
      registerListeners.delete(listener)
    }
  }

  function getColors(): string[] {
    return Object.keys(store)
  }

  function getCoverage(color: string = defaultColor): CoverageMapData {
    const existing = store[color]
    if (existing) return existing
    // 尚未命中过该颜色时，返回只读的 0 计数快照（不污染 store）
    const result: CoverageMapData = {}
    for (const [filePath, { meta }] of files) {
      result[filePath] = createFileCoverage(meta)
    }
    return result
  }

  function getAllCoverage(): Record<string, CoverageMapData> {
    return store
  }

  function getRegisteredFiles(): FileMeta[] {
    return Array.from(files.values(), (s) => s.meta)
  }

  function resetCoverage(color?: string): void {
    if (color === undefined) {
      // 保持 `store` 对象引用不变（globalThis[globalVar] 仍指向同一对象），原地删除所有颜色键
      for (const k of Object.keys(store)) delete store[k]
      for (const state of files.values()) state.byColor.clear()
      return
    }
    delete store[color]
    for (const state of files.values()) {
      state.byColor.delete(color)
    }
  }

  return {
    register,
    runWithContext,
    enterContext,
    runWithColor,
    getContext,
    configure,
    setGlobalVar,
    getGlobalVar,
    addCondition,
    setConditions,
    clearConditions,
    setColorResolver,
    setUnmatchedPolicy,
    resolveColor,
    onHit,
    onRegister,
    getColors,
    getCoverage,
    getAllCoverage,
    getRegisteredFiles,
    resetCoverage,
  }
}
