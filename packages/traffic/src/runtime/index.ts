import { AsyncLocalStorage } from 'node:async_hooks'
import type { TrafficContext, TrafficRuntimeOptions } from '../types.ts'
import { TrafficRuntimeCore } from './core.ts'

/**
 * Node.js 流量染色运行时（拥有独立的 `AsyncLocalStorage`、规则集与覆盖率分桶）。
 * 公开方法均为绑定实例的箭头函数属性，可解构后脱离实例调用（插桩产物 `import { register }` 依赖这一点）。
 */
export class TrafficRuntime<TContext = TrafficContext> extends TrafficRuntimeCore<TContext> {
  private readonly als = new AsyncLocalStorage<TContext>()

  constructor(options: TrafficRuntimeOptions<TContext> = {}) {
    super(options)
  }

  protected currentContext(): TContext | undefined {
    return this.als.getStore()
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
}

/** 创建独立的流量染色运行时实例（等价于 `new TrafficRuntime(options)`） */
export function createTrafficRuntime<TContext = TrafficContext>(
  options: TrafficRuntimeOptions<TContext> = {},
): TrafficRuntime<TContext> {
  return new TrafficRuntime(options)
}
