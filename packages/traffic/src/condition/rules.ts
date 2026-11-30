import type { ColorCondition, ColorPredicate } from '../types.ts'

/** 归一化后的内部规则结构（附带自增 `id` 用于保持同优先级下的添加顺序） */
export type NormalizedRule<TContext> = {
  id: number
  name?: string
  priority: number
  color?: string | ((context: TContext) => string | null | undefined)
  test: ColorPredicate<TContext>
}

let nextRuleId = 1

/** 将函数式或对象式染色条件统一包装为 `NormalizedRule` */
export function normalizeCondition<TContext>(
  condition: ColorCondition<TContext>,
): NormalizedRule<TContext> {
  if (typeof condition === 'function') {
    return {
      id: nextRuleId++,
      priority: 0,
      test: condition,
    }
  }
  return {
    id: nextRuleId++,
    name: condition.name,
    priority: condition.priority ?? 0,
    color: condition.color,
    test: condition.test,
  }
}

/** 按优先级降序、同优先级按注册先后（`id` 升序）排列规则 */
export function sortRules<TContext>(rules: NormalizedRule<TContext>[]): NormalizedRule<TContext>[] {
  return [...rules].sort((a, b) => b.priority - a.priority || a.id - b.id)
}

/** 依次求值已排序的染色规则，返回首个命中的非空颜色值 */
export function evaluateRules<TContext>(
  rules: readonly NormalizedRule<TContext>[],
  context: TContext | undefined,
): string | undefined {
  if (context === undefined) return undefined
  for (const rule of rules) {
    try {
      const matched = rule.test(context)
      // 判定函数直接返回非空字符串时，以该字符串作为最终颜色
      if (typeof matched === 'string' && matched.length > 0) {
        return matched
      }
      // 判定函数返回 true 时，取规则自身的 color 字段（支持字符串或动态计算函数）
      if (matched === true) {
        const resolved = typeof rule.color === 'function' ? rule.color(context) : rule.color
        if (typeof resolved === 'string' && resolved.length > 0) {
          return resolved
        }
      }
    } catch {
      // 单条染色条件异常不影响业务执行与后续规则判定
    }
  }
  return undefined
}
