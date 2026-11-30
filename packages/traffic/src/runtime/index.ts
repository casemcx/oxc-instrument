import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  ColorCondition,
  ColorResolver,
  CoverageMapData,
  CoverageRuntime,
  FileCounter,
  FileMeta,
  HitEvent,
  HitKind,
  HitListener,
  RegisterListener,
  TrafficConfig,
  TrafficContext,
  TrafficRuntimeOptions,
  UnmatchedPolicy,
} from '../types.ts'
import { ColorEngine, compileRules } from './color.ts'
import { Listeners } from './listeners.ts'
import { CoverageStore } from './store.ts'

/**
 * 流量染色运行时（拥有独立的 `AsyncLocalStorage`、规则集与覆盖率分桶）。
 * 公开方法均为绑定实例的箭头函数属性，可解构后脱离实例调用（插桩产物 `import { register }` 依赖这一点）。
 */
export class TrafficRuntime<TContext = TrafficContext> implements CoverageRuntime {
  private readonly als = new AsyncLocalStorage<TContext>()
  private readonly color: ColorEngine<TContext>
  private readonly store: CoverageStore
  private readonly hitListeners: Listeners<HitEvent>
  private readonly registerListeners: Listeners<FileMeta>

  constructor(options: TrafficRuntimeOptions<TContext> = {}) {
    this.color = new ColorEngine(options)
    this.store = new CoverageStore(options.globalVar)
    this.hitListeners = new Listeners(options.onHit)
    this.registerListeners = new Listeners(options.onRegister)
  }

  /** 插桩文件模块加载时调用：登记文件元信息并返回语句/函数/分支计数器 */
  readonly register = (meta: FileMeta): FileCounter => {
    this.store.register(meta)
    this.registerListeners.emit(meta)
    return {
      s: (id) => this.hit(meta, 's', id),
      f: (id) => this.hit(meta, 'f', id),
      b: (id, branch) => this.hit(meta, 'b', id, branch),
    }
  }

  // ---------- 流量上下文 ----------

  /** 在异步调用链中绑定流量上下文（基于 AsyncLocalStorage，兼容 Node >= 16） */
  readonly runWithContext = <T>(context: TContext, fn: () => T): T => this.als.run(context, fn)

  /** 为当前异步执行流设置流量上下文 */
  readonly enterContext = (context: TContext): void => this.als.enterWith(context)

  /** 快捷方式：在当前异步调用链中直接以指定颜色运行 */
  readonly runWithColor = <T>(color: string, fn: () => T): T => {
    // 继承当前上下文中的其余字段（如 headers/tags），仅覆盖 color
    const current = this.als.getStore()
    const context =
      current && typeof current === 'object'
        ? ({ ...current, color } as TContext)
        : ({ color } as unknown as TContext)
    return this.als.run(context, fn)
  }

  /** 读取当前异步调用链上的流量上下文 */
  readonly getContext = (): TContext | undefined => this.als.getStore()

  // ---------- 配置与染色条件 ----------

  /** 一次性应用声明式配置（全局变量名、未命中策略、染色规则等） */
  readonly configure = (config: TrafficConfig): void => {
    if (config.globalVar !== undefined) this.store.setGlobalVar(config.globalVar)
    if (config.defaultColor !== undefined) this.color.defaultColor = config.defaultColor
    if (config.unmatched !== undefined) this.color.unmatchedPolicy = config.unmatched
    if (config.rules !== undefined) this.color.setConditions(compileRules<TContext>(config.rules))
  }

  /** 设置/切换挂载到 `globalThis` 上的覆盖率全局变量名 */
  readonly setGlobalVar = (name: string | false): void => this.store.setGlobalVar(name)

  /** 获取当前挂载的全局变量名（未挂载时返回 undefined） */
  readonly getGlobalVar = (): string | undefined => this.store.getGlobalVar()

  /** 添加一条染色条件，返回移除函数 */
  readonly addCondition = (condition: ColorCondition<TContext>): (() => void) =>
    this.color.addCondition(condition)

  /** 替换全部染色条件 */
  readonly setConditions = (conditions: ColorCondition<TContext>[]): void =>
    this.color.setConditions(conditions)

  /** 清空全部染色条件 */
  readonly clearConditions = (): void => this.color.clearConditions()

  /** 设置自定义颜色解析函数（传 undefined 清除） */
  readonly setColorResolver = (resolver: ColorResolver<TContext> | undefined): void => {
    this.color.resolver = resolver
  }

  /** 设置未命中染色条件时的采集策略（`'default'` | `'ignore'`） */
  readonly setUnmatchedPolicy = (policy: UnmatchedPolicy): void => {
    this.color.unmatchedPolicy = policy
  }

  /** 计算给定上下文（或当前异步上下文）命中的颜色 */
  readonly resolveColor = (context?: TContext): string | undefined =>
    this.color.resolve(context !== undefined ? context : this.als.getStore())

  // ---------- 事件 ----------

  /** 注册运行期计数命中回调，返回取消订阅函数 */
  readonly onHit = (listener: HitListener): (() => void) => this.hitListeners.add(listener)

  /** 注册文件初始化元信息回调，返回取消订阅函数 */
  readonly onRegister = (listener: RegisterListener): (() => void) =>
    this.registerListeners.add(listener)

  // ---------- 覆盖率导出 ----------

  /** 已产生过计数的颜色列表 */
  readonly getColors = (): string[] => this.store.getColors()

  /** 导出指定颜色的 istanbul CoverageMapData；未执行过的文件也会以 0 计数出现 */
  readonly getCoverage = (color: string = this.color.defaultColor): CoverageMapData =>
    this.store.getCoverage(color)

  /** 导出所有颜色的 istanbul CoverageMapData（即全局变量中实时存储的对象） */
  readonly getAllCoverage = (): Record<string, CoverageMapData> => this.store.getAll()

  /** 获取已注册的所有文件元信息 */
  readonly getRegisteredFiles = (): FileMeta[] => this.store.getFiles()

  /** 清空某个颜色（不传则清空全部颜色）的计数 */
  readonly resetCoverage = (color?: string): void => this.store.reset(color)

  /** 计数热路径：判定颜色 → 分桶自增 → 有订阅者时派发命中事件 */
  private hit(meta: FileMeta, kind: HitKind, id: number, branch?: number): void {
    const color = this.resolveColor()
    if (color === undefined) return
    const cov = this.store.coverageOf(color, meta)
    let count: number
    if (kind === 'b') {
      const branches = cov.b[id]
      if (!branches || branch === undefined) return
      count = branches[branch] = (branches[branch] ?? 0) + 1
    } else {
      const counts = cov[kind]
      count = counts[id] = (counts[id] ?? 0) + 1
    }
    // 无订阅者时不构造事件对象
    if (this.hitListeners.size > 0) {
      this.hitListeners.emit({ kind, file: meta.path, id, branch, color, count, meta })
    }
  }
}

/** 创建独立的流量染色运行时实例（等价于 `new TrafficRuntime(options)`） */
export function createTrafficRuntime<TContext = TrafficContext>(
  options: TrafficRuntimeOptions<TContext> = {},
): TrafficRuntime<TContext> {
  return new TrafficRuntime(options)
}
