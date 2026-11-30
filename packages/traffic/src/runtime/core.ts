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
  TrafficRuntimeOptions,
  UnmatchedPolicy,
} from '../types.ts'
import { ColorEngine, compileRules } from './color.ts'
import { Listeners } from './listeners.ts'
import { CoverageStore } from './store.ts'

/**
 * 与宿主环境无关的运行时核心：染色规则、覆盖率分桶、事件与导出。
 * 子类只需提供「当前流量上下文」的来源（Node 端 AsyncLocalStorage / 浏览器端页面级上下文）。
 * 公开方法均为绑定实例的箭头函数属性，可解构后脱离实例调用（插桩产物 `import { register }` 依赖这一点）。
 */
export abstract class TrafficRuntimeCore<TContext> implements CoverageRuntime {
  protected readonly color: ColorEngine<TContext>
  protected readonly store: CoverageStore
  private readonly hitListeners: Listeners<HitEvent>
  private readonly registerListeners: Listeners<FileMeta>

  constructor(options: TrafficRuntimeOptions<TContext> = {}) {
    this.color = new ColorEngine(options)
    this.store = new CoverageStore(options.globalVar)
    this.hitListeners = new Listeners(options.onHit)
    this.registerListeners = new Listeners(options.onRegister)
  }

  /** 读取当前生效的流量上下文 */
  protected abstract currentContext(): TContext | undefined

  /** 计数热路径上判定当前颜色，子类可覆写以加缓存 */
  protected currentColor(): string | undefined {
    return this.color.resolve(this.currentContext())
  }

  /** 染色规则或策略变化时触发，子类可覆写以清理缓存 */
  protected invalidate(): void {}

  /** 插桩文件模块加载时调用：登记文件元信息并返回语句/函数/分支计数器 */
  readonly register = (meta: FileMeta): FileCounter => {
    const offset = this.store.register(meta)
    this.registerListeners.emit(meta)
    const { path } = meta
    return {
      s: (id) => this.hit(path, 's', id + offset),
      f: (id) => this.hit(path, 'f', id + offset),
      b: (id, branch) => this.hit(path, 'b', id + offset, branch),
    }
  }

  // ---------- 配置与染色条件 ----------

  /** 一次性应用声明式配置（全局变量名、未命中策略、染色规则等） */
  readonly configure = (config: TrafficConfig): void => {
    if (config.globalVar !== undefined) this.store.setGlobalVar(config.globalVar)
    if (config.defaultColor !== undefined) this.color.defaultColor = config.defaultColor
    if (config.unmatched !== undefined) this.color.unmatchedPolicy = config.unmatched
    if (config.rules !== undefined) this.color.setConditions(compileRules<TContext>(config.rules))
    this.invalidate()
  }

  /** 设置/切换挂载到 `globalThis` 上的覆盖率全局变量名 */
  readonly setGlobalVar = (name: string | false): void => this.store.setGlobalVar(name)

  /** 获取当前挂载的全局变量名（未挂载时返回 undefined） */
  readonly getGlobalVar = (): string | undefined => this.store.getGlobalVar()

  /** 添加一条染色条件，返回移除函数 */
  readonly addCondition = (condition: ColorCondition<TContext>): (() => void) => {
    const remove = this.color.addCondition(condition)
    this.invalidate()
    return () => {
      remove()
      this.invalidate()
    }
  }

  /** 替换全部染色条件 */
  readonly setConditions = (conditions: ColorCondition<TContext>[]): void => {
    this.color.setConditions(conditions)
    this.invalidate()
  }

  /** 清空全部染色条件 */
  readonly clearConditions = (): void => {
    this.color.clearConditions()
    this.invalidate()
  }

  /** 设置自定义颜色解析函数（传 undefined 清除） */
  readonly setColorResolver = (resolver: ColorResolver<TContext> | undefined): void => {
    this.color.resolver = resolver
    this.invalidate()
  }

  /** 设置未命中染色条件时的采集策略（`'default'` | `'ignore'`） */
  readonly setUnmatchedPolicy = (policy: UnmatchedPolicy): void => {
    this.color.unmatchedPolicy = policy
    this.invalidate()
  }

  /** 计算给定上下文（或当前上下文）命中的颜色 */
  readonly resolveColor = (context?: TContext): string | undefined =>
    context !== undefined ? this.color.resolve(context) : this.currentColor()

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
  private hit(path: string, kind: HitKind, id: number, branch?: number): void {
    const color = this.currentColor()
    if (color === undefined) return
    // 取合并各分片后的元信息（同一文件的其他分片可能在本分片之后才注册）
    const meta = this.store.metaOf(path)!
    const cov = this.store.coverageOf(color, meta)
    let count: number
    if (kind === 'b') {
      const branches = cov.b[id]
      if (!branches || branch === undefined) return
      count = branches[branch] = (branches[branch] ?? 0) + 1
    } else {
      const counts = cov[kind]
      // 元信息中不存在的计数点（如被构建插件过滤掉的编译器生成代码）直接忽略，保持 istanbul 数据结构合法
      const prev = counts[id]
      if (prev === undefined) return
      count = counts[id] = prev + 1
    }
    // 无订阅者时不构造事件对象
    if (this.hitListeners.size > 0) {
      this.hitListeners.emit({ kind, file: meta.path, id, branch, color, count, meta })
    }
  }
}
