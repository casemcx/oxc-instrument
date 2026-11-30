import {
  compileDeclarativeRule,
  evaluateRules,
  normalizeCondition,
  sortRules,
  type NormalizedRule,
} from '../condition/index.ts'
import type {
  ColorCondition,
  ColorResolver,
  DeclarativeRule,
  TrafficRuntimeOptions,
  UnmatchedPolicy,
} from '../types.ts'

/** 默认未命中染色条件时归入的颜色名 */
export const DEFAULT_COLOR = 'default'

type ColorEngineOptions<TContext> = Pick<
  TrafficRuntimeOptions<TContext>,
  'defaultColor' | 'unmatchedPolicy' | 'conditions' | 'rules' | 'colorResolver'
>

/** 编译声明式规则（只读取 `TrafficContext` 标准字段，按结构对任意 `TContext` 生效） */
export function compileRules<TContext>(rules: DeclarativeRule[] = []): ColorCondition<TContext>[] {
  return rules.map(compileDeclarativeRule) as unknown as ColorCondition<TContext>[]
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/** 颜色判定引擎，优先级链：1. resolver → 2. 染色条件规则 → 3. context.color → 4. unmatchedPolicy 兜底 */
export class ColorEngine<TContext> {
  defaultColor: string
  unmatchedPolicy: UnmatchedPolicy
  resolver: ColorResolver<TContext> | undefined
  private rules: NormalizedRule<TContext>[] = []

  constructor(options: ColorEngineOptions<TContext> = {}) {
    this.defaultColor = options.defaultColor ?? DEFAULT_COLOR
    this.unmatchedPolicy = options.unmatchedPolicy ?? 'default'
    this.resolver = options.colorResolver
    this.setConditions([...(options.conditions ?? []), ...compileRules<TContext>(options.rules)])
  }

  resolve(context: TContext | undefined): string | undefined {
    return (
      this.byResolver(context) ??
      evaluateRules(this.rules, context) ??
      // 上下文自带的显式 color 字段（例如 runWithColor）
      (context && typeof context === 'object'
        ? nonEmpty((context as { color?: unknown }).color)
        : undefined) ??
      (this.unmatchedPolicy === 'ignore' ? undefined : this.defaultColor)
    )
  }

  setConditions(conditions: ColorCondition<TContext>[]): void {
    this.rules = sortRules(conditions.map(normalizeCondition))
  }

  /** 添加一条染色条件，返回移除函数 */
  addCondition(condition: ColorCondition<TContext>): () => void {
    const rule = normalizeCondition(condition)
    this.rules = sortRules([...this.rules, rule])
    return () => {
      this.rules = this.rules.filter((r) => r.id !== rule.id)
    }
  }

  clearConditions(): void {
    this.rules = []
  }

  private byResolver(context: TContext | undefined): string | undefined {
    if (!this.resolver) return undefined
    try {
      return nonEmpty(this.resolver(context))
    } catch {
      // 忽略用户解析器异常，避免影响主流程
      return undefined
    }
  }
}
